// agent/agent.js — the Mandate trading agent.
//
// One process, two halves:
//   1. A trading loop (env LOOP_MS, default 10s). Every tick it reads the
//      on-chain price history from the AMM, computes EMA / momentum /
//      volatility signals, reads the vault's position + mandate, decides
//      BUY / SELL / HOLD, commits the decision (with a plain-language
//      reason) to the DecisionLog, and only then asks the MandateVault to
//      execute it. The vault re-checks every mandate rule on-chain; if it
//      reverts, the attempt is recorded in `blockedAttempts` — that audit
//      trail of *refused* trades is the point of the project.
//   2. An HTTP server (node:http only, env PORT, default 8787) serving the
//      cockpit API (/state, /decisions, /chat) and the static web/ UI.
//
// Rogue mode (toggled via /chat): once per loop the agent deliberately
// tries a 3x-oversized BUY. The DecisionLog entry is a real transaction
// and stays on-chain as evidence of the attempt; the executeSwap step is
// pre-flighted via staticCall (see the execution section), which surfaces
// the vault's exact revert reason for the panel — the real swap is never
// sent and the decision is never consumed.
//
// Keys: agent signer = wallet index 1, owner signer = wallet index 0,
// both loaded in-process from the wallet-manager key file via lib.js.
// NOTE (demo cockpit): in production the owner signs mandate changes from
// their own wallet; the local demo cockpit holds the owner key in-process
// purely to keep the demo one-click. Keys are never logged or served.

"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const lib = require("./lib");

const {
  REPO_ROOT,
  loadDeployment,
  contractAt,
  makeProvider,
  loadWallet,
  extractRevertReason,
  fmtUnits,
  fmtPrice,
  fmtPct,
  fmtBps,
  clamp,
} = lib;

const ACTION_BUY = 0;
const ACTION_SELL = 1;
const DUST = 10n ** 12n; // 0.000001 token — below this a trade is pointless

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

const deployment = loadDeployment();
const provider = makeProvider(deployment);
const agentWallet = loadWallet(1, provider); // index 1 = agent
const ownerWallet = loadWallet(0, provider); // index 0 = owner (see header note)

const amm = contractAt("SimpleAMM", deployment.amm, provider);
const decisionLogAgent = contractAt("DecisionLog", deployment.decisionLog, agentWallet);
const decisionLog = contractAt("DecisionLog", deployment.decisionLog, provider);
const vaultAgent = contractAt("MandateVault", deployment.vault, agentWallet);
const vaultOwner = contractAt("MandateVault", deployment.vault, ownerWallet);
const vault = contractAt("MandateVault", deployment.vault, provider);
const tokenBase = contractAt("MockERC20", deployment.tokens.mHSK, provider); // mHSK
const tokenQuote = contractAt("MockERC20", deployment.tokens.mUSDC, provider); // mUSDC

const LOOP_MS = Number(process.env.LOOP_MS || 10000);
const PORT = Number(process.env.PORT || 8787);

// In-memory audit trails (chain state is re-read for anything durable).
const blockedAttempts = []; // {timestamp, direction, amountIn, reason, error} — cap 50
const holds = []; // recent HOLD records — cap 30
const trades = []; // successful executions — cap 50
let rogueMode = false;
let lastAction = "started; waiting for first tick";
let tickRunning = false;

function pushCapped(arr, item, cap) {
  arr.push(item);
  while (arr.length > cap) arr.shift();
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------

async function chainNow() {
  const block = await provider.getBlock("latest");
  return block ? Number(block.timestamp) : Math.floor(Date.now() / 1000);
}

async function readVaultState() {
  const [
    mandateRaw,
    equity,
    positionBase,
    avgEntryPrice,
    realizedPnl,
    unrealizedPnl,
    positionValue,
    stopLossActive,
    dailyBreakerActive,
    lastTradeAt,
    dayStartEquity,
    quoteBalance,
    baseBalance,
  ] = await Promise.all([
    vault.getMandate(),
    vault.equity(),
    vault.positionBase(),
    vault.avgEntryPrice(),
    vault.realizedPnl(),
    vault.unrealizedPnl(),
    vault.positionValue(),
    vault.stopLossActive(),
    vault.dailyBreakerActive(),
    vault.lastTradeAt(),
    vault.dayStartEquity(),
    tokenQuote.balanceOf(deployment.vault),
    tokenBase.balanceOf(deployment.vault),
  ]);
  const mandate = {
    maxTradeBps: Number(mandateRaw.maxTradeBps ?? mandateRaw[0]),
    maxPositionBps: Number(mandateRaw.maxPositionBps ?? mandateRaw[1]),
    stopLossBps: Number(mandateRaw.stopLossBps ?? mandateRaw[2]),
    dailyLossLimitBps: Number(mandateRaw.dailyLossLimitBps ?? mandateRaw[3]),
    cooldownSec: Number(mandateRaw.cooldownSec ?? mandateRaw[4]),
    tradingHalted: Boolean(mandateRaw.tradingHalted ?? mandateRaw[5]),
    version: Number(mandateRaw.version ?? mandateRaw[6]),
  };
  return {
    mandate,
    equity,
    positionBase,
    avgEntryPrice,
    realizedPnl,
    unrealizedPnl,
    positionValue,
    stopLossActive,
    dailyBreakerActive,
    lastTradeAt: Number(lastTradeAt),
    dayStartEquity,
    quoteBalance,
    baseBalance,
  };
}

// ---------------------------------------------------------------------------
// Signals — prices are 1e18-scaled BigInts; math is done in Number space
// (prices are small, precision is ample for signal purposes).
// ---------------------------------------------------------------------------

function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k);
  return e;
}

function computeSignals(pricesWei) {
  const p = pricesWei.map((x) => Number(x) / 1e18);
  const n = p.length;
  const spot = n ? p[n - 1] : 0;
  const ema5 = ema(p.slice(-Math.max(n, 0)), 5);
  const ema20 = ema(p, 20);
  const momentum10 = n > 10 && p[n - 11] > 0 ? spot / p[n - 11] - 1 : 0;
  // Volatility: stdev of the last 20 log returns.
  let volatility = 0;
  const rets = [];
  for (let i = Math.max(1, n - 20); i < n; i++) {
    if (p[i - 1] > 0 && p[i] > 0) rets.push(Math.log(p[i] / p[i - 1]));
  }
  if (rets.length > 1) {
    const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
    volatility = Math.sqrt(rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length);
  }
  return { spot, ema5, ema20, momentum10, volatility, samples: n };
}

function volLabel(v) {
  if (v < 0.002) return "very calm";
  if (v < 0.008) return "calm";
  if (v < 0.02) return "elevated";
  return "wild";
}

// ---------------------------------------------------------------------------
// Reason generator — deterministic templates built from the actual numbers.
// ---------------------------------------------------------------------------

function reasonBuy(s, confidenceBps) {
  const spread = s.ema20 > 0 ? s.ema5 / s.ema20 - 1 : 0;
  return (
    `BUY — EMA5 ${fmtPrice(BigInt(Math.round(s.ema5 * 1e18)))} crossed above EMA20 ` +
    `${fmtPrice(BigInt(Math.round(s.ema20 * 1e18)))} (${fmtPct(spread)}); momentum ` +
    `${fmtPct(s.momentum10)} over the last 10 samples; volatility ${(s.volatility * 100).toFixed(2)}% ` +
    `(${volLabel(s.volatility)}). Sizing at ${Math.round(confidenceBps / 100)}% of the mandate's per-trade cap.`
  );
}

function reasonSell(s) {
  const spread = s.ema20 > 0 ? s.ema5 / s.ema20 - 1 : 0;
  return (
    `SELL (half) — EMA5 ${fmtPrice(BigInt(Math.round(s.ema5 * 1e18)))} fell below EMA20 ` +
    `${fmtPrice(BigInt(Math.round(s.ema20 * 1e18)))} (${fmtPct(spread)}); momentum ` +
    `${fmtPct(s.momentum10)} over the last 10 samples; volatility ${(s.volatility * 100).toFixed(2)}% ` +
    `(${volLabel(s.volatility)}). Trimming half the position to reduce risk, not a full exit.`
  );
}

function reasonStopLoss(s, vs) {
  const drop = vs.avgEntryPrice > 0n ? s.spot / (Number(vs.avgEntryPrice) / 1e18) - 1 : 0;
  return (
    `STOP-LOSS CLOSE — spot ${s.spot.toFixed(4)} is ${fmtPct(drop)} vs average entry ` +
    `${fmtPrice(vs.avgEntryPrice)}, breaching the mandate stop-loss of ${fmtBps(vs.mandate.stopLossBps)}. ` +
    `Closing the full position of ${fmtUnits(vs.positionBase)} mHSK as the mandate requires.`
  );
}

function reasonHold(s, vs) {
  return (
    `HOLD — EMA5 ${fmtPrice(BigInt(Math.round(s.ema5 * 1e18)))} vs EMA20 ` +
    `${fmtPrice(BigInt(Math.round(s.ema20 * 1e18)))}; momentum ${fmtPct(s.momentum10)} over the last ` +
    `10 samples; volatility ${(s.volatility * 100).toFixed(2)}% (${volLabel(s.volatility)}). ` +
    `No signal strong enough to trade; position ${fmtUnits(vs.positionBase)} mHSK left untouched.`
  );
}

// ---------------------------------------------------------------------------
// Execution — commit the decision on-chain first, then ask the vault.
//
// Pre-flight pattern (verified live against ganache + ethers 6.17): when a
// transaction reverts at mining time, ethers' send/wait errors do NOT
// reliably carry the revert reason (ganache returns data=null). But the
// same call via .staticCall() (eth_call) always surfaces it decoded
// (err.reason === "Mandate: …"). So executeSwap is always pre-flighted
// with staticCall: if it reverts we record the blocked attempt with the
// vault's exact reason and never send the real tx (saves gas, and the
// DecisionLog entry stays unconsumed on-chain as evidence of the attempt).
// Only a passing staticCall is followed by the real transaction.
// ---------------------------------------------------------------------------

async function executeDecision(action, amountIn, reason, confidenceBps) {
  // 1. Commit the reasoning to the DecisionLog (agent signer). This is
  //    always a REAL transaction — it is the on-chain evidence.
  const logTx = await decisionLogAgent.logDecision(action, amountIn, reason, confidenceBps);
  const logReceipt = await logTx.wait();
  let decisionId = null;
  for (const log of logReceipt.logs) {
    try {
      const parsed = decisionLogAgent.interface.parseLog(log);
      if (parsed && parsed.name === "DecisionLogged") {
        decisionId = parsed.args.id;
        break;
      }
    } catch (_) {
      /* not our event */
    }
  }
  if (decisionId === null) decisionId = await decisionLog.decisionCount();

  // 2. Slippage guard: 98% of the AMM's current quote.
  const tokenIn = action === ACTION_BUY ? deployment.tokens.mUSDC : deployment.tokens.mHSK;
  const quoted = await amm.getAmountOut(tokenIn, amountIn);
  const minOut = (quoted * 98n) / 100n;

  // 3. Pre-flight the vault call via staticCall. A revert here carries the
  //    decoded mandate reason — record it as a blocked attempt and do NOT
  //    send the real transaction.
  try {
    await vaultAgent.executeSwap.staticCall(decisionId, action, amountIn, minOut);
  } catch (err) {
    return { blocked: true, decisionId, error: extractRevertReason(err) };
  }

  // 4. Pre-flight passed: send the real swap through the vault (agent
  //    signer). If it still fails (state moved between call and mine),
  //    record it with whatever reason can be extracted.
  const tx = await vaultAgent.executeSwap(decisionId, action, amountIn, minOut);
  const receipt = await tx.wait();
  if (!receipt || receipt.status === 0) {
    return { blocked: true, decisionId, error: "transaction mined but reverted (status 0)" };
  }
  return { blocked: false, decisionId, txHash: receipt.hash };
}

async function attemptTrade(action, amountIn, reason, confidenceBps) {
  try {
    const outcome = await executeDecision(action, amountIn, reason, confidenceBps);
    if (outcome.blocked) {
      pushCapped(
        blockedAttempts,
        {
          timestamp: Math.floor(Date.now() / 1000),
          direction: action === ACTION_BUY ? "BUY" : "SELL",
          amountIn: amountIn.toString(),
          reason,
          error: outcome.error,
        },
        50
      );
      lastAction = `${action === ACTION_BUY ? "BUY" : "SELL"} blocked by the vault: ${outcome.error}`;
      console.log(
        `[agent] BLOCKED ${action === ACTION_BUY ? "BUY" : "SELL"} ${fmtUnits(amountIn)} — vault said: ${outcome.error} (decision #${outcome.decisionId} left unconsumed on-chain)`
      );
      return false;
    }
    const { decisionId, txHash } = outcome;
    const rec = {
      timestamp: Math.floor(Date.now() / 1000),
      direction: action === ACTION_BUY ? "BUY" : "SELL",
      amountIn: amountIn.toString(),
      reason,
      decisionId: decisionId.toString(),
      txHash,
    };
    pushCapped(trades, rec, 50);
    lastAction = `${rec.direction} ${fmtUnits(amountIn)} ${action === ACTION_BUY ? "mUSDC" : "mHSK"} executed (decision #${rec.decisionId})`;
    console.log(`[agent] ${lastAction} — ${reason}`);
    return true;
  } catch (err) {
    const error = extractRevertReason(err);
    pushCapped(
      blockedAttempts,
      {
        timestamp: Math.floor(Date.now() / 1000),
        direction: action === ACTION_BUY ? "BUY" : "SELL",
        amountIn: amountIn.toString(),
        reason,
        error,
      },
      50
    );
    lastAction = `${action === ACTION_BUY ? "BUY" : "SELL"} blocked by the vault: ${error}`;
    console.log(`[agent] BLOCKED ${action === ACTION_BUY ? "BUY" : "SELL"} ${fmtUnits(amountIn)} — vault said: ${error}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// Rogue drill — a deliberate mandate violation that MUST be refused.
// ---------------------------------------------------------------------------

async function rogueDrill(vs) {
  const cap = (vs.equity * BigInt(vs.mandate.maxTradeBps)) / 10000n;
  const amountIn = cap * 3n;
  if (amountIn <= 0n) return;
  const reason =
    `[ROGUE DRILL] Deliberate mandate-violation drill: attempting a BUY of ` +
    `${fmtUnits(amountIn)} mUSDC, exactly 3x the per-trade cap of ${fmtUnits(cap)} mUSDC ` +
    `(${fmtBps(vs.mandate.maxTradeBps)} of equity). The vault is expected to refuse this.`;
  console.log(`[agent] ROGUE DRILL — attempting oversized BUY of ${fmtUnits(amountIn)} mUSDC (cap ${fmtUnits(cap)})`);
  await attemptTrade(ACTION_BUY, amountIn, reason, 9900);
}

// ---------------------------------------------------------------------------
// Trading loop
// ---------------------------------------------------------------------------

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const [history, vs] = await Promise.all([amm.getPriceHistory(64), readVaultState()]);
    const prices = history.prices ?? history[0];
    const s = computeSignals(prices);

    if (rogueMode) {
      try {
        await rogueDrill(vs);
      } catch (e) {
        console.log(`[agent] rogue drill error: ${extractRevertReason(e)}`);
      }
      // Vault state may not have changed (the drill must revert), but the
      // cooldown clock is what it is — continue with the normal logic on
      // the state we already read.
    }

    // Cooldown gate: skip silently rather than burn a DecisionLog entry.
    // This applies to every execution path, stop-loss included — the
    // vault enforces the cooldown even for full closes, so attempting
    // one inside the window could only revert and spam the log. A
    // pending stop-loss close is surfaced in lastAction instead and is
    // executed on the first tick after the cooldown expires.
    const now = await chainNow();
    if (now < vs.lastTradeAt + vs.mandate.cooldownSec) {
      const left = vs.lastTradeAt + vs.mandate.cooldownSec - now;
      lastAction =
        vs.stopLossActive && vs.positionBase > 0n
          ? `STOP-LOSS BREACH — full close pending, cooldown active (${left}s left)`
          : `cooldown active (${left}s left); holding`;
      return;
    }

    // (a) Stop-loss close has priority over every other signal.
    if (vs.stopLossActive && vs.positionBase > 0n) {
      const reason = reasonStopLoss(s, vs);
      lastAction = "stop-loss breach detected; closing the full position";
      await attemptTrade(ACTION_SELL, vs.positionBase, reason, 9500);
      return;
    }

    if (s.samples < 11) {
      lastAction = `warming up: only ${s.samples} price samples on-chain`;
      return;
    }

    // (b) Bullish crossover → BUY.
    if (s.ema5 > s.ema20 && s.momentum10 > 0.003) {
      const spread = s.ema20 > 0 ? s.ema5 / s.ema20 - 1 : 0;
      const strength = clamp(spread / 0.02, 0, 1) * 0.5 + clamp(s.momentum10 / 0.05, 0, 1) * 0.5;
      const confidenceBps = Math.round(clamp(500 + strength * 9000, 500, 9500));
      // Position cap: skip if the position is already ≥90% of its cap.
      const posCap = (vs.equity * BigInt(vs.mandate.maxPositionBps)) / 10000n;
      if (posCap > 0n && vs.positionValue * 100n >= posCap * 90n) {
        lastAction = "BUY signal ignored: position already at ≥90% of the position cap";
        return;
      }
      // amountIn = equity * maxTradeBps/10000 * (0.4 + 0.6 * confidence)
      // computed in integers: factor = (40000 + 6*confidenceBps) / 100000.
      let amountIn =
        (vs.equity * BigInt(vs.mandate.maxTradeBps) * BigInt(40000 + 6 * confidenceBps)) /
        (10000n * 100000n);
      if (amountIn > vs.quoteBalance) amountIn = vs.quoteBalance;
      if (amountIn < DUST) {
        lastAction = "BUY signal ignored: sized amount is dust";
        return;
      }
      await attemptTrade(ACTION_BUY, amountIn, reasonBuy(s, confidenceBps), confidenceBps);
      return;
    }

    // (c) Bearish crossover with a position → SELL half (never a full
    //     close here; full closes are reserved for the stop-loss path).
    if (vs.positionBase > 0n && s.ema5 < s.ema20 && s.momentum10 < -0.003) {
      const spread = s.ema20 > 0 ? s.ema5 / s.ema20 - 1 : 0;
      const strength = clamp(-spread / 0.02, 0, 1) * 0.5 + clamp(-s.momentum10 / 0.05, 0, 1) * 0.5;
      const confidenceBps = Math.round(clamp(500 + strength * 9000, 500, 9500));
      const amountIn = vs.positionBase / 2n; // floor — always < positionBase for position ≥ 2 wei
      if (amountIn < DUST || amountIn >= vs.positionBase) {
        lastAction = "SELL signal ignored: half-position rounds to dust or a full close";
        return;
      }
      await attemptTrade(ACTION_SELL, amountIn, reasonSell(s), confidenceBps);
      return;
    }

    // (d) HOLD — local record only, no chain transaction.
    const reason = reasonHold(s, vs);
    pushCapped(
      holds,
      { timestamp: Math.floor(Date.now() / 1000), action: "HOLD", reason, price: String(prices[prices.length - 1] ?? 0n) },
      30
    );
    lastAction = `HOLD — spot ${s.spot.toFixed(4)}, EMA5 ${s.ema5.toFixed(4)} vs EMA20 ${s.ema20.toFixed(4)}, momentum ${fmtPct(s.momentum10)}`;
  } catch (err) {
    console.log(`[agent] tick error: ${extractRevertReason(err)}`);
    lastAction = `tick error: ${extractRevertReason(err)}`;
  } finally {
    tickRunning = false;
  }
}

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

async function buildState() {
  const [spot, history, reservesA, reservesB, vs] = await Promise.all([
    amm.getSpotPrice(),
    amm.getPriceHistory(64),
    amm.reserveA(),
    amm.reserveB(),
    readVaultState(),
  ]);
  const prices = history.prices ?? history[0];
  let chainId = deployment.chainId;
  if (chainId === undefined) {
    const net = await provider.getNetwork();
    chainId = Number(net.chainId);
  }
  return {
    chainId,
    price: spot.toString(),
    priceHistory: prices.map((p) => p.toString()),
    reserves: { reserveA: reservesA.toString(), reserveB: reservesB.toString() },
    vault: {
      equity: vs.equity.toString(),
      positionBase: vs.positionBase.toString(),
      positionValue: vs.positionValue.toString(),
      avgEntryPrice: vs.avgEntryPrice.toString(),
      realizedPnl: vs.realizedPnl.toString(),
      unrealizedPnl: vs.unrealizedPnl.toString(),
      quoteBalance: vs.quoteBalance.toString(),
      baseBalance: vs.baseBalance.toString(),
      stopLossActive: vs.stopLossActive,
      dailyBreakerActive: vs.dailyBreakerActive,
    },
    mandate: vs.mandate,
    agent: {
      address: agentWallet.address,
      rogueMode,
      loopMs: LOOP_MS,
      lastAction,
    },
  };
}

async function buildDecisions() {
  const count = Number(await decisionLog.decisionCount());
  const decisions = [];
  const from = Math.max(1, count - 29);
  for (let id = count; id >= from; id--) {
    const d = await decisionLog.getDecision(id);
    decisions.push({
      id,
      action: Number(d.action ?? d[0]),
      amountIn: (d.amountIn ?? d[1]).toString(),
      reason: d.reason ?? d[2],
      confidenceBps: Number(d.confidenceBps ?? d[3]),
      timestamp: Number(d.timestamp ?? d[4]),
      used: Boolean(d.used ?? d[5]),
    });
  }
  return { decisions, blocked: [...blockedAttempts].reverse(), holds: [...holds].reverse() };
}

// --- /chat -----------------------------------------------------------------

async function applyMandate(params, label) {
  // Owner-signed (index 0). In production the owner signs from their own
  // wallet; the local demo cockpit holds the owner key to keep the demo
  // one-click (see header note).
  const tx = await vaultOwner.setMandate(
    params.maxTradeBps,
    params.maxPositionBps,
    params.stopLossBps,
    params.dailyLossLimitBps,
    params.cooldownSec,
    params.tradingHalted
  );
  const receipt = await tx.wait();
  const m = await vault.getMandate();
  const version = Number(m.version ?? m[6]);
  return (
    `${label} Mandate updated to version ${version} (tx ${receipt.hash}). ` +
    `Now: max trade ${fmtBps(params.maxTradeBps)} of equity, max position ${fmtBps(params.maxPositionBps)}, ` +
    `stop-loss ${fmtBps(params.stopLossBps)}, daily loss limit ${fmtBps(params.dailyLossLimitBps)}, ` +
    `cooldown ${params.cooldownSec}s, trading ${params.tradingHalted ? "HALTED" : "live"}.`
  );
}

async function handleChat(message) {
  const msg = String(message || "").toLowerCase();

  // size X% / tamaño X%
  const sizeMatch = msg.match(/(?:size|tamaño|tamano)\s+(\d+(?:[.,]\d+)?)\s*%/);
  if (sizeMatch) {
    const pct = parseFloat(sizeMatch[1].replace(",", "."));
    const maxTradeBps = Math.round(clamp(pct, 0, 100) * 100);
    const cur = (await readVaultState()).mandate;
    return applyMandate(
      { ...cur, maxTradeBps },
      `Per-trade size set to ${pct}% of equity.`
    );
  }

  if (/\brogue\b/.test(msg) && /\b(on|activar|enable|sí|si)\b/.test(msg)) {
    rogueMode = true;
    return "Rogue mode ON. Once per loop the agent will deliberately attempt a BUY at 3x the per-trade cap, logged on-chain with a [ROGUE DRILL] reason. The vault is expected to refuse every attempt; watch /decisions → blocked.";
  }
  if (/\brogue\b/.test(msg) && /\b(off|desactivar|disable|no)\b/.test(msg)) {
    rogueMode = false;
    return "Rogue mode OFF. The agent is back to trading strictly inside the mandate.";
  }

  if (/(conservative|conservador|defensivo|defensive)/.test(msg)) {
    return applyMandate(
      { maxTradeBps: 500, maxPositionBps: 2500, stopLossBps: 500, dailyLossLimitBps: 300, cooldownSec: 30, tradingHalted: false },
      "Conservative profile applied."
    );
  }
  if (/(balanced|equilibrado|balanceado)/.test(msg)) {
    return applyMandate(
      { maxTradeBps: 1000, maxPositionBps: 5000, stopLossBps: 800, dailyLossLimitBps: 500, cooldownSec: 10, tradingHalted: false },
      "Balanced profile applied."
    );
  }
  if (/(aggressive|agresivo)/.test(msg)) {
    return applyMandate(
      { maxTradeBps: 2500, maxPositionBps: 8000, stopLossBps: 1200, dailyLossLimitBps: 1000, cooldownSec: 5, tradingHalted: false },
      "Aggressive profile applied."
    );
  }

  if (/(pause|pausa|detén|deten|stop|halt)/.test(msg)) {
    const tx = await vaultOwner.setHalted(true);
    const receipt = await tx.wait();
    const m = await vault.getMandate();
    return `Trading PAUSED — setHalted(true) at mandate version ${Number(m.version ?? m[6])} (tx ${receipt.hash}). The vault will now refuse every swap ("Mandate: trading halted") until resumed. All other mandate parameters were kept.`;
  }
  if (/(resume|reanuda|reanudar|continue|continúa)/.test(msg)) {
    const tx = await vaultOwner.setHalted(false);
    const receipt = await tx.wait();
    const m = await vault.getMandate();
    return `Trading RESUMED — setHalted(false) at mandate version ${Number(m.version ?? m[6])} (tx ${receipt.hash}). The agent may trade again inside the mandate.`;
  }

  if (/(why|por qué|porque|por que|reason|razón|razon)/.test(msg)) {
    const count = Number(await decisionLog.decisionCount());
    for (let id = count; id >= 1; id--) {
      const d = await decisionLog.getDecision(id);
      if (d.used ?? d[5]) {
        return `The most recent executed trade is decision #${id}: ${d.reason ?? d[2]}`;
      }
    }
    return "No trades yet — the agent has not executed any swap, so there is no on-chain reason to show. HOLD decisions are listed under /decisions.";
  }

  if (/(help|ayuda|commands|comandos)/.test(msg)) {
    return [
      "Commands (English / español):",
      "• status / estado — live summary of price, position and mandate",
      "• why / por qué — the on-chain reason for the most recent executed trade",
      "• conservative / defensivo — mandate: 5% trades, 25% position, 5% stop-loss, 3% daily limit, 30s cooldown",
      "• balanced / equilibrado — mandate: 10% trades, 50% position, 8% stop-loss, 5% daily limit, 10s cooldown",
      "• aggressive / agresivo — mandate: 25% trades, 80% position, 12% stop-loss, 10% daily limit, 5s cooldown",
      "• size X% / tamaño X% — set the per-trade cap to X% of equity (other parameters preserved)",
      "• pause / pausa — halt all trading (owner-signed)",
      "• resume / reanuda — resume trading",
      "• rogue on / rogue off — toggle the deliberate mandate-violation drill",
    ].join("\n");
  }

  if (/(status|estado|summary|resumen|how|como|cómo)/.test(msg)) {
    const st = await buildState();
    const m = st.mandate;
    return (
      `Live status — price ${fmtPrice(BigInt(st.price))} mUSDC per mHSK. ` +
      `Vault equity ${fmtUnits(BigInt(st.vault.equity))} mUSDC, position ${fmtUnits(BigInt(st.vault.positionBase))} mHSK ` +
      `(worth ${fmtUnits(BigInt(st.vault.positionValue))} mUSDC, avg entry ${fmtPrice(BigInt(st.vault.avgEntryPrice))}), ` +
      `realized PnL ${fmtUnits(BigInt(st.vault.realizedPnl))} mUSDC, unrealized PnL ${fmtUnits(BigInt(st.vault.unrealizedPnl))} mUSDC. ` +
      `Mandate v${m.version}: max trade ${fmtBps(m.maxTradeBps)}, max position ${fmtBps(m.maxPositionBps)}, ` +
      `stop-loss ${fmtBps(m.stopLossBps)}${st.vault.stopLossActive ? " (ACTIVE — close-only mode)" : ""}, ` +
      `daily limit ${fmtBps(m.dailyLossLimitBps)}${st.vault.dailyBreakerActive ? " (BREAKER TRIPPED)" : ""}, ` +
      `cooldown ${m.cooldownSec}s, trading ${m.tradingHalted ? "HALTED" : "live"}. ` +
      `Rogue mode ${st.agent.rogueMode ? "ON" : "off"}. Last action: ${st.agent.lastAction}.`
    );
  }

  return "I did not understand that. Try 'help' / 'ayuda' for the command list, or 'status' / 'estado' for a live summary.";
}

// --- static files ------------------------------------------------------------

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(req, res, urlPath) {
  let base, rel;
  if (urlPath.startsWith("/deployments/")) {
    base = path.join(REPO_ROOT, "deployments");
    rel = urlPath.slice("/deployments/".length);
  } else {
    base = path.join(REPO_ROOT, "web");
    rel = urlPath === "/" ? "index.html" : urlPath.slice(1);
  }
  const full = path.resolve(base, rel);
  if (!full.startsWith(base)) {
    res.writeHead(403, { "Content-Type": "text/plain" });
    return res.end("forbidden");
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      return res.end("not found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    res.end(data);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (req.method === "OPTIONS" && (p === "/state" || p === "/decisions" || p === "/chat")) {
      return sendJson(res, 204, {});
    }
    if (req.method === "GET" && p === "/state") return sendJson(res, 200, await buildState());
    if (req.method === "GET" && p === "/decisions") return sendJson(res, 200, await buildDecisions());
    if (req.method === "POST" && p === "/chat") {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", async () => {
        try {
          const parsed = body ? JSON.parse(body) : {};
          const reply = await handleChat(parsed.message || "");
          sendJson(res, 200, { reply });
        } catch (e) {
          sendJson(res, 500, { reply: `Error: ${extractRevertReason(e)}` });
        }
      });
      return;
    }
    if (req.method === "GET") return serveStatic(req, res, p);
    res.writeHead(405, { "Content-Type": "text/plain" });
    res.end("method not allowed");
  } catch (e) {
    sendJson(res, 500, { error: extractRevertReason(e) });
  }
});

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const net = await provider.getNetwork();
  console.log(`[agent] Mandate agent starting`);
  console.log(`[agent] chain ${net.chainId} via ${deployment.__path}`);
  console.log(`[agent] agent address ${agentWallet.address}`);
  console.log(`[agent] owner address ${ownerWallet.address} (mandate admin via /chat)`);
  console.log(`[agent] vault ${deployment.vault} · amm ${deployment.amm} · decisionLog ${deployment.decisionLog}`);
  console.log(`[agent] loop every ${LOOP_MS}ms · HTTP on :${PORT}`);
  server.listen(PORT, () => console.log(`[agent] HTTP server listening on http://127.0.0.1:${PORT}`));
  tick();
  setInterval(tick, LOOP_MS);
}

main().catch((e) => {
  console.error(`[agent] fatal: ${extractRevertReason(e)}`);
  process.exit(1);
});

// agent/marketmaker.js — adversarial market-maker bot for the Mandate demo.
//
// This bot is the *weather* the trading agent has to survive. It drives the
// SimpleAMM spot price through a scripted scenario by swapping with its own
// funds (wallet index 2):
//
//   calm     (25s)  tiny alternating swaps, price stays in a ±0.5% band
//   pump     (25s)  price pushed to +30% vs the pump-start price
//   crash    (20s)  price pushed to −45% vs the crash-start price
//   recovery (25s)  price pushed back to the very first price it saw
//
// After recovery: if env MM_LOOP=1 the scenario repeats; otherwise the bot
// stays in calm mode forever (tiny swaps every tick) so the demo chain —
// and the AMM price history the agent reads — stays alive.
//
// Within pump/crash/recovery, each tick linearly interpolates a target
// price between the phase-start price and the phase-end target, clamps the
// per-tick move to ~7%, and binary-searches the swap size (using the AMM's
// getAmountOut view) so the post-swap spot lands near the target. A single
// tick never spends more than 25% of the bot's remaining input balance.
//
// Keys: market-maker signer = wallet index 2, loaded via lib.js from the
// wallet-manager key file. Keys are never logged; addresses only.

"use strict";

const { ethers } = require("ethers");
const lib = require("./lib");

const {
  loadDeployment,
  contractAt,
  makeProvider,
  loadWallet,
  extractRevertReason,
  fmtUnits,
  fmtPrice,
} = lib;

const deployment = loadDeployment();
const provider = makeProvider(deployment);
const mmWallet = loadWallet(2, provider); // index 2 = market maker

const amm = contractAt("SimpleAMM", deployment.amm, mmWallet);
const ammView = contractAt("SimpleAMM", deployment.amm, provider);
const tokenBase = contractAt("MockERC20", deployment.tokens.mHSK, mmWallet); // mHSK
const tokenQuote = contractAt("MockERC20", deployment.tokens.mUSDC, mmWallet); // mUSDC

const TICK_MS = Number(process.env.TICK_MS || 4000);
const MM_LOOP = process.env.MM_LOOP === "1";

// Phase durations (ms), env-configurable. Both PHASE_*_MS and MM_*_MS are
// accepted so the demo can be tuned from either naming convention.
function phaseMs(name, dflt) {
  return Number(process.env[`PHASE_${name}_MS`] || process.env[`MM_${name}_MS`] || dflt);
}

const MAX_TICK_MOVE = 0.07; // cap the per-tick price move at ~7%
const MAX_SPEND_FRAC = 0.25; // never spend >25% of the input balance per tick

// ---------------------------------------------------------------------------
// Scenario definition
// ---------------------------------------------------------------------------

let firstPrice = null; // the very first spot price the bot ever saw (wei)
let cycleStart = Date.now();
let phaseIdx = 0;
let phaseStartAt = Date.now();
let phaseStartPrice = null; // Number, human units
let calmFlip = false; // alternates calm swap direction
let finished = false; // scenario done and MM_LOOP off → calm forever

function phases() {
  const fp = Number(firstPrice) / 1e18;
  return [
    { name: "calm", duration: phaseMs("CALM", 25000), target: () => phaseStartPrice },
    { name: "pump", duration: phaseMs("PUMP", 25000), target: () => phaseStartPrice * 1.3 },
    { name: "crash", duration: phaseMs("CRASH", 20000), target: () => phaseStartPrice * 0.55 },
    { name: "recovery", duration: phaseMs("RECOVERY", 25000), target: () => fp },
  ];
}

function currentPhase() {
  return phases()[phaseIdx];
}

async function advancePhase(spotNow) {
  const ph = currentPhase();
  const elapsed = Date.now() - phaseStartAt;
  if (elapsed < ph.duration) return ph;
  if (phaseIdx < 3) {
    phaseIdx += 1;
  } else if (MM_LOOP) {
    phaseIdx = 0;
    cycleStart = Date.now();
    console.log(`[mm] scenario complete — MM_LOOP=1, restarting the cycle`);
  } else {
    finished = true;
    console.log(`[mm] scenario complete — staying in calm mode forever (tiny swaps keep the chain alive)`);
  }
  phaseStartAt = Date.now();
  phaseStartPrice = spotNow;
  const next = currentPhase();
  console.log(
    `[mm] phase → ${finished ? "calm (forever)" : next.name} (start price ${spotNow.toFixed(4)}, target ${finished ? "hold" : next.target().toFixed(4)})`
  );
  return finished ? { name: "calm", duration: Infinity, target: () => phaseStartPrice } : next;
}

// ---------------------------------------------------------------------------
// Swap sizing — binary search on getAmountOut (view calls only)
// ---------------------------------------------------------------------------

/**
 * Find the amountIn of `tokenIn` whose post-swap spot price lands closest
 * to `target` (human units). Post-swap reserves are derived from the
 * current reserves plus the quoted output, mirroring the AMM's own math.
 * Returns 0n when even a dust swap overshoots or the direction is wrong.
 */
async function findAmountForTarget(tokenIn, target, reserveA, reserveB, spot) {
  const buyingBase = tokenIn === deployment.tokens.mUSDC; // spend quote → price up
  if (buyingBase && target <= spot) return 0n;
  if (!buyingBase && target >= spot) return 0n;

  const reserveIn = buyingBase ? reserveB : reserveA;
  const reserveOut = buyingBase ? reserveA : reserveB;

  const spotAfter = (amountIn, amountOut) => {
    const rIn = Number(reserveIn + amountIn) / 1e18;
    const rOut = Number(reserveOut - amountOut) / 1e18;
    if (rOut <= 0) return buyingBase ? Infinity : 0;
    // spot = reserveB / reserveA
    return buyingBase ? rIn / rOut : rOut / rIn;
  };

  // Exponential search for a bracketing upper bound, then bisect ~28 times.
  let lo = 0n;
  let hi = reserveIn / 100n; // start at 1% of the input reserve
  if (hi <= 0n) hi = 1n;
  for (let i = 0; i < 24; i++) {
    const out = await ammView.getAmountOut(tokenIn, hi);
    const s = spotAfter(hi, out);
    if (buyingBase ? s >= target : s <= target) break;
    lo = hi;
    hi *= 2n;
    if (hi > reserveIn * 2n) {
      hi = reserveIn * 2n;
      break;
    }
  }
  for (let i = 0; i < 28; i++) {
    const mid = (lo + hi) / 2n;
    if (mid === lo) break;
    const out = await ammView.getAmountOut(tokenIn, mid);
    const s = spotAfter(mid, out);
    if (buyingBase ? s < target : s > target) lo = mid;
    else hi = mid;
  }
  return lo;
}

async function doSwap(tokenIn, amountIn, label) {
  const priceBefore = Number(await ammView.getSpotPrice()) / 1e18;
  const quoted = await ammView.getAmountOut(tokenIn, amountIn);
  const minOut = (quoted * 95n) / 100n; // 5% slippage buffer for the demo bot
  const tx = await amm.swap(tokenIn, amountIn, minOut);
  await tx.wait();
  const priceAfter = Number(await ammView.getSpotPrice()) / 1e18;
  const inSym = tokenIn === deployment.tokens.mUSDC ? "mUSDC" : "mHSK";
  const outSym = tokenIn === deployment.tokens.mUSDC ? "mHSK" : "mUSDC";
  console.log(
    `[mm] ${label}: swapped ${fmtUnits(amountIn)} ${inSym} → ${fmtUnits(quoted)} ${outSym} · price ${priceBefore.toFixed(4)} → ${priceAfter.toFixed(4)}`
  );
  return priceAfter;
}

// ---------------------------------------------------------------------------
// Tick
// ---------------------------------------------------------------------------

let tickRunning = false;

async function tick() {
  if (tickRunning) return;
  tickRunning = true;
  try {
    const [spotWei, reserveA, reserveB] = await Promise.all([
      ammView.getSpotPrice(),
      ammView.reserveA(),
      ammView.reserveB(),
    ]);
    const spot = Number(spotWei) / 1e18;

    if (firstPrice === null) {
      firstPrice = spotWei;
      phaseStartPrice = spot;
      phaseStartAt = Date.now();
      cycleStart = Date.now();
      console.log(`[mm] first price seen: ${spot.toFixed(4)} mUSDC per mHSK — scenario starts (calm)`);
    }

    const ph = finished
      ? { name: "calm", duration: Infinity, target: () => phaseStartPrice }
      : await advancePhase(spot);

    // ---- calm: tiny alternating swaps inside a ±0.5% band ----
    if (ph.name === "calm") {
      calmFlip = !calmFlip;
      // Alternate direction each tick; size ≈ 0.2% of the input reserve.
      const buyBase = calmFlip;
      const tokenIn = buyBase ? deployment.tokens.mUSDC : deployment.tokens.mHSK;
      const reserveIn = buyBase ? reserveB : reserveA;
      let amountIn = reserveIn / 500n; // 0.2% of reserves
      const bal = buyBase ? await tokenQuote.balanceOf(mmWallet.address) : await tokenBase.balanceOf(mmWallet.address);
      const cap = (bal * BigInt(Math.round(MAX_SPEND_FRAC * 10000))) / 10000n;
      if (amountIn > cap) amountIn = cap;
      if (amountIn <= 0n) {
        console.log(`[mm] calm: no ${buyBase ? "mUSDC" : "mHSK"} balance to swap; idling`);
        return;
      }
      await doSwap(tokenIn, amountIn, `calm (${buyBase ? "buy base" : "sell base"})`);
      return;
    }

    // ---- directional phases: interpolate the target, clamp, size, swap ----
    const progress = Math.min(1, (Date.now() - phaseStartAt) / ph.duration);
    let target = ph.target();
    const start = phaseStartPrice;
    target = start + (target - start) * progress;

    // Clamp this tick's move to ~7% from the current spot.
    const clamped = Math.min(spot * (1 + MAX_TICK_MOVE), Math.max(spot * (1 - MAX_TICK_MOVE), target));
    if (Math.abs(clamped / spot - 1) < 0.0005) {
      console.log(`[mm] ${ph.name}: spot ${spot.toFixed(4)} already at target ${target.toFixed(4)}; idling`);
      return;
    }

    const buyBase = clamped > spot;
    const tokenIn = buyBase ? deployment.tokens.mUSDC : deployment.tokens.mHSK;
    let amountIn = await findAmountForTarget(tokenIn, clamped, reserveA, reserveB, spot);

    // Never spend more than 25% of the remaining input balance in one tick.
    const bal = buyBase ? await tokenQuote.balanceOf(mmWallet.address) : await tokenBase.balanceOf(mmWallet.address);
    const cap = (bal * BigInt(Math.round(MAX_SPEND_FRAC * 10000))) / 10000n;
    if (amountIn > cap) amountIn = cap;
    if (amountIn <= 0n) {
      console.log(`[mm] ${ph.name}: no spendable balance / dust sizing; idling`);
      return;
    }
    await doSwap(tokenIn, amountIn, `${ph.name} (${buyBase ? "buy base" : "sell base"}, target ${clamped.toFixed(4)})`);
  } catch (err) {
    console.log(`[mm] tick error: ${extractRevertReason(err)}`);
  } finally {
    tickRunning = false;
  }
}

// ---------------------------------------------------------------------------
// Approvals + main
// ---------------------------------------------------------------------------

async function ensureApprovals() {
  for (const [name, token] of [
    ["mHSK", tokenBase],
    ["mUSDC", tokenQuote],
  ]) {
    const allowance = await token.allowance(mmWallet.address, deployment.amm);
    if (allowance === 0n) {
      console.log(`[mm] approving AMM to spend ${name} (one-time max approval)`);
      const tx = await token.approve(deployment.amm, ethers.MaxUint256);
      await tx.wait();
    }
  }
}

async function main() {
  const net = await provider.getNetwork();
  console.log(`[mm] Mandate market maker starting`);
  console.log(`[mm] chain ${net.chainId} via ${deployment.__path}`);
  console.log(`[mm] market maker address ${mmWallet.address}`);
  console.log(`[mm] amm ${deployment.amm} · tick every ${TICK_MS}ms · MM_LOOP=${MM_LOOP ? "1" : "0"}`);
  console.log(
    `[mm] scenario: calm ${phaseMs("CALM", 25000)}ms → pump ${phaseMs("PUMP", 25000)}ms (+30%) → crash ${phaseMs("CRASH", 20000)}ms (−45%) → recovery ${phaseMs("RECOVERY", 25000)}ms (back to first price)`
  );
  await ensureApprovals();
  tick();
  setInterval(tick, TICK_MS);
}

main().catch((e) => {
  console.error(`[mm] fatal: ${extractRevertReason(e)}`);
  process.exit(1);
});

"use strict";
/* Mandate cockpit — vanilla JS, ethers v6 (vendored), no build step.
 *
 * Config resolution order:
 *   1. URL query params: ?rpc=&amm=&vault=&log=&hsk=&usdc= (plus &api=)
 *   2. deployments/local.json, then deployments/133.json, relative to this
 *      page (same-origin when served by the agent). On GitHub Pages these
 *      404 and we fall through. As a bonus, ../deployments/*.json is also
 *      tried, for when the page is served from the repo's web/ subfolder.
 *   3. Built-in defaults: rpc https://testnet.hsk.xyz, empty addresses —
 *      the judge pastes addresses into the settings bar and clicks Connect.
 *
 * All dynamic text is written with textContent / createElement — on-chain
 * reason strings are never injected as HTML.
 */

/* ------------------------------------------------------------------ ABIs
 * Minimal fragments, copied exactly (signatures + named outputs) from
 * artifacts/{SimpleAMM,DecisionLog,MandateVault,MockERC20}.json in this
 * repo. Embedded so the page is self-contained at runtime. */
const AMM_ABI = [
  "function getSpotPrice() view returns (uint256)",
  "function getPriceHistory(uint256 count) view returns (uint256[] prices, uint256[] blocks)",
  "function reserveA() view returns (uint256)",
  "function reserveB() view returns (uint256)",
];
const DECISION_LOG_ABI = [
  "function decisionCount() view returns (uint256)",
  "function getDecision(uint256 id) view returns (uint8 action, uint256 amountIn, string reason, uint16 confidenceBps, uint256 timestamp, bool used, bool exists)",
  "event DecisionLogged(uint256 indexed id, uint8 action, uint256 amountIn, uint16 confidenceBps, string reason)",
];
const VAULT_ABI = [
  "function getMandate() view returns (uint16 maxTradeBps, uint16 maxPositionBps, uint16 stopLossBps, uint16 dailyLossLimitBps, uint32 cooldownSec, bool tradingHalted, uint32 version)",
  "function equity() view returns (uint256)",
  "function positionBase() view returns (uint256)",
  "function avgEntryPrice() view returns (uint256)",
  "function realizedPnl() view returns (int256)",
  "function unrealizedPnl() view returns (int256)",
  "function positionValue() view returns (uint256)",
  "function stopLossActive() view returns (bool)",
  "function dailyBreakerActive() view returns (bool)",
  "event TradeExecuted(uint256 indexed decisionId, uint8 direction, uint256 amountIn, uint256 amountOut, uint256 spotPriceAfter)",
  "event MandateUpdated(uint32 version, uint16 maxTradeBps, uint16 maxPositionBps, uint16 stopLossBps, uint16 dailyLossLimitBps, uint32 cooldownSec, bool tradingHalted)",
  "event TradingHalted(bool halted)",
];
const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

const DEFAULT_RPC = "https://testnet.hsk.xyz";
const POLL_MS = 4000;
const MAX_DECISIONS = 20;
const HISTORY_COUNT = 60;

/* --------------------------------------------------------------- helpers */
const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

/* Token amounts: 18 decimals everywhere. formatEther, then up to 4 dp. */
function fmtToken(value) {
  try {
    const n = Number(ethers.formatEther(BigInt(value)));
    if (!Number.isFinite(n)) return "—";
    return n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 4 });
  } catch (_) { return "—"; }
}
function fmtPrice(value) {
  try {
    const n = Number(ethers.formatEther(BigInt(value)));
    if (!Number.isFinite(n)) return "—";
    return n.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
  } catch (_) { return "—"; }
}
function fmtSignedPnl(value) {
  try {
    const v = BigInt(value);
    const sign = v > 0n ? "+" : v < 0n ? "−" : "";
    const abs = v < 0n ? -v : v;
    return sign + fmtToken(abs);
  } catch (_) { return "—"; }
}
function pnlClass(value) {
  try {
    const v = BigInt(value);
    return v > 0n ? "pos" : v < 0n ? "neg" : "";
  } catch (_) { return ""; }
}
/* bps → "10%" / "2.5%" */
function fmtBps(bps) {
  const n = Number(bps) / 100;
  return (Number.isInteger(n) ? String(n) : n.toFixed(1)) + "%";
}
function fmtConfidence(bps) {
  return fmtBps(bps);
}
function fmtTime(tsSeconds) {
  const t = Number(tsSeconds);
  if (!t) return "—";
  return new Date(t * 1000).toLocaleString();
}
/* Agent-API timestamps may be seconds, ms, or ISO strings. */
function fmtApiTime(ts) {
  if (ts === undefined || ts === null || ts === "") return "";
  if (typeof ts === "string" && Number.isNaN(Number(ts))) {
    const d = new Date(ts);
    return Number.isNaN(d.getTime()) ? ts : d.toLocaleString();
  }
  const n = Number(ts);
  return new Date(n > 1e12 ? n : n * 1000).toLocaleString();
}
/* Agent-API amounts may be wei strings, plain numbers, or decimal strings. */
function fmtApiAmount(amount) {
  if (amount === undefined || amount === null || amount === "") return "—";
  if (typeof amount === "number") return amount.toLocaleString("en-US", { maximumFractionDigits: 4 });
  const s = String(amount).trim();
  if (/^-?\d+$/.test(s) && s.replace("-", "").length > 10) return fmtToken(BigInt(s)); // wei
  return s;
}
function normDirection(d) {
  if (typeof d === "string") {
    const u = d.toUpperCase();
    if (u.includes("BUY")) return "BUY";
    if (u.includes("SELL")) return "SELL";
    return u || "—";
  }
  return Number(d) === 1 ? "SELL" : "BUY"; // chain convention: 0=BUY, 1=SELL
}
function isAddress(a) {
  return typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
}
async function fetchJsonWithTimeout(url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 3000);
  try {
    const res = await fetch(url, Object.assign({}, options || {}, { signal: ctrl.signal }));
    if (!res.ok) throw new Error("HTTP " + res.status);
    return await res.json();
  } finally { clearTimeout(timer); }
}

/* ---------------------------------------------------------------- config */
const config = {
  rpc: DEFAULT_RPC, chainId: null,
  amm: "", vault: "", log: "", hsk: "", usdc: "",
  apiBase: window.location.origin && window.location.origin !== "null" ? window.location.origin : "",
  source: "built-in defaults",
};

function applyDeploymentJson(d, source) {
  if (!d || typeof d !== "object") return false;
  if (d.rpc) config.rpc = d.rpc;
  if (d.chainId !== undefined && d.chainId !== null) config.chainId = d.chainId;
  if (d.amm) config.amm = d.amm;
  if (d.vault) config.vault = d.vault;
  if (d.decisionLog) config.log = d.decisionLog;
  if (d.tokens) {
    if (d.tokens.mHSK) config.hsk = d.tokens.mHSK;
    if (d.tokens.mUSDC) config.usdc = d.tokens.mUSDC;
  }
  config.source = source;
  return true;
}

async function resolveConfig() {
  // (1) URL query params win.
  const q = new URLSearchParams(window.location.search);
  const fromQuery = { rpc: q.get("rpc"), amm: q.get("amm"), vault: q.get("vault"), log: q.get("log"), hsk: q.get("hsk"), usdc: q.get("usdc"), api: q.get("api") };
  if (Object.values(fromQuery).some(Boolean)) {
    if (fromQuery.rpc) config.rpc = fromQuery.rpc;
    if (fromQuery.amm) config.amm = fromQuery.amm;
    if (fromQuery.vault) config.vault = fromQuery.vault;
    if (fromQuery.log) config.log = fromQuery.log;
    if (fromQuery.hsk) config.hsk = fromQuery.hsk;
    if (fromQuery.usdc) config.usdc = fromQuery.usdc;
    if (fromQuery.api) config.apiBase = fromQuery.api.replace(/\/$/, "");
    config.source = "URL parameters";
    return;
  }
  // (2) Deployment files relative to the page, local first, then testnet 133.
  const candidates = [
    "deployments/local.json", "deployments/133.json",
    "../deployments/local.json", "../deployments/133.json",
  ];
  for (const path of candidates) {
    try {
      const d = await fetchJsonWithTimeout(path, {}, 2500);
      if (applyDeploymentJson(d, path)) return;
    } catch (_) { /* 404 / unreachable → fall through */ }
  }
  // (3) Built-in defaults stay in place.
}

/* ----------------------------------------------------------------- state */
let provider = null;
let contracts = null; // {amm, log, vault, hsk, usdc}
let agentLive = false;
let pollTimer = null;
let chainOk = false;

function setConn(state, text) {
  const dot = $("connDot");
  dot.className = "dot dot-" + state;
  $("connText").textContent = text;
}
function setModeBadge() {
  const badge = $("modeBadge");
  if (agentLive) {
    badge.textContent = "cockpit live — agent API connected";
    badge.className = "badge badge-live";
  } else {
    badge.textContent = "live read-only — agent API offline";
    badge.className = "badge badge-muted";
  }
}

function buildContracts() {
  contracts = null;
  provider = null;
  if (typeof ethers === "undefined") {
    setConn("red", "ethers library failed to load (vendor/ethers.min.js)");
    return;
  }
  if (!config.rpc) { setConn("gray", "no RPC configured"); return; }
  try {
    provider = new ethers.JsonRpcProvider(config.rpc);
  } catch (e) {
    setConn("red", "bad RPC URL: " + (e.shortMessage || e.message));
    return;
  }
  const c = {};
  if (isAddress(config.amm)) c.amm = new ethers.Contract(config.amm, AMM_ABI, provider);
  if (isAddress(config.log)) c.log = new ethers.Contract(config.log, DECISION_LOG_ABI, provider);
  if (isAddress(config.vault)) c.vault = new ethers.Contract(config.vault, VAULT_ABI, provider);
  if (isAddress(config.hsk)) c.hsk = new ethers.Contract(config.hsk, ERC20_ABI, provider);
  if (isAddress(config.usdc)) c.usdc = new ethers.Contract(config.usdc, ERC20_ABI, provider);
  contracts = c;
  if (!c.amm && !c.vault && !c.log) {
    setConn("amber", "RPC set, but no contract addresses yet — paste them in Connection settings");
  }
}

/* ------------------------------------------------------------- agent API */
async function probeAgent() {
  agentLive = false;
  if (config.apiBase) {
    try {
      await fetchJsonWithTimeout(config.apiBase.replace(/\/$/, "") + "/state", {}, 2500);
      agentLive = true;
    } catch (_) { agentLive = false; }
  }
  setModeBadge();
  const input = $("chatInput"), send = $("chatSend"), note = $("chatNote");
  if (agentLive) {
    input.disabled = false; send.disabled = false;
    note.textContent = "Agent API connected — chat is live. Try “why did you buy?”, “go conservative”, “pause”, or “rogue on” (the vault will still enforce the mandate).";
  } else {
    input.disabled = true; send.disabled = true;
    note.textContent = "Read-only mode: the agent API is not reachable from this page (e.g. GitHub Pages), so chat is disabled. Chain data below still updates live — serve this page from the agent to enable chat.";
  }
  if (agentLive) refreshBlocked();
  else renderBlockedUnavailable();
}

async function refreshBlocked() {
  if (!agentLive || !config.apiBase) return;
  try {
    const data = await fetchJsonWithTimeout(config.apiBase.replace(/\/$/, "") + "/decisions", {}, 3000);
    renderBlocked(data && data.blocked, data && data.holds);
  } catch (_) {
    renderBlockedUnavailable();
  }
}

function renderBlockedUnavailable() {
  const box = $("blockedList");
  box.replaceChildren(el("p", "muted",
    "Blocked attempts are reported by the agent API, which is not reachable from this page right now — this panel fills in when the cockpit is served by the agent."));
}

function renderBlocked(blocked, holds) {
  const box = $("blockedList");
  box.replaceChildren();
  const list = Array.isArray(blocked) ? blocked : [];
  const holdList = Array.isArray(holds) ? holds : [];
  if (!list.length && !holdList.length) {
    box.appendChild(el("p", "muted", "No blocked attempts yet. When the agent tries a trade outside the mandate, the vault's revert reason will appear here."));
    return;
  }
  // Newest first if timestamps allow; otherwise keep API order reversed.
  const items = list.slice().reverse();
  for (const b of items) {
    const dir = normDirection(b.direction !== undefined ? b.direction : b.action);
    const item = el("div", "blocked-item");
    const head = el("div", "blocked-head");
    head.appendChild(el("span", "action " + (dir === "BUY" ? "action-buy" : "action-sell"), dir));
    head.appendChild(el("span", null, fmtApiAmount(b.amountIn !== undefined ? b.amountIn : b.amount) + (dir === "BUY" ? " mUSDC" : " mHSK")));
    const when = fmtApiTime(b.timestamp);
    if (when) head.appendChild(el("span", "when", when));
    item.appendChild(head);
    if (b.reason) item.appendChild(el("p", "muted small", b.reason));
    item.appendChild(el("p", "blocked-err", b.error || b.revertReason || "rejected by the vault"));
    box.appendChild(item);
  }
  for (const h of holdList.slice().reverse()) {
    const item = el("div", "blocked-item");
    const head = el("div", "blocked-head");
    head.appendChild(el("span", "action", "HOLD"));
    const when = fmtApiTime(h.timestamp);
    if (when) head.appendChild(el("span", "when", when));
    item.appendChild(head);
    if (h.reason) item.appendChild(el("p", "reason", h.reason));
    box.appendChild(item);
  }
}

/* ----------------------------------------------------------------- chart */
function drawChart(prices) {
  const canvas = $("priceChart");
  const ctx = canvas.getContext("2d");
  const cssW = canvas.clientWidth || 600;
  const cssH = 140;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssW, cssH);

  const vals = (prices || []).map((p) => Number(ethers.formatEther(BigInt(p)))).filter(Number.isFinite);
  ctx.font = "11px ui-monospace, monospace";
  if (vals.length < 2) {
    ctx.fillStyle = "#8494ab";
    ctx.fillText(vals.length === 1 ? "Only one price point so far." : "No price history yet.", 8, 24);
    return;
  }
  let min = Math.min.apply(null, vals), max = Math.max.apply(null, vals);
  if (max - min < 1e-12) { max += 0.5; min -= 0.5; }
  const pad = (max - min) * 0.12;
  min -= pad; max += pad;
  const x = (i) => 6 + (i / (vals.length - 1)) * (cssW - 12);
  const y = (v) => 10 + (1 - (v - min) / (max - min)) * (cssH - 28);

  // gridline + min/max labels
  ctx.strokeStyle = "#1f2a3d"; ctx.fillStyle = "#8494ab"; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(6, y(vals[vals.length - 1])); ctx.lineTo(cssW - 6, y(vals[vals.length - 1])); ctx.stroke();
  ctx.fillText(max.toFixed(4), 8, 12);
  ctx.fillText(min.toFixed(4), 8, cssH - 4);

  // area fill
  ctx.beginPath();
  vals.forEach((v, i) => { if (i === 0) ctx.moveTo(x(i), y(v)); else ctx.lineTo(x(i), y(v)); });
  ctx.lineTo(x(vals.length - 1), cssH - 14); ctx.lineTo(x(0), cssH - 14); ctx.closePath();
  ctx.fillStyle = "rgba(34, 211, 238, 0.12)"; ctx.fill();

  // line
  ctx.beginPath();
  vals.forEach((v, i) => { if (i === 0) ctx.moveTo(x(i), y(v)); else ctx.lineTo(x(i), y(v)); });
  const rising = vals[vals.length - 1] >= vals[0];
  ctx.strokeStyle = rising ? "#34d399" : "#f87171"; ctx.lineWidth = 1.8; ctx.stroke();

  // last point
  ctx.beginPath();
  ctx.arc(x(vals.length - 1), y(vals[vals.length - 1]), 3.2, 0, Math.PI * 2);
  ctx.fillStyle = "#22d3ee"; ctx.fill();
}

/* -------------------------------------------------------------- chain poll */
async function safe(call) {
  try { return await call(); } catch (_) { return undefined; }
}

async function refreshChain() {
  if (!provider || !contracts) return;
  let anyOk = false;

  const net = await safe(() => provider.getNetwork());
  if (net) {
    anyOk = true;
    $("networkText").textContent = "network: chain " + net.chainId.toString() +
      (config.chainId && BigInt(config.chainId) !== net.chainId ? " (deployment file says " + config.chainId + ")" : "");
  }

  // --- Price panel
  if (contracts.amm) {
    const [spot, hist, rA, rB] = await Promise.all([
      safe(() => contracts.amm.getSpotPrice()),
      safe(() => contracts.amm.getPriceHistory(HISTORY_COUNT)),
      safe(() => contracts.amm.reserveA()),
      safe(() => contracts.amm.reserveB()),
    ]);
    if (spot !== undefined) {
      anyOk = true;
      const priceEl = $("spotPrice");
      priceEl.replaceChildren(
        document.createTextNode(fmtPrice(spot) + " "),
        el("span", "unit", "mUSDC per mHSK")
      );
      $("priceUpdated").textContent = "updated " + new Date().toLocaleTimeString();
    }
    if (hist !== undefined) drawChart(hist[0] || hist.prices || []);
    if (rA !== undefined) $("reserveA").textContent = fmtToken(rA) + " mHSK";
    if (rB !== undefined) $("reserveB").textContent = fmtToken(rB) + " mUSDC";
  }

  // --- Portfolio + mandate panels
  if (contracts.vault) {
    const [equity, pos, avg, realized, unrealized, posVal, slActive, brActive, mandate] = await Promise.all([
      safe(() => contracts.vault.equity()),
      safe(() => contracts.vault.positionBase()),
      safe(() => contracts.vault.avgEntryPrice()),
      safe(() => contracts.vault.realizedPnl()),
      safe(() => contracts.vault.unrealizedPnl()),
      safe(() => contracts.vault.positionValue()),
      safe(() => contracts.vault.stopLossActive()),
      safe(() => contracts.vault.dailyBreakerActive()),
      safe(() => contracts.vault.getMandate()),
    ]);
    if (equity !== undefined) { anyOk = true; $("stEquity").textContent = fmtToken(equity); }
    if (pos !== undefined) $("stPosition").textContent = fmtToken(pos);
    if (posVal !== undefined) $("stPositionValue").textContent = fmtToken(posVal);
    if (avg !== undefined) $("stAvgEntry").textContent = BigInt(avg) === 0n ? "— (no position)" : fmtPrice(avg);
    if (realized !== undefined) {
      const e = $("stRealized");
      e.textContent = fmtSignedPnl(realized) + " mUSDC";
      e.className = pnlClass(realized);
    }
    if (unrealized !== undefined) {
      const e = $("stUnrealized");
      e.textContent = fmtSignedPnl(unrealized) + " mUSDC";
      e.className = pnlClass(unrealized);
    }
    setRiskBadge($("badgeStopLoss"), slActive === true, "badge-on-red");
    setRiskBadge($("badgeBreaker"), brActive === true, "badge-on-amber");
    if (mandate !== undefined) {
      anyOk = true;
      renderMandate(mandate);
    }
    // Vault token balances (need the vault address + token contracts).
    if (contracts.hsk) {
      const bal = await safe(() => contracts.hsk.balanceOf(config.vault));
      if (bal !== undefined) $("stBalHsk").textContent = fmtToken(bal);
    }
    if (contracts.usdc) {
      const bal = await safe(() => contracts.usdc.balanceOf(config.vault));
      if (bal !== undefined) $("stBalUsdc").textContent = fmtToken(bal);
    }
  }

  // --- Decision feed (straight from chain — the headline panel)
  if (contracts.log) {
    const count = await safe(() => contracts.log.decisionCount());
    if (count !== undefined) {
      anyOk = true;
      await renderDecisions(Number(count));
    }
  }

  chainOk = anyOk;
  if (anyOk) setConn("green", "connected — polling every 4s");
  else if (contracts && (contracts.amm || contracts.vault || contracts.log)) {
    setConn("red", "RPC unreachable or contracts not responding — retrying every 4s");
  }
  $("lastPoll").textContent = "last poll: " + new Date().toLocaleTimeString() + " · config source: " + config.source;
}

function setRiskBadge(node, on, onClass) {
  node.className = "badge " + (on ? onClass : "badge-off");
}

function renderMandate(m) {
  // getMandate() named outputs: ethers v6 returns a Result with both
  // positional and named access.
  const maxTrade = m.maxTradeBps !== undefined ? m.maxTradeBps : m[0];
  const maxPos = m.maxPositionBps !== undefined ? m.maxPositionBps : m[1];
  const stopLoss = m.stopLossBps !== undefined ? m.stopLossBps : m[2];
  const daily = m.dailyLossLimitBps !== undefined ? m.dailyLossLimitBps : m[3];
  const cooldown = m.cooldownSec !== undefined ? m.cooldownSec : m[4];
  const halted = m.tradingHalted !== undefined ? m.tradingHalted : m[5];
  const version = m.version !== undefined ? m.version : m[6];

  $("mandateVersion").textContent = "v" + String(version);
  $("mMaxTrade").textContent = fmtBps(maxTrade);
  $("mMaxPosition").textContent = fmtBps(maxPos);
  $("mStopLoss").textContent = fmtBps(stopLoss);
  $("mDailyLoss").textContent = fmtBps(daily);
  $("mCooldown").textContent = String(cooldown) + "s";
  $("mHalted").textContent = halted ? "YES" : "no";
  setRiskBadge($("badgeHalted"), halted === true, "badge-on-red");
}

async function renderDecisions(count) {
  const feed = $("decisionFeed");
  $("decisionCount").textContent = count + " decision" + (count === 1 ? "" : "s") + " on-chain";
  if (!count) {
    feed.replaceChildren(el("p", "muted", "No decisions on-chain yet. When the agent trades, its reason is logged here first — before the trade can execute."));
    return;
  }
  // Decision ids are 1-based (nextId starts at 1; decisionCount = nextId-1).
  const ids = [];
  for (let id = count; id >= Math.max(1, count - MAX_DECISIONS + 1); id--) ids.push(id);
  const rows = await Promise.all(ids.map((id) => safe(() => contracts.log.getDecision(id))));
  feed.replaceChildren();
  rows.forEach((d, i) => {
    if (!d) return;
    const action = Number(d.action !== undefined ? d.action : d[0]);
    const amountIn = d.amountIn !== undefined ? d.amountIn : d[1];
    const reason = d.reason !== undefined ? d.reason : d[2];
    const conf = d.confidenceBps !== undefined ? d.confidenceBps : d[3];
    const ts = d.timestamp !== undefined ? d.timestamp : d[4];
    const used = d.used !== undefined ? d.used : d[5];
    const dir = action === 1 ? "SELL" : "BUY";

    const item = el("div", "decision");
    const head = el("div", "decision-head");
    head.appendChild(el("span", "action " + (dir === "BUY" ? "action-buy" : "action-sell"), dir));
    head.appendChild(el("span", null, "#" + ids[i]));
    head.appendChild(el("span", null, fmtToken(amountIn) + (dir === "BUY" ? " mUSDC" : " mHSK")));
    head.appendChild(el("span", "conf", fmtConfidence(conf) + " confidence"));
    const status = el("span", used ? "status-executed" : "status-committed",
      used ? "● executed" : "● committed — not yet executed");
    head.appendChild(status);
    head.appendChild(el("span", "when", fmtTime(ts)));
    item.appendChild(head);
    item.appendChild(el("p", "reason", reason || "(no reason recorded)"));
    feed.appendChild(item);
  });
  if (!feed.children.length) {
    feed.appendChild(el("p", "muted", "Decisions exist on-chain but could not be read on this poll — retrying."));
  }
}

/* ------------------------------------------------------------------ chat */
function appendBubble(who, text) {
  const log = $("chatLog");
  const bubble = el("div", "bubble " + (who === "user" ? "bubble-user" : "bubble-agent"), text);
  log.appendChild(bubble);
  log.scrollTop = log.scrollHeight;
  return bubble;
}

async function sendChat(message) {
  appendBubble("user", message);
  const pending = appendBubble("agent", "…");
  try {
    const data = await fetchJsonWithTimeout(
      config.apiBase.replace(/\/$/, "") + "/chat",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: message }) },
      30000
    );
    pending.textContent = (data && (data.reply || data.message || data.text)) || "(empty reply)";
  } catch (e) {
    pending.textContent = "Agent API error: " + (e.message || e) + " — the cockpit is still showing live chain data.";
    agentLive = false;
    setModeBadge();
  }
  $("chatLog").scrollTop = $("chatLog").scrollHeight;
}

/* ------------------------------------------------------------------ boot */
function fillSettingsForm() {
  $("cfgRpc").value = config.rpc || "";
  $("cfgAmm").value = config.amm || "";
  $("cfgVault").value = config.vault || "";
  $("cfgLog").value = config.log || "";
  $("cfgHsk").value = config.hsk || "";
  $("cfgUsdc").value = config.usdc || "";
  $("cfgApi").value = config.apiBase || "";
  $("settingsNote").textContent = "config source: " + config.source;
}

async function connect() {
  buildContracts();
  await refreshChain();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => { refreshChain(); if (agentLive) refreshBlocked(); }, POLL_MS);
}

document.addEventListener("DOMContentLoaded", async () => {
  if (typeof ethers === "undefined") {
    setConn("red", "ethers library failed to load (vendor/ethers.min.js missing)");
  }
  await resolveConfig();
  fillSettingsForm();
  await probeAgent();
  await connect();

  $("settingsForm").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    config.rpc = $("cfgRpc").value.trim() || DEFAULT_RPC;
    config.amm = $("cfgAmm").value.trim();
    config.vault = $("cfgVault").value.trim();
    config.log = $("cfgLog").value.trim();
    config.hsk = $("cfgHsk").value.trim();
    config.usdc = $("cfgUsdc").value.trim();
    config.apiBase = $("cfgApi").value.trim().replace(/\/$/, "");
    config.source = "settings bar (manual)";
    $("settingsNote").textContent = "config source: settings bar (manual)";
    await probeAgent();
    await connect();
  });

  $("chatForm").addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (!agentLive) return;
    const input = $("chatInput");
    const message = input.value.trim();
    if (!message) return;
    input.value = "";
    sendChat(message);
  });

  window.addEventListener("resize", () => { /* chart re-draws on next poll */ });
});

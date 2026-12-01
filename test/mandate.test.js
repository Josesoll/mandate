// Mandate — contract test suite.
// Runs against an in-process ganache EVM (no external network). Each test
// deploys a fresh set of contracts so cases are fully isolated.
// Run with: npm test   (scripts/test.js compiles first, then calls run()).
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const ganache = require("ganache");

const ARTIFACTS = path.join(__dirname, "..", "artifacts");
const E = (n) => ethers.parseEther(String(n));

function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ARTIFACTS, name + ".json"), "utf8"));
}

// ---------- tiny test framework ----------
const suite = [];
function test(name, fn) {
  suite.push({ name, fn });
}
function assert(cond, msg) {
  if (!cond) throw new Error("assertion failed: " + msg);
}
function assertEq(actual, expected, msg) {
  if (String(actual) !== String(expected)) {
    throw new Error(`${msg} — expected ${expected}, got ${actual}`);
  }
}
function assertApprox(actual, expected, toleranceBps, msg) {
  const a = BigInt(actual);
  const e = BigInt(expected);
  const diff = a > e ? a - e : e - a;
  const tol = (e * BigInt(toleranceBps)) / 10000n;
  if (diff > tol) throw new Error(`${msg} — expected ~${e}, got ${a}`);
}
async function expectRevert(promise, substr) {
  try {
    const res = await promise;
    // A contract send resolves at broadcast time; a mining-time revert only
    // surfaces through wait(). Await it so both failure modes are caught.
    if (res && typeof res.wait === "function") await res.wait();
  } catch (err) {
    let decoded = "";
    if (typeof err.data === "string" && err.data.startsWith("0x08c379a0")) {
      try {
        decoded = ethers.AbiCoder.defaultAbiCoder().decode(["string"], "0x" + err.data.slice(10))[0];
      } catch (_) {
        /* ignore */
    }
    }
    const hay = [err.message, err.data, err.info ? JSON.stringify(err.info) : "", err.reason, decoded]
      .filter(Boolean)
      .join(" | ");
    if (hay.includes(substr)) return;
    throw new Error(`expected revert containing "${substr}", got: ${hay.slice(0, 300)}`);
  }
  throw new Error(`expected revert containing "${substr}", but the call succeeded`);
}

// ---------- chain setup ----------
let rawProvider;
let provider;
let owner, agent, mm, stranger;

async function boot() {
  rawProvider = ganache.provider({ logging: { quiet: true }, chain: { chainId: 31337 } });
  provider = new ethers.BrowserProvider(rawProvider);
  owner = await provider.getSigner(0);
  agent = await provider.getSigner(1);
  mm = await provider.getSigner(2);
  stranger = await provider.getSigner(3);
}

async function deploy(name, signer, args = []) {
  const a = artifact(name);
  const factory = new ethers.ContractFactory(a.abi, a.bytecode, signer);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  return contract;
}

const DEFAULT_MANDATE = {
  maxTradeBps: 2000,
  maxPositionBps: 6000,
  stopLossBps: 800,
  dailyLossLimitBps: 5000,
  cooldownSec: 0,
};

async function setup(mandateOverrides = {}) {
  const m = { ...DEFAULT_MANDATE, ...mandateOverrides };
  const hsk = await deploy("MockERC20", owner, ["Mock HSK", "mHSK", 18, E(1000000)]);
  const usdc = await deploy("MockERC20", owner, ["Mock USDC", "mUSDC", 18, E(10000000)]);
  const amm = await deploy("SimpleAMM", owner, [await hsk.getAddress(), await usdc.getAddress()]);
  const log = await deploy("DecisionLog", owner, [await agent.getAddress()]);
  const vault = await deploy("MandateVault", owner, [
    await agent.getAddress(),
    await amm.getAddress(),
    await hsk.getAddress(),
    await usdc.getAddress(),
    await log.getAddress(),
    m.maxTradeBps,
    m.maxPositionBps,
    m.stopLossBps,
    m.dailyLossLimitBps,
    m.cooldownSec,
  ]);
  await (await log.setVault(await vault.getAddress())).wait();
  // Seed liquidity: 50,000 mHSK + 100,000 mUSDC -> spot price 2.00
  await (await hsk.approve(await amm.getAddress(), E(50000))).wait();
  await (await usdc.approve(await amm.getAddress(), E(100000))).wait();
  await (await amm.addLiquidity(E(50000), E(100000))).wait();
  // Fund the vault with 20,000 mUSDC of trading capital
  await (await usdc.transfer(await vault.getAddress(), E(20000))).wait();
  return { hsk, usdc, amm, log, vault };
}

async function logDecision(ctx, action, amount, reason = "test decision") {
  const tx = await ctx.log.connect(agent).logDecision(action, amount, reason, 7000);
  const rc = await tx.wait();
  for (const l of rc.logs) {
    try {
      const parsed = ctx.log.interface.parseLog(l);
      if (parsed && parsed.name === "DecisionLogged") return parsed.args.id;
    } catch (_) {
      /* not a DecisionLog event */
    }
  }
  throw new Error("DecisionLogged event not found");
}

async function logAndExecute(ctx, action, amount, reason) {
  const id = await logDecision(ctx, action, amount, reason);
  const tx = await ctx.vault.connect(agent).executeSwap(id, action, amount, 0);
  await tx.wait();
  return id;
}

async function mmSwap(ctx, tokenIn, amount) {
  const token = tokenIn === "hsk" ? ctx.hsk : ctx.usdc;
  await (await token.transfer(await mm.getAddress(), amount)).wait();
  await (await token.connect(mm).approve(await ctx.amm.getAddress(), amount)).wait();
  const tx = await ctx.amm.connect(mm).swap(await token.getAddress(), amount, 0);
  await tx.wait();
}

async function increaseTime(seconds) {
  await rawProvider.request({ method: "evm_increaseTime", params: [seconds] });
  await rawProvider.request({ method: "evm_mine", params: [] });
}

// ---------- AMM tests ----------

test("AMM: initial liquidity sets reserves and a 2.00 spot price", async () => {
  const ctx = await setup();
  assertEq(await ctx.amm.reserveA(), E(50000), "reserveA");
  assertEq(await ctx.amm.reserveB(), E(100000), "reserveB");
  assertEq(await ctx.amm.getSpotPrice(), E(2), "spot price");
});

test("AMM: swap output matches the 0.3% fee formula and the invariant grows", async () => {
  const ctx = await setup();
  const reserveA = await ctx.amm.reserveA();
  const reserveB = await ctx.amm.reserveB();
  const expected = await ctx.amm.quoteAmountOut(E(1000), reserveB, reserveA);
  const before = await ctx.hsk.balanceOf(await stranger.getAddress());
  await (await ctx.usdc.transfer(await stranger.getAddress(), E(1000))).wait();
  await (await ctx.usdc.connect(stranger).approve(await ctx.amm.getAddress(), E(1000))).wait();
  await (await ctx.amm.connect(stranger).swap(await ctx.usdc.getAddress(), E(1000), 0)).wait();
  const received = (await ctx.hsk.balanceOf(await stranger.getAddress())) - before;
  assertEq(received, expected, "swap output must equal the quoted formula output");
  const kAfter = (await ctx.amm.reserveA()) * (await ctx.amm.reserveB());
  assert(kAfter > reserveA * reserveB, "invariant k must grow because the fee stays in the pool");
});

test("AMM: price history records a sample on every swap", async () => {
  const ctx = await setup();
  const lenBefore = await ctx.amm.historyLength();
  await mmSwap(ctx, "usdc", E(500));
  const lenAfter = await ctx.amm.historyLength();
  assertEq(lenAfter, lenBefore + 1n, "history length grows by one per swap");
  const [prices] = await ctx.amm.getPriceHistory(10);
  const spot = await ctx.amm.getSpotPrice();
  assertEq(prices[prices.length - 1], spot, "newest history sample equals the spot price");
});

test("AMM: removeLiquidity returns the proportional share of both reserves", async () => {
  const ctx = await setup();
  const shares = await ctx.amm.shareBalance(await owner.getAddress());
  const half = shares / 2n;
  const aBefore = await ctx.hsk.balanceOf(await owner.getAddress());
  const bBefore = await ctx.usdc.balanceOf(await owner.getAddress());
  await (await ctx.amm.removeLiquidity(half)).wait();
  const aGain = (await ctx.hsk.balanceOf(await owner.getAddress())) - aBefore;
  const bGain = (await ctx.usdc.balanceOf(await owner.getAddress())) - bBefore;
  assertApprox(aGain, E(25000), 10, "base returned ~ half the reserve");
  assertApprox(bGain, E(50000), 10, "quote returned ~ half the reserve");
});

// ---------- DecisionLog tests ----------

test("DecisionLog: the agent logs a decision and every field is stored", async () => {
  const ctx = await setup();
  const id = await logDecision(ctx, 0, E(1234), "EMA cross up, momentum positive");
  const d = await ctx.log.getDecision(id);
  assertEq(d[0], 0n, "action BUY stored");
  assertEq(d[1], E(1234), "amountIn stored");
  assertEq(d[2], "EMA cross up, momentum positive", "reason stored verbatim");
  assertEq(d[3], 7000n, "confidence stored");
  assertEq(d[5], false, "not used yet");
  assertEq(d[6], true, "exists");
});

test("DecisionLog: a non-agent cannot log decisions", async () => {
  const ctx = await setup();
  await expectRevert(ctx.log.connect(stranger).logDecision(0, E(1), "rogue", 5000), "DecisionLog: not agent");
});

test("DecisionLog: consume is restricted to the vault", async () => {
  const ctx = await setup();
  const id = await logDecision(ctx, 0, E(10));
  await expectRevert(ctx.log.connect(stranger).consume(id), "DecisionLog: not vault");
  await expectRevert(ctx.log.connect(agent).consume(id), "DecisionLog: not vault");
});

// ---------- Vault happy paths ----------

test("Vault: happy-path BUY executes against a logged decision", async () => {
  const ctx = await setup();
  const id = await logAndExecute(ctx, 0, E(2000), "BUY — trend up");
  const position = await ctx.vault.positionBase();
  assert(position > 0n, "position opened");
  const avg = await ctx.vault.avgEntryPrice();
  assert(avg > E("1.9") && avg < E("2.2"), "avg entry near the 2.00 spot");
  const d = await ctx.log.peek(id);
  assertEq(d[2], true, "decision marked used");
  assertEq(await ctx.usdc.balanceOf(await ctx.vault.getAddress()), E(18000), "quote spent from the vault");
});

test("Vault: happy-path SELL books a profit after the market maker pumps the price", async () => {
  const ctx = await setup();
  await logAndExecute(ctx, 0, E(2000), "BUY — trend up");
  await mmSwap(ctx, "usdc", E(20000)); // pump the price
  const position = await ctx.vault.positionBase();
  const half = position / 2n;
  await logAndExecute(ctx, 1, half, "SELL — take profit");
  const pnl = await ctx.vault.realizedPnl();
  assert(pnl > 0n, "realized PnL must be positive after selling into a pump");
  assertEq(await ctx.vault.positionBase(), position - half, "position halved");
});

// ---------- Vault: decision binding ----------

test("Vault: a swap without a decision is rejected", async () => {
  const ctx = await setup();
  await expectRevert(ctx.vault.connect(agent).executeSwap(999, 0, E(100), 0), "Mandate: unknown decision");
});

test("Vault: a decision cannot be reused", async () => {
  const ctx = await setup();
  const id = await logAndExecute(ctx, 0, E(500));
  // staticCall: ganache does not reliably surface mining-time revert reasons
  // through ethers, but eth_call always returns the decoded reason.
  await expectRevert(ctx.vault.connect(agent).executeSwap.staticCall(id, 0, E(500), 0), "Mandate: decision already used");
});

test("Vault: an amount mismatch between decision and execution is rejected", async () => {
  const ctx = await setup();
  const id = await logDecision(ctx, 0, E(1000));
  await expectRevert(ctx.vault.connect(agent).executeSwap(id, 0, E(1001), 0), "Mandate: decision amount mismatch");
});

test("Vault: an action mismatch between decision and execution is rejected", async () => {
  const ctx = await setup();
  const id = await logDecision(ctx, 0, E(1000));
  await expectRevert(ctx.vault.connect(agent).executeSwap(id, 1, E(1000), 0), "Mandate: decision action mismatch");
});

test("Vault: a non-agent cannot execute swaps", async () => {
  const ctx = await setup();
  const id = await logDecision(ctx, 0, E(500));
  await expectRevert(ctx.vault.connect(stranger).executeSwap(id, 0, E(500), 0), "Mandate: not agent");
  await expectRevert(ctx.vault.connect(owner).executeSwap(id, 0, E(500), 0), "Mandate: not agent");
});

// ---------- Vault: mandate gates ----------

test("Vault: an oversize trade is rejected by the mandate (the rogue drill)", async () => {
  const ctx = await setup(); // maxTradeBps 2000 -> cap is 20% of ~20,000 = 4,000
  const id = await logDecision(ctx, 0, E(10000), "[ROGUE DRILL] oversize attempt");
  await expectRevert(ctx.vault.connect(agent).executeSwap(id, 0, E(10000), 0), "Mandate: trade size exceeds mandate");
});

test("Vault: the position cap is enforced across successive buys", async () => {
  const ctx = await setup({ maxTradeBps: 2500, maxPositionBps: 3000 });
  await logAndExecute(ctx, 0, E(4000), "BUY 1");
  const id = await logDecision(ctx, 0, E(4000), "BUY 2 would breach the cap");
  await expectRevert(ctx.vault.connect(agent).executeSwap(id, 0, E(4000), 0), "Mandate: position cap exceeded");
});

test("Vault: the cooldown blocks an immediate second trade, then expires", async () => {
  const ctx = await setup({ cooldownSec: 120 });
  await logAndExecute(ctx, 0, E(500), "BUY — first");
  const id = await logDecision(ctx, 0, E(500), "BUY — too soon");
  await expectRevert(ctx.vault.connect(agent).executeSwap.staticCall(id, 0, E(500), 0), "Mandate: cooldown active");
  await increaseTime(121);
  const tx = await ctx.vault.connect(agent).executeSwap(id, 0, E(500), 0);
  await tx.wait(); // the same decision still works: reverts never consume decisions
});

test("Vault: stop-loss mode allows only a full close", async () => {
  const ctx = await setup({ maxTradeBps: 5000, maxPositionBps: 9000, stopLossBps: 800, dailyLossLimitBps: 9000 });
  await logAndExecute(ctx, 0, E(4000), "BUY — trend up");
  await mmSwap(ctx, "hsk", E(6000)); // crash the price ~ -20%
  assertEq(await ctx.vault.stopLossActive(), true, "stop-loss mode engaged after the crash");
  const buyId = await logDecision(ctx, 0, E(500), "BUY — dip buying attempt");
  await expectRevert(ctx.vault.connect(agent).executeSwap(buyId, 0, E(500), 0), "Mandate: stop-loss active, close only");
  const position = await ctx.vault.positionBase();
  const halfId = await logDecision(ctx, 1, position / 2n, "SELL — partial exit attempt");
  await expectRevert(
    ctx.vault.connect(agent).executeSwap(halfId, 1, position / 2n, 0),
    "Mandate: stop-loss active, close only"
  );
  await logAndExecute(ctx, 1, position, "SELL — stop-loss full close");
  assertEq(await ctx.vault.positionBase(), 0n, "position fully closed");
  assert((await ctx.vault.realizedPnl()) < 0n, "the stop-loss close books the loss");
});

test("Vault: the daily-loss circuit breaker blocks buys but never a full close", async () => {
  const ctx = await setup({ maxTradeBps: 8000, maxPositionBps: 9000, stopLossBps: 9000, dailyLossLimitBps: 1000 });
  await logAndExecute(ctx, 0, E(15000), "BUY — large position");
  await mmSwap(ctx, "hsk", E(15000)); // crash the price ~ -45%
  assertEq(await ctx.vault.dailyBreakerActive(), true, "breaker tripped by the equity drawdown");
  assertEq(await ctx.vault.stopLossActive(), false, "stop-loss (90%) not the active protection here");
  const buyId = await logDecision(ctx, 0, E(100), "BUY — attempt under breaker");
  await expectRevert(ctx.vault.connect(agent).executeSwap(buyId, 0, E(100), 0), "Mandate: daily loss limit reached");
  const position = await ctx.vault.positionBase();
  await logAndExecute(ctx, 1, position, "SELL — full close is always allowed");
  assertEq(await ctx.vault.positionBase(), 0n, "position closed despite the breaker");
});

// ---------- Vault: mandate administration ----------

test("Vault: setMandate is owner-only, versioned, and stores the new policy", async () => {
  const ctx = await setup();
  await expectRevert(
    ctx.vault.connect(stranger).setMandate(1500, 4000, 700, 400, 25, false),
    "Mandate: not owner"
  );
  await (await ctx.vault.setMandate(1500, 4000, 700, 400, 25, false)).wait();
  const m = await ctx.vault.getMandate();
  assertEq(m[0], 1500n, "maxTradeBps updated");
  assertEq(m[1], 4000n, "maxPositionBps updated");
  assertEq(m[2], 700n, "stopLossBps updated");
  assertEq(m[4], 25n, "cooldownSec updated");
  assertEq(m[6], 2n, "version incremented to 2");
});

test("Vault: a halted mandate blocks trades until resumed — and reverts never consume decisions", async () => {
  const ctx = await setup();
  const id = await logDecision(ctx, 0, E(500), "BUY — will be halted, then executed");
  await (await ctx.vault.setHalted(true)).wait();
  await expectRevert(ctx.vault.connect(agent).executeSwap.staticCall(id, 0, E(500), 0), "Mandate: trading halted");
  const peeked = await ctx.log.peek(id);
  assertEq(peeked[2], false, "the blocked attempt did not consume the decision");
  await (await ctx.vault.setHalted(false)).wait();
  const tx = await ctx.vault.connect(agent).executeSwap(id, 0, E(500), 0);
  await tx.wait();
  assert((await ctx.vault.positionBase()) > 0n, "the same decision executes after the halt is lifted");
});

// ---------- runner ----------

async function run() {
  await boot();
  let passed = 0;
  const failures = [];
  for (const { name, fn } of suite) {
    try {
      await fn();
      passed++;
      console.log(`  PASS  ${name}`);
    } catch (err) {
      failures.push({ name, err });
      console.log(`  FAIL  ${name}\n        ${String(err.message || err).split("\n")[0]}`);
    }
  }
  console.log(`\n${passed}/${suite.length} tests passed${failures.length ? `, ${failures.length} FAILED` : ""}.`);
  if (rawProvider) rawProvider.disconnect && rawProvider.disconnect();
  return failures.length === 0;
}

module.exports = { run };
if (require.main === module) {
  run().then((ok) => process.exit(ok ? 0 : 1));
}

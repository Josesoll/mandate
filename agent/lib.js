// agent/lib.js — shared helpers for the Mandate trading agent and market maker.
//
// Responsibilities:
//   - locate the repo root relative to this file (never the process CWD),
//   - load a deployment JSON (deployments/local.json, deployments/133.json, …),
//   - load a signer from the wallet-manager key file,
//   - pull human-readable revert reasons out of ethers v6 errors,
//   - small BigInt / formatting helpers used by both bots.
//
// HARD RULE: private keys live ONLY in
//   ~/workspace/wallet-manager/private_wallets.json
// They are read here, at runtime, and handed straight to ethers.Wallet.
// They are never printed, logged, or written anywhere else. Only addresses
// may appear in logs.

"use strict";

const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

// Repo root = parent directory of agent/ (this file's directory).
const REPO_ROOT = path.resolve(__dirname, "..");
const ARTIFACTS_DIR = path.join(REPO_ROOT, "artifacts");
const KEY_FILE = path.join(
  process.env.HOME || "/home/hatch",
  "workspace",
  "wallet-manager",
  "private_wallets.json"
);

const ONE = 10n ** 18n; // 1e18 — token decimals and price scale

// ---------------------------------------------------------------------------
// Deployment + artifacts
// ---------------------------------------------------------------------------

/**
 * Resolve a deployment path. Absolute paths are used as-is; relative paths
 * are resolved against the repo root (not the CWD).
 */
function resolveDeploymentPath(deploymentFile) {
  const file = deploymentFile || process.env.DEPLOYMENT_FILE || "deployments/local.json";
  return path.isAbsolute(file) ? file : path.join(REPO_ROOT, file);
}

/** Load and parse a deployment JSON file. Throws with a clear message. */
function loadDeployment(deploymentFile) {
  const full = resolveDeploymentPath(deploymentFile);
  let raw;
  try {
    raw = fs.readFileSync(full, "utf8");
  } catch (e) {
    throw new Error(`deployment file not found: ${full} (${e.message})`);
  }
  const dep = JSON.parse(raw);
  for (const key of ["tokens", "amm", "decisionLog", "vault"]) {
    if (!dep[key]) throw new Error(`deployment file ${full} is missing "${key}"`);
  }
  if (!dep.tokens.mHSK || !dep.tokens.mUSDC) {
    throw new Error(`deployment file ${full} is missing tokens.mHSK / tokens.mUSDC`);
  }
  dep.__path = full;
  return dep;
}

/** Load a compiled artifact ({ abi, bytecode }) by contract name. */
function loadArtifact(name) {
  const full = path.join(ARTIFACTS_DIR, `${name}.json`);
  return JSON.parse(fs.readFileSync(full, "utf8"));
}

/** Convenience: a contract instance bound to an artifact ABI. */
function contractAt(name, address, runner) {
  return new ethers.Contract(address, loadArtifact(name).abi, runner);
}

/** RPC URL: env wins, then the deployment file, then the local default. */
function resolveRpcUrl(deployment) {
  return process.env.RPC_URL || (deployment && deployment.rpc) || "http://127.0.0.1:8545";
}

function makeProvider(deployment) {
  // batchMaxCount: 1 + cacheTimeout: -1 — ethers v6's default request
  // batching/coalescing mis-tracks nonces against local ganache builds
  // (stale transaction counts → duplicate-nonce failures on consecutive
  // deploys/sends). One request per HTTP call is slightly chattier but
  // behaves identically on local nodes and public RPCs alike.
  return new ethers.JsonRpcProvider(resolveRpcUrl(deployment), undefined, {
    batchMaxCount: 1,
    cacheTimeout: -1,
  });
}

// ---------------------------------------------------------------------------
// Wallets — index 0 = owner, 1 = agent, 2 = market maker
// ---------------------------------------------------------------------------

/**
 * Load wallet `index` from the wallet-manager key file and connect it to
 * `provider`. The raw key is normalised (the stored hex may lack the 0x
 * prefix) and never leaves this function except inside the Wallet object.
 */
function loadWallet(index, provider) {
  const entries = JSON.parse(fs.readFileSync(KEY_FILE, "utf8"));
  const entry = entries[index];
  if (!entry) throw new Error(`wallet index ${index} not found in key file`);
  let key = entry.private_keys && entry.private_keys.ethereum_bnb_polygon_hex;
  if (!key) throw new Error(`wallet index ${index} has no ethereum key in key file`);
  key = String(key).trim();
  if (!key.startsWith("0x")) key = "0x" + key;
  const wallet = new ethers.Wallet(key, provider);
  // Sanity check against the recorded address when present (address only).
  const recorded = entry.addresses && entry.addresses.ethereum;
  if (recorded && recorded.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new Error(
      `wallet index ${index}: derived address does not match the key file record`
    );
  }
  // Wrap in a NonceManager (verified fix, mirrors scripts/wallets.js): a
  // long-lived JsonRpcProvider in this environment can return STALE
  // transaction counts after a send, so sequential transactions from one
  // signer would reuse nonces and collide. NonceManager tracks the nonce
  // locally per signer — essential here, since the agent sends
  // logDecision → executeSwap sequences and the market maker swaps in a
  // tight loop. NonceManager only exposes the address via the async
  // getAddress(), so attach the synchronous `.address` the bots read.
  const managed = new ethers.NonceManager(wallet);
  Object.defineProperty(managed, "address", { value: wallet.address, enumerable: true });
  return managed;
}

// ---------------------------------------------------------------------------
// Revert-reason extraction (ethers v6)
// ---------------------------------------------------------------------------

/**
 * Dig the human revert reason ("Mandate: …", "DecisionLog: …", "AMM: …")
 * out of an ethers v6 error. ethers surfaces reverts in several places:
 *   - err.reason                       (decoded Error(string))
 *   - err.data                         (raw revert data, hex or decoded)
 *   - err.info.error.message / .data   (the underlying RPC error)
 *   - err.shortMessage / err.message   (often embeds "execution reverted: …")
 * If the revert data is a raw ABI Error(string) payload (0x08c379a0…) we
 * decode it ourselves. Falls back to the first recognisable fragment, then
 * to a trimmed message.
 */
function extractRevertReason(err) {
  if (!err) return "unknown error";
  const candidates = [];

  const push = (v) => {
    if (typeof v === "string" && v.length) candidates.push(v);
  };

  push(err.reason);
  push(err.data);
  if (err.info) {
    push(err.info.error && err.info.error.message);
    push(err.info.error && err.info.error.data);
    push(err.info.message);
  }
  if (err.error) {
    push(err.error.message);
    push(err.error.data);
  }
  push(err.shortMessage);
  push(err.message);

  // 1. Raw ABI Error(string) hex payload anywhere in the candidates.
  for (const c of candidates) {
    const hex = c.match(/0x08c379a0[0-9a-fA-F]+/);
    if (hex) {
      try {
        const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
          ["string"],
          "0x" + hex[0].slice(10)
        );
        if (decoded && decoded[0]) return decoded[0];
      } catch (_) {
        /* keep looking */
      }
    }
  }

  // 2. A recognisable "Prefix: reason" fragment (Mandate / DecisionLog / AMM
  //    / generic contract prefixes), possibly after "execution reverted:".
  const reasonRe = /((?:Mandate|DecisionLog|AMM): [^"'\\\n}]+)/;
  for (const c of candidates) {
    const m = c.match(reasonRe);
    if (m) return m[1].trim();
  }
  for (const c of candidates) {
    const m = c.match(/execution reverted(?::\s*)?([^"'\n}]+)/i);
    if (m && m[1].trim()) return m[1].trim();
  }

  // 3. err.reason alone is already the decoded string in most v6 paths.
  if (err.reason) return String(err.reason);

  // 4. Last resort: first line of the message, trimmed.
  const msg = (err.shortMessage || err.message || String(err)).split("\n")[0];
  return msg.slice(0, 300);
}

// ---------------------------------------------------------------------------
// Formatting helpers (all token amounts are 18-decimal BigInts)
// ---------------------------------------------------------------------------

/** Human units from a wei BigInt, trimmed (e.g. 1234500000000000000n → "1.2345"). */
function fmtUnits(wei, decimals = 18, maxFrac = 4) {
  const s = ethers.formatUnits(wei, decimals);
  if (!s.includes(".")) return s;
  const [i, f] = s.split(".");
  const frac = f.slice(0, maxFrac).replace(/0+$/, "");
  return frac ? `${i}.${frac}` : i;
}

/** A 1e18-scaled price as a plain number string with 4 decimals ("2.0412"). */
function fmtPrice(priceWei) {
  return (Number(priceWei) / 1e18).toFixed(4);
}

/** Signed fraction → "+2.34%" / "-0.42%". */
function fmtPct(frac, digits = 2) {
  const v = frac * 100;
  return `${v >= 0 ? "+" : ""}${v.toFixed(digits)}%`;
}

/** bps → "10.00%". */
function fmtBps(bps) {
  return `${(Number(bps) / 100).toFixed(2)}%`;
}

/** Clamp a number into [lo, hi]. */
function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

module.exports = {
  REPO_ROOT,
  ARTIFACTS_DIR,
  KEY_FILE,
  ONE,
  loadDeployment,
  resolveDeploymentPath,
  loadArtifact,
  contractAt,
  resolveRpcUrl,
  makeProvider,
  loadWallet,
  extractRevertReason,
  fmtUnits,
  fmtPrice,
  fmtPct,
  fmtBps,
  clamp,
};

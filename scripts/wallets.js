// Shared wallet loading for the ops scripts.
// Private keys live ONLY in ~/workspace/wallet-manager/private_wallets.json
// and are read here at runtime. They are never printed, logged or committed.
// Index map: 0 = owner/deployer, 1 = agent (hot wallet), 2 = market maker.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const WALLET_FILE = path.join(process.env.HOME, "workspace", "wallet-manager", "private_wallets.json");

function loadEntry(index) {
  const raw = JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"));
  const entries = Array.isArray(raw) ? raw : raw.wallets;
  const entry = entries[index];
  if (!entry) throw new Error(`wallet-manager: no wallet at index ${index}`);
  return entry;
}

function privateKeyOf(index) {
  const entry = loadEntry(index);
  let pk = entry.private_keys.ethereum_bnb_polygon_hex;
  if (!pk.startsWith("0x")) pk = "0x" + pk;
  return pk;
}

function addressOf(index) {
  return loadEntry(index).addresses.ethereum;
}

function loadWallet(index, provider) {
  // Wrapped in a NonceManager: a long-lived ethers JsonRpcProvider can hand
  // back stale transaction counts after a send (observed live against
  // ganache), which makes sequential transactions reuse nonces and collide.
  // The NonceManager tracks the nonce locally per signer and stays correct.
  return new ethers.NonceManager(new ethers.Wallet(privateKeyOf(index), provider));
}

module.exports = { loadWallet, addressOf, privateKeyOf, WALLET_FILE };

// Local EVM for the demo: ganache serving the three wallet-manager accounts
// (owner / agent / market maker) pre-funded with native gas, chainId 31337.
// Private keys are read from the wallet-manager file and never printed.
// Usage: node scripts/local-node.js   (env: NODE_PORT, default 8545)
const ganache = require("ganache");
const { ethers } = require("ethers");
const { privateKeyOf, addressOf } = require("./wallets");

const PORT = Number(process.env.NODE_PORT || 8545);
const FUND = "0x" + ethers.parseEther("1000").toString(16); // 1000 native per account

async function main() {
  const accounts = [0, 1, 2].map((i) => ({
    secretKey: privateKeyOf(i),
    balance: FUND,
  }));
  const server = ganache.server({
    logging: { quiet: true },
    chain: { chainId: 31337 },
    wallet: { accounts },
  });
  await server.listen(PORT);
  console.log(`local EVM listening on http://127.0.0.1:${PORT} (chainId 31337)`);
  console.log(`  owner       ${addressOf(0)}`);
  console.log(`  agent       ${addressOf(1)}`);
  console.log(`  marketMaker ${addressOf(2)}`);
  console.log("each funded with 1000 native gas tokens (local only)");
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});

// Seed a deployment: AMM liquidity, vault capital and market-maker inventory.
// Idempotent: each step is skipped when its end state is already in place.
//   NETWORK=local|testnet (selects deployments/local.json or deployments/133.json)
//   DEPLOYMENT_FILE overrides the file directly.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { loadWallet } = require("./wallets");

const ROOT = path.join(__dirname, "..");
const E = (n) => ethers.parseEther(String(n));

const LIQUIDITY_HSK = E(50000); // pairs with the quote below -> spot 2.00
const LIQUIDITY_USDC = E(100000);
const VAULT_USDC = E(20000);
const MM_USDC = E(30000);
const MM_HSK = E(15000);

function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", name + ".json"), "utf8"));
}

async function main() {
  const network = (process.env.NETWORK || "local").toLowerCase();
  const file =
    process.env.DEPLOYMENT_FILE ||
    path.join(ROOT, "deployments", network === "testnet" ? "133.json" : "local.json");
  const dep = JSON.parse(fs.readFileSync(file, "utf8"));
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL || dep.rpc);
  const owner = loadWallet(0, provider);

  const hsk = new ethers.Contract(dep.tokens.mHSK, artifact("MockERC20").abi, owner);
  const usdc = new ethers.Contract(dep.tokens.mUSDC, artifact("MockERC20").abi, owner);
  const amm = new ethers.Contract(dep.amm, artifact("SimpleAMM").abi, owner);

  // 1. Liquidity
  if ((await amm.totalShares()) === 0n) {
    await (await hsk.approve(dep.amm, LIQUIDITY_HSK)).wait();
    await (await usdc.approve(dep.amm, LIQUIDITY_USDC)).wait();
    await (await amm.addLiquidity(LIQUIDITY_HSK, LIQUIDITY_USDC)).wait();
    console.log(`liquidity added: ${ethers.formatEther(LIQUIDITY_HSK)} mHSK + ${ethers.formatEther(LIQUIDITY_USDC)} mUSDC`);
  } else {
    console.log("liquidity already present, skipped");
  }

  // 2. Vault capital
  if ((await usdc.balanceOf(dep.vault)) === 0n) {
    await (await usdc.transfer(dep.vault, VAULT_USDC)).wait();
    console.log(`vault funded with ${ethers.formatEther(VAULT_USDC)} mUSDC`);
  } else {
    console.log("vault already funded, skipped");
  }

  // 3. Market-maker inventory (both sides, so it can pump and crash)
  if ((await usdc.balanceOf(dep.marketMaker)) === 0n) {
    await (await usdc.transfer(dep.marketMaker, MM_USDC)).wait();
    console.log(`market maker funded with ${ethers.formatEther(MM_USDC)} mUSDC`);
  }
  if ((await hsk.balanceOf(dep.marketMaker)) === 0n) {
    await (await hsk.transfer(dep.marketMaker, MM_HSK)).wait();
    console.log(`market maker funded with ${ethers.formatEther(MM_HSK)} mHSK`);
  }

  const spot = await amm.getSpotPrice();
  console.log(`spot price: ${ethers.formatEther(spot)} mUSDC per mHSK`);
  console.log("seed complete");
}

main().catch((err) => {
  console.error("seed failed:", err.message);
  process.exit(1);
});

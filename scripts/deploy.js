// Deploy the Mandate contracts.
//   NETWORK=local   -> http://127.0.0.1:8545 (scripts/local-node.js), writes deployments/local.json
//   NETWORK=testnet -> https://testnet.hsk.xyz (chainId 133),        writes deployments/133.json
// RPC_URL overrides the RPC in both cases. Signers come from the
// wallet-manager key file (see scripts/wallets.js); keys are never printed.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");
const { loadWallet, addressOf } = require("./wallets");

const ROOT = path.join(__dirname, "..");
const E = (n) => ethers.parseEther(String(n));

// Default mandate for a fresh deployment (the cockpit chat can change it):
// max trade 10% of equity, max position 50%, stop-loss 8%, daily loss 5%, cooldown 10s.
const DEFAULT_MANDATE = [1000, 5000, 800, 500, 10];

function artifact(name) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", name + ".json"), "utf8"));
}

async function deployContract(name, signer, args = []) {
  const a = artifact(name);
  const factory = new ethers.ContractFactory(a.abi, a.bytecode, signer);
  const contract = await factory.deploy(...args);
  await contract.waitForDeployment();
  const address = await contract.getAddress();
  console.log(`  ${name}: ${address}`);
  return contract;
}

async function main() {
  const network = (process.env.NETWORK || "local").toLowerCase();
  const isTestnet = network === "testnet";
  const rpc = process.env.RPC_URL || (isTestnet ? "https://testnet.hsk.xyz" : "http://127.0.0.1:8545");
  const provider = new ethers.JsonRpcProvider(rpc);
  const { chainId } = await provider.getNetwork();
  const expected = isTestnet ? 133n : 31337n;
  if (chainId !== expected) {
    throw new Error(`chainId mismatch: RPC reports ${chainId}, expected ${expected} for NETWORK=${network}`);
  }

  const owner = loadWallet(0, provider);
  const agentAddress = addressOf(1);
  const marketMakerAddress = addressOf(2);
  const ownerBalance = await provider.getBalance(await owner.getAddress());
  console.log(`deploying on chainId ${chainId} via ${rpc}`);
  console.log(`  owner ${await owner.getAddress()} — native balance ${ethers.formatEther(ownerBalance)}`);
  if (ownerBalance === 0n) {
    throw new Error("owner has no native gas token; fund it from the faucet first");
  }

  const hsk = await deployContract("MockERC20", owner, ["Mock HSK", "mHSK", 18, E(1000000)]);
  const usdc = await deployContract("MockERC20", owner, ["Mock USDC", "mUSDC", 18, E(10000000)]);
  const amm = await deployContract("SimpleAMM", owner, [await hsk.getAddress(), await usdc.getAddress()]);
  const log = await deployContract("DecisionLog", owner, [agentAddress]);
  const vault = await deployContract("MandateVault", owner, [
    agentAddress,
    await amm.getAddress(),
    await hsk.getAddress(),
    await usdc.getAddress(),
    await log.getAddress(),
    ...DEFAULT_MANDATE,
  ]);
  await (await log.setVault(await vault.getAddress())).wait();
  console.log("  DecisionLog vault wired to MandateVault");

  const deployment = {
    network,
    chainId: Number(chainId),
    rpc,
    tokens: { mHSK: await hsk.getAddress(), mUSDC: await usdc.getAddress() },
    amm: await amm.getAddress(),
    decisionLog: await log.getAddress(),
    vault: await vault.getAddress(),
    owner: await owner.getAddress(),
    agent: agentAddress,
    marketMaker: marketMakerAddress,
    deployedAt: new Date().toISOString(),
  };
  const outFile = path.join(ROOT, "deployments", isTestnet ? "133.json" : "local.json");
  fs.writeFileSync(outFile, JSON.stringify(deployment, null, 2));
  console.log(`deployment written to deployments/${path.basename(outFile)}`);
}

main().catch((err) => {
  console.error("deploy failed:", err.message);
  process.exit(1);
});

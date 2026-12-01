// Compile all contracts in contracts/ with solc-js into artifacts/<Name>.json
// Usage: node scripts/compile.js
const fs = require("fs");
const path = require("path");
const solc = require("solc");

const ROOT = path.join(__dirname, "..");
const CONTRACTS_DIR = path.join(ROOT, "contracts");
const ARTIFACTS_DIR = path.join(ROOT, "artifacts");

function main() {
  const files = fs.readdirSync(CONTRACTS_DIR).filter((f) => f.endsWith(".sol"));
  const sources = {};
  for (const f of files) {
    sources[f] = { content: fs.readFileSync(path.join(CONTRACTS_DIR, f), "utf8") };
  }
  const input = {
    language: "Solidity",
    sources,
    settings: {
      // Paris target: no Cancun MCOPY / transient-storage opcodes, so the
      // bytecode runs on ganache's default fork and on HashKey Chain alike.
      evmVersion: "paris",
      optimizer: { enabled: true, runs: 200 },
      outputSelection: { "*": { "*": ["abi", "evm.bytecode.object"] } },
    },
  };
  const output = JSON.parse(solc.compile(JSON.stringify(input)));
  const errors = (output.errors || []).filter((e) => e.severity === "error");
  if (errors.length > 0) {
    for (const e of errors) console.error(e.formattedMessage);
    process.exit(1);
  }
  for (const e of output.errors || []) {
    if (e.severity === "warning") console.warn(e.formattedMessage.split("\n")[0]);
  }
  fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
  let count = 0;
  for (const [file, contracts] of Object.entries(output.contracts)) {
    for (const [name, c] of Object.entries(contracts)) {
      if (!c.evm.bytecode.object) continue; // interfaces have no bytecode
      const artifact = {
        contractName: name,
        source: file,
        abi: c.abi,
        bytecode: "0x" + c.evm.bytecode.object,
      };
      fs.writeFileSync(path.join(ARTIFACTS_DIR, name + ".json"), JSON.stringify(artifact, null, 2));
      count++;
      console.log(`compiled ${name} (${file}) — bytecode ${artifact.bytecode.length / 2 - 1} bytes`);
    }
  }
  console.log(`OK: ${count} contracts compiled into artifacts/`);
}

main();

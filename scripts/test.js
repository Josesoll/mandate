// Test entry point: compile, then run the suite on an in-process ganache EVM.
// Usage: node scripts/test.js   (or npm test)
const { execSync } = require("child_process");
const path = require("path");

execSync("node " + path.join(__dirname, "compile.js"), { stdio: "inherit" });
require("../test/mandate.test.js")
  .run()
  .then((ok) => process.exit(ok ? 0 : 1))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });

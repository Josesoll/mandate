# STATUS — Mandate (HSK Chain Horizon Hackathon)

_Last updated: 2026-11-30 (build start)_

## Environment (verified)
- node v24.22.1 · ethers 6.17.0 · solc 0.8.28 · ganache 7.9.2 — installed locally in this repo (npm registry reachable).
- Wallets (wallet-manager): #1 owner/deployer `0xDEA5B85A9F49459591Edd273d37D9A4F67A877a9` · #2 agent `0xd68AB3630C49a9f1D442559A6ED4060Af26f097e` · #3 market maker `0x0f00E5307a4decF828743279eEE208884BE5c09f`. Private keys are read only from `~/workspace/wallet-manager/private_wallets.json` (`private_keys.ethereum_bnb_polygon_hex`) inside deploy/node/seed code — never printed or committed.
- Toolchain choice: solc-js + ganache local EVM + ethers v6 custom scripts (no Hardhat) — spec-sanctioned ("scripts con EVM local"), zero extra dependency risk.

## Progress
- [x] Repo scaffold: git init, .gitignore (node_modules/.env/keys/artifacts/local deployment), package.json, deps installed.
- [ ] Contracts (MockERC20, SimpleAMM, DecisionLog, MandateVault) + compile script.
- [ ] Test suite (target ≥14) green.
- [ ] Deploy + seed + local-node scripts, proven on local EVM → deployments/local.json.
- [ ] Agent (loop, signals, reason generator, rogue mode) + market maker + HTTP API (/state, /decisions, /chat).
- [ ] Web cockpit (static, reads chain via RPC, chat box).
- [ ] End-to-end local demo verified: decision logged → swap → rogue attempt rejected on-chain → stop-loss close on MM crash.
- [ ] README.md (EN).
- [ ] Testnet deploy (chainId 133) — coordinated by the main agent once the faucet lands. NOT done here.

## Test results
_(pending)_

## Blockers
- None so far. Testnet HSK for wallets #1–#3 pending faucet (main agent).

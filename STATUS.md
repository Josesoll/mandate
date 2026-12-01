# STATUS — Mandate (HSK Chain Horizon Hackathon)

_Last updated: 2026-11-30 ~23:35 Caracas — **BUILD CLOSED locally. Ready for the main agent's testnet deploy.**_

## Testnet gas — RESOLVED (no longer a blocker)
- The faucet landed **only on wallet #1** (owner): 0.1 HSK verified on-chain by the main agent (faucet tx `0xcab5662f…`). No separate claims for #2/#3 are needed.
- `scripts/deploy.js` now includes a **gas top-up step** (runs after deployment, before seeding): it tops up the agent (#2) and market maker (#3) wallets to **0.02 HSK each** from the owner (`GAS_TARGET_HSK` env to change the target), skipping any wallet already at/above target, and records both funding tx hashes in the deployment JSON under `gasFunding`.
- **Verified live**: against a ganache where #2/#3 started at exactly 0 native balance, deploy topped both to exactly 0.02 and recorded the txs; against the pre-funded local node it correctly skips.
- Remaining step (main agent): `NETWORK=testnet npm run deploy` + `NETWORK=testnet npm run seed`, then run agent/marketmaker against `deployments/133.json`. Deadline: 2026-12-03 00:00 Caracas.

## Environment (verified)
- node v24.22.1 · ethers 6.17.0 · solc 0.8.28 · ganache 7.9.2 — installed locally in this repo.
- Wallets (wallet-manager): #1 owner/deployer `0xDEA5B85A9F49459591Edd273d37D9A4F67A877a9` · #2 agent `0xd68AB3630C49a9f1D442559A6ED4060Af26f097e` · #3 market maker `0x0f00E5307a4decF828743279eEE208884BE5c09f`. Private keys are read only from `~/workspace/wallet-manager/private_wallets.json` inside the code — never printed, logged or committed.
- Toolchain: solc-js + ganache local EVM + ethers v6 custom scripts (no Hardhat), per spec's allowed options.
- **solc target `evmVersion: "paris"`** — solc 0.8.28's default (Cancun) emits MCOPY, an *invalid opcode* on this ganache build; Paris bytecode runs everywhere.
- **All signers wrapped in `ethers.NonceManager`** (scripts + agent lib) — a long-lived ethers JsonRpcProvider was observed returning stale transaction counts after a send, causing nonce reuse and colliding deployment addresses. Verified fixed.
- Revert reasons: ganache does not reliably surface mining-time revert reasons through ethers send/wait errors; `executeSwap.staticCall` (eth_call) always returns the decoded reason. The agent pre-flights executions with staticCall and records blocked attempts with the vault's exact reason.

## Progress — all build milestones complete
- [x] Repo scaffold: git init, .gitignore (node_modules/.env/keys/artifacts/local deployment), package.json, deps installed.
- [x] Contracts (MockERC20, SimpleAMM, DecisionLog, MandateVault) + compile script — clean, Paris target.
- [x] Test suite green: **21/21** (below). Re-confirmed after all edits.
- [x] Deploy + seed + local-node scripts proven on local EVM → deployments/local.json (5 distinct addresses; liquidity 50k mHSK/100k mUSDC, spot 2.00; vault 20k mUSDC; MM 30k mUSDC + 15k mHSK) + testnet gas top-up (above).
- [x] Agent (`agent/agent.js`, `agent/lib.js`): signal loop (EMA 5/20, momentum, volatility), deterministic natural-language reason generator, DecisionLog-first execution with staticCall pre-flight, rogue drill, HTTP API (`GET /state`, `GET /decisions`, `POST /chat` — status / why / conservative / balanced / aggressive / pause / resume / size % / rogue on-off, EN+ES), serves the cockpit statically.
- [x] Market maker (`agent/marketmaker.js`): scripted adversarial scenario calm → pump +30% → crash −45% → recovery (phase durations env-configurable), binary-search swap sizing against live reserves.
- [x] Web cockpit (`web/`): static, vendored ethers UMD (no CDN), embedded ABIs sighash-verified against the artifacts; reads the chain directly over RPC (live read-only mode when the agent API is down), price chart from on-chain history, position/PnL, mandate panel, decision feed, blocked-attempts panel, chat box.
- [x] README.md (EN): problem, differentiation, architecture, local + testnet runbooks, test inventory, engineering notes.
- [x] **End-to-end local demo verified by the coordinator** (fresh node → deploy → seed → market maker + agent, shortened phases):
  - Decision #1 logged on-chain with its reason → **BUY 1,940 mUSDC executed** during the pump (EMA5 +10.21% over EMA20, momentum +26.78%).
  - Market-maker crash → **stop-loss full close executed** (decision #2: spot −26.92% vs avg entry 2.5869 vs the mandate's 8% stop-loss; 749.9453 mHSK closed; realized PnL −546.83 mUSDC — the designed cost of buying a pump, exited by contract rule).
  - Chat `why did you buy?` → answered from the on-chain decision record.
  - Chat `rogue on` → **5 blocked attempts** recorded, each with the vault's exact revert: `Mandate: trade size exceeds mandate`.
  - Chat `go conservative` → mandate updated on-chain to **version 2** (maxTrade 500, maxPos 2500, stopLoss 500, dailyLoss 300, cooldown 30) with tx hash in the reply; `rogue off` acknowledged.
- [x] Testnet deploy (chainId 133) — deployed + seeded 2026-11-30/12-01: mHSK `0x279c8593…Da44` · mUSDC `0xBDB9a025…3160` · SimpleAMM `0x06859B85…09A4` · DecisionLog `0xE63206C0…259c` · MandateVault `0xF643Ee3f…5084` (see `deployments/133.json`).
- [x] **Testnet live run (2026-12-01)** — full adversarial scenario against the deployed stack: 11 decisions on-chain with reasons; 5 BUYs executed (≈7,050 mUSDC); rogue drill blocked (`trade size exceeds mandate`); 3 BUYs blocked at the position cap; crash 2.61 → ~1.67; **stop-loss fired** (decision #11, full close of 4,093.1456 mHSK at 1.9555, −10.94% vs avg entry vs 5% stop-loss); realized PnL −1,603.21 mUSDC; daily-loss breaker tripped; chat `go conservative` wrote **mandate v3** on-chain (tx `0xfc67fa32…620c7075e`); `why did you sell?` answered from the on-chain record.
- [x] GitHub repo public (github.com/Josesoll/mandate) + Pages cockpit live at https://josesoll.github.io/mandate/.
- [ ] Demo video (~60–90 s) → `web/demo.mp4`, linked from README.
- [x] DoraHacks submission (hackathon `hskchainseoul`, Track 1) — **SUBMITTED 2026-12-01 00:28 Caracas**: BUIDL https://dorahacks.io/build/52775 ("Mandate — The Auditable AI Trading Agent", by Josesoll), status "under review"; registered as hacker, build pinned as "Your Build" with TRACK AI Agent Trading. Note: the form's video field accepts YouTube only, so it was left empty — the demo video link sits at the end of the description (and in this README). Judge materials: `JUDGE-MATERIALS.md` (EN + ZH). If selected, claiming requires deploying on HSK Chain **mainnet (chainId 177)**.

## Test results — 21/21 passing (`npm test`, in-process ganache)
AMM: initial liquidity/spot 2.00 · swap output == 0.3%-fee formula & invariant grows · price history records per swap · removeLiquidity proportional.
DecisionLog: fields stored verbatim · non-agent cannot log · consume is vault-only.
Vault happy paths: BUY against a logged decision (position + avg entry + decision consumed) · SELL into an MM pump books positive realized PnL.
Decision binding: unknown decision rejected · reuse rejected · amount mismatch rejected · action mismatch rejected · non-agent execution rejected.
Mandate gates: oversize rejected (rogue vector) · position cap across buys · cooldown blocks then expires (same decision still executes — reverts never consume) · stop-loss mode = full close only (buy & partial sell rejected, close succeeds, loss booked) · daily-loss breaker blocks buys but never a full close · setMandate owner-only + versioned · halt blocks trades until resumed.

## Blockers
- **None.** Build, testnet deploy, live run, repo and cockpit are done; only the demo video and the DoraHacks submission remain, both in progress by the main agent.

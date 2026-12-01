# MANDATE — The Auditable AI Trading Agent

**HSK Chain Horizon Hackathon · Track 1: AI Agent Trading**

An autonomous trading agent whose every move is *provable*. Before the agent
can move a single wei, it must write its decision — action, size, confidence,
and a natural-language reason — into an on-chain log. The vault that holds the
funds refuses any swap that does not point back to a fresh, matching,
pre-committed reason, and it enforces a **versioned risk mandate** (max trade
size, max position, stop-loss, daily-loss circuit breaker, cooldown, halt)
that the agent cannot override. If the agent goes rogue, the contract — not
the agent's good behaviour — stops it.

## Live demo (HashKey Chain testnet, chainId 133)

- **Cockpit (live, read-only, no wallet needed):** https://josesoll.github.io/mandate/
- **Demo video (82 s):** https://josesoll.github.io/mandate/web/demo.mp4
- **Explorer:** https://testnet-explorer.hskchain.net — the live run recorded **11 decisions** on-chain: 5 BUYs executed, a rogue drill and 3 position-cap breaches refused by the vault, a contract-enforced **stop-loss full close** (decision #11), the daily-loss breaker tripped, and mandate **v3** written from a chat command. Full record in `STATUS.md` and `JUDGE-MATERIALS.md` (EN + 中文).

## Why this is different

Plenty of hackathon agents trade. Plenty of vaults have risk limits. Mandate
is built around the piece nobody else showed: **an audit trail of reasoning**.

1. **Proof of reasoning, on-chain.** Every trade is preceded by a committed
   decision (`DecisionLog.logDecision`) with the *why* in plain language,
   generated from the live signal values. The vault consumes each decision
   exactly once, inside the same transaction as the swap. A judge can pick
   any trade and read the reason that was written *before* it happened.
2. **A conversational cockpit.** Ask the agent "why did you buy?" and it
   answers from its on-chain record. Order it in natural language — "go
   conservative", "cut the size in half", "pause" — and the order becomes a
   new on-chain version of the mandate, with the full version history as the
   audit trail of human instructions.
3. **A mandate, not a config file.** The risk policy lives in the vault
   contract, versioned (`MandateUpdated` events), set only by the owner. The
   agent's hot wallet can *propose* (via decisions) but never *dispose*.
4. **Rogue mode, for the demo.** Flip the drill on and the agent deliberately
   attempts an oversize trade. The vault rejects it on-chain; the blocked
   attempt — decision, reason, and the vault's exact revert reason — shows up
   in the cockpit's Blocked Attempts panel.
5. **An adversarial market maker.** A second bot runs a scripted market
   (calm → +30% pump → −45% crash → recovery) against the same AMM. When the
   crash breaches the mandate's stop-loss, the vault switches to close-only
   mode by itself, and the agent's only possible move is a full close.

## Architecture

```
            natural language                     ┌──────────────────┐
  user ───────────────────────►  chat (HTTP API)   │  MandateVault    │
  │                              │                  │  custody + the   │
  │  "why did you buy?"          ▼                  │  versioned       │
  │                       ┌─────────────┐  mandate  │  mandate         │
  └───────────────────────┤  AGENT      ├──────────►│                  │
        answers from the  │  signals →  │ execute-  └───────┬──────────┘
        on-chain record   │  decision → │ Swap              │ swaps
                          │  reason     │                   ▼
                          └──────┬──────┘           ┌──────────────────┐
                                 │ logDecision      │  SimpleAMM       │
                                 ▼                  │  x*y=k, 0.3% fee,│
                          ┌─────────────┐           │  price history   │
                          │ DecisionLog │           └───────┬──────────┘
                          │ (the proof) │                   ▲
                          └─────────────┘    adversarial    │
                                        ┌───────────────────┴──┐
                                        │  MARKET MAKER bot    │
                                        └──────────────────────┘
  web cockpit: reads the chain directly over RPC (works read-only for any
  judge), and talks to the agent API for chat + blocked attempts when live.
```

### Contracts (Solidity 0.8, original code, no OpenZeppelin)

| Contract | Role |
|---|---|
| `MockERC20` | Demo assets: `mHSK` and `mUSDC` (both 18 decimals). |
| `SimpleAMM` | Constant-product pool for the pair, 0.3% fee, plus a 256-entry on-chain price-history ring buffer the agent reads for signals. |
| `DecisionLog` | The proof-of-reasoning log. Agent-only writes; each entry is consumable exactly once, by the vault only. |
| `MandateVault` | Custody + enforcement. Validates decision ↔ execution binding, trade/position caps, cooldown, daily-loss breaker, stop-loss close-only mode, and the owner-set, versioned mandate. Tracks position, average entry, realized/unrealized PnL and equity at spot. |

### The agent (Node.js + ethers v6, no external APIs)

- Loop (default 10 s): reads the AMM price history, computes EMA 5/20,
  10-period momentum and volatility, scores a BUY / SELL / HOLD, sizes by
  confidence within the mandate's caps, and composes the reason from the
  actual numbers (deterministic templates — the demo never depends on an LLM
  or any third-party API).
- Executions are pre-flighted with `eth_call` (`staticCall`): if the vault
  would reject the swap, the agent records a **blocked attempt** with the
  vault's exact revert reason instead of wasting gas — that record feeds the
  cockpit panel.
- `agent/marketmaker.js` runs the adversarial scenario with its own wallet.
- The same process serves the cockpit API: `GET /state`, `GET /decisions`,
  `POST /chat` — and the static web cockpit itself.

### The cockpit (static HTML/CSS/JS, no build)

Price + chart (drawn from the on-chain price history), live position/PnL,
the current mandate in plain language, the decision feed with full reasons,
blocked attempts, and the chat box. With no backend at all it still works as
a **live read-only** dashboard straight from RPC — any judge can open it.

## Run the demo locally

Prerequisites: Node.js ≥ 20. Everything else is in `package.json`
(ethers, solc, ganache — a custom solc-js + ganache toolchain; no Hardhat).

```bash
npm install
npm test                 # 21 contract tests on an in-process ganache EVM

# terminal 1 — local chain with the three demo wallets pre-funded
npm run node             # scripts/local-node.js  (chainId 31337, :8545)

# terminal 2 — deploy + seed (liquidity, vault capital, market-maker funds)
npm run deploy           # writes deployments/local.json
npm run seed             # spot price starts at 2.00 mUSDC per mHSK

# terminal 3 — the market maker starts moving the price
npm run marketmaker

# terminal 4 — the agent (trading loop + API + cockpit on :8787)
npm run agent
# open http://127.0.0.1:8787
```

Demo script for judges: watch the agent log a reasoned decision and trade →
ask the chat **"why did you buy?"** → send **"rogue on"** and watch the vault
reject the oversize attempt → let the market maker reach its crash phase and
watch the stop-loss badge light up and the agent forced into a full close →
send **"go conservative"** and see the mandate bump to a new on-chain version.

Wallet roles: #1 owner/deployer, #2 agent hot wallet, #3 market maker.
Private keys are read at runtime from `~/workspace/wallet-manager/private_wallets.json`
and are never printed or committed (see `.gitignore`).

## Deploy to HashKey Chain testnet (chainId 133)

```bash
# the faucet only needs to fund the OWNER wallet (#1): the deploy script
# automatically tops up the agent (#2) and market maker (#3) wallets to
# 0.02 HSK each from the owner before seeding (GAS_TARGET_HSK to change it)
NETWORK=testnet npm run deploy   # writes deployments/133.json
NETWORK=testnet npm run seed
RPC_URL=https://testnet.hsk.xyz DEPLOYMENT_FILE=deployments/133.json npm run agent
```

| Network | Mock HSK | Mock USDC | SimpleAMM | DecisionLog | MandateVault |
|---|---|---|---|---|---|
| Local (31337) | see `deployments/local.json` (regenerated per run) | | | | |
| Testnet (133) | `0x279c8593…Da44` | `0xBDB9a025…3160` | `0x06859B85…09A4` | `0xE63206C0…259c` | `0xF643Ee3f…5084` |

## Tests

`npm test` — 21 cases, all passing, covering: AMM math (0.3% fee formula,
invariant growth, price history, proportional liquidity removal);
DecisionLog access control and storage; the vault's decision binding
(unknown / reused / amount-mismatched / action-mismatched decisions all
rejected; non-agent execution rejected); every mandate gate (oversize,
position cap, cooldown, stop-loss close-only, daily-loss breaker that never
blocks a full close, halt); owner-only versioned mandate updates; and the
happy paths (a buy against a logged decision, a profitable sell into a
market-maker pump, realized PnL).

## Engineering notes

- **EVM target `paris`.** solc 0.8.28 defaults to Cancun, whose `MCOPY`
  opcode is invalid on some local EVM builds; the Paris target runs
  everywhere, including HashKey Chain.
- **NonceManager everywhere.** A long-lived ethers `JsonRpcProvider` was
  observed returning stale transaction counts after a send, causing nonce
  reuse; every signer in this repo is wrapped in `ethers.NonceManager`.
- **Reverts don't consume decisions.** A blocked execution leaves its
  DecisionLog entry unused, so the audit trail distinguishes *attempts* from
  *executions* — and the same decision can execute once the blocker clears
  (e.g. after a halt is lifted).
- **The breaker never traps funds.** Both the stop-loss mode and the daily
  circuit breaker exempt a full-position close: risk-reducing exits are
  always possible (unless the owner has halted trading entirely).

## License

MIT — built for the HSK Chain Horizon Hackathon (Seoul), Track 1.

# Mandate — Judge Materials / 评审材料

## ENGLISH

### One-liner
**Mandate** is an AI trading agent you can audit like a fund manager: every decision is written on-chain *with its reason* before any money moves, and a vault contract enforces the owner's mandate — the agent literally cannot trade outside it, even if it goes rogue.

### The problem
AI trading agents are black boxes holding real keys. If the model hallucinates, gets prompt-injected, or the operator lies, nothing on-chain proves what the agent intended or why it traded.

### What Mandate does differently
1. **Proof-of-reasoning.** The agent writes every decision — action, amounts, and a plain-language reason — to the `DecisionLog` contract *before* executing. The vault refuses any swap that does not consume a matching, unused decision. Intent is public and precedes execution, always.
2. **A mandate the agent cannot break.** Risk limits live in the vault as a versioned on-chain policy (per-trade cap, position cap, stop-loss, daily-loss breaker, cooldown, halt). The agent's key can only *propose*; the contract decides. A compromised or buggy agent hits a wall, not the funds.
3. **Talk to it.** The cockpit chat answers from the on-chain record — *"why did you sell?"* returns the exact logged reason — and turns *"go conservative"* into a new signed mandate version on-chain.
4. **Rogue-mode drill.** A built-in self-test: the agent deliberately attempts a 3× oversized trade, and the vault's rejection is recorded live. Enforcement you can watch, not a claim in a README.
5. **An adversarial market maker** ships with the demo (calm → pump +30% → crash −45% → recovery), so anyone can replay the scenario and watch the contract-enforced stop-loss fire.

### Live proof — HashKey Chain testnet (chainId 133), 2026-12-01
- **11 decisions** recorded on-chain, each with its reason, before execution.
- **5 BUYs executed** (≈7,050 mUSDC deployed) on EMA/momentum signals.
- **Rogue drill BLOCKED** by the vault: `Mandate: trade size exceeds mandate`.
- **3 more BUYs BLOCKED** at the position cap: `Mandate: position cap exceeded`.
- **Stop-loss fired**: full close of 4,093.1456 mHSK (decision #11) — *"spot 1.9555 is −10.94% vs average entry 2.1958, breaching the mandate stop-loss of 5.00%"* — reason stored on-chain.
- Realized PnL −1,603.21 mUSDC; the **daily-loss breaker tripped** and halted further trading, exactly as the mandate requires.
- Owner then said *"go conservative"* in chat → **mandate v3** written on-chain (tx `0xfc67fa32…620c7075e`).
- Automated test suite: **21/21 passing**.

### Contracts (testnet, chainId 133)
| Contract | Address |
|---|---|
| MandateVault | `0xF643Ee3f915eb94236fA789A50654f9Fa7305084` |
| DecisionLog | `0xE63206C05FfB82d7E54b49c43611Ea95a364259c` |
| SimpleAMM | `0x06859B85F665e55170d196C4AB7D4D187B1309A4` |
| mUSDC | `0xBDB9a025A47E9Df49Cc6501316081A9FC83F3160` |
| mHSK | `0x279c8593f48e8C7d76232677d53E0328e24Dda44` |

Explorer: https://testnet-explorer.hskchain.net · Cockpit (live, read-only, no wallet needed): https://josesoll.github.io/mandate/ · Code: https://github.com/Josesoll/mandate

### Why it matters beyond the hackathon
Give the agent a mandate and it can run a treasury, a market-making desk, or a family's savings strategy — with an audit trail a regulator, a DAO, or a spouse can read. Mandate turns "trust the agent" into "verify the agent".

---

## 中文

### 一句话介绍
**Mandate（授权）** 是一个可以像审计基金经理一样审计的 AI 交易代理：每一个决策在资金移动之前，都会连同其理由一起写入链上；同时，金库合约强制执行所有者的授权范围——即使代理失控，也无法越界交易。

### 问题所在
AI 交易代理是持有真实私钥的黑箱。如果模型产生幻觉、被提示注入攻击，或运营者撒谎，链上没有任何证据能证明代理的意图以及它为何交易。

### Mandate 的不同之处
1. **推理证明（Proof-of-reasoning）。** 代理在执行之前，先将每个决策——动作、金额和通俗语言写成的理由——写入 `DecisionLog` 合约。任何不消耗一条匹配且未使用过的决策记录的兑换，金库都会拒绝。意图先于执行，永远公开可查。
2. **代理无法打破的授权。** 风险限额以版本化的链上策略形式存放在金库中（单笔上限、仓位上限、止损、单日亏损熔断、冷却时间、停机）。代理的私钥只能*提议*，由合约*决定*。被攻破或出现 bug 的代理撞上的是墙，而不是资金。
3. **可以和它对话。** 驾驶舱聊天基于链上记录回答问题——问*"你为什么卖出？"*，返回的正是链上记录的原话理由；说一句*"改保守一点"*，就会在链上生成新版本的授权并签名生效。
4. **失控演练（Rogue-mode drill）。** 内置自检：代理故意尝试一笔 3 倍超限的交易，金库的拒绝会被实时记录下来。执行力看得见，不是 README 里的口号。
5. **对抗性做市商** 随演示一同提供（平稳 → 拉升 +30% → 暴跌 −45% → 恢复），任何人都可以重放该场景，亲眼看到合约强制止损被触发。

### 链上实证 — HashKey Chain 测试网（chainId 133），2026-12-01
- **11 条决策**在执行前连同理由写入链上。
- **5 笔买入成交**（约 7,050 mUSDC），基于 EMA/动量信号。
- **失控演练被金库拦截**：`Mandate: trade size exceeds mandate`（交易规模超出授权）。
- **另有 3 笔买入在仓位上限处被拦截**：`Mandate: position cap exceeded`（仓位超出上限）。
- **止损触发**：全额平仓 4,093.1456 mHSK（决策 #11）——*"现价 1.9555 较平均入场价 2.1958 下跌 −10.94%，突破授权规定的 5.00% 止损线"*——理由已存入链上。
- 已实现盈亏 −1,603.21 mUSDC；**单日亏损熔断随即触发**，按授权要求停止后续交易。
- 所有者随后在聊天中说*"go conservative（改保守）"* → **授权 v3** 写入链上（交易 `0xfc67fa32…620c7075e`）。
- 自动化测试套件：**21/21 全部通过**。

### 合约地址（测试网，chainId 133）
| 合约 | 地址 |
|---|---|
| MandateVault（金库） | `0xF643Ee3f915eb94236fA789A50654f9Fa7305084` |
| DecisionLog（决策日志） | `0xE63206C05FfB82d7E54b49c43611Ea95a364259c` |
| SimpleAMM | `0x06859B85F665e55170d196C4AB7D4D187B1309A4` |
| mUSDC | `0xBDB9a025A47E9Df49Cc6501316081A9FC83F3160` |
| mHSK | `0x279c8593f48e8C7d76232677d53E0328e24Dda44` |

浏览器：https://testnet-explorer.hskchain.net · 驾驶舱（实时、只读、无需钱包）：https://josesoll.github.io/mandate/ · 代码：https://github.com/Josesoll/mandate

### 超越黑客松的意义
给代理一份授权，它就能管理金库、做市台或一个家庭的储蓄策略——并留下一条监管者、DAO 或家人都能读懂的审计轨迹。Mandate 把"信任代理"变成了"验证代理"。

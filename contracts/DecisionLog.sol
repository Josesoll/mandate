// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @title DecisionLog — the agent's on-chain proof of reasoning.
/// @notice Before the vault will move a single wei, the agent must write its
///         decision here: what it wants to do, for how much, how confident it
///         is, and *why* — in plain language. Each entry can be consumed by
///         exactly one vault execution, which makes the whole audit trail
///         tamper-evident: every trade on-chain points back to a reason that
///         was committed before the trade happened.
contract DecisionLog {
    uint8 public constant ACTION_BUY = 0;
    uint8 public constant ACTION_SELL = 1;

    address public owner;
    address public agent;
    address public vault;

    struct Decision {
        uint8 action; // ACTION_BUY or ACTION_SELL
        uint256 amountIn; // amount the agent intends to spend (input token units)
        string reason; // natural-language rationale, committed pre-trade
        uint16 confidenceBps; // agent confidence, 0–10000
        uint256 timestamp;
        bool used; // consumed by a vault execution
        bool exists;
    }

    mapping(uint256 => Decision) private _decisions;
    uint256 public nextId = 1;

    event DecisionLogged(
        uint256 indexed id,
        uint8 action,
        uint256 amountIn,
        uint16 confidenceBps,
        string reason
    );
    event DecisionConsumed(uint256 indexed id);
    event AgentUpdated(address indexed newAgent);
    event VaultUpdated(address indexed newVault);

    modifier onlyOwner() {
        require(msg.sender == owner, "DecisionLog: not owner");
        _;
    }

    modifier onlyAgent() {
        require(msg.sender == agent, "DecisionLog: not agent");
        _;
    }

    constructor(address _agent) {
        owner = msg.sender;
        agent = _agent;
    }

    function setAgent(address _agent) external onlyOwner {
        agent = _agent;
        emit AgentUpdated(_agent);
    }

    function setVault(address _vault) external onlyOwner {
        vault = _vault;
        emit VaultUpdated(_vault);
    }

    /// @notice Commit a decision before executing it. Only the agent may log.
    /// @return id The decision id the vault will require for the matching swap.
    function logDecision(
        uint8 action,
        uint256 amountIn,
        string calldata reason,
        uint16 confidenceBps
    ) external onlyAgent returns (uint256 id) {
        require(action == ACTION_BUY || action == ACTION_SELL, "DecisionLog: bad action");
        require(amountIn > 0, "DecisionLog: zero amount");
        require(confidenceBps <= 10000, "DecisionLog: confidence out of range");
        id = nextId++;
        Decision storage d = _decisions[id];
        d.action = action;
        d.amountIn = amountIn;
        d.reason = reason;
        d.confidenceBps = confidenceBps;
        d.timestamp = block.timestamp;
        d.used = false;
        d.exists = true;
        emit DecisionLogged(id, action, amountIn, confidenceBps, reason);
    }

    /// @notice Mark a decision as consumed. Only the vault may call this, and
    ///         it happens inside the same transaction as the swap itself.
    function consume(uint256 id) external {
        require(msg.sender == vault, "DecisionLog: not vault");
        Decision storage d = _decisions[id];
        require(d.exists, "DecisionLog: unknown decision");
        require(!d.used, "DecisionLog: already used");
        d.used = true;
        emit DecisionConsumed(id);
    }

    /// @notice Lightweight view used by the vault to validate an execution.
    function peek(uint256 id)
        external
        view
        returns (uint8 action, uint256 amountIn, bool used, bool exists)
    {
        Decision storage d = _decisions[id];
        return (d.action, d.amountIn, d.used, d.exists);
    }

    function getDecision(uint256 id)
        external
        view
        returns (
            uint8 action,
            uint256 amountIn,
            string memory reason,
            uint16 confidenceBps,
            uint256 timestamp,
            bool used,
            bool exists
        )
    {
        Decision storage d = _decisions[id];
        return (d.action, d.amountIn, d.reason, d.confidenceBps, d.timestamp, d.used, d.exists);
    }

    function decisionCount() external view returns (uint256) {
        return nextId - 1;
    }
}

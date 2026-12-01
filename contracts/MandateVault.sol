// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IVaultERC20 {
    function transfer(address to, uint256 value) external returns (bool);
    function approve(address spender, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

interface IVaultAMM {
    function swap(address tokenIn, uint256 amountIn, uint256 minOut) external returns (uint256 amountOut);
    function getSpotPrice() external view returns (uint256 price);
    function getAmountOut(address tokenIn, uint256 amountIn) external view returns (uint256);
}

interface IVaultDecisionLog {
    function peek(uint256 id) external view returns (uint8 action, uint256 amountIn, bool used, bool exists);
    function consume(uint256 id) external;
}

/// @title MandateVault — custody + a versioned, on-chain risk mandate.
/// @notice The vault holds the funds; the agent holds *no* unilateral power
///         over them. Every swap must (a) reference a fresh, matching entry
///         in the DecisionLog — the agent's pre-committed reasoning — and
///         (b) fit inside the current Mandate: max trade size, max position,
///         cooldown, a daily-loss circuit breaker and a stop-loss mode in
///         which only full-position closes are allowed. The mandate itself
///         is versioned on-chain, so every policy change is part of the
///         audit trail. An agent that goes rogue is stopped by the contract,
///         not by its own good behaviour.
contract MandateVault {
    uint8 public constant DIRECTION_BUY = 0; // spend quote, receive base
    uint8 public constant DIRECTION_SELL = 1; // spend base, receive quote

    address public owner;
    address public agent;

    IVaultERC20 public immutable tokenBase; // mHSK
    IVaultERC20 public immutable tokenQuote; // mUSDC
    IVaultAMM public immutable amm;
    IVaultDecisionLog public immutable decisionLog;

    struct Mandate {
        uint16 maxTradeBps; // max value of one trade, % of equity
        uint16 maxPositionBps; // max position value, % of equity
        uint16 stopLossBps; // drawdown from avg entry that triggers close-only mode
        uint16 dailyLossLimitBps; // equity drawdown within a day that trips the breaker
        uint32 cooldownSec; // min seconds between trades
        bool tradingHalted;
        uint32 version;
    }

    Mandate private _mandate;

    uint256 public positionBase; // base-token amount of the open position
    uint256 public avgEntryPrice; // 1e18-scaled quote per base
    int256 public realizedPnl; // quote units, signed
    uint256 public lastTradeAt;

    uint256 private _currentDay; // block.timestamp / 1 days of the first trade that day
    uint256 public dayStartEquity; // equity snapshot at the first trade of the day

    event TradeExecuted(
        uint256 indexed decisionId,
        uint8 direction,
        uint256 amountIn,
        uint256 amountOut,
        uint256 spotPriceAfter
    );
    event MandateUpdated(
        uint32 version,
        uint16 maxTradeBps,
        uint16 maxPositionBps,
        uint16 stopLossBps,
        uint16 dailyLossLimitBps,
        uint32 cooldownSec,
        bool tradingHalted
    );
    event TradingHalted(bool halted);
    event AgentUpdated(address indexed newAgent);

    modifier onlyOwner() {
        require(msg.sender == owner, "Mandate: not owner");
        _;
    }

    modifier onlyAgent() {
        require(msg.sender == agent, "Mandate: not agent");
        _;
    }

    constructor(
        address _agent,
        address _amm,
        address _tokenBase,
        address _tokenQuote,
        address _decisionLog,
        uint16 maxTradeBps,
        uint16 maxPositionBps,
        uint16 stopLossBps,
        uint16 dailyLossLimitBps,
        uint32 cooldownSec
    ) {
        owner = msg.sender;
        agent = _agent;
        amm = IVaultAMM(_amm);
        tokenBase = IVaultERC20(_tokenBase);
        tokenQuote = IVaultERC20(_tokenQuote);
        decisionLog = IVaultDecisionLog(_decisionLog);
        _mandate = Mandate(maxTradeBps, maxPositionBps, stopLossBps, dailyLossLimitBps, cooldownSec, false, 1);
        emit MandateUpdated(1, maxTradeBps, maxPositionBps, stopLossBps, dailyLossLimitBps, cooldownSec, false);
    }

    // ---------- mandate administration (owner) ----------

    function setMandate(
        uint16 maxTradeBps,
        uint16 maxPositionBps,
        uint16 stopLossBps,
        uint16 dailyLossLimitBps,
        uint32 cooldownSec,
        bool tradingHalted
    ) external onlyOwner {
        require(maxTradeBps <= 10000 && maxPositionBps <= 10000, "Mandate: bps out of range");
        require(stopLossBps < 10000 && dailyLossLimitBps < 10000, "Mandate: bps out of range");
        bool wasHalted = _mandate.tradingHalted;
        _mandate.maxTradeBps = maxTradeBps;
        _mandate.maxPositionBps = maxPositionBps;
        _mandate.stopLossBps = stopLossBps;
        _mandate.dailyLossLimitBps = dailyLossLimitBps;
        _mandate.cooldownSec = cooldownSec;
        _mandate.tradingHalted = tradingHalted;
        _mandate.version += 1;
        emit MandateUpdated(
            _mandate.version, maxTradeBps, maxPositionBps, stopLossBps, dailyLossLimitBps, cooldownSec, tradingHalted
        );
        if (tradingHalted != wasHalted) emit TradingHalted(tradingHalted);
    }

    function setHalted(bool halted) external onlyOwner {
        if (_mandate.tradingHalted != halted) {
            _mandate.tradingHalted = halted;
            _mandate.version += 1;
            emit MandateUpdated(
                _mandate.version,
                _mandate.maxTradeBps,
                _mandate.maxPositionBps,
                _mandate.stopLossBps,
                _mandate.dailyLossLimitBps,
                _mandate.cooldownSec,
                halted
            );
            emit TradingHalted(halted);
        }
    }

    function setAgent(address _agent) external onlyOwner {
        agent = _agent;
        emit AgentUpdated(_agent);
    }

    function withdraw(address token, uint256 amount) external onlyOwner {
        require(IVaultERC20(token).transfer(owner, amount), "Mandate: withdraw failed");
    }

    // ---------- views ----------

    function getMandate()
        external
        view
        returns (
            uint16 maxTradeBps,
            uint16 maxPositionBps,
            uint16 stopLossBps,
            uint16 dailyLossLimitBps,
            uint32 cooldownSec,
            bool tradingHalted,
            uint32 version
        )
    {
        Mandate storage m = _mandate;
        return (
            m.maxTradeBps, m.maxPositionBps, m.stopLossBps, m.dailyLossLimitBps, m.cooldownSec, m.tradingHalted,
            m.version
        );
    }

    function equity() public view returns (uint256) {
        return _equityAt(amm.getSpotPrice());
    }

    function _equityAt(uint256 price) internal view returns (uint256) {
        uint256 quoteBal = tokenQuote.balanceOf(address(this));
        uint256 baseBal = tokenBase.balanceOf(address(this));
        return quoteBal + (baseBal * price) / 1e18;
    }

    function positionValue() public view returns (uint256) {
        return (positionBase * amm.getSpotPrice()) / 1e18;
    }

    function unrealizedPnl() public view returns (int256) {
        if (positionBase == 0) return 0;
        uint256 valueNow = positionValue();
        uint256 costBasis = (positionBase * avgEntryPrice) / 1e18;
        return int256(valueNow) - int256(costBasis);
    }

    function stopLossActive() public view returns (bool) {
        if (positionBase == 0 || avgEntryPrice == 0) return false;
        return _stopLossAt(amm.getSpotPrice());
    }

    function _stopLossAt(uint256 price) internal view returns (bool) {
        if (positionBase == 0 || avgEntryPrice == 0) return false;
        uint256 floorPrice = (avgEntryPrice * (10000 - _mandate.stopLossBps)) / 10000;
        return price <= floorPrice;
    }

    /// @notice True when today's equity drawdown has reached the daily limit.
    ///         The snapshot is taken at the first trade of each day, so this
    ///         only reports true once trading has started today.
    function dailyBreakerActive() public view returns (bool) {
        if (dayStartEquity == 0) return false;
        if (block.timestamp / 1 days != _currentDay) return false;
        uint256 limit = (dayStartEquity * (10000 - _mandate.dailyLossLimitBps)) / 10000;
        return equity() <= limit;
    }

    // ---------- trading (agent, mandate-gated) ----------

    /// @notice Execute a swap previously committed in the DecisionLog.
    /// @param decisionId Id of an unused decision whose action and amountIn
    ///        must match this call exactly.
    /// @param direction DIRECTION_BUY (spend quote) or DIRECTION_SELL (spend base).
    function executeSwap(uint256 decisionId, uint8 direction, uint256 amountIn, uint256 minOut)
        external
        onlyAgent
        returns (uint256 amountOut)
    {
        require(direction == DIRECTION_BUY || direction == DIRECTION_SELL, "Mandate: bad direction");
        require(amountIn > 0, "Mandate: zero amount");

        // 1. The decision must exist, be fresh, and match this execution.
        (uint8 dAction, uint256 dAmount, bool dUsed, bool dExists) = decisionLog.peek(decisionId);
        require(dExists, "Mandate: unknown decision");
        require(!dUsed, "Mandate: decision already used");
        require(dAction == direction, "Mandate: decision action mismatch");
        require(dAmount == amountIn, "Mandate: decision amount mismatch");

        // 2. Global halt and cooldown.
        require(!_mandate.tradingHalted, "Mandate: trading halted");
        require(block.timestamp >= lastTradeAt + _mandate.cooldownSec, "Mandate: cooldown active");

        uint256 price = amm.getSpotPrice();
        uint256 eq = _equityAt(price);

        // A full close of the position is risk-reducing: the stop-loss mode
        // and the daily breaker never block it, and it is exempt from the
        // per-trade size cap. Everything else is gated by both protections.
        bool isFullClose = direction == DIRECTION_SELL && positionBase > 0 && amountIn == positionBase;

        // 3. Daily-loss circuit breaker.
        if (_currentDay == block.timestamp / 1 days && dayStartEquity > 0) {
            uint256 limit = (dayStartEquity * (10000 - _mandate.dailyLossLimitBps)) / 10000;
            require(eq > limit || isFullClose, "Mandate: daily loss limit reached");
        }

        // 4. Stop-loss mode: close only.
        if (_stopLossAt(price)) {
            require(isFullClose, "Mandate: stop-loss active, close only");
        }

        // 5. Size and position caps (full closes exempt from the trade cap).
        if (direction == DIRECTION_BUY) {
            require(amountIn * 10000 <= eq * _mandate.maxTradeBps || isFullClose, "Mandate: trade size exceeds mandate");
            uint256 estOut = amm.getAmountOut(address(tokenQuote), amountIn);
            uint256 newPositionValue = ((positionBase + estOut) * price) / 1e18;
            require(newPositionValue * 10000 <= eq * _mandate.maxPositionBps, "Mandate: position cap exceeded");
            require(tokenQuote.balanceOf(address(this)) >= amountIn, "Mandate: insufficient quote balance");
        } else {
            require(amountIn <= positionBase, "Mandate: sell exceeds position");
            uint256 tradeValue = (amountIn * price) / 1e18;
            require(tradeValue * 10000 <= eq * _mandate.maxTradeBps || isFullClose, "Mandate: trade size exceeds mandate");
        }

        // All gates passed: consume the decision inside this same transaction
        // so a decision can never be replayed, then snapshot the day if this
        // is its first trade.
        decisionLog.consume(decisionId);
        if (_currentDay != block.timestamp / 1 days) {
            _currentDay = block.timestamp / 1 days;
            dayStartEquity = eq;
        }
        lastTradeAt = block.timestamp;

        // 6. Execute on the AMM and settle the position accounting.
        if (direction == DIRECTION_BUY) {
            require(tokenQuote.approve(address(amm), amountIn), "Mandate: approve failed");
            amountOut = amm.swap(address(tokenQuote), amountIn, minOut);
            uint256 execPrice = (amountIn * 1e18) / amountOut;
            uint256 newPosition = positionBase + amountOut;
            avgEntryPrice = (positionBase * avgEntryPrice + amountOut * execPrice) / newPosition;
            positionBase = newPosition;
        } else {
            uint256 costBasis = (amountIn * avgEntryPrice) / 1e18;
            require(tokenBase.approve(address(amm), amountIn), "Mandate: approve failed");
            amountOut = amm.swap(address(tokenBase), amountIn, minOut);
            realizedPnl += int256(amountOut) - int256(costBasis);
            positionBase -= amountIn;
            if (positionBase == 0) avgEntryPrice = 0;
        }

        emit TradeExecuted(decisionId, direction, amountIn, amountOut, amm.getSpotPrice());
    }
}

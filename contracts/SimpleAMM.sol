// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IERC20Minimal {
    function transfer(address to, uint256 value) external returns (bool);
    function transferFrom(address from, address to, uint256 value) external returns (bool);
    function balanceOf(address account) external view returns (uint256);
}

/// @title SimpleAMM — constant-product (x*y=k) pool for the mHSK/mUSDC pair.
/// @notice Original implementation for the Mandate hackathon build. Charges a
///         0.3% swap fee that stays in the pool. Every state-changing call
///         records the spot price into a 256-entry ring buffer so agents (and
///         judges) can read an on-chain price history for signals.
contract SimpleAMM {
    uint256 public constant FEE_NUMERATOR = 997; // 0.3% fee
    uint256 public constant FEE_DENOMINATOR = 1000;
    uint256 public constant HISTORY_SIZE = 256;

    IERC20Minimal public immutable tokenA; // base asset  (mHSK)
    IERC20Minimal public immutable tokenB; // quote asset (mUSDC)

    uint256 public reserveA;
    uint256 public reserveB;

    uint256 public totalShares;
    mapping(address => uint256) public shareBalance;

    uint256[HISTORY_SIZE] private _priceRing;
    uint256[HISTORY_SIZE] private _blockRing;
    uint256 private _ringHead; // next write position
    uint256 public historyLength;

    event LiquidityAdded(address indexed provider, uint256 amountA, uint256 amountB, uint256 shares);
    event LiquidityRemoved(address indexed provider, uint256 amountA, uint256 amountB, uint256 shares);
    event Swap(address indexed trader, address indexed tokenIn, uint256 amountIn, uint256 amountOut);

    constructor(address _tokenA, address _tokenB) {
        require(_tokenA != address(0) && _tokenB != address(0), "AMM: zero token");
        require(_tokenA != _tokenB, "AMM: identical tokens");
        tokenA = IERC20Minimal(_tokenA);
        tokenB = IERC20Minimal(_tokenB);
    }

    // ---------- liquidity ----------

    function addLiquidity(uint256 amountA, uint256 amountB) external returns (uint256 shares) {
        require(amountA > 0 && amountB > 0, "AMM: zero amount");
        require(tokenA.transferFrom(msg.sender, address(this), amountA), "AMM: transfer A failed");
        require(tokenB.transferFrom(msg.sender, address(this), amountB), "AMM: transfer B failed");

        if (totalShares == 0) {
            shares = _sqrt(amountA * amountB);
        } else {
            uint256 sharesA = (amountA * totalShares) / reserveA;
            uint256 sharesB = (amountB * totalShares) / reserveB;
            shares = sharesA < sharesB ? sharesA : sharesB;
        }
        require(shares > 0, "AMM: zero shares");

        reserveA += amountA;
        reserveB += amountB;
        totalShares += shares;
        shareBalance[msg.sender] += shares;
        _recordPrice();
        emit LiquidityAdded(msg.sender, amountA, amountB, shares);
    }

    function removeLiquidity(uint256 shares) external returns (uint256 amountA, uint256 amountB) {
        require(shares > 0 && shareBalance[msg.sender] >= shares, "AMM: insufficient shares");
        amountA = (shares * reserveA) / totalShares;
        amountB = (shares * reserveB) / totalShares;
        shareBalance[msg.sender] -= shares;
        totalShares -= shares;
        reserveA -= amountA;
        reserveB -= amountB;
        require(tokenA.transfer(msg.sender, amountA), "AMM: transfer A failed");
        require(tokenB.transfer(msg.sender, amountB), "AMM: transfer B failed");
        _recordPrice();
        emit LiquidityRemoved(msg.sender, amountA, amountB, shares);
    }

    // ---------- swapping ----------

    /// @notice Pure quote for a swap against given reserves (fee included).
    function quoteAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        public
        pure
        returns (uint256)
    {
        if (amountIn == 0 || reserveIn == 0 || reserveOut == 0) return 0;
        uint256 amountInWithFee = amountIn * FEE_NUMERATOR;
        return (reserveOut * amountInWithFee) / (reserveIn * FEE_DENOMINATOR + amountInWithFee);
    }

    function getAmountOut(address tokenIn, uint256 amountIn) public view returns (uint256) {
        if (tokenIn == address(tokenA)) return quoteAmountOut(amountIn, reserveA, reserveB);
        if (tokenIn == address(tokenB)) return quoteAmountOut(amountIn, reserveB, reserveA);
        return 0;
    }

    function swap(address tokenIn, uint256 amountIn, uint256 minOut) external returns (uint256 amountOut) {
        require(amountIn > 0, "AMM: zero amount");
        bool inIsA = tokenIn == address(tokenA);
        require(inIsA || tokenIn == address(tokenB), "AMM: token not in pair");

        (IERC20Minimal tokenInContract, IERC20Minimal tokenOutContract) =
            inIsA ? (tokenA, tokenB) : (tokenB, tokenA);
        (uint256 reserveIn, uint256 reserveOut) = inIsA ? (reserveA, reserveB) : (reserveB, reserveA);

        require(tokenInContract.transferFrom(msg.sender, address(this), amountIn), "AMM: transfer in failed");
        amountOut = quoteAmountOut(amountIn, reserveIn, reserveOut);
        require(amountOut >= minOut, "AMM: slippage exceeds minOut");
        require(amountOut < reserveOut, "AMM: insufficient liquidity");

        if (inIsA) {
            reserveA += amountIn;
            reserveB -= amountOut;
        } else {
            reserveB += amountIn;
            reserveA -= amountOut;
        }
        require(tokenOutContract.transfer(msg.sender, amountOut), "AMM: transfer out failed");
        _recordPrice();
        emit Swap(msg.sender, tokenIn, amountIn, amountOut);
    }

    // ---------- price ----------

    /// @notice Spot price of tokenA denominated in tokenB, scaled by 1e18.
    function getSpotPrice() public view returns (uint256) {
        require(reserveA > 0, "AMM: no liquidity");
        return (reserveB * 1e18) / reserveA;
    }

    function _recordPrice() internal {
        if (reserveA == 0) return;
        _priceRing[_ringHead] = (reserveB * 1e18) / reserveA;
        _blockRing[_ringHead] = block.number;
        _ringHead = (_ringHead + 1) % HISTORY_SIZE;
        if (historyLength < HISTORY_SIZE) historyLength++;
    }

    /// @notice The latest `count` recorded prices (oldest first) with their block numbers.
    function getPriceHistory(uint256 count)
        external
        view
        returns (uint256[] memory prices, uint256[] memory blocks)
    {
        uint256 n = count < historyLength ? count : historyLength;
        prices = new uint256[](n);
        blocks = new uint256[](n);
        for (uint256 i = 0; i < n; i++) {
            // walk backwards from the newest entry, then fill in order
            uint256 back = n - 1 - i;
            uint256 idx = (_ringHead + HISTORY_SIZE - 1 - back) % HISTORY_SIZE;
            prices[i] = _priceRing[idx];
            blocks[i] = _blockRing[idx];
        }
    }

    function _sqrt(uint256 y) internal pure returns (uint256 z) {
        if (y > 3) {
            z = y;
            uint256 x = y / 2 + 1;
            while (x < z) {
                z = x;
                x = (y / x + x) / 2;
            }
        } else if (y != 0) {
            z = 1;
        }
    }
}

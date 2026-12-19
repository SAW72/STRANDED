// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RollingWindowCaps
/// @notice Spoke-isolated per-token per-tx cap and a 24-hour cap stored in a
///         fixed 24-slot hourly ring buffer. Slot `hourIndex % 24` holds the
///         total charged during that hour. A bucket counts while
///         `bucket.hourIndex <= currentHour` and `currentHour - bucket.hourIndex < 24`.
///         At hour index + 24 the bucket drops out. Gas is O(24): no list and no prune.
library RollingWindowCaps {
    uint256 internal constant HOUR = 1 hours;
    uint64 internal constant WINDOW_HOURS = 24;

    struct Bucket {
        uint64 hourIndex;
        uint192 amount;
    }

    struct Config {
        uint256 perTxCap;
        uint256 dailyCap;
    }

    struct Storage {
        mapping(address token => Config) config;
        mapping(address token => Bucket[24]) buckets;
    }

    error BadCapConfig();
    error TokenNotAllowlisted(address token);
    error PerTxCapExceeded(address token, uint256 amount, uint256 cap);
    error DailyCapExceeded(address token, uint256 used, uint256 amount, uint256 cap);
    error CapOverflow();

    /// @dev `perTxCap == 0` and `dailyCap == 0` delists the token.
    ///      Any other zero, or `perTxCap > dailyCap`, reverts.
    function setConfig(
        Storage storage self,
        address token,
        uint256 perTxCap,
        uint256 dailyCap
    ) internal {
        if (token == address(0)) revert BadCapConfig();
        if ((perTxCap == 0) != (dailyCap == 0)) revert BadCapConfig();
        if (perTxCap > dailyCap) revert BadCapConfig();
        self.config[token] = Config({perTxCap: perTxCap, dailyCap: dailyCap});
    }

    function consume(
        Storage storage self,
        address token,
        uint256 amount
    ) internal {
        Config memory cfg = self.config[token];
        if (amount == 0 || cfg.perTxCap == 0 || cfg.dailyCap == 0) revert TokenNotAllowlisted(token);
        if (amount > cfg.perTxCap) revert PerTxCapExceeded(token, amount, cfg.perTxCap);

        uint64 currentHour = _currentHour();
        uint256 used = _sum(self, token, currentHour);
        if (amount > cfg.dailyCap || used > cfg.dailyCap - amount) {
            revert DailyCapExceeded(token, used, amount, cfg.dailyCap);
        }
        _add(self, token, currentHour, amount);
    }

    /// @dev Returns a refunded source lock's charge to the cap when that lock's
    ///      hour is still inside the window and the slot still belongs to it.
    function release(
        Storage storage self,
        address token,
        uint256 amount,
        uint64 lockedAt
    ) internal {
        if (amount == 0) return;
        uint64 lockedHour = uint64(uint256(lockedAt) / HOUR);
        uint64 currentHour = _currentHour();
        if (lockedHour > currentHour || currentHour - lockedHour >= WINDOW_HOURS) return;

        Bucket storage bucket = self.buckets[token][uint256(lockedHour) % WINDOW_HOURS];
        if (bucket.hourIndex != lockedHour) return;
        uint256 stored = uint256(bucket.amount);
        if (stored < amount) revert CapOverflow();
        bucket.amount = uint192(stored - amount);
    }

    function previewUsed(
        Storage storage self,
        address token
    ) internal view returns (uint256) {
        return _sum(self, token, _currentHour());
    }

    function _add(
        Storage storage self,
        address token,
        uint64 currentHour,
        uint256 amount
    ) private {
        Bucket storage bucket = self.buckets[token][uint256(currentHour) % WINDOW_HOURS];
        if (bucket.hourIndex != currentHour) {
            bucket.hourIndex = currentHour;
            bucket.amount = 0;
        }
        uint256 next = uint256(bucket.amount) + amount;
        if (next > type(uint192).max) revert CapOverflow();
        bucket.amount = uint192(next);
    }

    function _sum(
        Storage storage self,
        address token,
        uint64 currentHour
    ) private view returns (uint256 used) {
        for (uint256 i = 0; i < WINDOW_HOURS; i++) {
            Bucket storage bucket = self.buckets[token][i];
            uint64 hourIndex = bucket.hourIndex;
            if (hourIndex <= currentHour && currentHour - hourIndex < WINDOW_HOURS) {
                used += uint256(bucket.amount);
            }
        }
    }

    function _currentHour() private view returns (uint64) {
        return uint64(block.timestamp / HOUR);
    }
}

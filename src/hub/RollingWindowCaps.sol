// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title RollingWindowCaps
/// @notice Spoke-isolated per-token per-tx cap and 24-hour rolling window cap.
///         A charge counts while `timestamp >= block.timestamp - 24 hours`.
///         At the exact 24-hour boundary the charge is still inside the window.
///         One second later it drops. This is a rolling window, not a UTC tumbling day.
library RollingWindowCaps {
    uint256 internal constant WINDOW = 24 hours;

    struct Charge {
        uint64 timestamp;
        uint256 amount;
    }

    struct Config {
        uint256 perTxCap;
        uint256 dailyCap;
    }

    struct Storage {
        mapping(address token => Config) config;
        mapping(address token => Charge[]) charges;
    }

    error BadCapConfig();
    error TokenNotAllowlisted(address token);
    error PerTxCapExceeded(address token, uint256 amount, uint256 cap);
    error DailyCapExceeded(address token, uint256 used, uint256 amount, uint256 cap);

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

    function requireRoom(
        Storage storage self,
        address token,
        uint256 amount
    ) internal view {
        (uint256 perTxCap, uint256 dailyCap, uint256 used) = _room(self, token, amount);
        if (amount > perTxCap) revert PerTxCapExceeded(token, amount, perTxCap);
        if (used > dailyCap - amount) revert DailyCapExceeded(token, used, amount, dailyCap);
    }

    function consume(
        Storage storage self,
        address token,
        uint256 amount
    ) internal {
        requireRoom(self, token, amount);
        _prune(self, token);
        self.charges[token].push(Charge({timestamp: uint64(block.timestamp), amount: amount}));
    }

    /// @dev Drops one matching in-window charge when a source lock is refunded,
    ///      so a refunded lock does not keep consuming the daily cap.
    function release(
        Storage storage self,
        address token,
        uint256 amount,
        uint64 lockedAt
    ) internal {
        if (amount == 0) return;
        if (block.timestamp > WINDOW && uint256(lockedAt) + WINDOW <= block.timestamp) return;
        Charge[] storage list = self.charges[token];
        uint256 len = list.length;
        for (uint256 i = len; i > 0; i--) {
            uint256 idx = i - 1;
            if (list[idx].timestamp == lockedAt && list[idx].amount == amount) {
                uint256 last = len - 1;
                if (idx != last) list[idx] = list[last];
                list.pop();
                return;
            }
        }
    }

    function previewUsed(
        Storage storage self,
        address token
    ) internal view returns (uint256 used) {
        Charge[] storage list = self.charges[token];
        uint256 cutoff = _cutoff();
        uint256 len = list.length;
        for (uint256 i = 0; i < len; i++) {
            if (uint256(list[i].timestamp) >= cutoff) used += list[i].amount;
        }
    }

    function _room(
        Storage storage self,
        address token,
        uint256 amount
    ) private view returns (uint256 perTxCap, uint256 dailyCap, uint256 used) {
        Config memory cfg = self.config[token];
        if (amount == 0 || cfg.perTxCap == 0 || cfg.dailyCap == 0) revert TokenNotAllowlisted(token);
        if (amount > cfg.dailyCap) revert DailyCapExceeded(token, previewUsed(self, token), amount, cfg.dailyCap);
        return (cfg.perTxCap, cfg.dailyCap, previewUsed(self, token));
    }

    function _prune(
        Storage storage self,
        address token
    ) private returns (uint256 used) {
        Charge[] storage list = self.charges[token];
        uint256 cutoff = _cutoff();
        uint256 write;
        uint256 len = list.length;
        for (uint256 i = 0; i < len; i++) {
            if (uint256(list[i].timestamp) >= cutoff) {
                if (write != i) list[write] = list[i];
                used += list[write].amount;
                write++;
            }
        }
        while (list.length > write) {
            list.pop();
        }
    }

    function _cutoff() private view returns (uint256) {
        if (block.timestamp <= WINDOW) return 0;
        return block.timestamp - WINDOW;
    }
}

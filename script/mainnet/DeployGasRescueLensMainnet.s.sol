// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {GasRescueLensMainnet} from "../../src/GasRescueLensMainnet.sol";
import {MainnetAllowlist} from "./MainnetAllowlist.sol";

/// @title DeployGasRescueLensMainnet
/// @notice Mainnet-only deploy script for GasRescueLensMainnet (M-10).
///         Dry-run / simulate ONLY by default. Refuses testnet or unknown chains.
contract DeployGasRescueLensMainnet is Script {
    error MainnetBroadcastNotApproved();
    error SwapAddressRequired();

    function run() external returns (GasRescueLensMainnet lens) {
        uint256 chainId = block.chainid;
        MainnetAllowlist.requireMainnetChain(chainId);

        address swap = vm.envAddress("GAS_RESCUE_SWAP_ADDRESS");
        if (swap == address(0)) revert SwapAddressRequired();

        bool allowBroadcast = vm.envOr("ALLOW_MAINNET_BROADCAST", false);
        if (allowBroadcast) {
            uint256 confirmChain = vm.envOr("CONFIRM_MAINNET_CHAIN_ID", uint256(0));
            if (confirmChain != chainId) revert MainnetBroadcastNotApproved();
            vm.startBroadcast();
            lens = new GasRescueLensMainnet(swap);
            vm.stopBroadcast();
        } else {
            lens = new GasRescueLensMainnet(swap);
        }

        console2.log("mode                 ", allowBroadcast ? "BROADCAST" : "DRY_RUN_SIMULATION_ONLY");
        console2.log("chainId              ", chainId);
        console2.log("GasRescueLensMainnet ", address(lens));
        console2.log("swap                 ", swap);
    }
}

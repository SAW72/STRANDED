// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {GasRescueSwap} from "../../src/GasRescueSwap.sol";
import {MainnetAllowlist} from "./MainnetAllowlist.sol";

/// @title DeployGasRescueSwapMainnet
/// @notice Mainnet-only deployment script for GasRescueSwap (Ethereum 1, Base 8453, Arbitrum One 42161).
///         Dry-run / simulate ONLY by default. Refuses testnet or unknown chain IDs (M-1).
///         Requires OWNER_ADDRESS env to be a deployed contract (multisig/timelock, code.length > 0),
///         optional EXPECTED_OWNER_ADDRESS pin, and enforces owner != deployer and relayer != deployer
///         on both dry-run and broadcast paths (M-3, N-1, F-2, F-8).
///         Never touches src/hub (hub stays testnet-only).
contract DeployGasRescueSwapMainnet is Script {
    error MainnetBroadcastNotApproved();
    error OwnerRequired();
    error OwnerMustBeContract();
    error UnexpectedOwner(address actual, address expected);
    error RelayerRequired();
    error OwnerMustNotBeRelayer();
    error OwnerMustNotBeDeployer();
    error RelayerMustNotBeDeployer();

    struct Plan {
        uint256 chainId;
        address owner;
        address relayer;
        address deployer;
        address weth;
        address router;
        address permit2;
        bool permit2Enabled;
        address[] eip2612Tokens;
        bool broadcastEnabled;
    }

    /// @notice Dry-run entrypoint. Simulates deployment and prints exact multisig/timelock allowlist calldata.
    ///         Broadcast is disabled unless ALLOW_MAINNET_BROADCAST=true AND CONFIRM_MAINNET_CHAIN_ID==block.chainid.
    function run() external returns (GasRescueSwap rescue, Plan memory plan) {
        uint256 chainId = block.chainid;
        MainnetAllowlist.MainnetChainConfig memory cfg = MainnetAllowlist.getChainConfig(chainId);

        address owner = vm.envAddress("OWNER_ADDRESS");
        address relayer = vm.envAddress("RELAYER_ADDRESS");
        address expectedOwner = vm.envOr("EXPECTED_OWNER_ADDRESS", address(0));
        // Real deployer: check explicit DEPLOYER_ADDRESS (or --sender / msg.sender / tx.origin) on dry-run AND broadcast.
        address deployerEnv = vm.envOr("DEPLOYER_ADDRESS", address(0));
        address deployer = deployerEnv != address(0) ? deployerEnv : msg.sender;

        if (owner == address(0)) revert OwnerRequired();
        if (owner.code.length == 0) revert OwnerMustBeContract();
        if (expectedOwner != address(0) && owner != expectedOwner) {
            revert UnexpectedOwner(owner, expectedOwner);
        }
        if (relayer == address(0)) revert RelayerRequired();
        if (owner == relayer) revert OwnerMustNotBeRelayer();
        if (owner == msg.sender || owner == tx.origin || (deployerEnv != address(0) && owner == deployerEnv)) {
            revert OwnerMustNotBeDeployer();
        }
        if (relayer == msg.sender || relayer == tx.origin || (deployerEnv != address(0) && relayer == deployerEnv)) {
            revert RelayerMustNotBeDeployer();
        }

        bool allowBroadcast = vm.envOr("ALLOW_MAINNET_BROADCAST", false);
        if (allowBroadcast) {
            uint256 confirmChain = vm.envOr("CONFIRM_MAINNET_CHAIN_ID", uint256(0));
            if (confirmChain != chainId) revert MainnetBroadcastNotApproved();
        }

        uint256[] memory allowedChains = new uint256[](1);
        allowedChains[0] = chainId;

        if (allowBroadcast) {
            // Keystore / hardware wallet signer via forge --account / --ledger --sender (never raw private key on disk).
            vm.startBroadcast();
            rescue = new GasRescueSwap(owner, relayer, cfg.weth, cfg.permit2, allowedChains);
            vm.stopBroadcast();
        } else {
            // Dry-run / simulation only: no broadcast, $0 spend.
            rescue = new GasRescueSwap(owner, relayer, cfg.weth, cfg.permit2, allowedChains);
        }

        plan = Plan({
            chainId: chainId,
            owner: owner,
            relayer: relayer,
            deployer: deployer,
            weth: cfg.weth,
            router: cfg.router,
            permit2: cfg.permit2,
            permit2Enabled: cfg.permit2Enabled,
            eip2612Tokens: cfg.eip2612Tokens,
            broadcastEnabled: allowBroadcast
        });

        console2.log("=== GasRescueSwap Mainnet Deploy Plan ===");
        console2.log("mode             ", allowBroadcast ? "BROADCAST" : "DRY_RUN_SIMULATION_ONLY");
        console2.log("chainId          ", chainId);
        console2.log("GasRescueSwap    ", address(rescue));
        console2.log("owner (contract) ", owner);
        console2.log("deployer         ", deployer);
        console2.log("dustRecipient    ", rescue.dustRecipient());
        console2.log("relayer          ", relayer);
        console2.log("weth             ", cfg.weth);
        console2.log("router           ", cfg.router);
        console2.log("permit2          ", cfg.permit2);
        console2.log("permit2Enabled   ", rescue.permit2Enabled());
        console2.log("Next step: execute allowlist calls from OWNER_ADDRESS (multisig/timelock):");
        console2.logBytes(abi.encodeCall(GasRescueSwap.setRouterAllowed, (cfg.router, true)));
        for (uint256 i = 0; i < cfg.eip2612Tokens.length; i++) {
            console2.log("eip2612 token    ", cfg.eip2612Tokens[i]);
            console2.logBytes(abi.encodeCall(GasRescueSwap.setEip2612Token, (cfg.eip2612Tokens[i], true)));
        }
    }
}

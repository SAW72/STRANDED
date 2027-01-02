// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {GasRescueSwap} from "../src/GasRescueSwap.sol";
import {GasRescueLensMainnet} from "../src/GasRescueLensMainnet.sol";
import {IGasRescueSwap} from "../src/interfaces/IGasRescueSwap.sol";
import {MockERC20Permit} from "../src/mocks/MockERC20Permit.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";
import {MockWETH} from "../src/mocks/MockWETH.sol";
import {MockSwapRouter} from "../src/mocks/MockSwapRouter.sol";
import {MockPermit2} from "../src/mocks/MockPermit2.sol";
import {MainnetAllowlist} from "../script/mainnet/MainnetAllowlist.sol";
import {DeployGasRescueSwapMainnet} from "../script/mainnet/DeployGasRescueSwapMainnet.s.sol";
import {DeployGasRescueLensMainnet} from "../script/mainnet/DeployGasRescueLensMainnet.s.sol";

contract MockMultisigTimelock {}

contract MainnetAllowlistHarness {
    function requireMainnet(
        uint256 chainId
    ) external pure {
        MainnetAllowlist.requireMainnetChain(chainId);
    }

    function requireTestnet(
        uint256 chainId
    ) external pure {
        MainnetAllowlist.requireTestnetChain(chainId);
    }

    function getConfig(
        uint256 chainId
    ) external pure returns (MainnetAllowlist.MainnetChainConfig memory) {
        return MainnetAllowlist.getChainConfig(chainId);
    }
}

contract MainnetReadinessTest is Test {
    uint256 internal constant ETH_MAINNET = 1;
    uint256 internal constant BASE_MAINNET = 8453;
    uint256 internal constant ARB_ONE = 42_161;
    uint256 internal constant BASE_SEPOLIA = 84_532;
    uint256 internal constant ARB_SEPOLIA = 421_614;
    address internal constant CANONICAL_PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;

    uint256 internal constant USER_PK = 0xA11CE;
    uint256 internal constant RELAYER_PK = 0xB0B;

    bytes32 internal constant PERMIT_TYPEHASH =
        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)");

    MainnetAllowlistHarness internal harness;
    GasRescueSwap internal rescue;
    MockERC20Permit internal token;
    MockWETH internal weth;
    MockSwapRouter internal router;

    address internal timelockOwner;
    address internal relayer;
    address internal user;
    address internal feeTo;
    address internal moveOut;
    address internal nativeTo;

    function _singleChain(
        uint256 cid
    ) internal pure returns (uint256[] memory ids) {
        ids = new uint256[](1);
        ids[0] = cid;
    }

    function setUp() public {
        vm.chainId(BASE_MAINNET);
        harness = new MainnetAllowlistHarness();

        timelockOwner = address(new MockMultisigTimelock());
        relayer = vm.addr(RELAYER_PK);
        user = vm.addr(USER_PK);
        feeTo = makeAddr("feeTo");
        moveOut = makeAddr("moveOut");
        nativeTo = makeAddr("nativeTo");

        vm.deal(user, 0);
        vm.deal(relayer, 10 ether);

        weth = new MockWETH();
        router = new MockSwapRouter();
        vm.deal(address(router), 50 ether);
        router.setPayAmount(0.05 ether);

        rescue = new GasRescueSwap(timelockOwner, relayer, address(weth), CANONICAL_PERMIT2, _singleChain(BASE_MAINNET));
        token = new MockERC20Permit("USD Coin", "USDC");
        token.mint(user, 1000 ether);

        vm.startPrank(timelockOwner);
        rescue.setEip2612Token(address(token), true);
        rescue.setRouterAllowed(address(router), true);
        vm.stopPrank();
    }

    function _defaultOrderAndPath(
        uint256 nonce
    ) internal view returns (IGasRescueSwap.Order memory order, bytes memory swapData) {
        swapData = abi.encodeCall(MockSwapRouter.swapExact, (address(token), 10 ether, address(rescue)));
        order = IGasRescueSwap.Order({
            user: user,
            tokenIn: address(token),
            amountIn: 100 ether,
            feeAmount: 1 ether, // 1% fee
            feeTo: feeTo,
            amountSwap: 10 ether,
            minAmountOut: 0.04 ether,
            to: moveOut,
            nativeTo: nativeTo,
            router: address(router),
            pathHash: keccak256(swapData),
            chainId: block.chainid,
            deadline: block.timestamp + 1 hours,
            nonce: nonce
        });
    }

    function _signOrderAndPermit(
        IGasRescueSwap.Order memory order,
        address tok,
        uint256 pk
    ) internal view returns (bytes memory orderSig, uint8 v, bytes32 r, bytes32 s) {
        bytes32 orderDigest = rescue.hashOrder(order);
        (uint8 ov, bytes32 or_, bytes32 os) = vm.sign(pk, orderDigest);
        orderSig = abi.encodePacked(or_, os, ov);

        bytes32 structHash = keccak256(
            abi.encode(
                PERMIT_TYPEHASH,
                order.user,
                address(rescue),
                order.amountIn,
                MockERC20Permit(tok).nonces(order.user),
                order.deadline
            )
        );
        bytes32 permitDigest =
            keccak256(abi.encodePacked("\x19\x01", MockERC20Permit(tok).DOMAIN_SEPARATOR(), structHash));
        (v, r, s) = vm.sign(pk, permitDigest);
    }

    // -------------------------------------------------------------------------
    // M-1: Constructor chain allowlist & mainnet/testnet separation guards
    // -------------------------------------------------------------------------

    function test_M1_constructorChainAllowlist_mainnetRescueSucceeds() public {
        assertTrue(rescue.allowedChains(BASE_MAINNET));
        assertFalse(rescue.allowedChains(BASE_SEPOLIA));
        assertFalse(rescue.allowedChains(ARB_SEPOLIA));

        (IGasRescueSwap.Order memory order, bytes memory swapData) = _defaultOrderAndPath(1);
        (bytes memory orderSig, uint8 v, bytes32 r, bytes32 s) = _signOrderAndPermit(order, address(token), USER_PK);

        vm.prank(relayer);
        rescue.rescueWithPermit(order, orderSig, v, r, s, swapData);

        assertEq(token.balanceOf(feeTo), 1 ether);
        assertEq(token.balanceOf(moveOut), 89 ether);
        assertEq(nativeTo.balance, 0.05 ether);
    }

    function test_M1_constructorRejectsEmptyOrMismatchedChain() public {
        uint256[] memory empty = new uint256[](0);
        vm.expectRevert(GasRescueSwap.WrongChain.selector);
        new GasRescueSwap(timelockOwner, relayer, address(weth), address(0), empty);

        vm.expectRevert(GasRescueSwap.WrongChain.selector);
        new GasRescueSwap(timelockOwner, relayer, address(weth), address(0), _singleChain(0));

        // Current chain is BASE_MAINNET (8453), passing BASE_SEPOLIA (84532) must revert at deploy time.
        vm.expectRevert(GasRescueSwap.WrongChain.selector);
        new GasRescueSwap(timelockOwner, relayer, address(weth), address(0), _singleChain(BASE_SEPOLIA));
    }

    function test_M1_mainnetAllowlistGuards_separateMainnetAndTestnet() public {
        harness.requireMainnet(ETH_MAINNET);
        harness.requireMainnet(BASE_MAINNET);
        harness.requireMainnet(ARB_ONE);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.TestnetChainInMainnetConfig.selector, BASE_SEPOLIA));
        harness.requireMainnet(BASE_SEPOLIA);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.TestnetChainInMainnetConfig.selector, ARB_SEPOLIA));
        harness.requireMainnet(ARB_SEPOLIA);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.TestnetChainInMainnetConfig.selector, 11_155_111));
        harness.requireMainnet(11_155_111);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.UnsupportedMainnetChain.selector, 137));
        harness.requireMainnet(137);

        harness.requireTestnet(BASE_SEPOLIA);
        harness.requireTestnet(ARB_SEPOLIA);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.MainnetChainInTestnetConfig.selector, ETH_MAINNET));
        harness.requireTestnet(ETH_MAINNET);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.MainnetChainInTestnetConfig.selector, BASE_MAINNET));
        harness.requireTestnet(BASE_MAINNET);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.MainnetChainInTestnetConfig.selector, ARB_ONE));
        harness.requireTestnet(ARB_ONE);

        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.UnsupportedTestnetChain.selector, 999));
        harness.requireTestnet(999);
    }

    function test_M1_deployMainnetScript_dryRunAndRefusesTestnetOrUnknown() public {
        vm.setEnv("OWNER_ADDRESS", vm.toString(timelockOwner));
        vm.setEnv("RELAYER_ADDRESS", vm.toString(relayer));
        vm.setEnv("ALLOW_MAINNET_BROADCAST", "false");

        DeployGasRescueSwapMainnet script = new DeployGasRescueSwapMainnet();

        // Refuses testnet
        vm.chainId(BASE_SEPOLIA);
        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.TestnetChainInMainnetConfig.selector, BASE_SEPOLIA));
        script.run();

        // Refuses unknown chain
        vm.chainId(137);
        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.UnsupportedMainnetChain.selector, 137));
        script.run();

        // Dry-run succeeds on Ethereum 1, Base 8453, Arbitrum One 42161
        uint256[3] memory mainnets = [ETH_MAINNET, BASE_MAINNET, ARB_ONE];
        for (uint256 i = 0; i < mainnets.length; i++) {
            vm.chainId(mainnets[i]);
            (GasRescueSwap deployed, DeployGasRescueSwapMainnet.Plan memory plan) = script.run();
            assertEq(plan.chainId, mainnets[i]);
            assertEq(deployed.owner(), timelockOwner);
            assertEq(deployed.dustRecipient(), timelockOwner);
            assertEq(address(deployed.permit2()), CANONICAL_PERMIT2);
            assertFalse(deployed.permit2Enabled());
            assertTrue(deployed.allowedChains(mainnets[i]));
            assertFalse(plan.broadcastEnabled);
            assertTrue(plan.eip2612Tokens.length >= 2);
        }
    }

    // -------------------------------------------------------------------------
    // M-2: Front-run permit() continues when existing allowance is sufficient
    // -------------------------------------------------------------------------

    function test_M2_frontRunPermit_continuesWhenAllowanceSufficient() public {
        (IGasRescueSwap.Order memory order, bytes memory swapData) = _defaultOrderAndPath(2);
        (bytes memory orderSig, uint8 v, bytes32 r, bytes32 s) = _signOrderAndPermit(order, address(token), USER_PK);

        // Attacker front-runs permit() in the public mempool
        address attacker = makeAddr("attacker");
        vm.prank(attacker);
        token.permit(order.user, address(rescue), order.amountIn, order.deadline, v, r, s);
        assertEq(token.allowance(user, address(rescue)), order.amountIn);

        // Relayer's rescueWithPermit still succeeds via try/catch + allowance check
        vm.prank(relayer);
        rescue.rescueWithPermit(order, orderSig, v, r, s, swapData);

        assertEq(token.balanceOf(feeTo), 1 ether);
        assertEq(nativeTo.balance, 0.05 ether);
        assertTrue(rescue.usedNonces(user, 2));
    }

    function test_M2_invalidPermitWithoutAllowance_revertsPermitFailed() public {
        (IGasRescueSwap.Order memory order, bytes memory swapData) = _defaultOrderAndPath(3);
        (bytes memory orderSig, uint8 v, bytes32 r, bytes32 s) = _signOrderAndPermit(order, address(token), USER_PK);

        // Corrupt permit signature with zero existing allowance
        bytes32 badS = bytes32(uint256(s) ^ 1);
        vm.expectRevert(GasRescueSwap.PermitFailed.selector);
        vm.prank(relayer);
        rescue.rescueWithPermit(order, orderSig, v, r, badS, swapData);
        assertFalse(rescue.usedNonces(user, 3));
    }

    // -------------------------------------------------------------------------
    // M-3: Multisig behind timelock via Ownable2Step + owner param
    // -------------------------------------------------------------------------

    function test_M3_ownable2Step_multisigTimelockTransfer() public {
        address nextTimelock = makeAddr("nextTimelock");

        vm.prank(timelockOwner);
        rescue.transferOwnership(nextTimelock);
        assertEq(rescue.owner(), timelockOwner);
        assertEq(rescue.pendingOwner(), nextTimelock);

        vm.prank(nextTimelock);
        rescue.acceptOwnership();
        assertEq(rescue.owner(), nextTimelock);
        assertEq(rescue.pendingOwner(), address(0));

        vm.expectRevert(GasRescueSwap.OwnershipCannotBeRenounced.selector);
        vm.prank(nextTimelock);
        rescue.renounceOwnership();
    }

    // -------------------------------------------------------------------------
    // M-4 & M-10: Mainnet Lens judges Permit2 separately and rejects testnets
    // -------------------------------------------------------------------------

    function test_M4_M10_mainnetLens_judgesPermit2SeparatelyAndRejectsTestnets() public {
        // Deploy mock Permit2 at canonical address for allowance checks
        MockPermit2 mockP2 = new MockPermit2();
        vm.etch(CANONICAL_PERMIT2, address(mockP2).code);

        GasRescueLensMainnet lens = new GasRescueLensMainnet(address(rescue));
        GasRescueLensMainnet.Status memory st = lens.status();
        assertEq(st.chainId, BASE_MAINNET);
        assertEq(st.owner, timelockOwner);
        assertEq(st.dustRecipient, timelockOwner);
        assertTrue(st.chainAllowed);
        assertFalse(st.permit2Enabled);

        // Allowlist a non-EIP-2612 token too
        MockERC20 plainToken = new MockERC20("Plain", "PLN");
        plainToken.mint(user, 500 ether);
        vm.prank(timelockOwner);
        rescue.setTokenAllowed(address(plainToken), true);

        // 1. Permit2 disabled: EIP-2612 token is eip2612Ready; plainToken is neither
        GasRescueLensMainnet.RescueReadiness memory r1 =
            lens.rescueReadiness(relayer, address(token), address(router), user, 10, 100 ether);
        assertTrue(r1.eip2612Ready);
        assertFalse(r1.permit2Ready);
        assertTrue(r1.ready);

        GasRescueLensMainnet.RescueReadiness memory p1 =
            lens.rescueReadiness(relayer, address(plainToken), address(router), user, 10, 100 ether);
        assertFalse(p1.eip2612Ready);
        assertFalse(p1.permit2Ready);
        assertFalse(p1.ready);

        // 2. Enable Permit2: EIP-2612 token MUST stay eip2612Ready == true (M-4 fix!)
        vm.prank(timelockOwner);
        rescue.setPermit2Enabled(true);

        GasRescueLensMainnet.RescueReadiness memory r2 =
            lens.rescueReadiness(relayer, address(token), address(router), user, 10, 100 ether);
        assertTrue(r2.eip2612Ready);
        assertFalse(r2.permit2Ready); // user has not approved Permit2 yet
        assertTrue(r2.ready);

        // Plain token without Permit2 allowance is still not permit2Ready
        GasRescueLensMainnet.RescueReadiness memory p2 =
            lens.rescueReadiness(relayer, address(plainToken), address(router), user, 10, 100 ether);
        assertFalse(p2.eip2612Ready);
        assertFalse(p2.permit2Ready);
        assertFalse(p2.ready);

        // Plain token WITH Permit2 allowance becomes permit2Ready == true
        vm.prank(user);
        plainToken.approve(CANONICAL_PERMIT2, 100 ether);

        GasRescueLensMainnet.RescueReadiness memory p3 =
            lens.rescueReadiness(relayer, address(plainToken), address(router), user, 10, 100 ether);
        assertFalse(p3.eip2612Ready);
        assertTrue(p3.permit2AllowanceOk);
        assertTrue(p3.permit2Ready);
        assertTrue(p3.ready);

        // M-10: Lens refuses testnets
        vm.chainId(BASE_SEPOLIA);
        vm.expectRevert(GasRescueLensMainnet.WrongChain.selector);
        new GasRescueLensMainnet(address(rescue));

        vm.chainId(ARB_SEPOLIA);
        vm.expectRevert(GasRescueLensMainnet.WrongChain.selector);
        new GasRescueLensMainnet(address(rescue));
    }

    function test_M10_deployLensMainnetScript_dryRunAndRefusesTestnet() public {
        vm.setEnv("GAS_RESCUE_SWAP_ADDRESS", vm.toString(address(rescue)));
        vm.setEnv("ALLOW_MAINNET_BROADCAST", "false");

        DeployGasRescueLensMainnet script = new DeployGasRescueLensMainnet();
        GasRescueLensMainnet lens = script.run();
        assertEq(address(lens.swap()), address(rescue));

        vm.chainId(BASE_SEPOLIA);
        vm.expectRevert(abi.encodeWithSelector(MainnetAllowlist.TestnetChainInMainnetConfig.selector, BASE_SEPOLIA));
        script.run();
    }

    // -------------------------------------------------------------------------
    // M-6: Dust swept to owner-updatable dustRecipient
    // -------------------------------------------------------------------------

    function test_M6_dustRecipient_reroutesSweptDust() public {
        address treasury = makeAddr("dustTreasury");

        vm.expectRevert(GasRescueSwap.ZeroAddress.selector);
        vm.prank(timelockOwner);
        rescue.setDustRecipient(address(0));

        vm.prank(timelockOwner);
        rescue.setDustRecipient(treasury);
        assertEq(rescue.dustRecipient(), treasury);

        // Donate 1 wei of tokenIn directly to rescue contract
        token.mint(address(rescue), 77);

        (IGasRescueSwap.Order memory order, bytes memory swapData) = _defaultOrderAndPath(6);
        (bytes memory orderSig, uint8 v, bytes32 r, bytes32 s) = _signOrderAndPermit(order, address(token), USER_PK);

        vm.prank(relayer);
        rescue.rescueWithPermit(order, orderSig, v, r, s, swapData);

        assertEq(token.balanceOf(treasury), 77, "dust swept to dustRecipient");
        assertEq(token.balanceOf(timelockOwner), 0, "owner not forced to receive dust");
        assertEq(token.balanceOf(address(rescue)), 0);
    }

    // -------------------------------------------------------------------------
    // M-7: User can cancel an unused nonce on-chain (even while paused)
    // -------------------------------------------------------------------------

    function test_M7_cancelNonce_worksEvenWhenPausedAndBlocksReplay() public {
        (IGasRescueSwap.Order memory order, bytes memory swapData) = _defaultOrderAndPath(77);
        (bytes memory orderSig, uint8 v, bytes32 r, bytes32 s) = _signOrderAndPermit(order, address(token), USER_PK);

        vm.prank(timelockOwner);
        rescue.pause();

        vm.prank(user);
        rescue.cancelNonce(77);
        assertTrue(rescue.usedNonces(user, 77));

        vm.prank(timelockOwner);
        rescue.unpause();

        vm.expectRevert(GasRescueSwap.UsedNonce.selector);
        vm.prank(relayer);
        rescue.rescueWithPermit(order, orderSig, v, r, s, swapData);
    }

    // -------------------------------------------------------------------------
    // M-8: Owner recovery for non-allowlisted ERC-20 tokens
    // -------------------------------------------------------------------------

    function test_M8_sweepStuckToken_recoversNonAllowlistedAndRefusesAllowlisted() public {
        MockERC20 stuck = new MockERC20("Stuck", "STK");
        stuck.mint(address(rescue), 12_345);
        address recovery = makeAddr("recovery");

        // Refuses allowlisted token
        vm.expectRevert(GasRescueSwap.TokenIsAllowlisted.selector);
        vm.prank(timelockOwner);
        rescue.sweepStuckToken(address(token), recovery);

        // Non-owner cannot sweep
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, user));
        vm.prank(user);
        rescue.sweepStuckToken(address(stuck), recovery);

        // Owner recovers non-allowlisted token
        vm.prank(timelockOwner);
        rescue.sweepStuckToken(address(stuck), recovery);
        assertEq(stuck.balanceOf(recovery), 12_345);
        assertEq(stuck.balanceOf(address(rescue)), 0);
    }

    // -------------------------------------------------------------------------
    // N-1 / F-2 / F-8: Deploy script requires contract owner, expected pin, and deployer separation
    // -------------------------------------------------------------------------

    function test_N1_F2_F8_deployMainnetScript_ownerContractAndDeployerGuards() public {
        DeployGasRescueSwapMainnet script = new DeployGasRescueSwapMainnet();
        vm.chainId(BASE_MAINNET);
        vm.setEnv("ALLOW_MAINNET_BROADCAST", "false");
        vm.setEnv("RELAYER_ADDRESS", vm.toString(relayer));
        vm.setEnv("EXPECTED_OWNER_ADDRESS", vm.toString(address(0)));
        vm.setEnv("DEPLOYER_ADDRESS", vm.toString(address(0)));

        // EOA OWNER_ADDRESS reverts OwnerMustBeContract even on dry-run
        address eoaOwner = makeAddr("eoaOwner");
        vm.setEnv("OWNER_ADDRESS", vm.toString(eoaOwner));
        vm.expectRevert(DeployGasRescueSwapMainnet.OwnerMustBeContract.selector);
        script.run();

        // EXPECTED_OWNER_ADDRESS mismatch reverts UnexpectedOwner
        address otherContract = address(new MockMultisigTimelock());
        vm.setEnv("OWNER_ADDRESS", vm.toString(timelockOwner));
        vm.setEnv("EXPECTED_OWNER_ADDRESS", vm.toString(otherContract));
        vm.expectRevert(
            abi.encodeWithSelector(DeployGasRescueSwapMainnet.UnexpectedOwner.selector, timelockOwner, otherContract)
        );
        script.run();

        // Matching EXPECTED_OWNER_ADDRESS passes
        vm.setEnv("EXPECTED_OWNER_ADDRESS", vm.toString(timelockOwner));
        (GasRescueSwap deployed,) = script.run();
        assertEq(deployed.owner(), timelockOwner);

        // OWNER_ADDRESS == DEPLOYER_ADDRESS reverts OwnerMustNotBeDeployer on dry-run too
        vm.setEnv("DEPLOYER_ADDRESS", vm.toString(timelockOwner));
        vm.expectRevert(DeployGasRescueSwapMainnet.OwnerMustNotBeDeployer.selector);
        script.run();

        // F-8: RELAYER_ADDRESS == DEPLOYER_ADDRESS reverts RelayerMustNotBeDeployer on dry-run too
        vm.setEnv("DEPLOYER_ADDRESS", vm.toString(relayer));
        vm.expectRevert(DeployGasRescueSwapMainnet.RelayerMustNotBeDeployer.selector);
        script.run();

        // Clean env for any other tests
        vm.setEnv("EXPECTED_OWNER_ADDRESS", vm.toString(address(0)));
        vm.setEnv("DEPLOYER_ADDRESS", vm.toString(address(0)));
    }

    // -------------------------------------------------------------------------
    // N-2 & N-3: setDustRecipient and sweepStuckToken reject address(this)
    // -------------------------------------------------------------------------

    function test_N2_N3_rejectSelfAsRecipient() public {
        vm.expectRevert(GasRescueSwap.InvalidRecipient.selector);
        vm.prank(timelockOwner);
        rescue.setDustRecipient(address(rescue));

        MockERC20 stuck = new MockERC20("Stuck2", "STK2");
        stuck.mint(address(rescue), 100);
        vm.expectRevert(GasRescueSwap.InvalidRecipient.selector);
        vm.prank(timelockOwner);
        rescue.sweepStuckToken(address(stuck), address(rescue));
    }

    // -------------------------------------------------------------------------
    // SCA P-1: On-chain MAX_FEE_BPS = 100 (1%) cap guard
    // -------------------------------------------------------------------------

    function test_P1_maxFeeBps_enforces1PercentCap() public {
        assertEq(rescue.MAX_FEE_BPS(), 100);
        assertEq(rescue.BPS_DENOMINATOR(), 10_000);

        // 1% + 1 wei reverts FeeTooHigh
        (IGasRescueSwap.Order memory over, bytes memory swapData) = _defaultOrderAndPath(90);
        over.feeAmount = 1 ether + 1; // amountIn = 100 ether -> max fee is 1 ether
        (bytes memory sigOver, uint8 v1, bytes32 r1, bytes32 s1) = _signOrderAndPermit(over, address(token), USER_PK);
        vm.expectRevert(GasRescueSwap.FeeTooHigh.selector);
        vm.prank(relayer);
        rescue.rescueWithPermit(over, sigOver, v1, r1, s1, swapData);
        assertFalse(rescue.usedNonces(user, 90));

        // Exact 1% succeeds
        (IGasRescueSwap.Order memory exact, bytes memory swapData2) = _defaultOrderAndPath(91);
        exact.feeAmount = 1 ether;
        (bytes memory sigExact, uint8 v2, bytes32 r2, bytes32 s2) = _signOrderAndPermit(exact, address(token), USER_PK);
        vm.prank(relayer);
        rescue.rescueWithPermit(exact, sigExact, v2, r2, s2, swapData2);
        assertEq(token.balanceOf(feeTo), 1 ether);
    }
}

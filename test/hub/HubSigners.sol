// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";

/// @dev Hardware-attestor test keys. Not used on any live network.
abstract contract HubSigners is Test {
    uint256 internal constant PK1 = 0xA11;
    uint256 internal constant PK2 = 0xA12;
    uint256 internal constant PK3 = 0xA13;
    uint256 internal constant PK4 = 0xA14;
    uint256 internal constant PK5 = 0xA15;
    uint256 internal constant PK6 = 0xB11;
    uint256 internal constant PK7 = 0xB12;
    uint256 internal constant PK8 = 0xB13;
    uint256 internal constant PK9 = 0xB14;
    uint256 internal constant PK10 = 0xB15;
    uint256 internal constant PK_OUTSIDER = 0xC0FFEE;

    function _attestors() internal pure returns (address[5] memory atts) {
        atts = _set(PK1, PK2, PK3, PK4, PK5);
    }

    function _rotatedAttestors() internal pure returns (address[5] memory atts) {
        atts = _set(PK6, PK7, PK8, PK9, PK10);
    }

    function _set(
        uint256 a,
        uint256 b,
        uint256 c,
        uint256 d,
        uint256 e
    ) internal pure returns (address[5] memory atts) {
        atts[0] = vm.addr(a);
        atts[1] = vm.addr(b);
        atts[2] = vm.addr(c);
        atts[3] = vm.addr(d);
        atts[4] = vm.addr(e);
    }

    function _sign(
        uint256 pk,
        bytes32 digest
    ) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _quorum(
        bytes32 digest
    ) internal pure returns (bytes[] memory sigs) {
        sigs = new bytes[](3);
        sigs[0] = _sign(PK1, digest);
        sigs[1] = _sign(PK2, digest);
        sigs[2] = _sign(PK3, digest);
    }

    function _rotatedQuorum(
        bytes32 digest
    ) internal pure returns (bytes[] memory sigs) {
        sigs = new bytes[](3);
        sigs[0] = _sign(PK6, digest);
        sigs[1] = _sign(PK7, digest);
        sigs[2] = _sign(PK8, digest);
    }

    /// @dev Far enough ahead for tests that warp a few days and then sign.
    function _futureExpiry() internal view returns (uint64) {
        return uint64(block.timestamp + 30 days);
    }
}

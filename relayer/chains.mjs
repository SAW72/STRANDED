import { arbitrum, arbitrumSepolia, base, baseSepolia, mainnet } from "viem/chains";

/**
 * Strictly separate testnet and mainnet chain registries.
 * Never mix testnet and mainnet chain IDs in one list.
 */

export const TESTNET_CHAIN_IDS = Object.freeze([421614, 84532]);
export const MAINNET_CHAIN_IDS = Object.freeze([1, 8453, 42161]);
const KNOWN_EXTRA_TESTNET_IDS = Object.freeze([11155111]);

export const TESTNET_CHAINS = Object.freeze({
  421614: Object.freeze({
    chainId: 421614,
    name: "Arbitrum Sepolia",
    networkMode: "testnet",
    viemChain: arbitrumSepolia,
    defaultRpcUrl: "https://sepolia-rollup.arbitrum.io/rpc",
  }),
  84532: Object.freeze({
    chainId: 84532,
    name: "Base Sepolia",
    networkMode: "testnet",
    viemChain: baseSepolia,
    defaultRpcUrl: "https://sepolia.base.org",
  }),
});

export const MAINNET_CHAINS = Object.freeze({
  1: Object.freeze({
    chainId: 1,
    name: "Ethereum Mainnet",
    networkMode: "mainnet",
    viemChain: mainnet,
    defaultRpcUrl: "",
    weth: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2",
    swapRouter02: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  }),
  8453: Object.freeze({
    chainId: 8453,
    name: "Base",
    networkMode: "mainnet",
    viemChain: base,
    defaultRpcUrl: "",
    weth: "0x4200000000000000000000000000000000000006",
    swapRouter02: "0x2626664c2603336E57B271c5C0b26F421741e481",
    quoterV2: "0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a",
  }),
  42161: Object.freeze({
    chainId: 42161,
    name: "Arbitrum One",
    networkMode: "mainnet",
    viemChain: arbitrum,
    defaultRpcUrl: "",
    weth: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1",
    swapRouter02: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45",
    quoterV2: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e",
  }),
});

export class ChainModeMismatchError extends Error {
  /**
   * @param {string} message
   * @param {number} chainId
   * @param {string} networkMode
   */
  constructor(message, chainId, networkMode) {
    super(message);
    this.name = "ChainModeMismatchError";
    this.chainId = chainId;
    this.networkMode = networkMode;
  }
}

/**
 * Parse NETWORK_MODE ("testnet" or "mainnet"). Defaults to "testnet".
 * @param {unknown} value
 * @returns {"testnet" | "mainnet"}
 */
export function parseNetworkMode(value) {
  const raw = String(value ?? "testnet")
    .trim()
    .toLowerCase();
  if (raw === "" || raw === "testnet") return "testnet";
  if (raw === "mainnet") return "mainnet";
  throw new ChainModeMismatchError(
    `Unsupported NETWORK_MODE "${raw}". Must be "testnet" or "mainnet".`,
    NaN,
    raw,
  );
}

/**
 * @param {"testnet" | "mainnet"} networkMode
 * @returns {readonly number[]}
 */
export function getSupportedChainIds(networkMode = "testnet") {
  const mode = parseNetworkMode(networkMode);
  return mode === "mainnet" ? MAINNET_CHAIN_IDS : TESTNET_CHAIN_IDS;
}

/**
 * Resolve chain config with strict testnet/mainnet separation guard.
 * Fails loudly if a testnet chain ID reaches mainnet config or vice versa.
 * @param {number | string} chainId
 * @param {{ networkMode?: string }} [opts]
 */
export function resolveChainConfig(chainId, opts = {}) {
  const mode = parseNetworkMode(opts.networkMode);
  const id = Number(chainId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ChainModeMismatchError(`Invalid CHAIN_ID "${chainId}".`, id, mode);
  }

  if (mode === "testnet") {
    if (MAINNET_CHAIN_IDS.includes(id)) {
      throw new ChainModeMismatchError(
        `Mainnet CHAIN_ID ${id} is forbidden in testnet mode. Set NETWORK_MODE=mainnet with mainnet config.`,
        id,
        mode,
      );
    }
    const cfg = TESTNET_CHAINS[id];
    if (!cfg) {
      throw new ChainModeMismatchError(
        `Unsupported testnet CHAIN_ID ${id}. Allowed testnet chains: ${TESTNET_CHAIN_IDS.join(", ")}.`,
        id,
        mode,
      );
    }
    return cfg;
  }

  if (TESTNET_CHAIN_IDS.includes(id) || KNOWN_EXTRA_TESTNET_IDS.includes(id)) {
    throw new ChainModeMismatchError(
      `Testnet CHAIN_ID ${id} is forbidden in mainnet mode. Allowed mainnet chains: ${MAINNET_CHAIN_IDS.join(", ")}.`,
      id,
      mode,
    );
  }
  const cfg = MAINNET_CHAINS[id];
  if (!cfg) {
    throw new ChainModeMismatchError(
      `Unsupported mainnet CHAIN_ID ${id}. Allowed mainnet chains: ${MAINNET_CHAIN_IDS.join(", ")}.`,
      id,
      mode,
    );
  }
  return cfg;
}

/**
 * Human-readable wrong-chain error message driven by the active chain config.
 * @param {number} chainId
 */
export function wrongChainMessage(chainId) {
  const id = Number(chainId);
  const cfg = TESTNET_CHAINS[id] || MAINNET_CHAINS[id];
  if (cfg) return `This rescue only works on ${cfg.name}.`;
  return `This rescue only works on chain ${id}.`;
}

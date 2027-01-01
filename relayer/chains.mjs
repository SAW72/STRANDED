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
  }),
  8453: Object.freeze({
    chainId: 8453,
    name: "Base",
    networkMode: "mainnet",
    viemChain: base,
    defaultRpcUrl: "",
  }),
  42161: Object.freeze({
    chainId: 42161,
    name: "Arbitrum One",
    networkMode: "mainnet",
    viemChain: arbitrum,
    defaultRpcUrl: "",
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

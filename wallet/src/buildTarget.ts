/**
 * Build target for the wallet UI.
 *
 * The wallet has no mainnet chain configuration: every supported chain is a testnet
 * (Base Sepolia, Arb Sepolia). A mainnet build is therefore chosen at build time with
 * VITE_STRANDED_BUILD_TARGET=mainnet. Any other value, or an unset value, is a testnet build,
 * so existing testnet builds and CI keep the testnet demo and faucet UI.
 */
export type BuildTarget = "testnet" | "mainnet";

export function buildTarget(raw: string | undefined = import.meta.env.VITE_STRANDED_BUILD_TARGET): BuildTarget {
  return typeof raw === "string" && raw.trim().toLowerCase() === "mainnet" ? "mainnet" : "testnet";
}

/** True only for a build made with VITE_STRANDED_BUILD_TARGET=mainnet. */
export function isMainnetBuild(raw?: string): boolean {
  return (raw === undefined ? buildTarget() : buildTarget(raw)) === "mainnet";
}

/** Testnet demo banner, demo token disclosure and the tDEMO faucet show on testnet builds only. */
export function showTestnetDemoUi(raw?: string): boolean {
  return !isMainnetBuild(raw);
}

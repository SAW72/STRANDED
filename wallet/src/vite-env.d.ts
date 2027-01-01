/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_RELAYER_URL?: string;
  readonly VITE_RELAYER_URL_ARB_SEPOLIA?: string;
  readonly VITE_RELAYER_BASE_URL?: string;
  readonly VITE_GAS_RESCUE_ADDRESS?: string;
  readonly VITE_GAS_RESCUE_ADDRESS_ARB_SEPOLIA?: string;
  readonly VITE_GAS_RESCUE_LENS_ADDRESS?: string;
  readonly VITE_TOKEN_ADDRESS?: string;
  readonly VITE_TOKEN_ADDRESS_ARB_SEPOLIA?: string;
  /** Deployed SdemoFaucet on Arb Sepolia. Unset until Spencer deploys it. */
  readonly VITE_SDEMO_FAUCET_ARB_SEPOLIA?: string;
  readonly VITE_BASE_SEPOLIA_RPC_URL?: string;
  readonly VITE_ARB_SEPOLIA_RPC_URL?: string;
  /** Public points API origin. Unset → labelled example data, no network. */
  readonly VITE_POINTS_API_URL?: string;
  /** "mainnet" hides the testnet demo and faucet UI. Unset or "testnet" keeps it. */
  readonly VITE_STRANDED_BUILD_TARGET?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

// @vitest-environment jsdom
// Unaudited label, disclaimer placeholder, first-screen order, mainnet build target, no hub UI.
import { act, type ReactElement } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WagmiProvider } from "wagmi";
import { App } from "./App";
import { buildTarget, isMainnetBuild, showTestnetDemoUi } from "./buildTarget";
import {
  FULL_DISCLAIMER_PLACEHOLDER,
  FULL_DISCLAIMER_SOURCE,
  UNAUDITED_LABEL,
} from "./UnauditedNotice";
import { wagmiConfig } from "./wagmi";

const WALLET = "0x1111111111111111111111111111111111111111" as const;

const accountState = vi.hoisted(() => ({
  address: undefined as `0x${string}` | undefined,
  isConnected: false,
  chainId: undefined as number | undefined,
}));

vi.mock("./lib/holdings", () => ({
  readLiveHoldings: async () => ({ tokenBalance: 10n ** 24n, nativeBalance: 0n }),
  readLivePermitAuth: async () => ({ tokenName: "Sample", permitNonce: 0n }),
}));

vi.mock("wagmi", async () => {
  const actual = await vi.importActual<typeof import("wagmi")>("wagmi");
  return {
    ...actual,
    useAccount: () => ({
      address: accountState.address,
      isConnected: accountState.isConnected,
      chainId: accountState.chainId,
      addresses: accountState.address ? [accountState.address] : undefined,
      status: accountState.isConnected ? "connected" : "disconnected",
      connector: undefined,
      isConnecting: false,
      isReconnecting: false,
      isDisconnected: !accountState.isConnected,
    }),
  };
});

async function renderApp(ui: ReactElement = <App />) {
  window.history.pushState({}, "", "/");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      <WagmiProvider config={wagmiConfig} reconnectOnMount={false}>
        <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
      </WagmiProvider>,
    );
  });
  return {
    container,
    async unmount() {
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function connectWallet() {
  accountState.address = WALLET;
  accountState.isConnected = true;
  accountState.chainId = 421614;
}

function precedes(a: Element, b: Element): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

afterEach(() => {
  accountState.address = undefined;
  accountState.isConnected = false;
  accountState.chainId = undefined;
  vi.unstubAllEnvs();
  window.history.pushState({}, "", "/");
});

describe("build target", () => {
  it("treats only mainnet as a mainnet build", () => {
    expect(buildTarget(undefined)).toBe("testnet");
    expect(buildTarget("")).toBe("testnet");
    expect(buildTarget("testnet")).toBe("testnet");
    expect(buildTarget("mainnet")).toBe("mainnet");
    expect(buildTarget(" Mainnet ")).toBe("mainnet");
    expect(isMainnetBuild("mainnet")).toBe(true);
    expect(showTestnetDemoUi("mainnet")).toBe(false);
    expect(showTestnetDemoUi("testnet")).toBe(true);
  });
});

describe("unaudited label", () => {
  it("uses the exact required text", () => {
    expect(UNAUDITED_LABEL).toBe("Unaudited, use at your own risk");
  });

  it("shows the label before the Connect wallet button, and the network picker and Connect wallet before the hero", async () => {
    const view = await renderApp();
    const labels = view.container.querySelectorAll("[data-testid='unaudited-label']");
    const top = view.container.querySelector("[data-testid='unaudited-label'][data-place='before-connect']");
    const connect = view.container.querySelector("[data-testid='connect-wallet']");
    const network = view.container.querySelector(".chain-switch");
    const hero = view.container.querySelector(".stranded-hero");
    expect(labels.length).toBe(2);
    expect(top?.textContent).toBe("Unaudited, use at your own risk");
    expect(top?.getAttribute("role")).toBe("note");
    expect(connect).not.toBeNull();
    expect(network).not.toBeNull();
    expect(hero).not.toBeNull();
    expect(precedes(top!, connect!)).toBe(true);
    expect(precedes(network!, hero!)).toBe(true);
    expect(precedes(connect!, hero!)).toBe(true);
    await view.unmount();
  });

  it("shows the label right before the sign button in the sign step", async () => {
    const view = await renderApp();
    const sign = view.container.querySelector("[data-testid='sign-order']");
    const label = view.container.querySelector("[data-testid='unaudited-label'][data-place='before-sign']");
    expect(sign).not.toBeNull();
    expect(label?.textContent).toBe("Unaudited, use at your own risk");
    expect(label?.closest("section")).toBe(sign?.closest("section"));
    expect(label?.nextElementSibling).toBe(sign);
    await view.unmount();
  });

  it("shows the disclaimer placeholder wired to Lawyer's draft path", async () => {
    const view = await renderApp();
    const slot = view.container.querySelector("[data-testid='disclaimer-slot']");
    const connect = view.container.querySelector("[data-testid='connect-wallet']");
    expect(slot?.textContent).toBe(FULL_DISCLAIMER_PLACEHOLDER);
    expect(FULL_DISCLAIMER_PLACEHOLDER).toBe("Full disclaimer: coming soon");
    expect(slot?.getAttribute("data-disclaimer-source")).toBe(FULL_DISCLAIMER_SOURCE);
    expect(precedes(slot!, connect!)).toBe(true);
    await view.unmount();
  });
});

describe("testnet demo and faucet UI by build target", () => {
  it("shows the testnet demo banner, guide, disclosure and faucet on a testnet build", async () => {
    vi.stubEnv("VITE_STRANDED_BUILD_TARGET", "");
    connectWallet();
    const view = await renderApp();
    const text = view.container.textContent ?? "";
    expect(view.container.querySelector("[data-testid='demo-banner']")).not.toBeNull();
    expect(view.container.querySelector("[data-testid='rescue-guide']")).not.toBeNull();
    expect(view.container.querySelector("[data-testid='token-disclosure']")).not.toBeNull();
    expect(text).toContain("Get test tDEMO");
    await view.unmount();
  });

  it("hides the testnet demo banner, guide, disclosure and faucet on a mainnet build", async () => {
    vi.stubEnv("VITE_STRANDED_BUILD_TARGET", "mainnet");
    connectWallet();
    const view = await renderApp();
    const text = view.container.textContent ?? "";
    expect(view.container.querySelector("[data-testid='demo-banner']")).toBeNull();
    expect(view.container.querySelector("[data-testid='rescue-guide']")).toBeNull();
    expect(view.container.querySelector("[data-testid='token-disclosure']")).toBeNull();
    expect(text).not.toContain("Get test tDEMO");
    expect(text).not.toContain("Get 2 tDEMO");
    expect(text).not.toMatch(/testnet demo/i);
    // The risk label and the connect and network controls stay on a mainnet build.
    expect(view.container.querySelectorAll("[data-testid='unaudited-label']").length).toBe(2);
    expect(view.container.querySelector(".chain-switch")).not.toBeNull();
    await view.unmount();
  });
});

describe("hub UI", () => {
  for (const target of ["", "mainnet"]) {
    it(`keeps the ticket hub out of the wallet UI (build target "${target}")`, async () => {
      vi.stubEnv("VITE_STRANDED_BUILD_TARGET", target);
      connectWallet();
      const view = await renderApp();
      const text = view.container.textContent ?? "";
      expect(text).not.toMatch(/\bhub\b/i);
      expect(text).not.toMatch(/ticket/i);
      expect(text).not.toMatch(/thyreos/i);
      expect(view.container.querySelector("[href*='hub'], [id*='hub'], [data-testid*='hub']")).toBeNull();
      await view.unmount();
    });
  }
});

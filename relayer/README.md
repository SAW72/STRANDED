# Arb Sepolia relayer

Testnet relayer for GasRescueSwap on Arbitrum Sepolia (chain id `421614`). It serves `POST /v1/quotes` and `POST /v1/rescues`. The process binds `0.0.0.0:$PORT` on Render and `127.0.0.1` locally.

Runtime secrets stay in the environment. Do not put `RELAYER_PRIVATE_KEY` in a file or in git. This service does not broadcast from unit tests.

## Rescue limits

Each successful rescue pays gas from the router inventory (up to 0.001 testnet ETH). These limits (1 per wallet, 3 per IP, 4 hours) slow repeat use. The demo token is SDEMO "Stranded Demo Token" (`0xE3cb1AC5EDc70D3a85250a8c00cBe3A45AFc616C`). It has a fixed supply of 20 and no mint, so the whole supply can draw at most 0.01 testnet ETH. Set both to that address. `DEMO_TOKEN` wins over `TOKEN_ADDRESS`. GRTT and gMOCK were delisted Oct 1, 2026.

```
TOKEN_ADDRESS=0xE3cb1AC5EDc70D3a85250a8c00cBe3A45AFc616C
DEMO_TOKEN=0xE3cb1AC5EDc70D3a85250a8c00cBe3A45AFc616C
```

Defaults apply when the variables are **unset**, including on the live Render service:

| Variable | Default | Disable |
| --- | --- | --- |
| `RESCUE_LIMIT_PER_WALLET` | `1` successful rescue | `0`, `off`, `false`, `disabled`, `none` |
| `RESCUE_LIMIT_PER_IP` | `3` successful rescues | same |
| `RESCUE_LIMIT_WINDOW_MS` | `14400000` (4 hours) | — |
| `RESCUE_LIMIT_WINDOW_HOURS` | used only when `RESCUE_LIMIT_WINDOW_MS` is unset | — |
| `TRUSTED_PROXY_HOPS` | `1` | `0` uses the rightmost `X-Forwarded-For` hop |

`RESCUE_LIMIT_WINDOW_MS` wins over hours. A blank value is treated as unset.

The IP default is 3, not 1. One judge needs a single rescue, which the wallet limit already covers. Three leaves room for a second wallet or a teammate on the same network, and still stops one address from taking the ~19 max payouts that drain the router. Set `RESCUE_LIMIT_PER_IP=0` only if judges share a VPN and hit the backstop.

Only a **successful** broadcast counts. A reverted simulation, a rejected quote, or an in-flight rescue that fails does not count. A rescue which broadcasts and then reverts on chain still uses up the wallet and IP slot. A second request while the first broadcast is still running gets 429 with an "already in progress" message and a short `retryAfter` (30 seconds), not the 4-hour window.

Limits are checked after the body is validated and **before** quote RPC, nonce reservation, simulation, or broadcast. `GET /health` stays 200. The kill switch still returns `503` `relayer_paused` before the limiter runs. CORS is unchanged: allowed origins are echoed, including on 429 and 400.

Counts are stored in `$DATA_DIR/rescue-limits.json` (same directory as the rescue log). The file holds wallet addresses, client IPs, and timestamps only. A new process on the same disk reloads them. Render's filesystem is ephemeral, so a deploy or service restart starts a fresh window; the limit still holds for the life of the running instance. If the file is missing or unreadable, the process starts from an empty window and logs `rescue_limit_load ignored`.

### Client IP

Render fronts the service with Cloudflare. A client-supplied leftmost `X-Forwarded-For` value is spoofable, because the proxy appends instead of replacing the header. The rightmost value is usually a shared Cloudflare address.

1. Use `CF-Connecting-IP` when it is a single IP (Cloudflare overwrites it). `True-Client-IP` is ignored.
2. Otherwise walk `X-Forwarded-For` from the right, skip `TRUSTED_PROXY_HOPS` (default 1), and take that hop.
3. If the chain is shorter than the trusted suffix, use the rightmost hop.
4. With no forwarding headers, use the socket address. Addresses are normalized (expanded `::`, lowercase, no zone id, brackets, or port). IPv4-mapped IPv6 (`::ffff:a.b.c.d`) is the IPv4 address.
5. IPv6 clients share one rate-limit bucket per `/64`. IPv4 stays one bucket per address.

### 429 body

```json
{
  "ok": false,
  "error": "rate_limited_wallet",
  "message": "This wallet already got a rescue. You can try again at 2026-10-01T22:00:00.000Z.",
  "retryAfter": 14400,
  "retryAt": "2026-10-01T22:00:00.000Z"
}
```

`error` is `rate_limited_wallet` or `rate_limited_ip`. `retryAfter` is seconds. The response also sets `Retry-After` to that number. The IP message is `Too many rescues from this network. You can try again at <ISO time>.` When the wallet cap is higher than 1, the wallet message is `Too many rescues from this wallet. You can try again at <ISO time>.` A rescue already in progress keeps the same timestamp fields and says you can try again at that time.

`GET /health` includes the configured caps (not who has used them):

```json
"rescueLimits": {
  "perWallet": 1,
  "perIp": 3,
  "windowMs": 14400000,
  "walletEnabled": true,
  "ipEnabled": true,
  "trustedProxyHops": 1
}
```

A disabled cap is `null` and its `*Enabled` flag is `false`.

`pointsHook` is true when the points post is configured. The response does not include the secret or the URL. On startup the relayer posts the completed Arb Sepolia rescue `0x044e4ba0a0a1712024acafd2c43ddeaeeec0e2b12183d87bdf4dc070eab9d68f` when that flag is true. A process with `QA_POINTS_TARGET` set skips that post.

## Quote and rescue errors

Bad input is HTTP 400 with `{ "ok": false, "error": "<code>", "message": "..." }`. No stack traces, RPC URLs, or secrets.

| Case | Code | Message |
| --- | --- | --- |
| Empty body, invalid JSON, or a non-object | `invalid_json` | That request doesn't look right. Please try again. |
| Missing wallet on a quote or rescue | `missing_user` | A wallet address is required. |
| Malformed wallet address | `invalid_address` | That wallet address doesn't look right. |
| Malformed token address | `invalid_address` | That token address doesn't look right. |
| Missing, non-numeric, negative, or zero amount | `invalid_amount` | That amount isn't valid. Please check it and try again. |
| The amount split does not fit | `invalid_amount_split` | That amount isn't valid. Please check it and try again. |
| Chain other than Arbitrum Sepolia | `wrong_chain` | This rescue only works on Arbitrum Sepolia. |
| Token has no contract code | `token_not_contract` | That token isn't supported for rescue. |
| Amount is too small to pay gas | `amount_too_small` | That amount is too small to rescue. Please try a larger amount. |
| Amount is larger than the wallet balance | `insufficient_balance` | That amount is larger than this wallet's balance. |
| Kill switch | `relayer_paused` | Rescues are paused right now. Please try again later. |
| Not enough gas set aside for the rescue | `quote_unavailable` | There isn't enough gas available for this rescue right now. Please try again later. |
| Upstream network failure | `upstream_unavailable` | The network is unavailable right now. Please try again in a moment. |
| Broadcast did not go through | `broadcast_failed` | The rescue didn't go through. Please try again in a moment. |
| Quote no longer matches the signed request | `path_mismatch` | This rescue quote doesn't match the request. Please get a new quote and try again. |
| Signed route is not the one this service uses | `router_not_allowed` | This rescue route isn't available. Please get a new quote and try again. |
| The rescue check failed before broadcast | `simulation_failed` | This rescue wouldn't go through right now. Please get a new quote and try again. |

`simulation_failed` may also include `revert`. That field is only an allowlisted custom-error name that viem decoded from the simulation ABI (the GasRescueSwap and LockedDemoSwapRouter errors, plus `ERC2612InvalidSigner`). If there is no decoded allowlisted name, `revert` is omitted. `SwapFailed` uses "There isn't enough gas available for this rescue right now. Please try again later." `ERC2612InvalidSigner` uses "The signature didn't match. Please get a new quote and sign again." Every other case keeps the generic sentence above. The server log still records the underlying detail, with URLs and secret-like strings removed.

`quote_unavailable` and `upstream_unavailable` stay HTTP 502. The kill switch stays HTTP 503. An unexpected crash is HTTP 500 `request_failed` with no other fields.

## Broadcast retry

After simulation succeeds, `withBroadcastRetry` retries nonce-too-low, replacement-underpriced, and transient HTTP/RPC failures. viem's `BaseError.walk` takes a predicate; passing `true` throws and used to skip the retry. Contract reverts are not retried.

`BROADCAST_MAX_ATTEMPTS` (default 3) and `BROADCAST_RETRY_BASE_MS` (default 200) are unchanged.


## Sanctions screening (OFAC SDN list)

The relayer checks every quote and every rescue against the digital currency addresses on the official US Treasury OFAC SDN list. This is testnet code today. It is meant to be in place before any mainnet use.

**What is checked.** Before a quote is built and before a rescue is submitted, including re-quotes and retries, the relayer looks at:

- the user's wallet
- the token being rescued (including the configured default token)
- the token destination (`to`, where the leftover tokens go)
- the native gas destination (`nativeTo`)
- on a rescue, the fee recipient (`order.feeTo`)
- on a rescue, the token and recipient encoded in `swapData`

On `POST /v1/rescues`, `order.feeTo` must match the relayer's configured `FEE_TO`, ignoring letter case. A different or missing fee recipient returns HTTP 400 `fee_recipient_mismatch`. If `FEE_TO` is unset or invalid, submits return HTTP 503 `fee_recipient_unavailable` (the server also refuses to start without `FEE_TO`). This pins only where the fee goes. The fee amount and its calculation are unchanged.

`swapData` may use upper or lower case hex, including the `0x` prefix. It must be a complete `swapExact` call. Unreadable data returns HTTP 400 `invalid_swap_data`, and any other function returns HTTP 400 `unsupported_swap_data`. When `swapData` is omitted, the relayer builds it from the screened order fields.

Address matching ignores upper and lower case for EVM addresses. The check runs on `POST /quotes`, `POST /v1/quotes` and `POST /v1/rescues`. This relayer has no bridge-out route.

**What the caller sees.**

| Case | HTTP | Code | Message |
| --- | --- | --- | --- |
| `order.feeTo` is not the configured `FEE_TO` | 400 | `fee_recipient_mismatch` | The fee recipient doesn't match this quote. Please get a new quote and try again. |
| `swapData` can't be decoded | 400 | `invalid_swap_data` | The swap data isn't valid. Please get a new quote and try again. |
| `swapData` is not `swapExact` | 400 | `unsupported_swap_data` | This swap type isn't supported. Please get a new quote and try again. |
| An address is on the SDN list | 403 | `sanctioned_address` | This request can't be processed. |
| The list is missing, unreadable, corrupt, empty, suspiciously small, or older than the max age | 503 | `sanctions_list_unavailable` | Rescues are unavailable right now. Please try again later. |

The 403 reply does not say which address or field matched. Each blocked attempt is appended to `$DATA_DIR/rescues.jsonl` as `sanctions_blocked` with the matched address, the list publish date, the list SHA-256 and a timestamp. No keys or signatures are logged.

**Fail closed.** If the list can't be used, quotes and rescues are refused with 503. The relayer never falls back to allowing requests. `GET /health` stays HTTP 200 so the host does not restart the service, and it shows the state under `sanctions`: `available`, `reason` (for example `missing`, `corrupt`, `empty`, `too_small`, `stale`), `publishDate`, `fetchedAt`, `sourceSha256`, `evmAddressCount` and `lastRefresh`. If `available` is `false`, rescues are being refused.

**Where the list comes from.** `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML`. The repo ships a compact snapshot, `sanctions/sdn-snapshot.json`, with only the digital currency addresses, the publish date, the record count and the SHA-256 of the downloaded XML. The full 30 MB XML is not committed. The snapshot bundled on 2027-01-01 came from the list published 12/18/2026 and holds 127 unique EVM addresses and 4 Solana addresses. Solana addresses are stored for reference; this relayer only handles EVM addresses.

**Refreshing.** The running relayer downloads the list itself at startup and every 24 hours (`SANCTIONS_REFRESH_HOURS`). A download is accepted only if it is complete SDN XML, its record count matches, it has at least `SANCTIONS_MIN_EVM_ADDRESSES` EVM addresses, and its publish date is not older than the list in use. The new snapshot is written to a temp file and renamed over `$DATA_DIR/sanctions/sdn-snapshot.json`, so a failed refresh never leaves a half-written list. If a refresh fails, the last good list stays in use until it is older than `SANCTIONS_MAX_AGE_HOURS` (default 168, seven days) since it was downloaded. After that, quotes and rescues return 503 until a refresh succeeds. Render's disk is ephemeral, so after a restart the relayer starts from the bundled snapshot and refreshes in the background.

`SANCTIONS_SOURCE_URL` must be HTTPS on `sanctionslistservice.ofac.treas.gov`. Any other value stops the relayer at startup and makes a manual refresh exit with an error. Automatic redirects are disabled. The official OFAC service redirects its download to OFAC's published-file storage, `https://wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com/Published/...`, so the relayer allows that one redirect only and refuses every other redirect.

To refresh by hand from the `relayer` folder:

```
node sanctions/refresh.mjs          # download, verify, replace the snapshot
node sanctions/refresh.mjs --check  # download and verify only, write nothing
```

The command prints the publish date, SHA-256 and address counts, and exits 1 on failure without touching the previous snapshot. No separate cron service is needed, and none was created.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SANCTIONS_MAX_AGE_HOURS` | `168` | Refuse quotes and rescues when the list was last downloaded longer ago than this. |
| `SANCTIONS_MIN_EVM_ADDRESSES` | `50` | Treat a list with fewer EVM addresses as broken. |
| `SANCTIONS_REFRESH_HOURS` | `24` | How often the relayer downloads the list again. |
| `SANCTIONS_REFRESH` | on | Set `off` to stop automatic downloads (the max age still applies). |
| `SANCTIONS_SNAPSHOT_PATH` | `$DATA_DIR/sanctions/sdn-snapshot.json` | Where refreshed snapshots are written. |
| `SANCTIONS_SOURCE_URL` | official SDN XML URL | Only HTTPS URLs on `sanctionslistservice.ofac.treas.gov` are accepted. |

There is no switch to turn screening off.

**Limits.** Only the OFAC SDN list is used. Other sanctions lists, IP or country blocking, and screening of indirect exposure (for example funds that passed through a listed address) are not included.

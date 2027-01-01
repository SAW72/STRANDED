import { createHash } from "node:crypto";

/** Official OFAC SDN XML export (Sanctions List Service). Redirects to OFAC's published file. */
export const OFAC_SDN_XML_URL =
  "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML";

export const SNAPSHOT_FORMAT = "stranded-ofac-sdn-snapshot/v1";

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const DC_PREFIX = "Digital Currency Address - ";

function decodeXml(text) {
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function bad(reason) {
  const err = new Error(`sdn_parse_failed: ${reason}`);
  err.reason = reason;
  return err;
}

/** "MM/DD/YYYY" (OFAC) to "YYYY-MM-DD". */
export function normalizePublishDate(raw) {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(raw || "").trim());
  if (!m) return null;
  const [, mm, dd, yyyy] = m;
  const month = Number(mm);
  const day = Number(dd);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${yyyy}-${mm.padStart(2, "0")}-${dd.padStart(2, "0")}`;
}

/**
 * Parse the OFAC SDN XML and pull out every digital currency address.
 * Throws when the document is not a complete SDN XML export.
 *
 * EVM-shaped addresses (0x + 40 hex) are kept lowercased, whatever asset label
 * OFAC used (ETH, USDT, USDC, ARB, BSC, ETC, ...). Solana addresses are kept
 * as published (base58 is case-sensitive). Other chains are counted only.
 *
 * @param {string | Uint8Array} input
 */
export function parseSdnXml(input) {
  const bytes = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  const xml = bytes.toString("utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (!/<sdnList[\s>]/.test(xml)) throw bad("not_sdn_xml");
  if (!/<\/sdnList>\s*$/.test(xml)) throw bad("truncated");

  const publishRaw = /<Publish_Date>\s*([^<]*?)\s*<\/Publish_Date>/.exec(xml);
  const publishDate = normalizePublishDate(publishRaw && publishRaw[1]);
  if (!publishDate) throw bad("missing_publish_date");
  const countRaw = /<Record_Count>\s*(\d+)\s*<\/Record_Count>/.exec(xml);
  if (!countRaw) throw bad("missing_record_count");
  const recordCount = Number(countRaw[1]);
  const entries = (xml.match(/<sdnEntry>/g) || []).length;
  if (entries === 0) throw bad("no_entries");
  if (entries !== recordCount) throw bad("record_count_mismatch");

  const evm = new Set();
  const solana = new Set();
  const countsByAsset = {};
  const evmCountsByAsset = {};
  let digitalCurrencyIds = 0;
  let unrecognized = 0;
  const idRe = /<idType>\s*([^<]*?)\s*<\/idType>\s*<idNumber>\s*([^<]*?)\s*<\/idNumber>/g;
  for (const m of xml.matchAll(idRe)) {
    const idType = decodeXml(m[1]).trim();
    if (!idType.startsWith(DC_PREFIX)) continue;
    digitalCurrencyIds += 1;
    const asset = idType.slice(DC_PREFIX.length).trim().toUpperCase();
    const value = decodeXml(m[2]).trim();
    countsByAsset[asset] = (countsByAsset[asset] || 0) + 1;
    if (EVM_ADDRESS.test(value)) {
      evm.add(value.toLowerCase());
      evmCountsByAsset[asset] = (evmCountsByAsset[asset] || 0) + 1;
    } else if (asset === "SOL" && SOLANA_ADDRESS.test(value)) {
      solana.add(value);
    } else if (asset === "ETH" || asset === "SOL") {
      unrecognized += 1;
    }
  }
  if (unrecognized > 0) throw bad("unrecognized_address_format");

  return {
    publishDate,
    recordCount,
    sha256,
    digitalCurrencyIds,
    countsByAsset,
    evmCountsByAsset,
    evm: [...evm].sort(),
    solana: [...solana].sort(),
  };
}

/** Build the compact snapshot the relayer loads. */
export function buildSnapshot(parsed, { fetchedAt, sourceUrl = OFAC_SDN_XML_URL }) {
  return {
    format: SNAPSHOT_FORMAT,
    source: sourceUrl,
    publishDate: parsed.publishDate,
    recordCount: parsed.recordCount,
    sourceSha256: parsed.sha256,
    fetchedAt,
    digitalCurrencyIds: parsed.digitalCurrencyIds,
    countsByAsset: parsed.countsByAsset,
    evmCountsByAsset: parsed.evmCountsByAsset,
    evm: parsed.evm,
    solana: parsed.solana,
  };
}

/**
 * Validate a snapshot read from disk. Returns { ok, reason, snapshot }.
 * Never throws.
 */
export function validateSnapshot(raw, { minEvmAddresses }) {
  let snap = raw;
  if (typeof raw === "string" || raw instanceof Uint8Array) {
    try {
      snap = JSON.parse(typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8"));
    } catch {
      return { ok: false, reason: "corrupt" };
    }
  }
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return { ok: false, reason: "corrupt" };
  if (snap.format !== SNAPSHOT_FORMAT) return { ok: false, reason: "corrupt" };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(snap.publishDate || ""))) return { ok: false, reason: "corrupt" };
  if (!/^[0-9a-f]{64}$/.test(String(snap.sourceSha256 || ""))) return { ok: false, reason: "corrupt" };
  const fetched = Date.parse(String(snap.fetchedAt || ""));
  if (!Number.isFinite(fetched)) return { ok: false, reason: "corrupt" };
  if (!Array.isArray(snap.evm) || !snap.evm.every((a) => typeof a === "string" && /^0x[0-9a-f]{40}$/.test(a))) {
    return { ok: false, reason: "corrupt" };
  }
  if (snap.evm.length === 0) return { ok: false, reason: "empty" };
  if (snap.evm.length < minEvmAddresses) return { ok: false, reason: "too_small" };
  return { ok: true, snapshot: snap, fetchedMs: fetched };
}

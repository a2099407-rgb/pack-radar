import type { DealHit, DealKind, DealLanguage, DealScanResult, DealWatch } from "./deals-types";
import { watchLanguage, watchLocation, watchOfficial } from "./deals-types";
import { ebayBinUrl } from "./deals-url";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const CACHE_MS = 8_000;
let cache: { at: number; key: string; result: DealScanResult } | null = null;
let gbpPerUsd = 0.74;
let fxAt = 0;

type PcProduct = {
  id: string;
  productName: string;
  consoleName: string;
  category?: string;
  imageUri?: string;
  price1?: string;
  price2?: string;
  price3?: string;
};

type PcOffer = {
  "offer-id"?: string;
  "offer-url"?: string;
  "product-name"?: string;
  "console-name"?: string;
  "include-string"?: string;
  "image-url"?: string;
  price?: number;
  "is-sold"?: boolean;
  "cert-id"?: string;
};

const SEALED_RE =
  /\b(elite trainer|etb|booster box|booster bundle|upc|collection box|tin|blister|mini tin|build (?:and|&) battle)\b/i;

const UNOFFICIAL_RE =
  /\b(fan ?art|custom card|unofficial|proxy|handmade|replica|bootleg|fake|counterfeit|ai generated|reprint|homage)\b/i;

function detectLanguage(blob: string): DealLanguage | "mixed" {
  const n = blob.toLowerCase();
  if (/\bjapanese\b|\bjapan\b|\bjpn\b/.test(n)) return "ja";
  if (/\bkorean\b|\bkor\b/.test(n)) return "ko";
  if (/\bchinese\b|\bsimplified chinese\b/.test(n)) return "zh";
  if (/\bfrench\b|\bfran[cç]ais\b/.test(n)) return "fr";
  if (/\bgerman\b|\bdeutsch\b/.test(n)) return "de";
  return "en";
}

function languageMatches(blob: string, language: DealLanguage): boolean {
  if (language === "any") return true;
  return detectLanguage(blob) === language;
}

function isOfficialProduct(p: PcProduct): boolean {
  const blob = `${p.productName} ${p.consoleName} ${p.category ?? ""}`;
  if (UNOFFICIAL_RE.test(blob)) return false;
  return /pokemon/i.test(blob);
}

async function readJson<T>(url: string, timeout = 8000): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json,text/plain" },
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function loadFx(): Promise<number> {
  if (Date.now() - fxAt < 6 * 60 * 60 * 1000 && gbpPerUsd > 0) return gbpPerUsd;
  const data = await readJson<{ rates?: { GBP?: number } }>(
    "https://api.frankfurter.app/latest?from=USD&to=GBP",
    6000,
  );
  const rate = data?.rates?.GBP;
  if (rate && rate > 0) {
    gbpPerUsd = rate;
    fxAt = Date.now();
  }
  return gbpPerUsd;
}

function parseUsdToCents(raw: string | number | null | undefined): number | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return Math.round(raw);
  const n = Number.parseFloat(String(raw).replace(/[^0-9.]/g, ""));
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

function usdCentsToGbpPence(cents: number, rate: number): number {
  return Math.round(cents * rate);
}

function kindOfProduct(p: PcProduct, kind: DealKind): boolean {
  const blob = `${p.productName} ${p.consoleName}`;
  const sealed = SEALED_RE.test(blob);
  if (kind === "sealed") return sealed;
  if (kind === "raw") return !sealed;
  return true;
}

function normalizeDeal(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
}

function queryMatchesProduct(query: string, p: PcProduct): boolean {
  const blob = ` ${normalizeDeal(`${p.productName} ${p.consoleName}`)} `;
  const tokens = normalizeDeal(query)
    .split(" ")
    .filter((t) => t.length > 1 && !["psa", "cgc", "bgs", "the", "and", "pokemon", "tcg", "ex"].includes(t));
  if (tokens.length === 0) return blob.includes(` ${normalizeDeal(query)} `);
  const numbers = tokens.filter((t) => /^\d{2,}$/.test(t));
  if (numbers.some((n) => !blob.includes(` ${n} `))) return false;
  const names = tokens.filter((t) => !/^\d+$/.test(t) && t.length >= 4);
  if (names.some((n) => !blob.includes(` ${n} `))) return false;
  const hit = tokens.filter((t) => blob.includes(` ${t} `)).length;
  return hit / tokens.length >= 0.7;
}

function marketUsdCents(p: PcProduct, kind: DealKind, include = ""): number | null {
  const a = parseUsdToCents(p.price1);
  const b = parseUsdToCents(p.price2);
  const c = parseUsdToCents(p.price3);
  const label = include.toLowerCase();
  if (/psa 10|bgs 10|cgc 10|gem mint/.test(label)) return b || a;
  if (/grade 9|psa 9|bgs 9/.test(label)) return c || a;
  if (/ungraded|raw|normal wear/.test(label)) return a;
  if (kind === "graded") return b || c || a;
  if (kind === "sealed") return a || c || b;
  return a || c || b;
}

function offerMatchesKind(offer: PcOffer, kind: DealKind): boolean {
  const label = `${offer["include-string"] ?? ""} ${offer["product-name"] ?? ""}`;
  if (kind === "graded") return /psa|bgs|cgc|ace|grade/i.test(label) || Boolean(offer["cert-id"]);
  if (kind === "sealed") return SEALED_RE.test(label) || true;
  return !/psa 10|bgs 10|cgc 10/i.test(label);
}

async function searchProducts(query: string): Promise<PcProduct[]> {
  const url = `https://www.pricecharting.com/search-products?q=${encodeURIComponent(query)}&type=prices`;
  const data = await readJson<{ products?: PcProduct[] }>(url, 8000);
  const products = data?.products ?? [];
  return products.filter((p) => isOfficialProduct(p));
}

async function productOffers(productId: string): Promise<PcOffer[]> {
  const data = await readJson<{ offers?: PcOffer[] }>(
    `https://www.pricecharting.com/offers?product=${encodeURIComponent(productId)}`,
    8000,
  );
  return (data?.offers ?? []).filter((o) => o["is-sold"] !== true && typeof o.price === "number");
}

export async function scanDeals(watches: DealWatch[]): Promise<DealScanResult> {
  const key = JSON.stringify(watches);
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.result;
  const started = Date.now();
  const rate = await loadFx();
  const hits: DealHit[] = [];
  const seen = new Set<string>();

  const active = watches.slice(0, 12);
  for (const watch of active) {
    const q = watch.query.trim();
    if (q.length < 2) continue;
    const language = watchLanguage(watch);
    const location = watchLocation(watch);
    const officialOnly = watchOfficial(watch);
    const searchQ = [
      q,
      watch.kind === "graded" ? "psa" : "",
      language === "ja" ? "japanese" : language === "ko" ? "korean" : language === "zh" ? "chinese" : "",
    ]
      .filter(Boolean)
      .join(" ");
    const products = (await searchProducts(searchQ))
      .filter((p) => {
        const blob = `${p.productName} ${p.consoleName}`;
        if (officialOnly && !isOfficialProduct(p)) return false;
        if (!kindOfProduct(p, watch.kind)) return false;
        if (!queryMatchesProduct(q, p)) return false;
        if (!languageMatches(blob, language)) return false;
        return true;
      })
      .slice(0, 4);

    const offerSets = await Promise.all(products.map((p) => productOffers(p.id)));
    const ebayOpts = { language, location, officialOnly };
    products.forEach((product, i) => {
      const ebayUrl = ebayBinUrl(
        `${product.productName} ${product.consoleName.replace(/^Pokemon\s+/i, "")}`,
        watch.maxPence ? watch.maxPence / 100 : null,
        watch.kind,
        ebayOpts,
      );

      for (const offer of offerSets[i] ?? []) {
        if (!offerMatchesKind(offer, watch.kind)) continue;
        const offerBlob = `${offer["product-name"] ?? ""} ${offer["console-name"] ?? ""} ${offer["include-string"] ?? ""}`;
        if (officialOnly && UNOFFICIAL_RE.test(offerBlob)) continue;
        if (!languageMatches(`${product.productName} ${product.consoleName} ${offerBlob}`, language)) continue;
        const marketCents = marketUsdCents(product, watch.kind, offer["include-string"] ?? "");
        if (!marketCents) continue;
        const marketPence = usdCentsToGbpPence(marketCents, rate);
        const capFromPct =
          watch.belowPct > 0 ? Math.round(marketPence * (1 - watch.belowPct / 100)) : null;
        const cap = [watch.maxPence, capFromPct].filter((n): n is number => n != null && n > 0);
        const target = cap.length ? Math.min(...cap) : marketPence;
        const pricePence = usdCentsToGbpPence(offer.price ?? 0, rate);
        if (pricePence <= 0 || pricePence > target) continue;
        const belowPct = Math.round(((marketPence - pricePence) / marketPence) * 100);
        if (belowPct < (watch.belowPct || 0) && (watch.maxPence == null || pricePence > watch.maxPence)) {
          continue;
        }
        const id = offer["offer-id"] ?? `${watch.id}:${product.id}:${offer.price}`;
        if (seen.has(id)) continue;
        seen.add(id);
        hits.push({
          id,
          watchId: watch.id,
          title: `${product.productName}${offer["include-string"] ? ` · ${offer["include-string"]}` : ""}`,
          setName: product.consoleName,
          kind: watch.kind,
          url: offer["offer-url"]
            ? `https://www.pricecharting.com${offer["offer-url"]}`
            : ebayUrl,
          ebayUrl: ebayBinUrl(
            `${product.productName} ${product.consoleName.replace(/^Pokemon\s+/i, "")}`,
            Math.round(target / 100),
            watch.kind,
            ebayOpts,
          ),
          pricePence,
          marketPence,
          belowPct,
          image: offer["image-url"] ?? product.imageUri,
          at: Date.now(),
        });
      }
    });
  }

  hits.sort((a, b) => b.belowPct - a.belowPct || a.pricePence - b.pricePence);
  const result: DealScanResult = {
    scannedAt: Date.now(),
    durationMs: Date.now() - started,
    hits: hits.slice(0, 40),
    watched: active.length,
  };
  cache = { at: Date.now(), key, result };
  return result;
}

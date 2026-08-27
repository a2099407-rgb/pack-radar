import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { RETAILER_BY_ID, type CatalogProduct } from "./catalog";
import { parseGbpToPence } from "./utils";
import { buildListing, dedupeListings } from "./listing";
import type { Listing, ScanResult, SourceReport, StockStatus } from "./scan-types";

const execFileAsync = promisify(execFile);
const FETCH_PY = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/http-fetch.py");

const UA_POOL = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:131.0) Gecko/20100101 Firefox/131.0",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1",
];
const LANG_POOL = ["en-GB,en;q=0.9", "en-GB,en;q=0.8", "en-GB,en-US;q=0.8,en;q=0.6"];
const PYTHON_HOSTS =
  /chaoscards\.co\.uk|smythstoys\.com|game\.co\.uk|argos\.co\.uk|george\.com|very\.co\.uk|morrisons\.com|sainsburys\.co\.uk|johnlewis\.com|pokemoncenter\.com|whsmith\.co\.uk|thetoyshop\.com|hmv\.com|zavvi\.com/i;

const CACHE_MS = 18_000;
const PROBE_EVERY_MS = 120_000;
let cache: { at: number; result: ScanResult } | null = null;
let lastProbeAt = 0;
let lastProbes: SourceReport[] = [];
let extraCatalog: CatalogProduct[] = [];

type FetchOut = { ok: boolean; status: number; text: string; firewalled: boolean };

function pickHeaders(): Record<string, string> {
  return {
    "User-Agent": UA_POOL[Math.floor(Math.random() * UA_POOL.length)]!,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
    "Accept-Language": LANG_POOL[Math.floor(Math.random() * LANG_POOL.length)]!,
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
  };
}

function jitter(minMs = 200, maxMs = 800): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, minMs + Math.random() * (maxMs - minMs)));
}

async function mapStaggered<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (const item of items) {
    await jitter();
    out.push(await fn(item));
  }
  return out;
}

function isChallengePage(text: string): boolean {
  return /incapsula|_incapsula_resource|cf-mitigated|captcha|challenge|pardon our interruption|access denied|attention required|just a moment|enable javascript and cookies to continue|perimeterx|datadome/i.test(
    text.slice(0, 4000),
  );
}

async function fetchUrlDirect(url: string, timeout = 8000): Promise<FetchOut> {
  try {
    const res = await fetch(url, { headers: pickHeaders(), redirect: "follow", signal: AbortSignal.timeout(timeout) });
    const text = await res.text();
    const firewalled = res.status === 403 || res.status === 429 || res.status === 503 || isChallengePage(text);
    return { ok: res.ok && !firewalled, status: res.status, text, firewalled };
  } catch (err) {
    return { ok: false, status: 0, text: err instanceof Error ? err.message : "network", firewalled: false };
  }
}

async function fetchViaPython(url: string, timeout = 8000): Promise<FetchOut> {
  try {
    const env = { ...process.env };
    if (process.env.PACK_RADAR_PROXY) {
      env.HTTPS_PROXY = process.env.PACK_RADAR_PROXY;
      env.HTTP_PROXY = process.env.PACK_RADAR_PROXY;
    }
    const { stdout } = await execFileAsync("python3", [FETCH_PY, url, String(timeout / 1000)], {
      encoding: "buffer",
      timeout: timeout + 2500,
      maxBuffer: 8_000_000,
      env,
    });
    const nl = stdout.indexOf(0x0a);
    if (nl <= 0) return { ok: false, status: 0, text: "empty", firewalled: false };
    const status = Number.parseInt(stdout.subarray(0, nl).toString("ascii"), 10) || 0;
    const text = stdout.subarray(nl + 1).toString("utf8");
    const firewalled = status === 403 || status === 429 || status === 503 || isChallengePage(text);
    return { ok: status >= 200 && status < 300 && !firewalled, status, text, firewalled };
  } catch (err) {
    return { ok: false, status: 0, text: err instanceof Error ? err.message : "network", firewalled: false };
  }
}

async function fetchUrl(url: string, timeout = 8000): Promise<FetchOut> {
  await jitter();
  if (PYTHON_HOSTS.test(url)) {
    const py = await fetchViaPython(url, timeout);
    if (py.ok || py.status > 0) return py;
  }
  return fetchUrlDirect(url, timeout);
}

function isAmazonInvitePage(html: string): boolean {
  return /request invite|invitation only|join the waitlist|currently unavailable|not currently available to buy/.test(
    html.toLowerCase(),
  );
}

function amazonHasBuyBox(html: string): boolean {
  return /id=["']add-to-cart-button["']|id=["']buy-now-button["']|add to basket|add to cart/i.test(html);
}

function amazonAsin(url: string): string | null {
  return url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[1] ?? null;
}

async function verifyAmazonListings(listings: Listing[]): Promise<Listing[]> {
  const suspects = listings.filter((l) => l.storeId === "amazon" && l.status === "in").slice(0, 12);
  if (suspects.length === 0) return listings;
  const verified = await mapStaggered(suspects, async (listing) => {
    const asin = amazonAsin(listing.url);
    const url = asin ? `https://www.amazon.co.uk/dp/${asin}` : listing.url;
    const res = await fetchUrl(url, 7000);
    const demote = (status: StockStatus, label: string): Listing => ({
      ...listing,
      status,
      atRetail: false,
      lastInStockLabel: label,
      url: asin ? `https://www.amazon.co.uk/dp/${asin}` : listing.url,
    });
    if (!res.ok) return demote("unknown", "Amazon page not readable — not counted as stock");
    if (isAmazonInvitePage(res.text) || !amazonHasBuyBox(res.text)) {
      const invite = isAmazonInvitePage(res.text) || /invite|waitlist/i.test(res.text);
      return demote(invite ? "invite" : "unknown", invite ? "Request invite — not a buyable restock" : "No Amazon buy box");
    }
    return listing;
  });
  const byId = new Map(verified.map((l) => [l.id, l]));
  return listings.map((l) => byId.get(l.id) ?? l);
}

type ShopifyProduct = {
  title: string;
  handle: string;
  product_type?: string;
  variants?: { price: string; available: boolean }[];
  images?: { src: string }[];
};

async function scanShopify(storeId: string, host: string, collections: string[]) {
  const listings: Listing[] = [];
  let lastStatus = 0;
  let firewalled = false;
  let ok = false;
  const seen = new Set<string>();
  const urls = [
    ...collections.map((c) => `https://${host}/collections/${c}/products.json?limit=100`),
    `https://${host}/products.json?limit=80`,
  ];
  for (const url of urls) {
    const res = await fetchUrl(url, 8000);
    lastStatus = res.status;
    if (res.firewalled) firewalled = true;
    if (!res.ok) continue;
    try {
      const products = ((JSON.parse(res.text) as { products?: ShopifyProduct[] }).products ?? []);
      if (!products.length) continue;
      ok = true;
      for (const product of products) {
        const title = product.title ?? "";
        if (seen.has(product.handle)) continue;
        seen.add(product.handle);
        if (!/pokemon|pokémon/i.test(`${title} ${product.product_type ?? ""}`)) continue;
        const variants = product.variants ?? [];
        const listing = buildListing({
          title,
          storeId,
          url: `https://${host}/products/${product.handle}`,
          pricePence: parseGbpToPence(variants[0]?.price),
          status: variants.some((v) => v.available) ? "in" : "out",
          image: product.images?.[0]?.src,
        }, extraCatalog);
        if (listing) listings.push(listing);
      }
      if (listings.length) break;
    } catch { /* ignore */ }
  }
  return {
    listings,
    report: {
      id: storeId,
      label: RETAILER_BY_ID[storeId]?.name ?? storeId,
      ok,
      status: lastStatus,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
      firewalled,
      error: ok ? undefined : firewalled ? "Store firewall" : "No product feed",
    },
  };
}

async function scanChaosCards() {
  const cat = "booster-boxes-pokemon,booster-packs-pokemon,collection-boxes-pokemon,elite-trainer-boxes-pokemon,gift-tins-pokemon";
  const pages = [1, 2, 3, 4].map((page) =>
    page === 1
      ? `https://www.chaoscards.co.uk/brand/pokemon/oos/yes/cat/${cat}`
      : `https://www.chaoscards.co.uk/brand/pokemon/oos/yes/cat/${cat}/page/${page}`,
  );
  const results = await mapStaggered(pages, (url) => fetchUrl(url, 9000));
  const listings: Listing[] = [];
  let lastStatus = 0;
  let firewalled = false;
  let ok = false;
  for (const res of results) {
    lastStatus = res.status || lastStatus;
    if (res.firewalled) firewalled = true;
    if (!res.ok) continue;
    ok = true;
    for (const part of res.text.split('class="prod-el"').slice(1)) {
      const chunk = part.slice(0, 3500);
      const href = chunk.match(/href="([^"]+)"/)?.[1];
      const titleRaw = chunk.match(/prod-el__title[^>]*>\s*<span>([^<]+)/)?.[1] ?? chunk.match(/title="([^"]+)"/)?.[1];
      if (!href || !titleRaw) continue;
      const title = titleRaw.replace(/\s+/g, " ").trim();
      if (!/pokemon|pokémon/i.test(title)) continue;
      const listing = buildListing({
        title,
        storeId: "chaos",
        url: href.startsWith("http") ? href : `https://www.chaoscards.co.uk${href}`,
        pricePence: parseGbpToPence(chunk.match(/prod-el__pricing-price[^>]*>([^<]+)/)?.[1] ?? ""),
        status: /quick-wrapper--in-stock/.test(chunk) ? "in" : "out",
      }, extraCatalog);
      if (listing) listings.push(listing);
    }
  }
  return { listings, report: { id: "chaos", label: "Chaos Cards", ok, status: lastStatus, itemCount: listings.length, inStockCount: listings.filter((l) => l.status === "in").length, firewalled, error: ok ? undefined : firewalled ? "Store firewall" : "No product feed" } };
}

async function scanMagicMadhouse() {
  const urls = [
    "https://magicmadhouse.co.uk/pokemon/pokemon-sealed-product/elite-trainer-boxes",
    "https://magicmadhouse.co.uk/pokemon/pokemon-sets/30th-celebration",
    "https://magicmadhouse.co.uk/pokemon/pokemon-sets/chaos-rising",
    "https://magicmadhouse.co.uk/pokemon/pokemon-sets/delta-reign",
  ];
  const results = await mapStaggered(urls, (url) => fetchUrl(url, 9000));
  const listings: Listing[] = [];
  let lastStatus = 0;
  let firewalled = false;
  let ok = false;
  const re = /\\"id\\":(\d+),\\"sku\\":\\"[^\"]*\\",\\"name\\":\\"([^\\"]+)\\",\\"url\\":\\"([^\\"]+)\\"/g;
  for (const res of results) {
    lastStatus = res.status || lastStatus;
    if (res.firewalled) firewalled = true;
    if (!res.ok) continue;
    let match: RegExpExecArray | null;
    while ((match = re.exec(res.text))) {
      ok = true;
      const after = res.text.slice(match.index, match.index + 5000);
      const title = (match[2] ?? "").replace(/\\u0026/g, "&").replace(/\s+/g, " ").trim();
      const url = (match[3] ?? "").replace(/\\u0026/g, "&");
      if (!title || !url || !/pokemon|pokémon|elite trainer|booster|celebration|delta reign/i.test(title)) continue;
      const stockLevel = after.match(/\\"stock_level\\":(\d+)/)?.[1];
      const preOrder = /\\"pre_order\\":true/.test(after.slice(0, 2500));
      let status: StockStatus = "unknown";
      if (preOrder) status = "preorder";
      else if (stockLevel === "0") status = "out";
      else if (stockLevel && Number(stockLevel) > 0) status = "in";
      const listing = buildListing({
        title,
        storeId: "mm",
        url,
        pricePence: parseGbpToPence(after.match(/\\"with_tax\\":\{\\"formatted\\":\\"(£[^\\"]+)\\"/)?.[1]),
        status,
      }, extraCatalog);
      if (listing) listings.push(listing);
    }
  }
  return { listings, report: { id: "mm", label: "Magic Madhouse", ok, status: lastStatus, itemCount: listings.length, inStockCount: listings.filter((l) => l.status === "in").length, firewalled, error: ok ? undefined : firewalled ? "Store firewall" : "No product feed" } };
}

async function scanNowInStock() {
  const url = "https://www.nowinstock.net/uk/collectibles/tradingcards/pokemoncards/";
  const res = await fetchUrl(url, 9000);
  if (!res.ok) {
    return { listings: [], report: { id: "nowinstock", label: "Amazon UK tracker", ok: false, status: res.status, itemCount: 0, inStockCount: 0, firewalled: res.firewalled, error: res.firewalled ? "Blocked" : "Tracker unreachable" } };
  }
  const listings: Listing[] = [];
  const rowRe = /<tr[^>]*>\s*<td>([\s\S]*?)<\/td>\s*<td class="(stockStatus\w+)"[^>]*>([\s\S]*?)<\/td>\s*<td class="trackerPrice[^"]*"[^>]*>([\s\S]*?)<\/td>/gi;
  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(res.text))) {
    const nameHtml = match[1] ?? "";
    const href = nameHtml.match(/href="([^"]+)"/)?.[1] ?? url;
    const title = nameHtml.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    if (!title || /ebay/i.test(href)) continue;
    let storeId = "amazon";
    if (/smyths/i.test(href)) storeId = "smyths";
    else if (/argos/i.test(href)) storeId = "argos";
    else if (/game\.co/i.test(href)) storeId = "game";
    else if (/pokemoncenter/i.test(href)) storeId = "pokemon-center";
    const text = (match[3] ?? "").toLowerCase();
    let status: StockStatus = "unknown";
    if (/invite|waitlist/.test(text)) status = "invite";
    else if (/in stock/.test(text) || (match[2] ?? "").includes("In")) status = "in";
    else if (/pre-?order/.test(text)) status = "preorder";
    else if (/out of stock/.test(text)) status = "out";
    const listing = buildListing({
      title, storeId, url: href,
      pricePence: parseGbpToPence((match[4] ?? "").replace(/<[^>]+>/g, " ")),
      status,
    }, extraCatalog);
    if (listing) listings.push(listing);
  }
  return { listings, report: { id: "nowinstock", label: "Amazon UK tracker", ok: true, status: res.status, itemCount: listings.length, inStockCount: listings.filter((l) => l.status === "in").length } };
}

const PROBE_IDS = ["smyths","game","argos","george","very","morrisons","sainsburys","johnlewis","pokemon-center","whsmith","entertainer","hmv","zavvi"] as const;

async function probeRetailer(storeId: string): Promise<SourceReport> {
  const retailer = RETAILER_BY_ID[storeId];
  const res = await fetchUrl(retailer.url, storeId === "game" || storeId === "smyths" ? 8000 : 4500);
  if (res.firewalled || !res.ok) {
    return { id: storeId, label: retailer.name, ok: false, status: res.status, itemCount: 0, inStockCount: 0, firewalled: true, error: "Shop hides live stock from scanners — open it to check" };
  }
  return { id: storeId, label: retailer.name, ok: true, status: res.status, itemCount: 0, inStockCount: 0 };
}

export async function runScan(opts: { force?: boolean } = {}): Promise<ScanResult> {
  if (!opts.force && cache && Date.now() - cache.at < CACHE_MS) return cache.result;
  try {
    extraCatalog = await (await import("./hunter.server")).loadDiscovered();
  } catch {
    extraCatalog = [];
  }
  const started = Date.now();
  const shouldProbe = opts.force || Date.now() - lastProbeAt > PROBE_EVERY_MS;
  const nowInStock = await scanNowInStock();
  const zatu = await scanShopify("zatu", "zatu.com", ["pokemon"]);
  const total = await scanShopify("totalcards", "totalcards.net", ["pokemon-elite-trainer-boxes","pokemon-tins","pokemon-collection-boxes","pokemon-booster-packs"]);
  const forbidden = await scanShopify("forbidden-planet", "shop.forbiddenplanet.co.uk", ["sealed-tcg"]);
  const chaos = await scanChaosCards();
  const madhouse = await scanMagicMadhouse();
  const probes = shouldProbe ? await mapStaggered([...PROBE_IDS], (id) => probeRetailer(id)) : lastProbes;
  if (shouldProbe) {
    lastProbeAt = Date.now();
    lastProbes = probes;
  }
  const listings = dedupeListings(await verifyAmazonListings([
    ...nowInStock.listings, ...zatu.listings, ...total.listings, ...forbidden.listings, ...chaos.listings, ...madhouse.listings,
  ]));
  const result: ScanResult = {
    scannedAt: Date.now(),
    durationMs: Date.now() - started,
    listings,
    sources: [nowInStock.report, zatu.report, total.report, forbidden.report, chaos.report, madhouse.report, ...probes],
  };
  cache = { at: Date.now(), result };
  return result;
}

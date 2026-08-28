import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ALL_RETAILER_BY_ID } from "./all-retailers";
import { RETAILER_BY_ID, type CatalogProduct, type ProductType } from "./catalog";
import { parseGbpToPence } from "./utils";
import { buildListing, dedupeListings } from "./listing";
import { pickShopifyVariant, shopifyListingUrl } from "./shopify-feeds";
import type { Listing, ScanResult, SourceReport, StockStatus } from "./scan-types";

const execFileAsync = promisify(execFile);
const FETCH_PY = join(dirname(fileURLToPath(import.meta.url)), "../../scripts/http-fetch.py");

const BROWSER_PROFILES = [
  {
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    lang: "en-GB,en;q=0.9",
  },
  {
    ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    lang: "en-GB,en-US;q=0.9,en;q=0.8",
  },
  {
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0",
    lang: "en-GB,en;q=0.8",
  },
] as const;

const PYTHON_HOSTS = /chaoscards\.co\.uk|magicmadhouse\.co\.uk/i;

function pickProfile() {
  return BROWSER_PROFILES[Math.floor(Math.random() * BROWSER_PROFILES.length)];
}

function jitter(min = 180, max = 700): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, min + Math.random() * (max - min)));
}

function browserHeaders(url: string): Record<string, string> {
  const profile = pickProfile();
  return {
    "User-Agent": profile.ua,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
    "Accept-Language": profile.lang,
    "Cache-Control": "no-cache",
    Pragma: "no-cache",
    "Upgrade-Insecure-Requests": "1",
    Referer: (() => {
      try {
        return new URL(url).origin + "/";
      } catch {
        return "https://www.google.com/";
      }
    })(),
  };
}

const CACHE_MS = 18_000;
const PROBE_EVERY_MS = 120_000;
let cache: { at: number; result: ScanResult } | null = null;
let lastProbeAt = 0;
let lastProbes: SourceReport[] = [];
let extraCatalog: CatalogProduct[] = [];

type FetchOut = { ok: boolean; status: number; text: string; firewalled: boolean };

async function fetchUrlDirect(url: string, timeout = 8000): Promise<FetchOut> {
  await jitter();
  try {
    const res = await fetch(url, {
      headers: browserHeaders(url),
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
    const text = await res.text();
    const firewalled =
      res.status === 403 ||
      res.status === 429 ||
      res.status === 503 ||
      isChallengePage(text);
    return { ok: res.ok && !firewalled, status: res.status, text, firewalled };
  } catch (err) {
    const message = err instanceof Error ? err.message : "network";
    return { ok: false, status: 0, text: message, firewalled: false };
  }
}

async function fetchViaPython(url: string, timeout = 8000): Promise<FetchOut> {
  try {
    const { stdout } = await execFileAsync("python3", [FETCH_PY, url, String(timeout / 1000)], {
      encoding: "buffer",
      timeout: timeout + 2500,
      maxBuffer: 8_000_000,
    });
    const nl = stdout.indexOf(0x0a);
    if (nl <= 0) return { ok: false, status: 0, text: "empty", firewalled: false };
    const status = Number.parseInt(stdout.subarray(0, nl).toString("ascii"), 10) || 0;
    const text = stdout.subarray(nl + 1).toString("utf8");
    const firewalled = status === 403 || status === 429 || status === 503 || isChallengePage(text);
    return { ok: status >= 200 && status < 300 && !firewalled, status, text, firewalled };
  } catch (err) {
    const message = err instanceof Error ? err.message : "network";
    return { ok: false, status: 0, text: message, firewalled: false };
  }
}

async function fetchUrl(url: string, timeout = 8000): Promise<FetchOut> {
  if (PYTHON_HOSTS.test(url)) {
    const viaPy = await fetchViaPython(url, timeout);
    if (viaPy.ok || viaPy.firewalled || viaPy.status >= 400) return viaPy;
  }
  return fetchUrlDirect(url, timeout);
}

function isChallengePage(text: string): boolean {
  const head = text.slice(0, 4000);
  if (
    /incapsula|_incapsula_resource|distil_referrer|cf-mitigated|akamai|captcha|challenge|pardon our interruption|additional security|access denied|attention required|just a moment\.\.\.|enable javascript and cookies to continue|perimeterx|datadome/i.test(
      head,
    )
  ) {
    return true;
  }
  if (text.length < 2500 && /robots.*noindex|main-iframe/i.test(head)) return true;
  return false;
}

function isAmazonInvitePage(html: string): boolean {
  const n = html.toLowerCase();
  return /request invite|request an invite|sell it by invitation|invitation only|available by invitation|join the waitlist|join waitlist|we'll email you when|you.?ll get an email when|get notified when .{0,40}available|not currently available to buy|this item isn.?t available|currently unavailable|see all buying options/.test(
    n,
  );
}

function amazonHasBuyBox(html: string): boolean {
  return /id=["']add-to-cart-button["']|name=["']submit\.add-to-cart["']|id=["']buy-now-button["']|add to basket|add to cart/i.test(
    html,
  );
}

function amazonAsin(url: string): string | null {
  const m = url.match(/\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  return m?.[1] ?? null;
}

async function verifyAmazonListings(listings: Listing[]): Promise<Listing[]> {
  const suspects = listings.filter((l) => l.storeId === "amazon" && l.status === "in").slice(0, 12);
  if (suspects.length === 0) return listings;
  const verified = await Promise.all(
    suspects.map(async (listing) => {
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
      if (!res.ok) {
        return demote("unknown", "Amazon page not readable — not counted as stock");
      }
      if (isAmazonInvitePage(res.text) || !amazonHasBuyBox(res.text)) {
        const invite = isAmazonInvitePage(res.text) || /invite|waitlist/i.test(res.text);
        return demote(
          invite ? "invite" : "unknown",
          invite ? "Request invite — not a buyable restock" : "No Amazon buy box",
        );
      }
      return listing;
    }),
  );
  const byId = new Map(verified.map((l) => [l.id, l]));
  return listings.map((l) => byId.get(l.id) ?? l);
}

function nowInStockStatus(statusClass: string, statusText: string): StockStatus {
  const text = statusText.toLowerCase();
  if (/invite|waitlist|notify me|see site|limited/i.test(text)) return "invite";
  if (statusClass.includes("In") || /\bin stock\b/.test(text)) return "in";
  if (statusClass.includes("Available") || /pre-?order|available/.test(text)) return "preorder";
  if (statusClass.includes("Out") || /out of stock/.test(text)) return "out";
  return "unknown";
}

function toListing(input: {
  title: string;
  storeId: string;
  url: string;
  pricePence: number | null;
  status: StockStatus;
  lastInStockLabel?: string;
  image?: string;
  productType?: ProductType;
}): Listing | null {
  return buildListing(input, extraCatalog);
}

type ShopifyProduct = {
  title: string;
  handle: string;
  product_type?: string;
  variants?: { id?: number | string; price: string; available: boolean }[];
  images?: { src: string }[];
};

async function scanShopify(
  storeId: string,
  host: string,
  collections: string[],
): Promise<{ listings: Listing[]; report: SourceReport }> {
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
    let json: { products?: ShopifyProduct[] };
    try {
      json = JSON.parse(res.text) as { products?: ShopifyProduct[] };
    } catch {
      continue;
    }
    const products = json.products ?? [];
    if (products.length === 0) continue;
    ok = true;
    for (const product of products) {
      const title = product.title ?? "";
      if (seen.has(product.handle)) continue;
      seen.add(product.handle);
      if (!/pokemon|pokémon/i.test(`${title} ${product.product_type ?? ""}`)) continue;
      const variants = product.variants ?? [];
      const picked = pickShopifyVariant(variants);
      const available = variants.some((v) => v.available);
      const price = parseGbpToPence(picked?.price ?? variants[0]?.price);
      const listing = toListing({
        title,
        storeId,
        url: shopifyListingUrl(host, product.handle, variants),
        pricePence: price,
        status: available ? "in" : "out",
        image: product.images?.[0]?.src,
      });
      if (listing) listings.push(listing);
    }
    if (listings.length > 0) break;
  }

  return {
    listings,
    report: {
      id: storeId,
      label: ALL_RETAILER_BY_ID[storeId]?.name ?? RETAILER_BY_ID[storeId]?.name ?? storeId,
      ok,
      status: lastStatus,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
      firewalled,
      error: ok ? undefined : firewalled ? "Store firewall" : "No product feed",
    },
  };
}

function decodeEntities(html: string): string {
  return html
    .replace(/&pound;/gi, "£")
    .replace(/&#163;/g, "£")
    .replace(/&/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/"/g, '"');
}

function parseChaosListings(html: string): Listing[] {
  const listings: Listing[] = [];
  const parts = html.split('class="prod-el"');
  for (const part of parts.slice(1)) {
    const chunk = part.slice(0, 3500);
    const href = chunk.match(/href="([^"]+)"/)?.[1];
    const titleRaw =
      chunk.match(/prod-el__title[^>]*>\s*<span>([^<]+)/)?.[1] ??
      chunk.match(/title="([^"]+)"/)?.[1];
    if (!href || !titleRaw) continue;
    const title = decodeEntities(titleRaw).replace(/\s+/g, " ").trim();
    if (!/pokemon|pokémon/i.test(title)) continue;
    const priceRaw = chunk.match(/prod-el__pricing-price[^>]*>([^<]+)/)?.[1];
    const inStock = /quick-wrapper--in-stock/.test(chunk);
    const listing = toListing({
      title,
      storeId: "chaos",
      url: href.startsWith("http") ? href : `https://www.chaoscards.co.uk${href}`,
      pricePence: parseGbpToPence(decodeEntities(priceRaw ?? "")),
      status: inStock ? "in" : "out",
    });
    if (listing) listings.push(listing);
  }
  return listings;
}

async function scanChaosCards(): Promise<{ listings: Listing[]; report: SourceReport }> {
  const cat =
    "booster-boxes-pokemon,booster-packs-pokemon,collection-boxes-pokemon,elite-trainer-boxes-pokemon,gift-tins-pokemon";
  const pages = [1, 2, 3, 4].map((page) =>
    page === 1
      ? `https://www.chaoscards.co.uk/brand/pokemon/oos/yes/cat/${cat}`
      : `https://www.chaoscards.co.uk/brand/pokemon/oos/yes/cat/${cat}/page/${page}`,
  );
  const results = await Promise.all(pages.map((url) => fetchUrl(url, 9000)));
  const listings: Listing[] = [];
  const seen = new Set<string>();
  let lastStatus = 0;
  let firewalled = false;
  let ok = false;
  for (const res of results) {
    lastStatus = res.status || lastStatus;
    if (res.firewalled) firewalled = true;
    if (!res.ok) continue;
    ok = true;
    for (const listing of parseChaosListings(res.text)) {
      if (seen.has(listing.id)) continue;
      seen.add(listing.id);
      listings.push(listing);
    }
  }
  return {
    listings,
    report: {
      id: "chaos",
      label: "Chaos Cards",
      ok,
      status: lastStatus,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
      firewalled,
      error: ok ? undefined : firewalled ? "Store firewall" : "No product feed",
    },
  };
}

function parseMadhouseListings(html: string): Listing[] {
  const listings: Listing[] = [];
  const seen = new Set<string>();
  const re =
    /\\"id\\":(\d+),\\"sku\\":\\"[^"]*\\",\\"name\\":\\"([^\\"]+)\\",\\"url\\":\\"([^\\"]+)\\"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html))) {
    const after = html.slice(match.index, match.index + 5000);
    const title = decodeEntities(match[2] ?? "").replace(/\\u0026/g, "&").replace(/\s+/g, " ").trim();
    const url = (match[3] ?? "").replace(/\\u0026/g, "&");
    if (!title || !url || seen.has(url)) continue;
    if (!/pokemon|pokémon|sv |mega evolution|elite trainer|booster|celebration|delta reign/i.test(title)) continue;
    seen.add(url);
    const stockLevel = after.match(/\\"stock_level\\":(\d+)/)?.[1];
    const preOrder = /\\"pre_order\\":true/.test(after.slice(0, 2500));
    const priceRaw = after.match(/\\"with_tax\\":\{\\"formatted\\":\\"(£[^\\"]+)\\"/)?.[1];
    let status: StockStatus = "unknown";
    if (preOrder) status = "preorder";
    else if (stockLevel === "0") status = "out";
    else if (stockLevel && Number(stockLevel) > 0) status = "in";
    const listing = toListing({
      title,
      storeId: "mm",
      url,
      pricePence: parseGbpToPence(priceRaw),
      status,
    });
    if (listing) listings.push(listing);
  }
  return listings;
}

async function scanMagicMadhouse(): Promise<{ listings: Listing[]; report: SourceReport }> {
  const urls = [
    "https://magicmadhouse.co.uk/pokemon/pokemon-sealed-product/elite-trainer-boxes",
    "https://magicmadhouse.co.uk/pokemon/pokemon-sets/30th-celebration",
    "https://magicmadhouse.co.uk/pokemon/pokemon-sets/chaos-rising",
    "https://magicmadhouse.co.uk/pokemon/pokemon-sets/delta-reign",
  ];
  const results = await Promise.all(urls.map((url) => fetchUrl(url, 9000)));
  const listings: Listing[] = [];
  const seen = new Set<string>();
  let lastStatus = 0;
  let firewalled = false;
  let ok = false;
  for (const res of results) {
    lastStatus = res.status || lastStatus;
    if (res.firewalled) firewalled = true;
    if (!res.ok) continue;
    const parsed = parseMadhouseListings(res.text);
    if (parsed.length === 0) continue;
    ok = true;
    for (const listing of parsed) {
      if (seen.has(listing.id)) continue;
      seen.add(listing.id);
      listings.push(listing);
    }
  }
  return {
    listings,
    report: {
      id: "mm",
      label: "Magic Madhouse",
      ok,
      status: lastStatus,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
      firewalled,
      error: ok ? undefined : firewalled ? "Store firewall" : "No product feed",
    },
  };
}

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&/g, "&")
    .replace(/&nbsp;/g, " ")
    .replace(/&#39;/g, "'")
    .replace(/"/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

async function scanNowInStock(): Promise<{ listings: Listing[]; report: SourceReport }> {
  const url = "https://www.nowinstock.net/uk/collectibles/tradingcards/pokemoncards/";
  const res = await fetchUrl(url, 9000);
  if (!res.ok) {
    return {
      listings: [],
      report: {
        id: "nowinstock",
        label: "Amazon UK tracker",
        ok: false,
        status: res.status,
        itemCount: 0,
        inStockCount: 0,
        firewalled: res.firewalled,
        error: res.firewalled ? "Blocked" : "Tracker unreachable",
      },
    };
  }

  const listings: Listing[] = [];
  const rowRe =
    /<tr[^>]*>\s*<td>([\s\S]*?)<\/td>\s*<td class="(stockStatus\w+)"[^>]*>([\s\S]*?)<\/td>\s*<td class="trackerPrice[^"]*"[^>]*>([\s\S]*?)<\/td>(?:\s*<td[^>]*title="([^"]*)"[^>]*>)?/gi;

  let match: RegExpExecArray | null;
  while ((match = rowRe.exec(res.text))) {
    const nameHtml = match[1] ?? "";
    const statusClass = match[2] ?? "";
    const priceHtml = match[4] ?? "";
    const lastTitle = match[5];
    const href = nameHtml.match(/href="([^"]+)"/)?.[1] ?? url;
    const title = stripTags(nameHtml)
      .replace(/\s*:\s*(Amazon UK|My Nintendo Store|Ebay).*$/i, "")
      .trim();
    if (!title || /ebay : all models/i.test(title)) continue;
    if (/nintendo/i.test(href) || /nintendo/i.test(nameHtml) || /pxf\.io/i.test(href)) continue;
    let storeId = "amazon";
    if (/smyths/i.test(href)) storeId = "smyths";
    else if (/argos/i.test(href)) storeId = "argos";
    else if (/game\.co/i.test(href)) storeId = "game";
    else if (/pokemoncenter/i.test(href)) storeId = "pokemon-center";
    else if (/tesco/i.test(href)) storeId = "tesco";
    else if (/direct\.asda|asda\.com|george\.com/i.test(href)) storeId = "asda";
    else if (/currys/i.test(href)) storeId = "currys";
    else if (/johnlewis/i.test(href)) storeId = "johnlewis";
    else if (/very\.co/i.test(href)) storeId = "very";
    else if (/zavvi/i.test(href)) storeId = "zavvi";
    else if (/whsmith/i.test(href)) storeId = "whsmith";
    else if (/theentertainer|entertainer/i.test(href)) storeId = "entertainer";
    else if (/hmv\.com/i.test(href)) storeId = "hmv";
    else if (/hamleys/i.test(href)) storeId = "hamleys";
    else if (/sainsbury/i.test(href)) storeId = "sainsburys";
    else if (/morrison/i.test(href)) storeId = "morrisons";
    else if (/ebay/i.test(href)) continue;

    const status = nowInStockStatus(statusClass, stripTags(match[3] ?? ""));

    const listing = toListing({
      title,
      storeId,
      url: href,
      pricePence: parseGbpToPence(stripTags(priceHtml)),
      status,
      lastInStockLabel: lastTitle,
    });
    if (listing) listings.push(listing);
  }

  return {
    listings,
    report: {
      id: "nowinstock",
      label: "Amazon UK tracker",
      ok: true,
      status: res.status,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
    },
  };
}

async function probeRetailer(storeId: string): Promise<SourceReport> {
  const retailer = ALL_RETAILER_BY_ID[storeId] ?? RETAILER_BY_ID[storeId];
  const hiddenCopy = "Shop hides live stock from scanners — open it to check";
  if (!retailer) {
    return {
      id: storeId,
      label: storeId,
      ok: false,
      status: 0,
      itemCount: 0,
      inStockCount: 0,
      error: "Unknown shop",
    };
  }
  const timeout = storeId === "game" || storeId === "smyths" || storeId === "johnlewis" ? 8000 : 4500;
  const res = await fetchUrl(retailer.url, timeout);
  const label = retailer.name;

  if (res.firewalled) {
    return {
      id: storeId,
      label,
      ok: false,
      status: res.status,
      itemCount: 0,
      inStockCount: 0,
      firewalled: true,
      error: hiddenCopy,
    };
  }
  if (!res.ok) {
    // Timeouts often mean the same bot wall; ping a tiny path before calling it dead.
    if (res.status === 0) {
      try {
        const origin = new URL(retailer.url).origin;
        const ping = await fetchUrl(`${origin}/robots.txt`, 3500);
        if (ping.status > 0 || ping.firewalled) {
          return {
            id: storeId,
            label,
            ok: false,
            status: ping.status,
            itemCount: 0,
            inStockCount: 0,
            firewalled: true,
            error: hiddenCopy,
          };
        }
      } catch {
        /* ignore */
      }
    }
    return {
      id: storeId,
      label,
      ok: false,
      status: res.status,
      itemCount: 0,
      inStockCount: 0,
      firewalled: HIDDEN_STOCK_IDS.has(storeId),
      error: res.status ? `HTTP ${res.status}` : hiddenCopy,
    };
  }
  return {
    id: storeId,
    label,
    ok: true,
    status: res.status,
    itemCount: 0,
    inStockCount: 0,
  };
}

const PROBE_IDS = [
  "smyths",
  "game",
  "argos",
  "george",
  "very",
  "morrisons",
  "sainsburys",
  "johnlewis",
  "pokemon-center",
  "whsmith",
  "entertainer",
  "hmv",
  "zavvi",
  "tesco",
  "asda",
  "currys",
] as const;

const HIDDEN_STOCK_IDS = new Set<string>(PROBE_IDS);

export async function runScan(opts: { force?: boolean } = {}): Promise<ScanResult> {
  if (!opts.force && cache && Date.now() - cache.at < CACHE_MS) {
    return cache.result;
  }

  try {
    const { loadDiscovered } = await import("./hunter.server");
    extraCatalog = await loadDiscovered();
  } catch {
    extraCatalog = [];
  }

  const started = Date.now();
  try {
    const shouldProbe = opts.force || Date.now() - lastProbeAt > PROBE_EVERY_MS;

  const liveTask = Promise.all([
    scanNowInStock(),
    scanShopify("zatu", "zatu.com", ["pokemon"]),
    scanShopify("totalcards", "totalcards.net", [
      "pokemon-elite-trainer-boxes",
      "pokemon-tins",
      "pokemon-collection-boxes",
      "pokemon-booster-packs",
    ]),
    scanShopify("forbidden-planet", "shop.forbiddenplanet.co.uk", ["sealed-tcg"]),
    scanShopify("gamecollection", "www.thegamecollection.net", ["pokemon", "trading-cards"]),
    scanShopify("hamleys", "www.hamleys.com", ["pokemon"]),
    scanShopify("menkind", "www.menkind.co.uk", ["pokemon-cards", "pokemon"]),
    scanChaosCards(),
    scanMagicMadhouse(),
  ]);

  const probeTask = shouldProbe
    ? Promise.all(PROBE_IDS.map((id) => probeRetailer(id)))
    : Promise.resolve(lastProbes);

  const [[nowInStock, zatu, total, forbidden, gamecollection, hamleys, menkind, chaos, madhouse], probes] =
    await Promise.all([liveTask, probeTask]);

  if (shouldProbe) {
    lastProbeAt = Date.now();
    lastProbes = probes;
  }

  const listings = dedupeListings(
    await verifyAmazonListings([
      ...nowInStock.listings,
      ...zatu.listings,
      ...total.listings,
      ...forbidden.listings,
      ...gamecollection.listings,
      ...hamleys.listings,
      ...menkind.listings,
      ...chaos.listings,
      ...madhouse.listings,
    ]),
  );
  nowInStock.report.inStockCount = listings.filter(
    (l) => nowInStock.listings.some((n) => n.id === l.id) && l.status === "in",
  ).length;

  try {
    const { persistDiscoveries, loadDiscovered, fanoutRestocks } = await import("./hunter.server");
    await persistDiscoveries(listings);
    const discovered = await loadDiscovered();
    await fanoutRestocks(listings, discovered);
  } catch {
    /* hunter side-effects must never fail the scan */
  }

  const result: ScanResult = {
    scannedAt: Date.now(),
    durationMs: Date.now() - started,
    listings,
    sources: [
      nowInStock.report,
      zatu.report,
      total.report,
      forbidden.report,
      gamecollection.report,
      hamleys.report,
      menkind.report,
      chaos.report,
      madhouse.report,
      ...probes,
    ],
  };
  cache = { at: Date.now(), result };
  return result;
  } catch {
    if (cache) return cache.result;
    return {
      scannedAt: Date.now(),
      durationMs: Date.now() - started,
      listings: [],
      sources: [],
    };
  }
}

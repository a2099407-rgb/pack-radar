import { type CatalogProduct } from "./catalog";
import { ALL_RETAILERS } from "./all-retailers";
import { buildListing, dedupeListings } from "./listing";
import { pickShopifyVariant, shopifyListingUrl, SHOPIFY_FEEDS } from "./shopify-feeds";
import { parseGbpToPence } from "./utils";
import type { Listing, SourceReport, StockStatus } from "./scan-types";

type ReadOut = {
  ok: boolean;
  status: number;
  text: string;
  corsBlocked: boolean;
  via: "phone" | "native";
};

function isChallenge(text: string): boolean {
  const head = text.slice(0, 4000).toLowerCase();
  return /just a moment|pardon our interruption|incapsula|_incapsula_resource|cf-mitigated|attention required|access denied|enable javascript and cookies to continue|datadome|kasada|perimeterx/.test(
    head,
  );
}

async function readUrl(url: string, timeoutMs = 8000): Promise<ReadOut> {
  const native = await readNative(url);
  if (native?.ok) return native;
  const direct = await readBrowser(url, timeoutMs);
  if (direct.ok) return direct;
  const proxied = await readBrowser(`https://corsproxy.io/?${encodeURIComponent(url)}`, timeoutMs);
  if (proxied.ok) return { ...proxied, corsBlocked: false };
  return direct.corsBlocked ? direct : proxied;
}

async function readBrowser(url: string, timeoutMs: number): Promise<ReadOut> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: "application/json,text/html;q=0.9,*/*;q=0.8", "Accept-Language": "en-GB,en;q=0.9" },
    });
    const text = await res.text();
    const blocked = isChallenge(text);
    return { ok: res.ok && !blocked, status: res.status, text, corsBlocked: false, via: "phone" };
  } catch {
    return { ok: false, status: 0, text: "", corsBlocked: true, via: "phone" };
  } finally {
    window.clearTimeout(timer);
  }
}

async function readNative(url: string): Promise<ReadOut | null> {
  const cap = (
    globalThis as {
      Capacitor?: {
        isNativePlatform?: () => boolean;
        Plugins?: { CapacitorHttp?: { get: (opts: unknown) => Promise<{ status: number; data: unknown }> } };
      };
    }
  ).Capacitor;
  const http = cap?.isNativePlatform?.() ? cap.Plugins?.CapacitorHttp : null;
  if (!http) return null;
  try {
    const res = await http.get({
      url,
      headers: { Accept: "application/json,text/html;q=0.9", "Accept-Language": "en-GB,en;q=0.8" },
      readTimeout: 8000,
      connectTimeout: 8000,
    });
    const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? "");
    const blocked = isChallenge(text);
    return {
      ok: res.status >= 200 && res.status < 300 && !blocked,
      status: res.status,
      text,
      corsBlocked: false,
      via: "native",
    };
  } catch {
    return { ok: false, status: 0, text: "", corsBlocked: false, via: "native" };
  }
}

type ShopifyProduct = {
  title: string;
  handle: string;
  product_type?: string;
  variants?: { id?: number | string; price: string; available: boolean }[];
  images?: { src: string }[];
};

function listingsFromShopify(
  storeId: string,
  host: string,
  products: ShopifyProduct[],
  extra: CatalogProduct[],
): Listing[] {
  const listings: Listing[] = [];
  const seen = new Set<string>();
  for (const product of products) {
    const title = product.title ?? "";
    if (seen.has(product.handle)) continue;
    seen.add(product.handle);
    if (!/pokemon|pokémon/i.test(`${title} ${product.product_type ?? ""}`)) continue;
    const variants = product.variants ?? [];
    const picked = pickShopifyVariant(variants);
    const listing = buildListing(
      {
        title,
        storeId,
        url: shopifyListingUrl(host, product.handle, variants),
        pricePence: parseGbpToPence(picked?.price ?? variants[0]?.price),
        status: variants.some((v) => v.available) ? "in" : "out",
        image: product.images?.[0]?.src,
      },
      extra,
    );
    if (listing) listings.push(listing);
  }
  return listings;
}

async function scanShopifyFeed(
  feed: (typeof SHOPIFY_FEEDS)[number],
  extra: CatalogProduct[],
): Promise<{ listings: Listing[]; report: SourceReport }> {
  const urls = [
    ...feed.collections.map((c) => `https://${feed.host}/collections/${c}/products.json?limit=100`),
    `https://${feed.host}/products.json?limit=80`,
  ];
  const listings: Listing[] = [];
  let lastStatus = 0;
  let ok = false;
  let corsBlocked = false;
  const seen = new Set<string>();
  for (const url of urls) {
    const res = await readUrl(url, 8000);
    lastStatus = res.status;
    if (res.corsBlocked) corsBlocked = true;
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
    for (const listing of listingsFromShopify(feed.id, feed.host, products, extra)) {
      if (seen.has(listing.id)) continue;
      seen.add(listing.id);
      listings.push(listing);
    }
    if (listings.length > 0) break;
  }
  const shop = ALL_RETAILERS.find((r) => r.id === feed.id);
  return {
    listings,
    report: {
      id: feed.id,
      label: shop?.name ?? feed.id,
      ok,
      status: lastStatus,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
      firewalled: !ok && corsBlocked,
      via: "phone",
      error: ok ? undefined : corsBlocked ? "Shop blocked the in-page read" : "No product feed",
    },
  };
}

function parseShopHtml(storeId: string, pageUrl: string, html: string, extra: CatalogProduct[]): Listing[] {
  const listings: Listing[] = [];
  const seen = new Set<string>();
  try {
    const jsonLd = [...html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi)];
    for (const block of jsonLd) {
      try {
        const data = JSON.parse(block[1] ?? "") as unknown;
        const nodes = Array.isArray(data) ? data : [data];
        for (const node of nodes) {
          const n = node as {
            "@type"?: string;
            name?: string;
            url?: string;
            offers?: { price?: string; availability?: string } | { price?: string; availability?: string }[];
          };
          if (!n?.name || !/product/i.test(String(n["@type"] ?? ""))) continue;
          if (!/pokemon|pokémon/i.test(n.name)) continue;
          const offer = Array.isArray(n.offers) ? n.offers[0] : n.offers;
          const avail = String(offer?.availability ?? "");
          let status: StockStatus = "unknown";
          if (/InStock/i.test(avail)) status = "in";
          else if (/PreOrder/i.test(avail)) status = "preorder";
          else if (/SoldOut|OutOfStock/i.test(avail)) status = "out";
          const listing = buildListing(
            {
              title: n.name,
              storeId,
              url: n.url || pageUrl,
              pricePence: parseGbpToPence(offer?.price),
              status,
            },
            extra,
          );
          if (listing && !seen.has(listing.id)) {
            seen.add(listing.id);
            listings.push(listing);
          }
        }
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
  return listings;
}

async function scanHtmlStore(
  storeId: string,
  extra: CatalogProduct[],
): Promise<{ listings: Listing[]; report: SourceReport }> {
  const shop = ALL_RETAILERS.find((r) => r.id === storeId);
  const url = shop?.url ?? "";
  const res = await readUrl(url, 8000);
  const listings = res.ok ? parseShopHtml(storeId, url, res.text, extra) : [];
  const reachable = res.ok && !res.corsBlocked && !isChallenge(res.text);
  return {
    listings,
    report: {
      id: storeId,
      label: shop?.name ?? storeId,
      ok: listings.length > 0 || reachable,
      status: res.status,
      itemCount: listings.length,
      inStockCount: listings.filter((l) => l.status === "in").length,
      firewalled: res.corsBlocked || isChallenge(res.text) || (!res.ok && res.status === 403),
      via: res.via,
      error: listings.length > 0
        ? undefined
        : res.corsBlocked
          ? "Shop blocks other sites from reading stock in the browser"
          : isChallenge(res.text)
            ? "Bot wall — phone scan still blocked"
            : res.ok
              ? "Page loaded, no sealed products parsed"
              : "Unreachable from this phone",
    },
  };
}

const HTML_STORE_IDS = [
  "smyths",
  "game",
  "argos",
  "hills",
  "hamleys",
  "menkind",
  "entertainer",
  "pokemon-center",
  "chaos",
  "mm",
  "tesco",
] as const;

export async function runDeviceScan(extra: CatalogProduct[] = []): Promise<{
  listings: Listing[];
  sources: SourceReport[];
}> {
  const shopify = await Promise.all(SHOPIFY_FEEDS.map((feed) => scanShopifyFeed(feed, extra)));
  const html = await Promise.all(HTML_STORE_IDS.map((id) => scanHtmlStore(id, extra)));
  const listings = dedupeListings([...shopify.flatMap((s) => s.listings), ...html.flatMap((s) => s.listings)]);
  return {
    listings,
    sources: [...shopify.map((s) => s.report), ...html.map((s) => s.report)],
  };
}

export function mergeDeviceScan(
  serverListings: Listing[],
  serverSources: SourceReport[],
  device: { listings: Listing[]; sources: SourceReport[] },
): { listings: Listing[]; sources: SourceReport[] } {
  const sources = serverSources.map((s) => ({ ...s }));
  for (const report of device.sources) {
    const idx = sources.findIndex((s) => s.id === report.id);
    const better =
      report.itemCount > (idx >= 0 ? sources[idx].itemCount : 0) ||
      (report.ok && idx >= 0 && sources[idx].firewalled);
    if (idx < 0) {
      if (report.ok || report.itemCount > 0) sources.push(report);
      continue;
    }
    if (better) sources[idx] = { ...report, label: sources[idx].label };
  }
  const byId = new Map<string, Listing>();
  const rank = (status: Listing["status"]) =>
    status === "in" ? 3 : status === "preorder" ? 2 : status === "out" ? 1 : 0;
  // Same scan cycle: keep the stronger stock signal. On a true tie, keep the
  // phone/native row (iterated last) — it is the same moment as the server
  // pass, not a WAF bypass, just "this device just looked".
  for (const listing of [...serverListings, ...device.listings]) {
    const prev = byId.get(listing.id);
    if (!prev) {
      byId.set(listing.id, listing);
      continue;
    }
    const delta = rank(listing.status) - rank(prev.status);
    if (delta > 0) {
      byId.set(listing.id, listing);
      continue;
    }
    if (delta === 0 && prev.pricePence == null && listing.pricePence != null) {
      byId.set(listing.id, listing);
    }
  }
  return { listings: [...byId.values()], sources };
}

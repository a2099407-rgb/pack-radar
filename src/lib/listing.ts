import {
  RETAILER_BY_ID,
  TYPE_RRP_PENCE,
  inferType,
  isAtRetail,
  isNoiseListing,
  matchCatalog,
  type CatalogProduct,
  type ProductType,
} from "./catalog";
import type { Listing, StockStatus } from "./scan-types";

export function listingId(storeId: string, title: string, url: string): string {
  return `${storeId}:${title.toLowerCase().slice(0, 80)}:${url.slice(-24)}`;
}

export function buildListing(
  input: {
    title: string;
    storeId: string;
    url: string;
    pricePence: number | null;
    status: StockStatus;
    lastInStockLabel?: string;
    image?: string;
    productType?: ProductType;
  },
  extra: CatalogProduct[] = [],
): Listing | null {
  if (isNoiseListing(input.title)) return null;
  const catalog = matchCatalog(input.title, extra);
  const productType = catalog?.type ?? input.productType ?? inferType(input.title);
  if (!catalog && productType === "other") return null;
  const rrpPence = catalog?.rrpPence ?? TYPE_RRP_PENCE[productType];
  const retailer = RETAILER_BY_ID[input.storeId];
  const atRetail = isAtRetail(
    input.pricePence,
    rrpPence,
    retailer?.msrpChannel ?? false,
    true,
  );
  return {
    id: listingId(input.storeId, input.title, input.url),
    productId: catalog?.id ?? null,
    title: catalog?.name ?? input.title.replace(/\s+/g, " ").trim(),
    storeId: input.storeId,
    url: input.url,
    pricePence: input.pricePence,
    rrpPence,
    atRetail,
    status: input.status,
    productType,
    lastInStockLabel: input.lastInStockLabel,
    image: input.image,
  };
}

export function dedupeListings(listings: Listing[]): Listing[] {
  const map = new Map<string, Listing>();
  for (const listing of listings) {
    const key = `${listing.storeId}:${listing.productId ?? listing.title.toLowerCase()}`;
    const prev = map.get(key);
    if (!prev) {
      map.set(key, listing);
      continue;
    }
    const rank = (l: Listing) =>
      (l.status === "in" ? 4 : l.status === "preorder" ? 2 : l.status === "invite" ? 1 : 0) +
      (l.atRetail ? 1 : 0);
    if (rank(listing) > rank(prev)) map.set(key, listing);
  }
  return [...map.values()];
}

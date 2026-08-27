import { getSql } from "@/lib/db";
import {
  CATALOG_BY_ID,
  RETAILER_BY_ID,
  discoveredFromTitle,
  isVintageListing,
  type CatalogProduct,
} from "@/lib/catalog";
import { sendPush } from "@/lib/push.server";
import { formatGbp } from "@/lib/utils";
import { isProPlan } from "@/lib/billing";
import type { Listing } from "@/lib/scan-types";

type DiscoveredRow = {
  id: string;
  name: string;
  set_name: string;
  product_type: string;
  rrp_pence: number;
  keywords_json: string;
  type_keywords_json: string;
  frequency: string;
};

export async function loadDiscovered(): Promise<CatalogProduct[]> {
  try {
    const sql = await getSql();
    const rows = await sql<DiscoveredRow>`
      select id, name, set_name, product_type, rrp_pence, keywords_json, type_keywords_json, frequency
      from discovered_products
    `;
    return rows
      .filter((row) => !isVintageListing(row.name))
      .map((row) => ({
      id: row.id,
      name: row.name,
      set: row.set_name,
      type: row.product_type as CatalogProduct["type"],
      rrpPence: Number(row.rrp_pence),
      frequency: (row.frequency as CatalogProduct["frequency"]) || "medium",
      keywords: safeJson(row.keywords_json),
      typeKeywords: safeJson(row.type_keywords_json),
      searchUrls: {},
      discovered: true,
    }));
  } catch {
    return [];
  }
}

function safeJson(raw: string): string[] {
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export async function persistDiscoveries(listings: Listing[]): Promise<CatalogProduct[]> {
  const created: CatalogProduct[] = [];
  try {
    const sql = await getSql();
    for (const listing of listings) {
      if (listing.productId) continue;
      if (listing.status !== "in") continue;
      if (isVintageListing(listing.title)) continue;
      const product = discoveredFromTitle(listing.title, listing.productType);
      if (!product) continue;
      if (CATALOG_BY_ID[product.id]) continue;
      await sql`
        insert into discovered_products (
          id, name, set_name, product_type, rrp_pence, keywords_json, type_keywords_json, frequency, last_seen_at
        ) values (
          ${product.id}, ${product.name}, ${product.set}, ${product.type}, ${product.rrpPence},
          ${JSON.stringify(product.keywords)}, ${JSON.stringify(product.typeKeywords)}, ${product.frequency}, now()
        )
        on conflict (id) do update set last_seen_at = now(), name = excluded.name
      `;
      created.push(product);
    }
  } catch {
    return created;
  }
  return created;
}

function listingKey(listing: Listing): string {
  return listing.productId ? `${listing.storeId}:${listing.productId}` : listing.id;
}

export async function fanoutRestocks(listings: Listing[]): Promise<number> {
  let sent = 0;
  try {
    const sql = await getSql();
    const prev = await sql<{ listing_key: string; status: string }>`select listing_key, status from listing_status`;
    const prevMap = new Map(prev.map((r) => [r.listing_key, r.status]));

    const flips: Listing[] = [];
    for (const listing of listings) {
      const key = listingKey(listing);
      const was = prevMap.get(key);
      if (listing.status === "in" && listing.atRetail && was && was !== "in") {
        flips.push(listing);
      }
      await sql`
        insert into listing_status (listing_key, status, updated_at)
        values (${key}, ${listing.status}, now())
        on conflict (listing_key) do update set status = excluded.status, updated_at = now()
      `;
    }

    if (flips.length === 0) return 0;

    const watchers = await sql<{ user_id: string; product_id: string; plan: string; plan_renews_at: string | Date | null }>`
      select w.user_id, w.product_id, p.plan, p.plan_renews_at
      from watches w
      join profiles p on p.user_id = w.user_id
    `;
    const subs = await sql<{ user_id: string; endpoint: string; p256dh: string; auth: string }>`
      select user_id, endpoint, p256dh, auth from push_subscriptions
    `;

    const subsByUser = new Map<string, { endpoint: string; p256dh: string; auth: string }[]>();
    for (const sub of subs) {
      const list = subsByUser.get(sub.user_id) ?? [];
      list.push(sub);
      subsByUser.set(sub.user_id, list);
    }

    for (const listing of flips) {
      if (!listing.productId) continue;
      const productName =
        CATALOG_BY_ID[listing.productId]?.name ?? listing.title;
      const storeName = RETAILER_BY_ID[listing.storeId]?.name ?? listing.storeId;
      const priceLabel = listing.pricePence
        ? `${formatGbp(listing.pricePence)}${listing.atRetail ? " · retail" : ""}`
        : "Retail channel";

      const targets = new Set<string>();
      for (const row of watchers) {
        if (row.product_id !== listing.productId) continue;
        const renews =
          row.plan_renews_at instanceof Date
            ? row.plan_renews_at.getTime()
            : row.plan_renews_at
              ? Date.parse(String(row.plan_renews_at))
              : null;
        if (!isProPlan(row.plan, Number.isFinite(renews as number) ? (renews as number) : null)) {
          continue;
        }
        targets.add(row.user_id);
      }

      for (const userId of targets) {
        await sql`
          insert into server_alerts (user_id, listing_id, product_name, store_name, price_label, url, at_retail)
          values (${userId}, ${listing.id}, ${productName}, ${storeName}, ${priceLabel}, ${listing.url}, ${listing.atRetail})
        `;
        const userSubs = subsByUser.get(userId) ?? [];
        for (const sub of userSubs) {
          const result = await sendPush(sub, {
            title: `${productName} in stock`,
            body: `${storeName} · ${priceLabel}`,
            url: listing.url,
          });
          if (result === "ok") sent += 1;
          if (result === "gone") {
            await sql`delete from push_subscriptions where endpoint = ${sub.endpoint}`;
          }
        }
      }
    }
  } catch {
    return sent;
  }
  return sent;
}

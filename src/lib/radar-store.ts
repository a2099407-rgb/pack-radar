import { create } from "zustand";
import { persist, createJSONStorage } from "zustand/middleware";
import {
  CATALOG,
  CATALOG_BY_ID,
  DEFAULT_WATCH_IDS,
  RETAILER_BY_ID,
  catalogSets,
  isAtRetail,
  isVintageListing,
  mergeCatalog,
  productById,
  type CatalogProduct,
} from "@/lib/catalog";
import { scanStores } from "@/lib/scan-fn";
import { runDeviceScan, mergeDeviceScan } from "@/lib/device-scan";
import { fireNotification, playAlertTone, vibratePattern } from "@/lib/notify";
import type { Listing, ScanResult, SourceReport } from "@/lib/scan-types";
import { formatGbp } from "@/lib/utils";
import { FREE_WATCH_LIMIT, isProPlan, minIntervalSec, watchLimit, type PlanId } from "@/lib/billing";

export const DEFAULT_WATCH_SETS = [...new Set(CATALOG.map((p) => p.set))];

export type AlertItem = {
  id: string;
  listingId: string;
  productName: string;
  storeName: string;
  priceLabel: string;
  url: string;
  at: number;
  atRetail: boolean;
};

export type RadarSettings = {
  notify: boolean;
  sound: boolean;
  vibrate: boolean;
  intervalSec: 15 | 30 | 60;
  strictRetail: boolean;
  scanning: boolean;
  keepAwake: boolean;
  backgroundPush: boolean;
  deviceScan: boolean;
  postcode: string | null;
  lat: number | null;
  lng: number | null;
};

type RadarState = {
  hydrated: boolean;
  watchIds: string[];
  watchSets: string[];
  settings: RadarSettings;
  alerts: AlertItem[];
  lastStatus: Record<string, "in" | "out" | "preorder" | "invite" | "unknown">;
  result: ScanResult | null;
  scanningNow: boolean;
  error: string | null;
  plan: PlanId;
  renewsAt: number | null;
  cancelAt: number | null;
  pushEnabled: boolean;
  paywall: boolean;
  signedIn: boolean;
  creator: boolean;
  discovered: CatalogProduct[];
  setHydrated: () => void;
  toggleWatch: (id: string) => { ok: boolean; reason?: "limit" };
  toggleSetWatch: (setName: string) => { ok: boolean; reason?: "limit" };
  watchAllSets: () => void;
  setSettings: (patch: Partial<RadarSettings>) => void;
  runScan: (force?: boolean) => Promise<void>;
  applyAccount: (input: {
    plan: PlanId;
    renewsAt: number | null;
    cancelAt?: number | null;
    watchIds?: string[];
    watchSets?: string[];
    pushEnabled?: boolean;
    signedIn?: boolean;
    creator?: boolean;
  }) => void;
  setDiscovered: (items: CatalogProduct[]) => void;
  setPaywall: (open: boolean) => void;
  addAlerts: (items: AlertItem[]) => void;
  clearAlerts: () => void;
};

const defaultSettings: RadarSettings = {
  notify: false,
  sound: true,
  vibrate: true,
  intervalSec: 30,
  strictRetail: true,
  scanning: true,
  keepAwake: true,
  backgroundPush: false,
  deviceScan: true,
  postcode: null,
  lat: null,
  lng: null,
};

const noopStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
};

function defaultWatchSets(): string[] {
  return catalogSets().map((s) => s.name);
}

function listingKey(listing: Listing): string {
  return listing.productId ? `${listing.storeId}:${listing.productId}` : listing.id;
}

function shouldAlert(listing: Listing, strictRetail: boolean, extra: CatalogProduct[]): boolean {
  if (listing.status !== "in") return false;
  const rrp = listing.productId
    ? (productById(listing.productId, extra)?.rrpPence ?? listing.rrpPence)
    : listing.rrpPence;
  const retailer = RETAILER_BY_ID[listing.storeId];
  return isAtRetail(listing.pricePence, rrp, retailer?.msrpChannel ?? false, strictRetail);
}

function processScan(
  result: ScanResult,
  lastStatus: RadarState["lastStatus"],
  watchIds: string[],
  watchSets: string[],
  settings: RadarSettings,
  discovered: CatalogProduct[],
): { nextStatus: RadarState["lastStatus"]; newAlerts: AlertItem[] } {
  const nextStatus: RadarState["lastStatus"] = { ...lastStatus };
  const newAlerts: AlertItem[] = [];
  const isColdStart = Object.keys(lastStatus).length === 0;
  for (const listing of result.listings) {
    const key = listingKey(listing);
    const prev = lastStatus[key];
    nextStatus[key] = listing.status;
    const product = listing.productId ? productById(listing.productId, discovered) : undefined;
    const watched =
      (listing.productId != null && watchIds.includes(listing.productId)) ||
      (product != null && watchSets.includes(product.set));
    if (!watched) continue;
    if (prev === "in") continue;
    if (isColdStart && prev == null && listing.status === "in") continue;
    if (listing.status === "in" && shouldAlert(listing, settings.strictRetail, discovered)) {
      const productName =
        (listing.productId && productById(listing.productId, discovered)?.name) || listing.title;
      const storeName = RETAILER_BY_ID[listing.storeId]?.name ?? listing.storeId;
      const priceLabel = listing.pricePence
        ? `${formatGbp(listing.pricePence)}${listing.atRetail ? " · retail" : ""}`
        : "Retail channel";
      newAlerts.push({
        id: `${key}:${result.scannedAt}`,
        listingId: listing.id,
        productName,
        storeName,
        priceLabel,
        url: listing.url,
        at: result.scannedAt,
        atRetail: listing.atRetail,
      });
      if (settings.notify) fireNotification(`${productName} in stock`, `${storeName} · ${priceLabel}`, listing.url);
      if (settings.sound) playAlertTone();
      if (settings.vibrate) vibratePattern();
    }
  }
  return { nextStatus, newAlerts };
}

export const useRadar = create<RadarState>()(
  persist(
    (set, get) => ({
      hydrated: false,
      watchIds: DEFAULT_WATCH_IDS,
      watchSets: DEFAULT_WATCH_SETS,
      settings: defaultSettings,
      alerts: [],
      lastStatus: {},
      result: null,
      scanningNow: false,
      error: null,
      plan: "free",
      renewsAt: null,
      cancelAt: null,
      pushEnabled: false,
      paywall: false,
      signedIn: false,
      creator: false,
      discovered: [],
      setHydrated: () => set({ hydrated: true }),
      setPaywall: (open) => set({ paywall: open }),
      setDiscovered: (items) => set({ discovered: items }),
      watchAllSets: () => set({ watchSets: DEFAULT_WATCH_SETS }),
      addAlerts: (items) =>
        set((s) => {
          const have = new Set(s.alerts.map((a) => a.id));
          const fresh = items.filter((item) => !have.has(item.id));
          if (fresh.length === 0) return s;
          return { alerts: [...fresh, ...s.alerts].slice(0, 80) };
        }),
      clearAlerts: () => set({ alerts: [] }),
      applyAccount: (input) =>
        set((s) => {
          const pro = isProPlan(input.plan, input.renewsAt);
          const plan: PlanId = pro ? "pro" : "free";
          const watchIds =
            input.watchIds && input.watchIds.length > 0
              ? plan === "pro"
                ? input.watchIds
                : input.watchIds.slice(0, FREE_WATCH_LIMIT)
              : s.watchIds.length > FREE_WATCH_LIMIT && plan !== "pro"
                ? s.watchIds.slice(0, FREE_WATCH_LIMIT)
                : s.watchIds;
          const watchSets = input.watchSets ?? s.watchSets;
          const intervalSec =
            plan !== "pro" && s.settings.intervalSec < 60 ? 60 : s.settings.intervalSec;
          return {
            plan,
            renewsAt: input.renewsAt,
            cancelAt: input.cancelAt === undefined ? s.cancelAt : input.cancelAt,
            watchIds,
            watchSets,
            pushEnabled: input.pushEnabled ?? s.pushEnabled,
            signedIn: input.signedIn ?? true,
            creator: input.creator ?? (plan === "pro" ? s.creator : false),
            settings: { ...s.settings, intervalSec },
          };
        }),
      toggleWatch: (id) => {
        const s = get();
        if (s.watchIds.includes(id)) {
          set({ watchIds: s.watchIds.filter((x) => x !== id) });
          return { ok: true as const };
        }
        const used = s.watchIds.length;
        const limit = watchLimit(s.plan === "pro");
        if (used >= limit) {
          set({ paywall: true });
          return { ok: false as const, reason: "limit" as const };
        }
        set({ watchIds: [...s.watchIds, id] });
        return { ok: true as const };
      },
      toggleSetWatch: (setName) => {
        const s = get();
        if (s.watchSets.includes(setName)) {
          set({ watchSets: s.watchSets.filter((x) => x !== setName) });
          return { ok: true as const };
        }
        set({ watchSets: [...s.watchSets, setName] });
        return { ok: true as const };
      },
      setSettings: (patch) =>
        set((s) => {
          const next = { ...s.settings, ...patch };
          const floor = minIntervalSec(s.plan === "pro");
          if (next.intervalSec < floor) next.intervalSec = floor;
          if (s.plan !== "pro") next.backgroundPush = false;
          return { settings: next };
        }),
      runScan: async (force = false) => {
        if (get().scanningNow) return;
        set({ scanningNow: true, error: null });
        try {
          const { settings, discovered, lastStatus, watchIds, watchSets, alerts } = get();
          let server;
          try {
            server = await scanStores({ data: { force } });
          } catch {
            server = { scannedAt: Date.now(), durationMs: 0, listings: [], sources: [] };
          }
          const first = processScan(server, lastStatus, watchIds, watchSets, settings, discovered);
          set({
            result: server,
            lastStatus: first.nextStatus,
            alerts: [...first.newAlerts, ...alerts].slice(0, 80),
          });
          const nativeApk =
            typeof window !== "undefined" &&
            Boolean((window as Window & { PACK_RADAR_APK?: boolean }).PACK_RADAR_APK);
          if ((settings.deviceScan ?? true) && typeof window !== "undefined" && !nativeApk) {
            try {
              const device = await Promise.race([
                runDeviceScan(discovered),
                new Promise<null>((resolve) => window.setTimeout(() => resolve(null), 12_000)),
              ]);
              if (device) {
                const merged = mergeDeviceScan(server.listings, server.sources, device);
                const combined = { ...server, listings: merged.listings, sources: merged.sources };
                const again = processScan(combined, get().lastStatus, watchIds, watchSets, settings, discovered);
                set({
                  result: combined,
                  lastStatus: again.nextStatus,
                  alerts: [...again.newAlerts, ...get().alerts].slice(0, 80),
                });
              }
            } catch {
              /* phone scan is best-effort */
            }
          }
          set({ scanningNow: false });
        } catch (err) {
          set({
            scanningNow: false,
            error: err instanceof Error ? err.message : "Scan failed",
          });
        }
      },
    }),
    {
      name: "pack-radar-v1",
      storage: createJSONStorage(() =>
        typeof window === "undefined" ? (noopStorage as unknown as Storage) : localStorage,
      ),
      skipHydration: true,
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<RadarState>;
        return {
          ...current,
          ...p,
          watchSets: p.watchSets && p.watchSets.length > 0 ? p.watchSets : DEFAULT_WATCH_SETS,
          settings: { ...current.settings, ...p.settings },
        };
      },
      partialize: (s) => ({
        watchIds: s.watchIds,
        watchSets: s.watchSets,
        settings: s.settings,
        alerts: s.alerts,
        lastStatus: s.lastStatus,
      }),
    },
  ),
);

export function listingsForProduct(listings: Listing[] | undefined, productId: string): Listing[] {
  if (!listings) return [];
  return listings.filter((l) => l.productId === productId);
}

export function bestListing(listings: Listing[]): Listing | undefined {
  return [...listings].sort((a, b) => {
    const score = (l: Listing) =>
      (l.status === "in" ? 8 : 0) +
      (l.status === "invite" ? -4 : 0) +
      (l.atRetail ? 4 : 0) +
      (l.pricePence == null ? 0 : Math.max(0, 20000 - l.pricePence) / 10000);
    return score(b) - score(a);
  })[0];
}

export function inStockAtRetail(listings: Listing[], strict: boolean): Listing[] {
  return listings.filter((l) => {
    if (l.status !== "in") return false;
    const rrp = l.productId ? CATALOG_BY_ID[l.productId]?.rrpPence ?? l.rrpPence : l.rrpPence;
    const retailer = RETAILER_BY_ID[l.storeId];
    return isAtRetail(l.pricePence, rrp, retailer?.msrpChannel ?? false, strict);
  });
}

export function sourceById(sources: SourceReport[] | undefined, id: string) {
  return sources?.find((s) => s.id === id);
}

export function isProductWatched(
  productId: string,
  setName: string | undefined,
  watchIds: string[],
  watchSets: string[],
): boolean {
  if (watchIds.includes(productId)) return true;
  if (setName && watchSets.includes(setName)) return true;
  return false;
}

export function useAllProducts(): CatalogProduct[] {
  const discovered = useRadar((s) => s.discovered);
  return mergeCatalog(discovered.filter((p) => !isVintageListing(p.name)));
}

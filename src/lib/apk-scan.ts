import { runDeviceScan } from "./device-scan";
import type { CatalogProduct } from "./catalog";
import type { ScanResult } from "./scan-types";

/**
 * APK build replaces the Vercel server fn. Requests go out from the phone
 * (CapacitorHttp) so Shopify / Chaos / Madhouse see a UK consumer IP.
 */
export async function scanStores(_opts?: unknown): Promise<ScanResult> {
  const started = Date.now();
  let extra: CatalogProduct[] = [];
  if (typeof window !== "undefined") {
    try {
      const { useRadar } = await import("./radar-store");
      extra = useRadar.getState().discovered ?? [];
    } catch {
      extra = [];
    }
  }
  const { listings, sources } = await runDeviceScan(extra);
  return {
    scannedAt: Date.now(),
    durationMs: Date.now() - started,
    listings,
    sources,
  };
}
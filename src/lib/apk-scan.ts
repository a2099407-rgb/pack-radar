import type { ScanResult } from "./scan-types";

export async function scanStores(_opts?: unknown): Promise<ScanResult> {
  throw new Error("native-offline");
}

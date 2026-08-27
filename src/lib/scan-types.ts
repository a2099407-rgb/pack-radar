import type { ProductType } from "./catalog";

export type StockStatus = "in" | "out" | "preorder" | "invite" | "unknown";

export type Listing = {
  id: string;
  productId: string | null;
  title: string;
  storeId: string;
  url: string;
  pricePence: number | null;
  rrpPence: number;
  atRetail: boolean;
  status: StockStatus;
  productType: ProductType;
  lastInStockLabel?: string;
  image?: string;
};

export type SourceReport = {
  id: string;
  label: string;
  ok: boolean;
  status?: number;
  itemCount: number;
  inStockCount: number;
  error?: string;
  firewalled?: boolean;
  via?: "phone" | "native" | "server";
};

export type ScanResult = {
  scannedAt: number;
  durationMs: number;
  listings: Listing[];
  sources: SourceReport[];
};

export type DealKind = "sealed" | "graded" | "raw";
export type DealLanguage = "any" | "en" | "ja" | "ko" | "zh" | "fr" | "de";
export type DealLocation = "any" | "uk" | "us" | "eu";

export type DealWatch = {
  id: string;
  query: string;
  kind: DealKind;
  maxPence: number | null;
  belowPct: 0 | 10 | 20 | 30;
  language?: DealLanguage;
  location?: DealLocation;
  officialOnly?: boolean;
};

export type DealHit = {
  id: string;
  watchId: string;
  title: string;
  setName: string;
  kind: DealKind;
  url: string;
  ebayUrl: string;
  pricePence: number;
  marketPence: number;
  belowPct: number;
  image?: string;
  at: number;
  fallback?: boolean;
};

export type DealScanResult = {
  scannedAt: number;
  durationMs: number;
  hits: DealHit[];
  watched: number;
  error?: string;
};

export function watchLanguage(watch: DealWatch): DealLanguage {
  return watch.language ?? "en";
}

export function watchLocation(watch: DealWatch): DealLocation {
  return watch.location ?? "uk";
}

export function watchOfficial(watch: DealWatch): boolean {
  return watch.officialOnly !== false;
}

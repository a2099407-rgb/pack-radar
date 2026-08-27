import type { DealKind, DealLanguage, DealLocation } from "./deals-types";

function cleanEbayQuery(query: string): string {
  return query
    .replace(/#/g, " ")
    .replace(/\bpokemon\b/gi, " ")
    .replace(/\btc[g]?\b/gi, " ")
    .replace(/[^\w\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function ebayBinUrl(
  query: string,
  maxGbp: number | null,
  kind: DealKind,
  opts?: {
    language?: DealLanguage;
    location?: DealLocation;
    officialOnly?: boolean;
  },
): string {
  const language = opts?.language ?? "en";
  const location = opts?.location ?? "uk";
  const officialOnly = opts?.officialOnly !== false;
  const base = cleanEbayQuery(query);
  const extras: string[] = [];
  if (kind === "graded") extras.push("PSA");
  if (kind === "sealed") extras.push("sealed");
  if (language === "ja") extras.push("Japanese");
  else if (language === "ko") extras.push("Korean");
  else if (language === "zh") extras.push("Chinese");
  else if (language === "fr") extras.push("French");
  else if (language === "de") extras.push("German");
  if (officialOnly) extras.push("-proxy", "-fanart");
  const nkw = [base, ...extras].filter(Boolean).join(" ");
  const host =
    location === "us" ? "https://www.ebay.com/sch/i.html" : "https://www.ebay.co.uk/sch/i.html";
  const params = new URLSearchParams({
    _nkw: nkw,
    LH_BIN: "1",
    _sop: "15",
  });
  if (kind === "sealed") params.set("LH_ItemCondition", "1000");
  if (maxGbp != null && maxGbp > 0) {
    params.set("_udhi", String(Math.max(1, Math.ceil(maxGbp * 1.1))));
  }
  return `${host}?${params.toString()}`;
}

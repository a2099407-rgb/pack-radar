import { RETAILERS, RETAILER_BY_ID, type Retailer } from "./catalog";
import { DROP_RETAILERS } from "./retailers-drop";

export const ALL_RETAILERS: Retailer[] = [
  ...RETAILERS,
  ...DROP_RETAILERS.filter((r) => !RETAILER_BY_ID[r.id]),
];

export const ALL_RETAILER_BY_ID = Object.fromEntries(
  ALL_RETAILERS.map((r) => [r.id, r]),
) as Record<string, Retailer>;

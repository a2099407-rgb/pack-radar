export const FREE_WATCH_LIMIT = 5;
export const PRO_PRICE_PENCE = 499;
export const PRO_PERIOD_DAYS = 30;

export type PlanId = "free" | "pro";

export function isProPlan(plan: string | null | undefined, renewsAt: number | null): boolean {
  if (plan !== "pro") return false;
  if (renewsAt == null) return true;
  return renewsAt > Date.now();
}

export function watchLimit(pro: boolean): number {
  return pro ? 200 : FREE_WATCH_LIMIT;
}

export function minIntervalSec(pro: boolean): 15 | 30 | 60 {
  return pro ? 15 : 60;
}

export const PRO_FEATURES = [
  { title: "Closed-app alerts", body: "Restock pings hit your lock screen even after you swipe Pack Radar away." },
  { title: "Unlimited watchlist", body: "Track every 30th Celebration and Delta Reign SKU — not just five." },
  { title: "15-second scans", body: "The hunter loop runs four times faster than the free cadence." },
  { title: "New sets, auto-added", body: "When a UK shop lists a new sealed product, it lands on Radar without a manual update." },
] as const;

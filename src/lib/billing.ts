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

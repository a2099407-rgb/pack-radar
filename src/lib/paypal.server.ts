import { PRO_PERIOD_DAYS, PRO_PRICE_PENCE, PRO_TRIAL_DAYS } from "./billing";

const BUSINESS =
  (typeof process !== "undefined" ? process.env.PAYPAL_BUSINESS_EMAIL : undefined)?.trim() ||
  "sam_mccann18@hotmail.com";

const SANDBOX =
  typeof process !== "undefined" &&
  (process.env.PAYPAL_SANDBOX === "1" || process.env.PAYPAL_SANDBOX === "true");

export function paypalCheckoutHost(): string {
  return SANDBOX ? "https://www.sandbox.paypal.com" : "https://www.paypal.com";
}

export function paypalBusinessEmail(): string {
  return BUSINESS;
}

export function appPublicOrigin(): string {
  const explicit =
    process.env.PACK_RADAR_URL ||
    process.env.APP_URL ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : null) ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : null);
  if (explicit) return explicit.replace(/\/$/, "");
  return "https://packradarv2.vercel.app";
}

const ALLOWED_RETURN_ORIGINS = new Set([
  "https://packradarv2.vercel.app",
  "https://packradar.vercel.app",
]);

function originAllowed(origin: string): boolean {
  if (ALLOWED_RETURN_ORIGINS.has(origin) || origin === appPublicOrigin()) return true;
  try {
    const host = new URL(origin).hostname;
    return (
      host.endsWith(".vercel.app") &&
      /packradar|polar-earth-field-flame/.test(host)
    );
  } catch {
    return false;
  }
}

export function safeReturnOrigin(fromClient: string | undefined): string {
  if (!fromClient) return appPublicOrigin();
  try {
    const url = new URL(fromClient);
    if (url.protocol !== "https:") return appPublicOrigin();
    return originAllowed(url.origin) ? url.origin : appPublicOrigin();
  } catch {
    return appPublicOrigin();
  }
}

export function paypalSubscribeUrl(userId: string, returnOrigin?: string): string {
  const origin = appPublicOrigin();
  const ret = safeReturnOrigin(returnOrigin);
  const ipnOrigin = ret.startsWith("https://") ? ret : origin;
  const pounds = (PRO_PRICE_PENCE / 100).toFixed(2);
  const params = new URLSearchParams({
    cmd: "_xclick-subscriptions",
    business: BUSINESS,
    item_name: "Pack Radar Hunter Pro",
    currency_code: "GBP",
    no_shipping: "1",
    no_note: "1",
    src: "1",
    sra: "1",
    a1: "0.00",
    p1: String(PRO_TRIAL_DAYS),
    t1: "D",
    a3: pounds,
    p3: "1",
    t3: "M",
    custom: userId,
    return: `${ret}/account?paypal=pending`,
    cancel_return: `${ret}/pro?paypal=cancel`,
    notify_url: `${ipnOrigin}/api/paypal/ipn`,
    rm: "1",
  });
  return `${paypalCheckoutHost()}/cgi-bin/webscr?${params.toString()}`;
}

export async function verifyPaypalIpn(rawBody: string): Promise<boolean> {
  const res = await fetch(`${paypalCheckoutHost()}/cgi-bin/webscr`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `cmd=_notify-validate&${rawBody}`,
  });
  const text = (await res.text()).trim();
  return text === "VERIFIED";
}

export function paypalPeriodMs(kind: "trial" | "paid"): number {
  const days = kind === "trial" ? PRO_TRIAL_DAYS : PRO_PERIOD_DAYS;
  return days * 24 * 60 * 60 * 1000;
}

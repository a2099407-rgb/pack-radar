import { useEffect, useRef, useState } from "react";
import { useRadar } from "@/lib/radar-store";
import { requestWakeLock, registerBackgroundPush } from "@/lib/notify";
import { Toaster, toast } from "sonner";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { getAccount, listDiscovered, listServerAlerts, setWatches } from "@/lib/account-fn";
import { minIntervalSec } from "@/lib/billing";
import { useDeals } from "@/lib/deals-store";

export function RadarRuntime() {
  const hydrated = useRadar((s) => s.hydrated);
  const setHydrated = useRadar((s) => s.setHydrated);
  const scanning = useRadar((s) => s.settings.scanning);
  const intervalSec = useRadar((s) => s.settings.intervalSec);
  const keepAwake = useRadar((s) => s.settings.keepAwake);
  const backgroundPush = useRadar((s) => s.settings.backgroundPush);
  const notify = useRadar((s) => s.settings.notify);
  const runScan = useRadar((s) => s.runScan);
  const runDealsScan = useDeals((s) => s.runScan);
  const alerts = useRadar((s) => s.alerts);
  const plan = useRadar((s) => s.plan);
  const watchIds = useRadar((s) => s.watchIds);
  const watchSets = useRadar((s) => s.watchSets);
  const applyAccount = useRadar((s) => s.applyAccount);
  const setDiscovered = useRadar((s) => s.setDiscovered);
  const addAlerts = useRadar((s) => s.addAlerts);
  const { user, isPending } = useCurrentUserState();
  const seenAlert = useRef<string | null>(null);
  const lockRef = useRef<WakeLockSentinel | null>(null);
  const watchesReady = useRef(false);
  const lastWatchPayload = useRef<string>("");

  useEffect(() => {
    let cancelled = false;
    void Promise.resolve(useRadar.persist.rehydrate()).finally(() => {
      void useDeals.persist.rehydrate();
      if (!cancelled) setHydrated();
    });
    return () => {
      cancelled = true;
    };
  }, [setHydrated]);

  const scannedAt = useRadar((s) => s.result?.scannedAt ?? 0);

  useEffect(() => {
    void listDiscovered()
      .then((items) => setDiscovered(items))
      .catch(() => {});
  }, [setDiscovered, scannedAt]);

  useEffect(() => {
    if (isPending) return;
    if (!user) {
      watchesReady.current = false;
      applyAccount({ plan: "free", renewsAt: null, signedIn: false });
      return;
    }
    let cancelled = false;
    void getAccount()
      .then((acc) => {
        if (cancelled) return;
        const local = useRadar.getState().watchIds;
        const localSets = useRadar.getState().watchSets;
        const watchIds = acc.watchIds.length > 0 ? acc.watchIds : local;
        const nextSets = acc.watchSets.length > 0 ? acc.watchSets : localSets;
        applyAccount({
          plan: acc.plan,
          renewsAt: acc.renewsAt,
          cancelAt: acc.cancelAt,
          watchIds,
          watchSets: nextSets,
          pushEnabled: acc.pushEnabled,
          signedIn: true,
          creator: acc.creator,
        });
        lastWatchPayload.current = JSON.stringify({ ids: watchIds, sets: nextSets });
        watchesReady.current = true;
        if (acc.watchIds.length === 0 && local.length > 0) {
          void setWatches({ data: { ids: local, sets: nextSets } }).catch(() => {});
        } else if (acc.watchSets.length === 0 && localSets.length > 0) {
          void setWatches({ data: { ids: watchIds, sets: localSets } }).catch(() => {});
        }
      })
      .catch(() => {
        if (!cancelled) applyAccount({ plan: "free", renewsAt: null, signedIn: false });
      });
    void listServerAlerts()
      .then((rows) => {
        if (cancelled || rows.length === 0) return;
        addAlerts(
          rows.map((row) => ({
            id: `srv:${row.id}`,
            listingId: row.listing_id,
            productName: row.product_name,
            storeName: row.store_name,
            priceLabel: row.price_label,
            url: row.url,
            at: Date.parse(String(row.created_at)) || Date.now(),
            atRetail: Boolean(row.at_retail),
          })),
        );
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [user, isPending, applyAccount, addAlerts]);

  useEffect(() => {
    if (!user || !watchesReady.current) return;
    const payload = JSON.stringify({ ids: watchIds, sets: watchSets });
    if (payload === lastWatchPayload.current) return;
    lastWatchPayload.current = payload;
    void setWatches({ data: { ids: watchIds, sets: watchSets } }).catch(() => {});
  }, [watchIds, watchSets, user]);

  const [tabHidden, setTabHidden] = useState(
    typeof document !== "undefined" ? document.visibilityState === "hidden" : false,
  );

  useEffect(() => {
    const onVis = () => {
      const hidden = document.visibilityState === "hidden";
      setTabHidden(hidden);
      if (!hidden && scanning) {
        void runScan(false);
        void runDealsScan();
      }
    };
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [scanning, runScan, runDealsScan]);

  const effectiveInterval = Math.max(intervalSec, minIntervalSec(plan === "pro")) * 1000;
  const radarMs = tabHidden ? Math.max(effectiveInterval * 4, 120_000) : effectiveInterval;
  const dealsMs = tabHidden ? 180_000 : Math.max(effectiveInterval, 45_000);
  const socialMs = tabHidden ? 180_000 : Math.max(effectiveInterval, 30_000);

  useEffect(() => {
    if (!hydrated || !scanning) return;
    const socialPass = () =>
      import("@/lib/social-engine")
        .then(({ scanSocial, socialToAlerts }) =>
          scanSocial().then((pings) => addAlerts(socialToAlerts(pings))),
        )
        .catch(() => {});
    void runScan(false);
    void runDealsScan();
    void socialPass();
    const id = window.setInterval(() => {
      void runScan(false);
    }, radarMs);
    const dealsId = window.setInterval(() => {
      void runDealsScan();
    }, dealsMs);
    const socialId = window.setInterval(() => {
      void socialPass();
    }, socialMs);
    return () => {
      window.clearInterval(id);
      window.clearInterval(dealsId);
      window.clearInterval(socialId);
    };
  }, [hydrated, scanning, radarMs, dealsMs, socialMs, runScan, runDealsScan, addAlerts]);

  useEffect(() => {
    if (!keepAwake || !scanning) {
      void lockRef.current?.release();
      lockRef.current = null;
      return;
    }
    let cancelled = false;
    void requestWakeLock()
      .then((lock) => {
        if (cancelled) {
          void lock?.release();
          return;
        }
        lockRef.current = lock;
      })
      .catch(() => {});
    const onVis = () => {
      if (document.visibilityState === "visible" && keepAwake && scanning) {
        void requestWakeLock()
          .then((lock) => {
            if (cancelled) {
              void lock?.release();
              return;
            }
            lockRef.current = lock;
          })
          .catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onVis);
    window.addEventListener("pageshow", onVis);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onVis);
      window.removeEventListener("pageshow", onVis);
      void lockRef.current?.release();
    };
  }, [keepAwake, scanning]);

  useEffect(() => {
    if (!user || plan !== "pro") return;
    if (!notify && !backgroundPush) return;
    void registerBackgroundPush()
      .then((ok) => {
        if (ok) applyAccount({ plan, renewsAt: useRadar.getState().renewsAt, pushEnabled: true });
      })
      .catch(() => {});
  }, [user, plan, notify, backgroundPush, applyAccount]);

  useEffect(() => {
    const latest = alerts[0];
    if (!latest) return;
    if (seenAlert.current == null) {
      seenAlert.current = latest.id;
      return;
    }
    if (seenAlert.current === latest.id) return;
    seenAlert.current = latest.id;
    toast.success(`${latest.productName} in stock`, {
      description: `${latest.storeName} · ${latest.priceLabel}`,
      duration: 8000,
    });
  }, [alerts]);

  return (
    <Toaster
      theme="dark"
      position="top-center"
      toastOptions={{
        classNames: {
          toast: "bg-surface text-fg border-border shadow-[var(--shadow-border)]",
          title: "text-fg",
          description: "text-muted",
        },
      }}
    />
  );
}

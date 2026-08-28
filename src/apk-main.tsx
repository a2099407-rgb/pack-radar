import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "@tanstack/react-router";
import { getRouter } from "./apk-router";
import "./styles.css";

declare global {
  interface Window {
    PACK_RADAR_APK?: boolean;
    PackRadarNative?: { get: (id: string, url: string) => void; appReady?: () => void };
    __packRadarHttpPending?: Record<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
    __packRadarHttpDone?: (id: string, res: { status: number; data?: string; error?: string }) => void;
    Capacitor?: {
      isNativePlatform: () => boolean;
      Plugins: {
        CapacitorHttp: { get: (opts: { url: string }) => Promise<{ status: number; data: string }> };
      };
    };
  }
}

if (!window.location.hash || window.location.hash === "#") {
  window.location.hash = "#/";
}
window.PACK_RADAR_APK = true;
window.__packRadarHttpPending = {};
window.__packRadarHttpDone = (id, res) => {
  const pending = window.__packRadarHttpPending?.[id];
  if (!pending) return;
  delete window.__packRadarHttpPending![id];
  if (!res || res.status === 0) {
    pending.reject(new Error(res?.error || "native http"));
    return;
  }
  pending.resolve({ status: res.status, data: res.data ?? "" });
};
window.Capacitor = {
  isNativePlatform: () => true,
  Plugins: {
    CapacitorHttp: {
      get: (opts) =>
        new Promise((resolve, reject) => {
          const id = `r${Math.random().toString(36).slice(2)}`;
          const timer = window.setTimeout(() => {
            delete window.__packRadarHttpPending?.[id];
            reject(new Error("native http timeout"));
          }, 9000);
          window.__packRadarHttpPending![id] = {
            resolve: (v) => {
              window.clearTimeout(timer);
              resolve(v as { status: number; data: string });
            },
            reject: (e) => {
              window.clearTimeout(timer);
              reject(e);
            },
          };
          window.PackRadarNative?.get(id, opts.url);
        }),
    },
  },
};

function showError(err: unknown) {
  const node = document.getElementById("err");
  if (node) node.textContent = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
}

try {
  const router = getRouter();
  const root = document.getElementById("root");
  if (!root) throw new Error("missing #root");
  createRoot(root).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>,
  );
} catch (err) {
  showError(err);
}

window.addEventListener("error", (event) => showError(event.error ?? event.message));
window.addEventListener("unhandledrejection", (event) => showError(event.reason));

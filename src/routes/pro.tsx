import { useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Bell, Clock, Layers, Sparkles } from "lucide-react";
import { useCurrentUserState } from "@/lib/auth/use-current-user";
import { subscribePro } from "@/lib/account-fn";
import { PRO_FEATURES } from "@/lib/billing";
import { useRadar } from "@/lib/radar-store";
import { Button } from "@/components/ui/button";

export const Route = createFileRoute("/pro")({ component: ProPage });

const ICONS = [Bell, Layers, Clock, Sparkles];

function ProPage() {
  const { user, isPending } = useCurrentUserState();
  const plan = useRadar((s) => s.plan);
  const applyAccount = useRadar((s) => s.applyAccount);
  const setPaywall = useRadar((s) => s.setPaywall);
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function startPro() {
    if (!user) {
      window.location.assign("/login?next=/pro");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await subscribePro();
      applyAccount({
        plan: result.plan,
        renewsAt: result.renewsAt,
        signedIn: true,
      });
      setPaywall(false);
      void navigate({ to: "/" });
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not start Pro";
      if (message === "Unauthorized") {
        window.location.assign("/login?next=/pro");
        return;
      }
      setError(message);
    } finally {
      setBusy(false);
    }
  }

  const ctaLabel = isPending
    ? "Hunter Pro"
    : plan === "pro"
      ? "You have Pro"
      : user
        ? busy
          ? "Starting…"
          : "Start Hunter Pro"
        : "Sign in to subscribe";

  return (
    <div className="space-y-6">
      <section>
        <p className="text-xs font-medium uppercase tracking-wide text-muted">Hunter Pro</p>
        <h1 className="mt-1 font-display text-3xl uppercase leading-none tracking-wide text-fg">
          Restocks while you sleep
        </h1>
        <p className="mt-2 max-w-prose text-sm text-muted">
          Free Pack Radar hunts while the app is open. Pro keeps scanning after you close it, and
          watches every 30th Celebration and Delta Reign SKU.
        </p>
      </section>

      <div className="rounded-xl bg-surface px-5 py-5 shadow-[var(--shadow-border)]">
        <p className="font-display text-4xl uppercase tracking-wide text-fg">
          £4.99
          <span className="ml-1 font-sans text-base font-medium normal-case tracking-normal text-muted">
            / month
          </span>
        </p>
        <p className="mt-1 text-sm text-muted">Cancel any time from Account.</p>
        {plan === "pro" ? (
          <Button className="mt-5 min-h-11 w-full" asChild>
            <Link to="/account">You have Pro</Link>
          </Button>
        ) : (
          <Button
            variant="accent"
            className="mt-5 min-h-11 w-full"
            disabled={busy || isPending}
            onClick={() => void startPro()}
          >
            {ctaLabel}
          </Button>
        )}
        {error && <p className="mt-2 text-sm text-oos">{error}</p>}
      </div>

      <ul className="space-y-2">
        {PRO_FEATURES.map((feature, i) => {
          const Icon = ICONS[i] ?? Bell;
          return (
            <li
              key={feature.title}
              className="flex gap-3 rounded-xl bg-surface px-4 py-3 shadow-[var(--shadow-border)]"
            >
              <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-surface-2 text-accent">
                <Icon className="size-4" />
              </span>
              <div>
                <p className="text-sm font-medium text-fg">{feature.title}</p>
                <p className="mt-0.5 text-sm text-muted">{feature.body}</p>
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

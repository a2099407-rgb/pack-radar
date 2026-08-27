import { createFileRoute } from "@tanstack/react-router";
import { catalogSets } from "@/lib/catalog";
import { isProductWatched, useAllProducts, useRadar } from "@/lib/radar-store";
import { ProductCard } from "@/components/product-card";
import { PaywallBanner } from "@/components/paywall-banner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { FREE_WATCH_LIMIT } from "@/lib/billing";

export const Route = createFileRoute("/watch")({ component: WatchPage });

function WatchPage() {
  const watchIds = useRadar((s) => s.watchIds);
  const watchSets = useRadar((s) => s.watchSets);
  const toggleWatch = useRadar((s) => s.toggleWatch);
  const toggleSetWatch = useRadar((s) => s.toggleSetWatch);
  const plan = useRadar((s) => s.plan);
  const catalog = useAllProducts();
  const sets = catalogSets(catalog.filter((p) => p.discovered));
  const used = watchIds.length + watchSets.length;
  const watched = catalog.filter((p) => isProductWatched(p.id, p.set, watchIds, watchSets));
  const rest = catalog.filter((p) => !isProductWatched(p.id, p.set, watchIds, watchSets));
  const featured = ["Prismatic Evolutions", "Delta Reign", "30th Celebration", "Pitch Black", "Chaos Rising"];
  const featuredSets = featured
    .map((name) => sets.find((s) => s.name === name))
    .filter((s): s is (typeof sets)[number] => Boolean(s));
  const otherSets = sets.filter((s) => !featured.includes(s.name));

  return (
    <div className="space-y-6">
      <section>
        <h1 className="font-display text-3xl uppercase leading-none tracking-wide text-fg">
          Watchlist
        </h1>
        <p className="mt-2 text-sm text-muted">
          Watch a whole set — every ETB, tin, blister and bundle under RRP pings as one hunt.
          {plan === "pro"
            ? " Unlimited. Closed-app alerts stay on."
            : ` Free is ${FREE_WATCH_LIMIT} hunts (sets or SKUs).`}
        </p>
      </section>

      <PaywallBanner compact />

      <section className="space-y-3">
        <h2 className="text-xs font-medium uppercase tracking-wide text-muted">Watch a set</h2>
        <ul className="space-y-2">
          {[...featuredSets, ...otherSets].map((set) => {
            const on = watchSets.includes(set.name);
            return (
              <li
                key={set.name}
                className="flex items-center gap-3 rounded-xl bg-surface px-3 py-3 shadow-[var(--shadow-border)]"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-fg">{set.name}</p>
                  <p className="text-xs text-muted">{set.count} sealed SKUs · any under RRP</p>
                </div>
                {on && <Badge variant="stock">Set on</Badge>}
                <Button
                  variant={on ? "accent" : "outline"}
                  size="sm"
                  className="min-h-11"
                  onClick={() => toggleSetWatch(set.name)}
                >
                  {on ? "Watching" : "Watch set"}
                </Button>
              </li>
            );
          })}
        </ul>
        {plan !== "pro" && (
          <p className="text-xs text-muted">
            {used}/{FREE_WATCH_LIMIT} hunts used
          </p>
        )}
      </section>

      {watched.length === 0 ? (
        <div className="rounded-xl bg-surface px-4 py-6 shadow-[var(--shadow-border)]">
          <p className="font-medium text-fg">Nothing watched</p>
          <p className="mt-1 text-sm text-muted">
            Watch Prismatic, Delta Reign or 30th as a set, or pick a single SKU below.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          <h2 className="text-xs font-medium uppercase tracking-wide text-muted">Covered SKUs</h2>
          {watched.map((p) => (
            <ProductCard key={p.id} productId={p.id} />
          ))}
        </div>
      )}

      {rest.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-xs font-medium uppercase tracking-wide text-muted">Add a single SKU</h2>
          <ul className="space-y-2">
            {rest.map((p) => (
              <li
                key={p.id}
                className="flex items-center gap-3 rounded-lg bg-surface px-3 py-2 shadow-[var(--shadow-border)]"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-fg">{p.name}</p>
                  <p className="text-xs text-muted">
                    {p.set}
                    {p.drop ? ` · ${p.drop}` : ""}
                    {p.discovered ? " · auto-added" : ""}
                  </p>
                </div>
                <Button variant="outline" size="sm" onClick={() => toggleWatch(p.id)}>
                  Watch
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

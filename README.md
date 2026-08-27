# Pack Radar

UK Pokémon TCG restock PWA (TanStack Start + Vite). Scans retail/specialist shops, watchlists, eBay undervalue hunts, Feed embeds, shop-lag search links.

**Repo:** https://github.com/a2099407-rgb/pack-radar

This is a source snapshot for other humans/AIs. It is not a complete git history of every Grok session. Secrets are stripped.

## Stack
- TanStack Start / Router (`src/routes`)
- Zustand: `src/lib/radar-store.ts`, `src/lib/deals-store.ts`
- Server scans: `src/lib/scan-engine.server.ts`, `src/lib/deals-engine.server.ts`
- Device scan: `src/lib/device-scan.ts`
- Catalog + shops: `src/lib/catalog.ts`, `src/lib/retailers-drop.ts`, `src/lib/all-retailers.ts`

## Recent work to review
- `/feed` + `/social` (Feed 404 was a missing route)
- Shop lag on Deals (`src/lib/shop-lag.ts`, `src/components/shop-lag-panel.tsx`) — PriceCharting CORS: always return shop/eBay links + fallback spikes
- Watch all catalog sets by default (`DEFAULT_WATCH_SETS`)
- DROP shops: Hamleys, Asda, Currys, JD Williams, Menkind, Sports Direct, Hills, The Game Collection, Miniso, Costco

## Do not commit
Real VAPID private keys, hunter tokens, PayPal secrets, `.env`, `node_modules`, `.vercel`, Android build trees, APKs.

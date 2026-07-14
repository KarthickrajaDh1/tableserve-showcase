# Decisions

Four architectural decisions, one operational lesson, and two things I've deliberately deferred. Each with the reasoning at the time, the trade-off I accepted, and what would make me revisit it.

---

## 1. Polling over WebSockets

**The choice:** Every staff surface (kitchen, waiter, owner dashboard) polls a REST endpoint every 1 second rather than maintaining a WebSocket or Server-Sent Events connection.

**Why:** Serverless functions have no persistent connection lifecycle. A WebSocket implementation on Vercel would need either a separate long-running process (Fargate, Fly.io, a dedicated server) or a hosted realtime service (Pusher, Ably, Supabase Realtime). Both add operational surface area that a solo build doesn't need to pay for at pilot scale. Polling is a `GET` request. It's boring, it's testable, and it's easy to observe.

**Trade-off:** Every client incurs a round-trip every second even when nothing has changed. A restaurant with 3 kitchen displays and 4 waiter tablets makes ~7 requests/second at idle. At 12 restaurants that's ~84 req/s baseline. Fine at pilot. Not fine at 1,000 restaurants.

**What would make me revisit:** Any of the following — restaurants complaining about perceived lag (which would mean 1s isn't fast enough and I'd need push), Supabase egress costs becoming visible, or the poll endpoints becoming a hot path in the flame graph.

**One concrete polish:** The client tracks a `backoffUntilRef` and honours `Retry-After` on 429 responses with ±10s of jitter. This means the polling design also gracefully handles the rate limiter under stress — clients back off instead of hammering.

---

## 2. Server-side price snapshot on every order

**The choice:** The client submits `{ menuItemId, quantity, modifiers: [{ modifierOptionId }] }` — no prices, no names. The server looks up the menu item, verifies it belongs to the table's restaurant, verifies it's available, applies the modifier deltas from the database, and writes the resulting `unitPrice` into `OrderItem`. `OrderItemModifier` snapshots `name` and `priceDelta` at write time.

**Why:** The customer menu is a public URL. Anyone with a QR token can `POST /api/orders`. If the server trusts a client-supplied `unitPrice`, a malicious customer can order a steak for R0.01. This isn't hypothetical — it's the first thing anyone with a proxy will try.

The snapshot behaviour (name + `priceDelta` on `OrderItemModifier`) also solves a different problem: past orders remain stable when the menu changes. If the owner deletes a modifier option tomorrow, yesterday's order still knows what "Extra cheese +R10" was.

**Trade-off:** The order route is doing more work per request (extra query, extra validation pass). At current traffic that's invisible. It's also more code — the modifier validation logic (required groups, min/max select, availability) has to live somewhere and it lives here.

**Where to look:** `samples/02-order-route.ts`. Two things to notice: (a) `menuItems` is queried with `category: { restaurantId: table.restaurantId }` in the `where` clause, so a client trying to order an item from a different restaurant gets a 400; (b) when `modifiersEnabled === false` at the restaurant level, all modifier selections are silently discarded rather than validated, so toggling modifiers off doesn't break any inflight carts.

---

## 3. `restaurantId` on every operational model

**The choice:** Every model that holds live data — `Table`, `TableSession`, `MenuCategory`, `Order`, `Alert`, `Staff` — has a `restaurantId` FK. Every staff API route reads `restaurantId` from the authenticated JWT (never from the URL or body) and filters queries on it.

**Why:** This is the cheapest way to make multi-tenancy correctness a *type* rather than a *policy*. If I forget to filter, the query returns nothing (or the wrong thing loudly during dev) instead of leaking cross-tenant data quietly in production. The `requireOwner()` helper (see `samples/03-require-owner.ts`) returns `{ restaurantId, userId }` — the whole ergonomic point is that every route handler starts with the tenant boundary already extracted.

**Trade-off:** Denormalisation. `Order` has both `restaurantId` and `tableId`, and `Table` already has `restaurantId`, so the same info is stored twice. The alternative — always joining through `Table` to know which restaurant an order belongs to — was worse: more query surface, more code where it's easy to forget the join, higher risk of the exact leak the design is trying to prevent.

**Where to look:** `samples/01-prisma-schema.prisma`, `samples/03-require-owner.ts`.

---

## 4. `sessionVersion` on the JWT for revocation

**The choice:** `Staff.sessionVersion` (integer, default 0) is embedded in every JWT at sign-in. Every authenticated request re-reads `{ active, sessionVersion }` for the acting user by primary key and rejects with 401 if either check fails. The counter is incremented whenever an owner deactivates a staff member, changes their role, or resets their password.

**Why:** NextAuth JWTs have a 30-day expiry. Without this, a fired employee could keep making authenticated requests for up to 30 days after being deactivated. That's not a viable failure mode for a product where staff have write access to orders, menu availability, and table state.

The design was chosen after considering the alternatives:

- **Shorter JWT expiry (1 hour):** Kicks every legitimate user out of the app every hour. Unacceptable UX for a kitchen tablet.
- **Server-side session store:** Requires a Redis or DB read on every request anyway. `sessionVersion` requires the same read, minus the extra infra.
- **Blocklist of revoked tokens:** Grows unbounded. Needs cleanup. More moving parts.

**Trade-off:** Every authenticated request now does one extra DB read. At current traffic, invisible. This lookup could be cached in Redis with a short TTL if it ever mattered, but caching a revocation check has failure modes (a cache with a 60s TTL means a fired employee has 60s of access after revocation), so I'd only do it if the DB read showed up as a real cost.

**One deployment gotcha:** Rolling this out invalidated every active staff JWT — the field was `undefined` in old tokens, `0` in the DB, so the mismatch check locked everyone out on next request. That's actually correct behaviour, but it means the rollout is one forced re-login for every staff account. Worth communicating to the pilot restaurant.

**Where to look:** `samples/03-require-owner.ts` (the check), `samples/01-prisma-schema.prisma` (the field on `Staff`).

---

## Operational lesson: measure before optimising

Early on, I built loading skeletons for every owner page — 359 lines across five `loading.tsx` files — assuming the DB queries would be slow.

Then I added timing logs to the actual pages, deployed, and read the Vercel function logs. Every owner page rendered in 11–135ms warm. Skeletons rendered so fast they were flashing on and off. I deleted all 359 lines in the same session.

The lesson wasn't "don't build skeletons." The lesson was "don't build the fix before measuring the problem." I had a whole optimisation strategy — parallel queries, skeletons, `unstable_cache` — that I was going to ship in one sweep. When I measured, three of those were unnecessary and one (`Promise.all` on the dashboard) was worth the two-line change on its own.

This one shipped the `Promise.all`, deleted the skeletons, pinned the Vercel region to `dub1` to co-locate with the Supabase database (that alone took page loads from ~1,100ms to 11–135ms), and left the rest for when there's actually a problem.

---

## Deliberately deferred

### Content-Security-Policy

**Status:** Five other security headers (HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy) are live. CSP is not.

**Why:** The owner portal originally used a blocking inline `<script>` for FOUC-free theme loading. CSP with `script-src 'self'` blocks inline scripts. CSP with `script-src 'unsafe-inline'` defeats the point of CSP. The correct fix is nonce injection via middleware, which requires threading a per-request nonce through both the header and the inline script's `nonce=` attribute.

**Progress:** The theme system has since moved to a server-rendered cookie approach (see `samples/06-owner-layout.tsx`) — no inline script, no FOUC, no CSP conflict. So the blocker's gone. The nonce infrastructure is now optional rather than mandatory, and CSP can go on top of the existing header setup without any of that complexity. Next iteration.

### Stronger SVG sanitisation for logo uploads

**Status:** Current implementation reads the first ~512 bytes and rejects on `<script`, `javascript:`, or `onload=`. This is *some* protection, not real protection.

**Why deferred:** Known attack surface — `onerror=`, `<use xlink:href>`, `<foreignObject>`, `data:` URIs, payloads past the first 512 bytes. The correct fix is a whitelist-based SVG sanitiser like `svg-hush` or DOMPurify's server build. Blocked on picking the right library and writing enough test cases to trust it.

**Mitigation in place:** SVGs are only accepted for restaurant logos (not menu item images), all uploaded files are stored on a separate Supabase Storage bucket and served with `Content-Disposition: attachment` headers where applicable. So a malicious SVG would need to be uploaded by an authenticated owner and then somehow rendered into the owner portal's DOM — not zero risk, but not "customer trivially XSSes the kitchen display" either.

---

## Two lessons that shaped the codebase

**A rule: no React components defined inside render functions.**

This one caused the polling flicker bug. When the kitchen display re-rendered every second on new poll data, every ticket card was flickering. Root cause: a small helper component (`TicketBadge`) had been defined inside `KitchenDisplay`'s render. Every render created a fresh reference, so `React.memo` on `TicketBadge` never matched and every card remounted every second. Moving the component to module scope fixed it in one commit.

Now it's a standing rule enforced by review: every component lives at module scope, or it's not landing.

**A rule: full-file rewrites silently drop features.**

Two of the July visual-upgrade commits (`23dd8e4` and `e269ef8` — kitchen and waiter, ~700 lines added, ~500 removed) accidentally dropped the "Switch User" button from both surfaces. It was restored a few hours later, but the pattern's worth noticing: when you rewrite most of a file, features you weren't thinking about disappear.

Now: any large rewrite gets a feature-parity checklist before commit. Nav items, action buttons, auth UI, polling setup, event listeners — read each one against the previous file, tick each one off.

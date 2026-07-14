# TableServe — Showcase

**TableServe** is a QR-code ordering platform for sit-down restaurants. A customer scans the QR at their table, orders from a live menu, and the kitchen and waiter both see the order in real time.

**Live:** [tableserve.co.za](https://tableserve.co.za)
**Status:** Deployed to production. Pilot restaurant onboarding.
**Author:** Karthickraja — solo build, from schema to deploy.

## Screenshots

![Owner Dashboard](./screenshots/owner-dashboard.png)
![Customer Menu](./screenshots/customer-menu.png)
![Kitchen Display](./screenshots/kitchen-display.png)
![Waiter View](./screenshots/waiter-view.png)

This repo is a **curated showcase**, not the full source tree. The private main repo contains \~26 API routes, \~20 React components, \~40 CSS custom properties, and a live database. What you see here is the code I'd want a reviewer to actually read — the decisions, the security patterns, the schema.

\---


\---

## The product in one paragraph

Four surfaces on one codebase, all backed by the same PostgreSQL database. **Customer menu:** per-table QR opens a branded menu, cart, order placement, and a "call the waiter / bring the bill" button. **Kitchen display:** authenticated staff view that polls incoming orders every second, sorted by open time with timer escalation. **Waiter view:** table-by-table session tracker with alert toasts. **Owner portal:** menu builder, table + QR management, staff CRUD, branding, and a live dashboard.

Each surface has its own auth boundary. Each mutation is Zod-validated. Each order price is looked up server-side. Each rate limit is enforced in Redis. That's the shape.

\---

## Stack

**Runtime:** Next.js 16 (App Router), React 19, TypeScript, Node 20 on Vercel (region-pinned to `dub1`)
**Data:** PostgreSQL on Supabase (`eu-west-1`), Prisma 5 for schema and queries
**Auth:** NextAuth 5 (credentials, JWT strategy) with a custom `sessionVersion` claim for revocation
**Validation:** Zod on every request body
**Rate limiting:** Upstash Redis (`@upstash/ratelimit`, sliding window)
**Storage:** Supabase Storage for menu images and logos, with magic-byte verification
**Observability:** Sentry
**UI:** Tailwind 4, CSS custom properties for theming, `createPortal` for mobile overlays

\---

## What's in this repo

```
├── README.md                    ← you are here
├── DECISIONS.md                 ← architectural decisions and trade-offs
└── samples/
    ├── 01-prisma-schema.prisma  ← full data model
    ├── 02-order-route.ts        ← POST /api/orders with server-side pricing
    ├── 03-require-owner.ts      ← the auth helper used on every owner route
    ├── 04-rate-limit.ts         ← Upstash sliding-window limiter
    ├── 05-menu-polling.tsx      ← 1-second poll with 429 backoff + jitter
    ├── 06-owner-layout.tsx      ← server-rendered theme with zero flash
    └── 07-daily-order-counter.sql ← atomic per-restaurant per-day counter
```

Each sample has a header comment explaining what pattern it demonstrates and what to look at.

\---





## The four decisions I'd defend at review

Full reasoning in [`DECISIONS.md`](./DECISIONS.md). Summary:

1. **Polling over WebSockets.** 1-second interval, no persistent connections. Serverless-friendly, adequate for the use case, easier to reason about.
2. **Server-side price snapshot on every order.** The client's `unitPrice` is ignored. The server looks up the item, checks it belongs to the right restaurant, checks it's available, applies the modifier deltas from the DB, and writes the resulting price into `OrderItem.unitPrice`. Menu price changes never rewrite history.
3. **`restaurantId` on every operational model.** Multi-tenancy is enforced at the query layer. Every staff API route pulls `restaurantId` from the JWT and filters on it — never from a query string.
4. **`sessionVersion` on the JWT for session revocation.** Deactivating a staff member, changing their role, or resetting their password increments the counter. Every authenticated request re-reads the DB to compare. Deactivated staff are locked out on their next request, not after the 30-day JWT expiry.

\---

## What's genuinely running in production

* 1-second polling across three staff surfaces
* 3-layer sliding-window rate limiter on the public menu endpoint (6000/min per IP coarse, 480/min per IP+token fine, 900/min per IP+slug fallback), backed by Upstash Redis
* Full end-to-end auth: portal-specific login screens (owner/waiter/kitchen), rejecting wrong-portal attempts with identical "Invalid credentials" (no role enumeration)
* Idempotency keys on order and alert submission, so a network retry from a customer's phone doesn't double-charge them
* Magic-byte verification on all uploaded images (extension and Content-Type are trivially spoofable)
* Five HTTP security headers (HSTS, X-Frame-Options, X-Content-Type-Options, Referrer-Policy, Permissions-Policy)
* `unstable\_cache` on the customer menu page (1-hour TTL, tag-invalidated on any owner mutation)

## What I'm still working on

* Content-Security-Policy (deliberately deferred — nonce injection for the theme system needs to land first)
* Stronger SVG sanitisation on logo uploads (current implementation is 3 string checks)
* CSV menu import for restaurants onboarding from an existing POS
* Session auto-close cron for tables left open overnight

Both categories are in [`DECISIONS.md`](./DECISIONS.md) with the reasoning.

\---

## About the code samples

These files were extracted from the production codebase and sanitised for public release. Naming, structure, and logic are unchanged. Import paths reference the samples as if they lived in a real Next.js repo. Real credentials, restaurant-specific data, and internal comments were removed.

If you want to see something not in this repo (a specific API route, the Prisma migrations, the Zod schemas, the kitchen display component), reach out — happy to walk through it.

\---

## Contact

Karthickraja — Durban, South Africa
Email: \[see CV]
GitHub: [KarthickrajaDh1](https://github.com/KarthickrajaDh1)


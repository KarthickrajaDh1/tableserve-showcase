-- =============================================================================
-- TableServe — Atomic Per-Restaurant Per-Day Order Numbering
-- =============================================================================
--
-- Every order shows a human-friendly "#001", "#002" number on the kitchen
-- ticket and the customer confirmation. Numbers restart at 1 each business
-- day (defined in SAST, UTC+2), independently per restaurant.
--
-- THE PROBLEM:
--
-- The naive implementation is:
--
--     const last = await prisma.order.findFirst({
--       where: { restaurantId, businessDate },
--       orderBy: { dailyNumber: 'desc' },
--     })
--     const next = (last?.dailyNumber ?? 0) + 1
--     await prisma.order.create({ data: { ..., dailyNumber: next } })
--
-- This has a race condition. Two orders placed within milliseconds of each
-- other both read `last = 5`, both compute `next = 6`, both write
-- `dailyNumber = 6`. Two tickets with the same number. Kitchen chaos.
--
-- Even wrapping this in `prisma.$transaction` doesn't help by default —
-- transactions in Postgres use READ COMMITTED isolation, which allows
-- this pattern. You'd need SERIALIZABLE isolation or explicit row locks.
-- Both work, both are more complex than needed.
--
-- THE SOLUTION:
--
-- A dedicated counter table with the restaurantId + businessDate as a
-- composite PK, updated via `INSERT ... ON CONFLICT DO UPDATE`.
--
-- This is a single atomic SQL statement. Postgres serialises the row
-- update at the storage layer using the row lock acquired by the INSERT
-- or the ON CONFLICT branch. Two concurrent writers can't both see
-- `lastNumber = 5` and both write `lastNumber = 6` — one blocks on the
-- other's row lock, then reads `lastNumber = 6` and writes `lastNumber = 7`.
--
-- RETURNING gives back the new value in the same round-trip.
--
-- WHY businessDate IS A STRING:
--
-- Business day cutover is 04:00 SAST (after last-orders close). A UTC
-- timestamp column would need timezone-aware queries everywhere and
-- would drift into the wrong day around midnight UTC. Using the
-- business-date string ("YYYY-MM-DD" computed in SAST at the app layer)
-- makes the counter's day boundary explicit and non-ambiguous.
--
-- =============================================================================

-- The counter table (managed by Prisma; shown here for context):
--
-- CREATE TABLE "RestaurantOrderCounter" (
--   "restaurantId" TEXT NOT NULL,
--   "businessDate" TEXT NOT NULL,  -- "YYYY-MM-DD" in SAST
--   "lastNumber"   INT NOT NULL DEFAULT 0,
--   PRIMARY KEY ("restaurantId", "businessDate"),
--   FOREIGN KEY ("restaurantId") REFERENCES "Restaurant"("id") ON DELETE CASCADE
-- );

-- The atomic increment. Called from inside the order-creation transaction
-- (see samples/02-order-route.ts, ~line 176). Single statement, one
-- round-trip, race-safe.

INSERT INTO "RestaurantOrderCounter" ("restaurantId", "businessDate", "lastNumber")
VALUES ($1, $2, 1)
ON CONFLICT ("restaurantId", "businessDate")
DO UPDATE SET "lastNumber" = "RestaurantOrderCounter"."lastNumber" + 1
RETURNING "lastNumber";

-- $1 = restaurantId (UUID)
-- $2 = businessDate (e.g. '2026-07-14')

-- Behaviour:
--
--   First order of the day for this restaurant:
--     INSERT succeeds with lastNumber = 1
--     RETURNING returns 1
--
--   Every subsequent order:
--     INSERT hits the PK conflict
--     ON CONFLICT branch runs: UPDATE lastNumber = lastNumber + 1
--     RETURNING returns the new (incremented) value
--
--   Two concurrent writers:
--     Writer A: begins the statement, acquires row lock on PK
--     Writer B: begins the statement, blocks waiting for A's row lock
--     Writer A: reads lastNumber = 5, writes 6, commits, releases lock
--     Writer B: acquires lock, reads lastNumber = 6, writes 7, commits
--     Both succeed. No duplicates. No serialisation errors. No retries.

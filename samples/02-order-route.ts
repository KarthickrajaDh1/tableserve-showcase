// =============================================================================
// TableServe — POST /api/orders
// =============================================================================
//
// The most security-critical route in the codebase. Called by the public
// customer menu (no auth) via a QR-scanned URL.
//
// PATTERNS TO LOOK FOR:
//
// 1. Idempotency-Key required (line ~30)
//    Client sends the same UUID on retry. Duplicate keys return the cached
//    response instead of creating duplicate orders. See withIdempotency helper.
//
// 2. Zod validation before any DB work (line ~44)
//    Wrong field types, missing fields, out-of-range values → 400.
//    The route handler never sees unparsed data.
//
// 3. Rate limiting per IP + tableToken (line ~54)
//    20 orders/minute per IP+table. Backed by Upstash Redis
//    (see samples/04-rate-limit.ts). Multi-instance safe.
//
// 4. Server-side ownership + availability + price lookup (line ~78)
//    The `where` clause `category: { restaurantId: table.restaurantId }`
//    is what prevents a customer at Restaurant A from ordering items
//    that belong to Restaurant B. Client-submitted unitPrice is IGNORED.
//
// 5. Modifier validation (line ~105)
//    - When modifiersEnabled === false at the restaurant level, all client
//      modifier selections are silently discarded.
//    - When enabled: each option must exist, be available, and belong to a
//      group on this menu item. Per-group required/min/max checks are
//      enforced server-side.
//
// 6. Atomic per-restaurant per-day order number (line ~176)
//    Raw SQL `INSERT ... ON CONFLICT DO UPDATE ... RETURNING`. Single
//    round-trip, race-safe under concurrent order placement.
//    See samples/07-daily-order-counter.sql.
//
// 7. Transaction wraps session + counter + order + items + modifiers (line ~168)
//    Everything atomic — either the whole order lands or nothing does.
//
// =============================================================================

import { prisma } from "@/lib/prisma"
import { NextRequest, NextResponse } from "next/server"
import { getClientIp, isRateLimited } from "@/lib/rateLimit"
import { OrderInputSchema } from "@/lib/schemas/order"
import { readIdempotencyKey, withIdempotency } from "@/lib/idempotency"
import { currentBusinessDate } from "@/lib/businessDate"

const ORDER_RATE_LIMIT = 20
const ORDER_RATE_WINDOW_MS = 60 * 1000

export async function POST(req: NextRequest) {
  try {
    // ----- Idempotency ----------------------------------------------------
    const idempotencyKey = readIdempotencyKey(req)
    if (!idempotencyKey) {
      return NextResponse.json(
        { error: "Missing or invalid Idempotency-Key header (UUID v4 required)" },
        { status: 400 }
      )
    }

    // ----- Body parsing ---------------------------------------------------
    let raw: unknown
    try {
      raw = await req.json()
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
    }

    // ----- Zod validation --------------------------------------------------
    const parsed = OrderInputSchema.safeParse(raw)
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid request", details: parsed.error.issues },
        { status: 400 }
      )
    }
    const { tableToken, items, customerNote } = parsed.data

    // ----- Rate limit ------------------------------------------------------
    const ip = getClientIp(req)
    if (
      await isRateLimited({
        key: `orders:${ip}:${tableToken}`,
        limit: ORDER_RATE_LIMIT,
        windowMs: ORDER_RATE_WINDOW_MS,
      })
    ) {
      return NextResponse.json(
        { error: "Too many orders. Please wait a moment." },
        { status: 429 }
      )
    }

    // ----- Idempotent order creation --------------------------------------
    return await withIdempotency(idempotencyKey, "order", async () => {
      // Verify the QR token belongs to an active table
      const table = await prisma.table.findUnique({
        where: { qrToken: tableToken },
        include: { restaurant: true },
      })
      if (!table || !table.active) {
        return { status: 404, body: { error: "Invalid table" } }
      }

      // *** SECURITY-CRITICAL: server-side ownership + availability + price ***
      //
      // Fetch every referenced menu item, gated on:
      //   - not deleted
      //   - currently available
      //   - belongs to this restaurant
      // If any of those fail, the item disappears from the result set and
      // the length check below rejects the order.
      const uniqueMenuItemIds = [...new Set(items.map((i) => i.menuItemId))]
      const menuItems = await prisma.menuItem.findMany({
        where: {
          id: { in: uniqueMenuItemIds },
          deleted: false,
          available: true,
          category: { restaurantId: table.restaurantId },  // <-- tenant boundary
        },
        include: {
          ModifierGroup: {
            where: { deleted: false },
            include: { ModifierOption: { where: { deleted: false } } },
          },
        },
      })

      if (menuItems.length !== uniqueMenuItemIds.length) {
        return {
          status: 400,
          body: {
            error: "One or more items are unavailable or do not belong to this restaurant.",
          },
        }
      }

      const menuItemById = new Map(menuItems.map((m) => [m.id, m]))

      // ----- Modifier validation + price calculation ---------------------
      type PreparedItem = {
        menuItemId: string
        quantity: number
        unitPrice: number
        selectedOptions: Array<{ modifierOptionId: string; name: string; priceDelta: number }>
      }
      const preparedItems: PreparedItem[] = []

      for (const item of items) {
        const menuItem = menuItemById.get(item.menuItemId)!

        // Restaurant-level feature flag. When false, ignore all selections.
        const modifiersEnabled = table.restaurant.modifiersEnabled
        const selectedModifiers = modifiersEnabled ? (item.modifiers ?? []) : []

        // Flat option lookup for this item
        const optionById = new Map(
          menuItem.ModifierGroup.flatMap((g) =>
            g.ModifierOption.map((o) => [o.id, { ...o, groupId: g.id }])
          )
        )

        if (modifiersEnabled) {
          // Every selected option must exist and be available
          for (const sel of selectedModifiers) {
            const opt = optionById.get(sel.modifierOptionId)
            if (!opt) {
              return { status: 400, body: { error: `Invalid modifier option for "${menuItem.name}"` } }
            }
            if (!opt.available) {
              return { status: 400, body: { error: `Modifier "${opt.name}" is no longer available` } }
            }
          }

          // Per-group constraints: required, minSelect, maxSelect
          for (const group of menuItem.ModifierGroup) {
            const selectedInGroup = selectedModifiers.filter((sel) =>
              group.ModifierOption.some((o) => o.id === sel.modifierOptionId)
            )
            if (group.required && selectedInGroup.length < group.minSelect) {
              return {
                status: 400,
                body: { error: `"${group.name}" requires at least ${group.minSelect} selection(s) for "${menuItem.name}"` },
              }
            }
            if (selectedInGroup.length > group.maxSelect) {
              return {
                status: 400,
                body: { error: `"${group.name}" allows at most ${group.maxSelect} selection(s)` },
              }
            }
          }
        }

        // Server-computed price. `menuItem.price` and `opt.priceDelta` are
        // both from the DB — never from the client.
        const modifierTotal = selectedModifiers.reduce((sum, sel) => {
          const opt = optionById.get(sel.modifierOptionId)!
          return sum + Number(opt.priceDelta)
        }, 0)

        preparedItems.push({
          menuItemId: item.menuItemId,
          quantity: item.quantity,
          unitPrice: Number(menuItem.price) + modifierTotal,
          selectedOptions: selectedModifiers.map((sel) => {
            const opt = optionById.get(sel.modifierOptionId)!
            return { modifierOptionId: sel.modifierOptionId, name: opt.name, priceDelta: Number(opt.priceDelta) }
          }),
        })
      }

      const businessDate = currentBusinessDate()

      // ----- Atomic write: session, counter, order, items, modifiers ------
      const result = await prisma.$transaction(async (tx) => {
        // Open a session for this table if none exists
        let session = await tx.tableSession.findFirst({
          where: { tableId: table.id, status: "open" },
        })
        if (!session) {
          session = await tx.tableSession.create({
            data: {
              restaurantId: table.restaurantId,
              tableId: table.id,
              status: "open",
              roundCount: 0,
            },
          })
        }
        // Increment round count — session may span multiple orders
        session = await tx.tableSession.update({
          where: { id: session.id },
          data: { roundCount: session.roundCount + 1 },
        })

        // Race-safe daily order number allocation. See sample 07.
        const counterRows = await tx.$queryRaw<{ lastNumber: number }[]>`
          INSERT INTO "RestaurantOrderCounter" ("restaurantId", "businessDate", "lastNumber")
          VALUES (${table.restaurantId}, ${businessDate}, 1)
          ON CONFLICT ("restaurantId", "businessDate")
          DO UPDATE SET "lastNumber" = "RestaurantOrderCounter"."lastNumber" + 1
          RETURNING "lastNumber"
        `
        const dailyNumber = counterRows[0].lastNumber

        // Queue depth ahead of this order (for wait-time estimate)
        const queueAhead = await tx.order.count({
          where: {
            restaurantId: table.restaurantId,
            status: { in: ["new", "preparing"] },
          },
        })

        const order = await tx.order.create({
          data: {
            restaurantId: table.restaurantId,
            tableId: table.id,
            sessionId: session.id,
            roundNumber: session.roundCount,
            dailyNumber,
            status: "new",
            customerNote: customerNote || null,
            syncedAt: new Date(),
            items: {
              create: preparedItems.map((item) => ({
                menuItemId: item.menuItemId,
                quantity: item.quantity,
                unitPrice: item.unitPrice,  // server-computed
                ...(item.selectedOptions.length > 0 && {
                  OrderItemModifier: {
                    create: item.selectedOptions.map((opt) => ({
                      modifierOptionId: opt.modifierOptionId,
                      name: opt.name,               // SNAPSHOT
                      priceDelta: opt.priceDelta,    // SNAPSHOT
                    })),
                  },
                }),
              })),
            },
          },
        })

        return { order, session, dailyNumber, queueAhead }
      })

      // Wait-time estimate: base prep time + queue-based penalty, capped
      const avgPrep = table.restaurant.avgPrepMinutes
      const estimateMinutes = avgPrep + Math.min(30, Math.floor(result.queueAhead / 2) * 5)

      return {
        status: 201,
        body: {
          orderId: result.order.id,
          sessionId: result.session.id,
          dailyNumber: result.dailyNumber,
          estimateMinutes,
        },
      }
    })
  } catch (error) {
    console.error("Order error:", error)
    return NextResponse.json({ error: "Failed to place order" }, { status: 500 })
  }
}

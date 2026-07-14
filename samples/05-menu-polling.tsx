// =============================================================================
// TableServe — Menu Polling + Idempotent Order Submission
// =============================================================================
//
// Extracted from the customer menu client component. This file focuses on
// the three interesting real-time / correctness patterns:
//
//   1. 1-second polling with Retry-After backoff and jitter
//   2. Diff-based state updates so React doesn't re-render on no-op polls
//   3. Idempotency-Key reuse across retries so failed submissions dedupe
//
// PATTERNS TO LOOK FOR:
//
// 1. `backoffUntilRef` gates every fetch (line ~55)
//    Without this, the 1-second interval would silently ignore 429
//    responses and hammer the rate limiter forever. Reading Retry-After
//    and setting a backoff timestamp gives the server room to breathe.
//
// 2. ±10s jitter on backoff (line ~63)
//    Prevents synchronized retry storms. If 200 customer devices all get
//    the same Retry-After: 60, they'd all retry at exactly t+60. Jitter
//    spreads them out across [t+60, t+70].
//
// 3. String-diff before setState (line ~72)
//    JSON.stringify + ref comparison. Cheap. Prevents re-renders when
//    the server returns identical data — which is most polls, most of
//    the time. Without this, every 1-second poll would remount the
//    entire menu tree.
//
// 4. Idempotency-Key reuse (line ~104)
//    The key is generated ONCE per order attempt and reused across retries.
//    If the first POST times out but landed server-side, the retry hits
//    the same key and returns the cached response — no duplicate order,
//    no duplicate charge.
//
// 5. `useRef` for interval handle, not `useState` (line ~44)
//    Storing the interval ID in state would cause re-renders every time
//    the interval was reset. Ref is the correct primitive for values
//    that need to persist but shouldn't trigger renders.
//
// =============================================================================

'use client'

import { useState, useEffect, useRef } from 'react'

interface MenuItem {
  id: string
  name: string
  available: boolean
  price: number
  // ... other fields elided for the sample
}

interface Category {
  id: string
  name: string
  items: MenuItem[]
}

interface Restaurant {
  slug: string
}

interface Table {
  qrToken: string
}

export function useMenuPoll(
  restaurant: Restaurant,
  table: Table,
  initialCategories: Category[]
) {
  const [liveCategories, setLiveCategories] = useState(initialCategories)
  const prevCategoriesRef = useRef<string>('')
  const backoffUntilRef = useRef<number>(0)

  useEffect(() => {
    const interval = setInterval(async () => {
      // If we're inside a backoff window from a previous 429, skip this tick.
      if (Date.now() < backoffUntilRef.current) return

      try {
        const res = await fetch(
          `/api/menu/poll?slug=${restaurant.slug}&token=${table.qrToken}`
        )

        // Server is asking us to back off. Honour Retry-After with jitter.
        if (res.status === 429) {
          const retryAfter = parseInt(res.headers.get("Retry-After") ?? "60", 10)
          const jitterSeconds = Math.random() * 10
          backoffUntilRef.current = Date.now() + (retryAfter + jitterSeconds) * 1000
          return
        }

        if (res.ok) {
          const data = await res.json()

          // Cheap diff. If the JSON is byte-identical to the last poll,
          // skip the setState entirely — no re-render, no reconciliation,
          // no flicker on any of the cards downstream.
          const newStr = JSON.stringify(data.categories)
          if (newStr !== prevCategoriesRef.current) {
            prevCategoriesRef.current = newStr
            setLiveCategories(data.categories)
          }
        }
      } catch {
        // Network errors are silently swallowed — the next tick will retry.
      }
    }, 1000)

    return () => clearInterval(interval)
  }, [restaurant.slug, table.qrToken])

  return liveCategories
}

// ---------------------------------------------------------------------------
// Idempotent order submission
// ---------------------------------------------------------------------------

interface OrderItem {
  menuItemId: string
  quantity: number
  modifiers: Array<{ modifierOptionId: string }>
}

interface UsePlaceOrderState {
  ordering: boolean
  error: string | null
}

/**
 * Submits an order with an Idempotency-Key that persists across retries.
 *
 * The key is generated ONCE on the first attempt and reused on retries. This
 * means: if the first POST times out client-side but actually landed on the
 * server, the retry hits the same key and returns the server's cached
 * response instead of creating a duplicate order.
 *
 * The key is cleared only on a confirmed success.
 */
export function usePlaceOrder(tableToken: string) {
  const [state, setState] = useState<UsePlaceOrderState>({ ordering: false, error: null })
  const [orderKey, setOrderKey] = useState<string | null>(null)

  async function placeOrder(items: OrderItem[], customerNote: string) {
    setState({ ordering: true, error: null })

    // Reuse existing key across retries; only mint a new one on first attempt
    const key = orderKey ?? crypto.randomUUID()
    if (!orderKey) setOrderKey(key)

    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Idempotency-Key': key,
        },
        body: JSON.stringify({ tableToken, items, customerNote }),
      })

      if (res.ok) {
        const data = await res.json()
        setOrderKey(null)  // Success — release the key
        setState({ ordering: false, error: null })
        return data
      } else {
        // Failed — but keep the key so the user can tap "Retry" and dedupe
        setState({ ordering: false, error: "Couldn't reach the kitchen. Tap to retry." })
        return null
      }
    } catch {
      setState({ ordering: false, error: "Couldn't reach the kitchen. Tap to retry." })
      return null
    }
  }

  return { placeOrder, ...state }
}

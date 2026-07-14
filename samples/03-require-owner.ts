// =============================================================================
// TableServe — Owner Auth Gate
// =============================================================================
//
// Called at the top of every owner API route. Enforces four things in order:
//
//   1. There is an authenticated session.
//   2. The acting user has role "owner".
//   3. The acting user has a restaurantId (multi-tenant boundary).
//   4. The user's session is still valid — active flag AND sessionVersion
//      match the current DB state.
//
// The last one is the JWT revocation mechanism. Without it, a deactivated
// staff member could keep calling authenticated endpoints for up to 30 days
// (the JWT expiry). With it, the next authenticated request after
// deactivation returns 401.
//
// PATTERNS TO LOOK FOR:
//
// 1. Single-purpose helper returning { data | error } tuple
//    Callers destructure and short-circuit on error:
//      const auth = await requireOwner()
//      if ("error" in auth) return auth.error
//      const { restaurantId, userId } = auth
//
// 2. `userId` returned so caller doesn't have to call auth() again
//    Routes that need self-protection (e.g. "can't demote your own account")
//    read `userId` directly from the return value. This was a design fix —
//    an earlier version had callers calling `auth()` a second time, which
//    was both wasteful and easy to forget.
//
// 3. One DB read closes two security gaps at once
//    - Old gap #1: `active` was only checked at sign-in. A user deactivated
//      after sign-in could keep making authenticated calls until the JWT
//      expired.
//    - Old gap #2: password reset didn't invalidate old JWTs.
//    Both fixed by the same `sessionVersion` mismatch check.
//
// 4. `select` narrowed to only the fields needed
//    Never SELECT * on a security check. Minimises data pulled per request
//    and avoids accidentally trusting stale fields.
//
// =============================================================================

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import { NextResponse } from "next/server"

/**
 * Guards owner-only routes.
 *
 * Returns:
 *   - { restaurantId, userId } on success
 *   - { error: NextResponse } on any failure
 *
 * Callers that need self-protection checks (e.g. "can't demote your own
 * account") should compare against the returned `userId` directly, rather
 * than calling auth() a second time.
 */
export async function requireOwner() {
  const session = await auth()
  if (!session?.user) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  }
  const { id, role, restaurantId, sessionVersion } = session.user

  if (role !== "owner") {
    return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) }
  }
  if (!restaurantId) {
    return { error: NextResponse.json({ error: "No restaurant on session" }, { status: 400 }) }
  }

  // Re-verify the DB state on every request. This is what makes JWT
  // revocation work.
  //
  //   - If the user was deactivated after sign-in → `staff.active === false` → 401
  //   - If their password was reset → `sessionVersion` mismatch → 401
  //   - If their role was changed away from owner → `sessionVersion` mismatch → 401
  //
  // Pre-existing JWTs from before the sessionVersion field was added carry
  // `undefined`, which is unequal to the DB default `0`, so all pre-existing
  // sessions get one forced re-login on rollout. Correct behaviour.
  const staff = await prisma.staff.findUnique({
    where: { id },
    select: { active: true, sessionVersion: true },
  })
  if (!staff || !staff.active || staff.sessionVersion !== sessionVersion) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }
  }

  return { restaurantId, userId: id }
}

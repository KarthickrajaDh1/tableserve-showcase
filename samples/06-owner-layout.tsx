// =============================================================================
// TableServe — Owner Portal Layout (Zero-Flash Server-Rendered Theme)
// =============================================================================
//
// The owner portal supports dark/light theme via a `data-owner-theme`
// attribute on a wrapper <div>. All theme-aware CSS uses custom properties
// (var(--o-bg), var(--o-surface), etc.) that resolve differently based on
// this attribute.
//
// THE PROBLEM:
//
// A naive implementation reads the user's theme preference from
// localStorage on the client and applies it after hydration. This causes
// a "flash of unstyled content" (FOUC): the page renders with the default
// theme first, then flips to the user's preferred theme once the client
// script runs. Visually jarring, especially on light-theme users loading
// a dark-default page.
//
// TWO SOLUTIONS EXPLORED:
//
// 1. Blocking inline script (previous approach)
//    A synchronous <script> tag placed immediately after the wrapper div,
//    reading localStorage and setting data-owner-theme before React
//    hydration. Works, but:
//      - Requires document.currentScript.parentElement to reliably resolve
//      - Fragile to layout refactors
//      - Blocks Content-Security-Policy (needs nonce injection)
//
// 2. Server-rendered from cookie (current approach — this file)
//    A server component reads the theme cookie on every request and
//    renders the data-owner-theme attribute directly in the initial HTML.
//    No client script, no FOUC, no CSP conflict.
//
// PATTERNS TO LOOK FOR:
//
// 1. Server component reads the cookie synchronously in the layout
//    The wrapper <div> is rendered with the correct theme attribute from
//    the very first byte of HTML sent to the browser. No client script
//    runs before this attribute is in place.
//
// 2. ThemeProvider still exists (for the client toggle button)
//    Server-side rendering handles the *initial* theme. When the user
//    clicks the toggle, the client updates the DOM attribute + writes
//    the cookie. Next request will render with the new value.
//
// 3. CSS custom properties for all theming, not Tailwind dark: variants
//    ~40 var(--o-*) tokens defined in globals.css. Tailwind classes read
//    them via `style={{ backgroundColor: 'var(--o-bg)' }}` or via arbitrary
//    values. Trade-off: less "Tailwind-idiomatic", but gives full runtime
//    control and works with the server-rendered attribute.
//
// =============================================================================

import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"
import OwnerNav from "./OwnerNav"
import OwnerHeaderActions from "./OwnerHeaderActions"
import ThemeProvider from "./ThemeProvider"
import ThemeToggle from "./ThemeToggle"
import { getOwnerThemeFromCookie } from "./theme-actions"

export default async function OwnerLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const session = await auth()
  const user = session?.user
  const isOwner = user?.role === "owner" && !!user?.restaurantId

  // Fetch the restaurant name for the header. Only if the user is authed
  // as an owner — public visitors to /owner (the login page) skip this.
  let restaurantName: string | null = null
  if (isOwner && user?.restaurantId) {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: user.restaurantId },
      select: { name: true },
    })
    restaurantName = restaurant?.name ?? null
  }

  // Server-side theme resolution. Cookie is read on every owner-route
  // request, so the wrapper below is rendered with the correct
  // data-owner-theme attribute from the very first byte of HTML.
  // No client JS runs before this attribute is in place — no flicker.
  const initialTheme = await getOwnerThemeFromCookie()

  return (
    <ThemeProvider initialTheme={initialTheme}>
      <div
        data-owner-theme={initialTheme}
        className="relative min-h-screen"
        style={{ backgroundColor: 'var(--o-bg)', color: 'var(--o-text)' }}
      >
        {/* Ambient gradient blobs — decorative background */}
        <div className="pointer-events-none fixed inset-0 z-0 overflow-hidden" aria-hidden="true">
          <div
            className="absolute top-[10%] left-[15%] w-[500px] h-[500px] rounded-full blur-[100px]"
            style={{ backgroundColor: 'var(--o-blob-1)' }}
          />
          <div
            className="absolute top-[30%] right-[10%] w-[450px] h-[450px] rounded-full blur-[100px]"
            style={{ backgroundColor: 'var(--o-blob-2)' }}
          />
          <div
            className="absolute bottom-[5%] left-[40%] w-[400px] h-[400px] rounded-full blur-[100px]"
            style={{ backgroundColor: 'var(--o-blob-3)' }}
          />
        </div>

        <div className="relative z-10">
          {isOwner && (
            <header
              className="sticky top-0 z-30 flex items-center justify-between px-4 md:px-6 py-3 backdrop-blur-md border-b"
              style={{
                backgroundColor: 'var(--o-header)',
                borderColor: 'var(--o-border-subtle)',
              }}
            >
              <OwnerNav />
              <div className="flex items-center gap-2">
                <ThemeToggle />
                <OwnerHeaderActions restaurantName={restaurantName} />
              </div>
            </header>
          )}
          {children}
        </div>
      </div>
    </ThemeProvider>
  )
}

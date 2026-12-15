import { NextRequest, NextResponse } from "next/server";
import { verifySessionValue } from "@/lib/session-cookie";

const PUBLIC = [
  "/login", "/invite/",
  "/vet/", "/owner/", "/landowner/",
  // The invite link and first run. Both are shells: every byte of data they
  // show comes from /api/portal/*, which is gated on the portal cookie, so
  // reaching the page without one shows nothing.
  "/welcome/", "/onboarding",
  // Asking for a fresh link. Whoever needs this page has, by definition, no
  // way to prove who they are yet.
  "/portal/signin",
  // Spending an operator sign-in link. The token in the path is the whole
  // credential, so this cannot require the cookie it is about to set.
  "/signin/",
  "/offline", "/_next/", "/favicon",
  "/icon", "/manifest", "/apple",
];

// API endpoints that MUST stay reachable without a session:
// login/logout, invite acceptance, portal magic-link bootstrap,
// and external Square webhooks.
const PUBLIC_API = [
  "/api/auth/session",
  "/api/auth/logout",
  "/api/invite",
  "/api/portal/verify",
  // Redeeming a magic link — the token in the body IS the credential, so this
  // one cannot require the cookie it is about to set.
  "/api/portal/accept",
  // "Send me my link again" — the person asking is by definition not signed
  // in, and the route answers identically whether or not the address exists.
  "/api/portal/request-link",
  // Operator recovery: asking for a link, and spending it.
  "/api/auth/request-link",
  "/api/auth/redeem-link",
  "/api/portals/owner/verify",
  "/api/portals/owner/session",
  "/api/vet/verify",
  "/api/vet/setup",
  "/api/vet/session",
  "/api/webhooks/",
  // ICS calendar feed: Google fetches it with no cookies, so the secret token
  // in the path is the credential rather than a session.
  "/api/calendar/",
  // Vercel cron and Resend's inbound webhook both arrive without a session.
  // Neither is actually unauthenticated: cron routes check CRON_SECRET on the
  // Authorization header, and the inbound webhook verifies its Svix signature
  // before reading a byte of the payload. Both refuse outright when their
  // secret is unset rather than falling open.
  "/api/cron/",
  // Vapi reaches in mid-call to run a tool, and its servers carry no cookie of
  // ours. The route checks a shared secret on every request and returns 503
  // when that secret is unset, so an unconfigured deploy answers nobody.
  "/api/rancher-ai/voice-webhook",
  // The MCP connector. An assistant on a phone has no cookie of ours and never
  // will, so this one route authenticates on a bearer token instead -- see
  // lib/mcp-auth, which refuses before the protocol runs and returns 503 rather
  // than falling open when RANCH_MCP_TOKEN is unset or too short. Listing it
  // here removes the cookie gate; that file is then the only thing standing in
  // front of the herd, the money and the calendar, so the two belong together.
  "/api/mcp",
  // Thumbnails for the pictures in an owner's emailed statement. A mail client
  // -- and Gmail's image proxy on its behalf -- fetches these with no cookie,
  // so a gate here would show every owner a row of broken boxes. It is not an
  // open proxy: it takes a key within our own bucket and builds the URL
  // itself, and the originals it reads are already on a public bucket.
  "/api/img",
];

// Which cookie gates which API prefix, and whether that cookie carries an
// HMAC we can verify here. First match wins, so the owner/vet prefixes must
// be tested before the admin fallback.
//
// The vet cookie is checked for presence only: it holds a random token that
// is validated against vet_invites inside the route, so it is already
// unguessable and does not need signing.
// Each prefix lists every cookie that may open it. More than one because the
// portal session replaced two older ones: an owner signed in before the change
// still holds brandbook_owner_session, and expiring everybody to ship a
// refactor is a poor trade. The old cookies age out on their own 90 days.
const API_GATES: Array<[prefix: string, cookies: Array<[name: string, signed: boolean]>]> = [
  // The unified portal session holds a membership id — person, ranch and role
  // in one — so a vet who works with several outfits is a different session
  // per outfit rather than a different account.
  ["/api/portal/",        [["brandbook_portal_session", true]]],
  ["/api/portals/owner/", [["brandbook_portal_session", true], ["brandbook_owner_session", true]]],
  ["/api/vet/",           [["brandbook_portal_session", true], ["brandbook_vet_session", false]]],
];

/**
 * Does this path sit behind no gate?
 *
 * A prefix ending in "/" also matches the bare path, and that detail is the
 * whole point of this function existing. `"/owner/"` with a plain startsWith
 * covered `/owner/<token>` and missed `/owner` — which is precisely where the
 * welcome page sends an owner who has finished onboarding. So every owner who
 * completed setup signed in successfully, was redirected to their portal, and
 * got bounced to the OPERATOR login screen by the fallback gate below. It read
 * as "the magic link doesn't work", and the link was fine.
 *
 * Making the bare paths public costs nothing: /owner, /vet and /landowner are
 * shells whose every byte comes from /api/portal* and /api/portals/*, which
 * are gated on the portal cookie. Reaching the page without one shows nothing.
 */
function isPublicPath(pathname: string): boolean {
  return PUBLIC.some(p =>
    p.endsWith('/')
      ? pathname === p.slice(0, -1) || pathname.startsWith(p)
      : pathname.startsWith(p),
  );
}

async function cookieValid(req: NextRequest, name: string, signed: boolean) {
  const raw = req.cookies.get(name)?.value;
  if (!signed) return Boolean(raw);
  return (await verifySessionValue(raw)) !== null;
}

async function hasValidSession(req: NextRequest, accepted: Array<[string, boolean]>) {
  for (const [name, signed] of accepted) {
    if (await cookieValid(req, name, signed)) return true;
  }
  return false;
}

export async function proxy(req: NextRequest) {
  const { pathname } = req.nextUrl;

  if (pathname.startsWith("/api/")) {
    if (PUBLIC_API.some(p => pathname.startsWith(p))) {
      return NextResponse.next();
    }
    const gate = API_GATES.find(([prefix]) => pathname.startsWith(prefix));
    const accepted: Array<[string, boolean]> = gate
      ? gate[1]
      : [["brandbook_session", true]];
    if (!(await hasValidSession(req, accepted))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    return NextResponse.next();
  }

  const isPublic = isPublicPath(pathname);
  if (isPublic) return NextResponse.next();
  if (!(await hasValidSession(req, [["brandbook_session", true]]))) {
    return NextResponse.redirect(new URL("/login", req.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};

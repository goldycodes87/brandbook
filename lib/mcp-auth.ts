import { timingSafeEqual } from 'crypto'

/**
 * Who may reach the MCP endpoint.
 *
 * Every other API route in this app is gated on the brandbook_session cookie,
 * which is right for a browser and useless for a connector: an assistant
 * calling from a phone has no cookie and never will. So this one route
 * authenticates with a bearer token instead, and because of that it has to be
 * listed in proxy.ts as public — the cookie gate would otherwise refuse it
 * before this code ever runs.
 *
 * That makes this file the whole door. It is deliberately small, and it fails
 * closed in every direction: no token configured, no header, wrong length and
 * wrong value all return the same refusal.
 */

/** Long enough that guessing is not a strategy. Generated once, stored in Vercel. */
const MIN_TOKEN_LENGTH = 32

export type AuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 503; reason: string }

/**
 * Compare without leaking how much of the token was right.
 *
 * A plain === returns as soon as two bytes differ, and the time that takes is
 * a measurement of how many leading characters the guess got correct. Over
 * enough attempts that is a way to discover the token one character at a
 * time. timingSafeEqual takes the same time whatever the input — but it
 * throws on a length mismatch, which would reintroduce the leak through the
 * error path, so the lengths are checked first and a mismatch is simply a
 * refusal.
 */
function sameToken(given: string, expected: string): boolean {
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function checkMcpAuth(req: Request): AuthResult {
  const expected = process.env.RANCH_MCP_TOKEN ?? ''

  // An unset token must never mean "let everybody in". It means the endpoint
  // is not configured, and it says so with 503 rather than 401 so a genuine
  // misconfiguration is not mistaken for a bad credential.
  if (!expected) {
    return { ok: false, status: 503, reason: 'RANCH_MCP_TOKEN is not set; the connector is switched off.' }
  }
  if (expected.length < MIN_TOKEN_LENGTH) {
    return { ok: false, status: 503, reason: `RANCH_MCP_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters; refusing to use it.` }
  }

  const header = req.headers.get('authorization') ?? ''
  const match = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!match) return { ok: false, status: 401, reason: 'Authorization: Bearer <token> required.' }

  return sameToken(match[1].trim(), expected)
    ? { ok: true }
    : { ok: false, status: 401, reason: 'That token is not valid.' }
}

/**
 * The refusal, shaped so a connector shows something useful.
 *
 * WWW-Authenticate is what tells a well-behaved client this was an
 * authentication problem rather than the server being broken.
 */
export function mcpAuthFailure(result: Extract<AuthResult, { ok: false }>): Response {
  return new Response(
    JSON.stringify({ error: result.reason }),
    {
      status: result.status,
      headers: {
        'Content-Type': 'application/json',
        ...(result.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="brandbook"' } : {}),
      },
    },
  )
}

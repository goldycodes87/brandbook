export const dynamic = 'force-dynamic'

/**
 * BrandBook as a connector.
 *
 * RancherAI already knows how to read this ranch — twelve tools over the herd,
 * the money and the calendar, each one written once and used by the assistant
 * inside the app. This route is a second door onto exactly those tools, so an
 * assistant on a phone can ask the same questions and get the same answers.
 *
 * It wraps lib/rancher-ai rather than reimplementing it, and that is the whole
 * design. Two implementations of "which cows are open" would drift, and the
 * day they disagree is the day neither can be trusted.
 *
 * WRITING, AND HOW IT IS FENCED
 *
 * Reads are registered as themselves. Writes keep the propose-then-confirm
 * split the app uses, with one change that the split depends on here: the
 * prepared payload is stored server-side and confirming names its id.
 *
 * In the app a proposal round-trips through the browser — the tool returns a
 * payload, a card shows it, the tap sends it back — so the thing confirmed is
 * visibly the thing that was shown. Over a connector there is no card. If the
 * model carried the payload between the two calls, it would be the one
 * deciding what finally gets written, and nothing could compare that against
 * what it read out loud. So propose_* writes the payload to ai_proposals and
 * hands back an id; confirm_proposal(id) executes what is stored. The model
 * chooses WHICH proposal to confirm and cannot edit one on the way through.
 *
 * Two things that are not changed by any of this: each action still
 * re-validates its own payload at write time, and the proposals expire, so a
 * confirmation that arrives an hour later is refused rather than applied to a
 * herd that has moved on.
 *
 * Deletions and billing are deliberately not exposed — see NO_CONNECTOR below.
 *
 * AUTHENTICATION
 *
 * A bearer token, not the session cookie — see lib/mcp-auth. Because of that
 * this path is listed in proxy.ts as public; the cookie gate would otherwise
 * refuse the request before any of this ran. The token IS the credential, so
 * treat that listing and lib/mcp-auth as one thing.
 */

import { createMcpHandler } from 'mcp-handler'
import { fromJsonSchema } from '@modelcontextprotocol/server'
import { RANCHER_TOOLS } from '@/lib/rancher-ai/tools'
import { createAdminClient } from '@/lib/supabase/admin'
import { checkMcpAuth, mcpAuthFailure } from '@/lib/mcp-auth'
import { executeProposal } from '@/lib/rancher-ai/execute'
import {
  SHARED_DOMAIN_RULES,
  EPD_RULES,
  DATES_WORKED_OUT,
  NOTHING_IS_DONE_UNTIL_CONFIRMED,
  NOT_YOURS_TO_ADVISE,
} from '@/lib/rancher-ai/domain-rules'

export const maxDuration = 60

/** Named in the change log, so a connector write is attributable afterwards. */
const ACTOR = 'Ranch Assistant (connector)'

/**
 * Write actions this door does NOT open.
 *
 * Not a judgement about the actions — they are all reachable in the app. It is
 * a judgement about the door. Deleting an animal cascades into thirteen
 * tables, and voiding or deleting an invoice moves money that somebody has
 * already been told about; neither belongs behind a token on a phone, where
 * the confirmation is a sentence rather than a screen.
 *
 * draft_quarterly_invoice is left out for a duller reason: it is the start of
 * a billing run that Grant reviews on a page built for it, and proposing one
 * from a truck would make that review the second place it was looked at.
 */
const NO_CONNECTOR = new Set([
  'propose_delete_animal',
  'propose_delete_invoice',
  'propose_void_invoice',
  'propose_draft_quarterly_invoice',
])

const READ_TOOLS = RANCHER_TOOLS.filter(t => !t.spec.name.startsWith('propose_'))

/**
 * Write tools, by the same prefix rule the reads use in reverse — so a write
 * action added later is exposed here by default and has to be named in
 * NO_CONNECTOR to be held back. The alternative, an allowlist, fails quietly:
 * a new action simply never appears and nobody finds out for a season.
 */
const WRITE_TOOLS = RANCHER_TOOLS.filter(
  t => t.spec.name.startsWith('propose_') && !NO_CONNECTOR.has(t.spec.name),
)

/** Today where the cattle are. The tools take it rather than read a clock. */
async function ranchToday(): Promise<string> {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from('ranch_settings').select('timezone').limit(1).maybeSingle()
  const timezone = (data as { timezone?: string } | null)?.timezone || 'America/Denver'
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(new Date())
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

const mcp = createMcpHandler(server => {
  for (const tool of READ_TOOLS) {
    const spec = tool.spec as { name: string; description?: string; input_schema?: unknown }

    server.registerTool(
      spec.name,
      {
        description: spec.description ?? spec.name,
        // The schema the tools already carry, handed over as-is. Rewriting
        // twelve schemas by hand would be twelve chances for the connector to
        // describe a tool differently from the assistant that shares it.
        inputSchema: fromJsonSchema(
          (spec.input_schema ?? { type: 'object', properties: {} }) as never,
        ),
        // Declared, not merely true today. A client that respects the hint can
        // tell its user these calls change nothing, and the day a write tool
        // is added here it will be the tool that carries a different hint
        // rather than this whole endpoint quietly meaning something else.
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async (input: unknown) => {
        const result = await tool.run((input ?? {}) as Record<string, unknown>, {
          ranchId: null,          // unused by every read tool
          authUserId: '',         // nothing here writes, so nothing is attributed
          today: await ranchToday(),
          actorName: ACTOR,
        })
        // MCP wants content blocks. The tools answer in JSON, and JSON is what
        // the model reads best — pretty-printed so a long herd list stays
        // legible in a transcript.
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 1) }] }
      },
    )
  }

  // ── Writes: propose ─────────────────────────────────────────────────────
  for (const tool of WRITE_TOOLS) {
    const spec = tool.spec as { name: string; description?: string; input_schema?: unknown }

    server.registerTool(
      spec.name,
      {
        description:
          `${spec.description ?? spec.name} ` +
          'Prepares the change and returns a proposal_id — it does not save anything. ' +
          'Read the summary back to the rancher and call confirm_proposal only after a clear yes.',
        inputSchema: fromJsonSchema(
          (spec.input_schema ?? { type: 'object', properties: {} }) as never,
        ),
        // Not read-only: it writes a proposal row. But it changes no record of
        // the ranch, and that is the distinction a client should show its user.
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      },
      async (input: unknown) => {
        const today = await ranchToday()
        const result = await tool.run((input ?? {}) as Record<string, unknown>, {
          ranchId: null,
          authUserId: '',
          today,
          actorName: ACTOR,
        })

        // prepare() refused — a bad tag, an impossible date, an animal that
        // cannot be deleted. Hand back its own words; they were written to be
        // read out.
        if (result && typeof result === 'object' && 'error' in result) {
          return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 1) }] }
        }

        const proposal = (result as { proposal?: { action: string; summary: string; payload: Record<string, unknown> } }).proposal
        if (!proposal) {
          return {
            content: [{ type: 'text' as const, text: JSON.stringify({ error: 'That did not produce anything to confirm.' }, null, 1) }],
          }
        }

        const { data, error } = await createAdminClient(ACTOR)
          .from('ai_proposals')
          .insert({
            action: proposal.action,
            summary: proposal.summary,
            payload: proposal.payload as never,
            source: 'mcp',
            actor: ACTOR,
          })
          .select('id, expires_at')
          .single()

        if (error) {
          return { content: [{ type: 'text' as const, text: JSON.stringify({ error: error.message }, null, 1) }] }
        }

        const row = data as { id: string; expires_at: string }
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({
            proposal_id: row.id,
            summary: proposal.summary,
            expires_at: row.expires_at,
            needs_confirmation: true,
            next: 'Read the summary back. On a clear yes, call confirm_proposal with this proposal_id. Anything short of yes: call cancel_proposal and say you left it alone.',
          }, null, 1) }],
        }
      },
    )
  }

  // ── Writes: confirm ─────────────────────────────────────────────────────
  server.registerTool(
    'confirm_proposal',
    {
      description:
        'Save a proposal that was prepared earlier, after the rancher has said yes. ' +
        'Takes only the proposal_id: what gets written is what was prepared, not anything passed here. ' +
        'Only call this once you have read the summary back and heard a clear yes.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: {
          proposal_id: { type: 'string', description: 'The proposal_id from the propose_ call.' },
          heard: { type: 'string', description: "What the rancher actually said, word for word." },
        },
        required: ['proposal_id'],
      } as never),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input: unknown) => {
      const args = (input ?? {}) as { proposal_id?: unknown; heard?: unknown }
      const id = typeof args.proposal_id === 'string' ? args.proposal_id.trim() : ''
      const say = (o: unknown) =>
        ({ content: [{ type: 'text' as const, text: JSON.stringify(o, null, 1) }] })

      if (!/^[0-9a-f-]{36}$/i.test(id)) return say({ error: 'That is not a proposal id I can use.' })

      const supabase = createAdminClient(ACTOR)
      const { data } = await supabase
        .from('ai_proposals')
        .select('id, action, summary, payload, expires_at, confirmed_at, cancelled_at')
        .eq('id', id)
        .maybeSingle()

      const p = data as {
        id: string; action: string; summary: string; payload: Record<string, unknown>
        expires_at: string; confirmed_at: string | null; cancelled_at: string | null
      } | null

      if (!p) return say({ error: 'I cannot find that proposal.' })

      // Already dealt with. Said plainly rather than refused blankly: a model
      // that retries a confirm needs to know the record exists, not try again.
      if (p.confirmed_at) {
        return say({ already_saved: true, summary: p.summary, saved_at: p.confirmed_at,
          note: 'This was already saved. Nothing was written twice.' })
      }
      if (p.cancelled_at) return say({ error: 'That proposal was cancelled.' })
      if (Date.parse(p.expires_at) < Date.now()) {
        return say({ error: 'That proposal has expired — it was prepared against the herd as it stood then. Propose it again.' })
      }

      const result = await executeProposal({
        action: p.action,
        payload: p.payload,
        channel: 'connector',
        conversationId: null,
        authUserId: '',
        actorName: ACTOR,
        today: await ranchToday(),
      })

      // Marked only on success. A refused write leaves the proposal open so it
      // can be fixed and confirmed again, rather than stranding the rancher
      // with a dead id and a change that never happened.
      if (result.ok) {
        await supabase.from('ai_proposals').update({
          confirmed_at: new Date().toISOString(),
          result_table: result.table,
          result_row: result.rowId,
        }).eq('id', p.id)
        return say({ saved: true, confirmation: result.confirmation })
      }
      return say({ error: result.error, proposal_id: p.id,
        note: 'Nothing was saved. The proposal is still open if the problem can be fixed.' })
    },
  )

  server.registerTool(
    'cancel_proposal',
    {
      description:
        'Throw away a proposal the rancher did not agree to. ' +
        'Call this on anything short of a clear yes, then say you have left it alone.',
      inputSchema: fromJsonSchema({
        type: 'object',
        properties: { proposal_id: { type: 'string', description: 'The proposal_id to discard.' } },
        required: ['proposal_id'],
      } as never),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async (input: unknown) => {
      const args = (input ?? {}) as { proposal_id?: unknown }
      const id = typeof args.proposal_id === 'string' ? args.proposal_id.trim() : ''
      const say = (o: unknown) =>
        ({ content: [{ type: 'text' as const, text: JSON.stringify(o, null, 1) }] })
      if (!/^[0-9a-f-]{36}$/i.test(id)) return say({ error: 'That is not a proposal id I can use.' })

      const { data } = await createAdminClient(ACTOR)
        .from('ai_proposals')
        .update({ cancelled_at: new Date().toISOString() })
        .eq('id', id).is('confirmed_at', null).is('cancelled_at', null)
        .select('id').maybeSingle()

      return data
        ? say({ cancelled: true, note: 'Nothing was written.' })
        : say({ note: 'Nothing to cancel — that proposal was already saved, already cancelled, or does not exist.' })
    },
  )
}, {
  // What the connector calls itself. Without this it announces itself as
  // "mcp-typescript server on vercel", which is the library's default and
  // tells nobody which ranch they are looking at.
  serverInfo: { name: 'BrandBook', version: '1.0.0' },
  // Read by the assistant before it calls anything, so the boundaries are
  // stated once here rather than repeated in every skill that uses this.
  // The rules about the DATA come from lib/rancher-ai/domain-rules.ts, shared
  // word for word with the assistant inside the app. They were duplicated here
  // and had already started to read differently; a tag-colour rule fixed in one
  // copy and not the other is how an assistant ends up insisting a cow cannot
  // be written to. Only the rules about THIS DOOR are written here.
  instructions: [
    'BrandBook is the record system for this cattle ranch. Tools without a propose_ prefix read it and change nothing.',
    ...SHARED_DOMAIN_RULES,
    DATES_WORKED_OUT,
    // Included because this connector exposes compare_across_breed. Without
    // them an assistant reads a Hereford +72 against a Red Angus +20 and calls
    // the Hereford the heavier-growing bull; adjusted they are 3.8 and 16.2.
    ...EPD_RULES,
    NOTHING_IS_DONE_UNTIL_CONFIRMED,
    'Here that confirmation is a stored proposal, and both steps are required. A propose_ tool prepares the change and returns a proposal_id; nothing is saved yet. Read the summary back in full, and only on a clear yes call confirm_proposal with that id. Anything short of a yes is a no: call cancel_proposal and say you have left it alone. Proposals expire after half an hour.',
    'Deleting animals and anything touching invoices are not available here on purpose. Say they have to be done in BrandBook itself.',
    NOT_YOURS_TO_ADVISE,
  ].join('\n'),
})

/**
 * Auth runs before the protocol does.
 *
 * An unauthenticated caller should never reach the MCP machinery at all —
 * not even to be told which tools exist, which is itself a description of
 * this ranch's operation.
 */
async function guarded(req: Request): Promise<Response> {
  const auth = checkMcpAuth(req)
  if (!auth.ok) return mcpAuthFailure(auth)
  return mcp(req)
}

export { guarded as GET, guarded as POST, guarded as DELETE }

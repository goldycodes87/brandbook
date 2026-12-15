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
 * READ ONLY, FOR NOW
 *
 * The propose_* tools are filtered out below. Everything here answers
 * questions and changes nothing, which means there is no wrong answer this
 * endpoint can write into the records while we find out how it behaves.
 * Writing comes later, and keeps the propose-then-confirm split when it does.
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

export const maxDuration = 60

/** Named in the change log if a write path is ever added here. */
const ACTOR = 'Ranch Assistant (connector)'

/**
 * The tools this door opens.
 *
 * Read tools only. The propose_* set is generated from WRITE_ACTIONS, so
 * matching on the prefix catches every one of them including any added later
 * — a new write action cannot appear here by being forgotten about.
 */
const READ_TOOLS = RANCHER_TOOLS.filter(t => !t.spec.name.startsWith('propose_'))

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
}, {
  // What the connector calls itself. Without this it announces itself as
  // "mcp-typescript server on vercel", which is the library's default and
  // tells nobody which ranch they are looking at.
  serverInfo: { name: 'BrandBook', version: '1.0.0' },
  // Read by the assistant before it calls anything, so the boundaries are
  // stated once here rather than repeated in every skill that uses this.
  instructions: [
    'BrandBook is the record system for this cattle ranch. These tools read it; none of them change anything.',
    'Figures come from the tools. Never estimate a head count, a dollar amount, a due date or a calving date — call the tool and read what it says.',
    'A tag number is not unique on its own: two animals can share one in different tag colours, so say the colour back when a number is shared.',
    'For anything about several animals use herd_status once, not animal_detail over and over.',
    'To record something — a preg check, a sale, an expense — say so plainly: it has to be done in BrandBook itself or by the assistant inside it. This connector cannot write.',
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

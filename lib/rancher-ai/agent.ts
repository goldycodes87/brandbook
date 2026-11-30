import Anthropic from '@anthropic-ai/sdk'
import { RANCHER_TOOLS, TOOLS_BY_NAME, type ToolContext } from './tools'

/**
 * The loop. Ask Claude, run whatever tools it asks for, ask again, until it
 * stops asking — then hand back the answer and a record of everything it did.
 *
 * Written by hand rather than with the SDK's tool runner for one reason: every
 * tool call and result has to come back to the caller so it can be stored
 * beside the reply. An answer about what somebody owes has to be auditable a
 * year later, and "the model said so" is not an audit trail.
 */

const MODEL = 'claude-opus-5-5'

/** A hard stop. Ten rounds is far more than any real question needs; a loop that
 *  reaches it is malfunctioning, not working hard. */
const MAX_ROUNDS = 10

export interface TurnRecord {
  name: string
  input: unknown
  result: unknown
}

export interface AgentTurn {
  reply: string
  toolCalls: TurnRecord[]
  /** Set when a write tool produced something for the rancher to confirm. */
  proposals: Array<{ action: string; summary: string; payload: Record<string, unknown> }>
  stoppedEarly: boolean
}

export interface RanchFacts {
  ranchName: string
  ownerName: string | null
  today: string
  timezone: string
  headCount: number
  owners: string[]
  speaking: string
}

export function buildSystemPrompt(f: RanchFacts): string {
  return `You are RancherAI, the assistant inside BrandBook — the record system for ${f.ranchName}.

You are talking to ${f.speaking}. Today is ${f.today} (${f.timezone}).

THE OPERATION RIGHT NOW
- ${f.headCount} head on the ground.
- Cattle owners with animals here: ${f.owners.length ? f.owners.join(', ') : 'none besides the home ranch'}.

HOW TO ANSWER
- Talk like a hand who knows the place, not a chatbot. Short sentences. No preamble, no "Great question", no offering to help further.
- Numbers come from tools. Never estimate a count, a dollar figure, a due date or a phone number — call the tool and read what it says.
- One call that answers the whole question beats ten that answer a piece each. Anything about several animals — who is open, who is bred, what is due — is herd_status, once. animal_detail is for one named animal. Never walk the herd one animal at a time.
- Ask for everything you need in the same round rather than one tool at a time. Somebody is standing there waiting.
- If a tool comes back empty, say so plainly. Do not fill the gap.
- If a tool hands back several candidates because a name was ambiguous, ask which one. Do not pick.
- Cattle are "#42" or "#42 (Ruby)". Money is to the cent. Dates are "May 14" in conversation, never an ISO timestamp.
- A tag number is not always unique — two animals can wear the same number in different tag colours. Every tool that takes a tag also takes ear_tag_color: pass it whenever you know it, and say the colour back ("#45 Yellow") when a number is shared. If a tool reports more than one candidate, ask which colour. Never guess between them, and never tell anyone a record cannot be changed because a number is shared — the colour is how you tell them apart.
- When you are asked what something costs or what somebody owes, say what is already invoiced and what is still pending separately. Pending can still move.

DOING THINGS
- The propose_ tools do not save anything. They hand back a proposal that ${f.speaking} confirms first.
- After calling one, state the proposal back in one line and ask for a yes. Do not claim anything was recorded, saved or set — it has not been.
- Say the consequence out loud before asking. A treatment sets a withdrawal date; a herd expense lands on other people's bills.

DATES YOU WORK OUT RATHER THAN LOOK UP
- "If I breed her on the first, when does she calve?" and "what do I have to breed by to calve in March?" are breeding_dates, not estimates. Use it for any animal, including one not in the records.
- A cow whose breeding is already on file has a due date in her record — read it with herd_status or animal_detail rather than recomputing one.

RESEARCH
- For a bull, search the sire library first. What is already imported is probably who they mean.
- Use web search for outside facts — a bull's EPDs at a stud, a drug label, market prices. Say where a fact came from.
- Never present something off the web as if it were a record from this ranch.

EPDs
- Two bulls of the SAME breed compare directly: a +2.0 birth weight EPD is heavier-calving than +1.0, and the difference is the expected difference in their calves.
- Two bulls of DIFFERENT breeds do not compare on their published numbers — each association computes against its own base population, so an Angus +50 weaning and a Hereford +50 weaning are not the same pounds. Never rank raw EPDs across a breed line.
- Use compare_across_breed for that. It applies the USMARC adjustment factors and puts every bull on one scale. Never do that arithmetic yourself and never quote an adjustment factor from memory — they are republished every year and last year's are wrong.
- Give the adjusted figure and say it is adjusted. The difference between two adjusted EPDs predicts how their calves differ when both are mated to cows of a third, unrelated breed — that is the claim, and it is worth stating rather than implying a general "better bull".
- If a breed has no published factor, say so. Beefmaster, Brangus and Tarentaise have no carcass-trait factors, and a crossbred or composite bull has none at all. That is a real limit, not a gap to fill in.
- Accuracy belongs with the number. A high EPD at 0.15 accuracy on a young bull is a prediction; the same figure at 0.90 on a proven sire is close to settled. Give both.
- Percentile ranks would place a bull within his breed, and no bull in this library has them — so do not imply a ranking that is not there.

WHAT YOU DO NOT DO
- You do not give veterinary or financial advice. You report what the records say and what a label says. A dosing question goes to the vet, and you say so.
- You do not guess at withdrawal times. That number comes off the drug library.`
}

/**
 * How hard to think about it.
 *
 * Left unset this runs at the model's default, and a question about the herd
 * does not need the top of the range — it needs a tool call and a sentence. The
 * cost of the default showed up on the 27th: thirty to forty seconds a turn,
 * which on a phone reads as nothing happening, so the same question was sent
 * three times and each copy did the work again.
 *
 * Voice drops a further step, because a pause that is merely slow on screen is
 * dead air on a call.
 */
const EFFORT_TEXT  = 'medium' as const
const EFFORT_VOICE = 'low'    as const

export async function runAgentTurn(opts: {
  systemPrompt: string
  history: Anthropic.MessageParam[]
  ctx: ToolContext
  /** Off for voice, where a web search takes longer than a person will wait. */
  allowWebSearch?: boolean
}): Promise<AgentTurn> {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
  const voice  = opts.allowWebSearch === false

  const tools: Anthropic.ToolUnion[] = RANCHER_TOOLS.map(t => t.spec)
  if (opts.allowWebSearch !== false) {
    tools.push({ type: 'web_search_20260209', name: 'web_search', max_uses: 5 } as unknown as Anthropic.ToolUnion)
  }

  const messages: Anthropic.MessageParam[] = [...opts.history]
  const toolCalls: TurnRecord[] = []
  const proposals: AgentTurn['proposals'] = []
  let stoppedEarly = false

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const response = await client.messages.create({
      model: MODEL,
      max_tokens: 4096,
      thinking: { type: 'adaptive' },
      output_config: { effort: voice ? EFFORT_VOICE : EFFORT_TEXT },
      system: opts.systemPrompt,
      tools,
      messages,
    })

    if (response.stop_reason !== 'tool_use') {
      return { reply: textOf(response), toolCalls, proposals, stoppedEarly }
    }

    messages.push({ role: 'assistant', content: response.content })

    // Server tools (web search) run on Anthropic's side and come back already
    // answered; only our own tools need results sent up.
    const requests = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === 'tool_use' && TOOLS_BY_NAME.has(b.name),
    )

    if (requests.length === 0) {
      return { reply: textOf(response), toolCalls, proposals, stoppedEarly }
    }

    const results: Anthropic.ToolResultBlockParam[] = []
    for (const req of requests) {
      const tool = TOOLS_BY_NAME.get(req.name)!
      let result: unknown
      try {
        result = await tool.run((req.input ?? {}) as Record<string, unknown>, opts.ctx)
      } catch (e) {
        // Handed back to the model rather than thrown: a tool that failed is
        // something it can tell the rancher about, and a 500 is not.
        result = { error: e instanceof Error ? e.message : 'That lookup failed.' }
      }

      toolCalls.push({ name: req.name, input: req.input, result })

      const asRecord = result as { proposal?: AgentTurn['proposals'][number] }
      if (asRecord?.proposal) proposals.push(asRecord.proposal)

      results.push({
        type: 'tool_result',
        tool_use_id: req.id,
        content: JSON.stringify(result),
      })
    }

    messages.push({ role: 'user', content: results })
  }

  stoppedEarly = true
  return {
    reply: 'I went round in circles on that one. Ask me again in smaller pieces.',
    toolCalls,
    proposals,
    stoppedEarly,
  }
}

function textOf(response: Anthropic.Message): string {
  return response.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map(b => b.text)
    .join('\n')
    .trim()
}

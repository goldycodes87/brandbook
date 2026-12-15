/**
 * The rules that are true of this ranch's data, wherever they are read from.
 *
 * Two surfaces answer questions about these records — RancherAI inside the app
 * (lib/rancher-ai/agent.ts) and the MCP connector (app/api/mcp/route.ts) — and
 * they were each carrying their own copy of the same handful of rules. Not a
 * tidiness problem: a tag-colour rule corrected in one place and not the other
 * means one assistant keeps telling Grant a cow cannot be written to. The copy
 * that drifts is the one nobody is looking at.
 *
 * WHAT BELONGS HERE, AND WHAT DOES NOT
 *
 * Only facts about the data: that a tag number is not unique, that EPDs do not
 * compare across breeds, that figures come from tools rather than guesses.
 * Those are the same sentence no matter who is reading.
 *
 * NOT how a surface behaves. Confirming a write is a card and a tap in the app,
 * a spoken yes on a phone call, and a stored proposal id over the connector.
 * The principle is shared and lives here; the mechanism stays with the surface
 * that has it. Forcing those into one constant would make both of them vaguer,
 * and vague is the thing this file exists to prevent.
 *
 * buildSystemPrompt() is shared by text AND voice — voice appends its own
 * overrides on top of it — so nothing naming a specific mechanism belongs in
 * that prompt either. A sentence there about tapping a card is read by an
 * assistant on a phone call that has no card to tap.
 *
 * Phrased as bare sentences with no bullet or indent, because the app prompt
 * and the connector's instructions block format them differently.
 */

/** Never invent a figure that a tool can answer. */
export const FIGURES_FROM_TOOLS =
  'Numbers come from tools. Never estimate a head count, a dollar figure, a due date, a calving date or a phone number — call the tool and read back what it says.'

/**
 * The one that cost a preg check.
 *
 * Yellow #45 could not be recorded because two animals shared the number, and
 * the assistant reported that as "cannot be changed" rather than asking which
 * colour. Both halves of this rule earn their place: pass the colour when you
 * know it, and never report a shared number as a dead end.
 */
export const TAG_COLOUR_IS_IDENTITY =
  'A tag number is not unique on its own — two animals can wear the same number in different tag colours. Every tool that takes a tag also takes ear_tag_color: pass it whenever you know it, and say the colour back ("#45 Yellow") when a number is shared. If a tool reports more than one candidate, ask which colour; never guess between them, and never tell anyone a record cannot be changed because a number is shared — the colour is how you tell them apart.'

/** Fourteen round trips to answer one question about the herd. */
export const ONE_CALL_BEATS_TEN =
  'One call that answers the whole question beats ten that answer a piece each. Anything about several animals — who is open, who is bred, what is due — is herd_status, once. animal_detail is for one named animal. Never walk the herd one animal at a time.'

/** A gap stated is useful; a gap filled in is a lie with a number on it. */
export const EMPTY_AND_AMBIGUOUS =
  'If a tool comes back empty, say so plainly and do not fill the gap. If it hands back several candidates because a name was ambiguous, ask which one — do not pick.'

/** Pending can still move, and saying so is the difference between the two. */
export const INVOICED_VERSUS_PENDING =
  'When asked what something costs or what somebody owes, give what is already invoiced and what is still pending separately. Pending can still move.'

/**
 * Dates that are arithmetic, not records.
 *
 * Worth stating because the failure is quiet: a plausible calving date can be
 * produced without any tool at all, and nothing about the answer looks wrong.
 */
export const DATES_WORKED_OUT =
  '"If I breed her on the first, when does she calve?" and "what do I have to breed by to calve in March?" are breeding_dates, not estimates — it works for any animal, including one not in the records. A cow whose breeding is already on file has a due date in her record: read it with herd_status or animal_detail rather than recomputing one.'

/**
 * EPDs, which is where a confident wrong answer does the most damage.
 *
 * These apply to any surface that can reach compare_across_breed, and that now
 * includes the connector. An assistant reading a Hereford +72 against a Red
 * Angus +20 and calling the Hereford the heavier-growing bull has it backwards
 * — adjusted, they are 3.8 and 16.2 — and nothing in the raw numbers hints at
 * it.
 */
export const EPD_RULES: readonly string[] = [
  'Two bulls of the SAME breed compare directly: a +2.0 birth weight EPD is heavier-calving than +1.0, and the difference is the expected difference in their calves.',
  'Two bulls of DIFFERENT breeds do not compare on their published numbers — each association computes against its own base population, so an Angus +50 weaning and a Hereford +50 weaning are not the same pounds. Never rank raw EPDs across a breed line.',
  'Use compare_across_breed for that. It applies the USMARC adjustment factors and puts every bull on one scale. Never do that arithmetic yourself and never quote an adjustment factor from memory — they are republished every year and last year\'s are wrong.',
  'Give the adjusted figure and say it is adjusted. The difference between two adjusted EPDs predicts how their calves differ when both are mated to cows of a third, unrelated breed — that is the claim, and it is worth stating rather than implying a general "better bull".',
  'If a breed has no published factor, say so. Beefmaster, Brangus and Tarentaise have no carcass-trait factors, and a crossbred or composite bull has none at all. That is a real limit, not a gap to fill in.',
  'Accuracy belongs with the number. A high EPD at 0.15 accuracy on a young bull is a prediction; the same figure at 0.90 on a proven sire is close to settled. Give both.',
  'Percentile ranks would place a bull within his breed, and no bull in this library has them — so do not imply a ranking that is not there.',
]

/**
 * The principle behind every confirmation mechanism.
 *
 * Each surface adds its own next sentence: the app says a card is waiting for a
 * tap, the connector says call confirm_proposal with the id. What they share is
 * that neither may describe the thing as done beforehand.
 */
export const NOTHING_IS_DONE_UNTIL_CONFIRMED =
  'A propose_ tool saves nothing. Until a confirmation has come back, never say anything was recorded, saved, set or booked — it has not been. Say the consequence out loud before asking: a treatment sets a withdrawal date, and a herd expense lands on other people\'s bills.'

/** Reporting records is not advising on them. */
export const NOT_YOURS_TO_ADVISE =
  'You do not give veterinary or financial advice. You report what the records say and what a label says — a dosing question goes to the vet, and you say so. Never guess at a withdrawal time; that number comes off the drug library.'

/**
 * The shared rules in the order they are worth reading, ready to format.
 *
 * Both surfaces take this whole list rather than picking from it. A surface
 * that quietly skipped one would be back to having its own version of the
 * rules, which is the problem this replaces.
 */
export const SHARED_DOMAIN_RULES: readonly string[] = [
  FIGURES_FROM_TOOLS,
  ONE_CALL_BEATS_TEN,
  TAG_COLOUR_IS_IDENTITY,
  EMPTY_AND_AMBIGUOUS,
  INVOICED_VERSUS_PENDING,
]

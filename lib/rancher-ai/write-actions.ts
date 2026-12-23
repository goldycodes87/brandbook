import type Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import type { Update } from '@/lib/supabase/admin'
import { endGrazing as stopGrazing, handOverGrazing, hasLeft } from '@/lib/grazing-end'
import { asAnimalSex, asAnimalStatus } from '@/lib/db-enums'
import { CALVING_LEAD_DAYS, GESTATION_DAYS } from '@/lib/preg-check-followup'
// Taking an invoice back lives in its own file: these are the only actions the
// assistant has that destroy something.
import { voidInvoice, deleteInvoice } from '@/lib/rancher-ai/billing-actions'
import { recordPurchaseAction, correctGrazingAction } from '@/lib/rancher-ai/record-fixes'

/**
 * Everything RancherAI can change, as data.
 *
 * This file exists because the old shape did not scale. Each capability was a
 * hand-written tool in tools.ts PLUS a branch in executeProposal — two places,
 * two sets of validation, and the second one was where a check would quietly
 * go missing. Three actions cost about 240 lines that way. Eighteen would have
 * cost a thousand, most of it the same paragraph retyped.
 *
 * So an action declares itself once, here, and the machinery builds both ends:
 * tools.ts generates a `propose_*` tool from `input`, and executeProposal
 * dispatches to `execute`. Adding the nineteenth capability is an entry in a
 * list, not a new code path nobody reviews.
 *
 * ── The safety property that makes this acceptable ────────────────────────
 * Nothing here is reachable in one step. `prepare` resolves what the rancher
 * said into real ids and hands back a proposal; a human confirms it; only then
 * does `execute` run. That split is not ceremony — voice makes it structural,
 * because a misheard "twelve" for "twenty" has to be visible before it becomes
 * a treatment record that decides whether an animal can be sold.
 *
 * `execute` therefore re-validates everything. Its payload was built by a
 * model, travelled through a browser, and came back; it has exactly the same
 * trustworthiness as anything else that arrives over a wire, which is none.
 */

// ─── Kit ──────────────────────────────────────────────────────────────────────

/**
 * What kind of thing an action does. Documentation, NOT a permission gate —
 * nothing reads it, and that is deliberate rather than an oversight.
 *
 * It looks like a gate, which is the reason for this note. Anyone tempted to
 * trust it should know that a billing_draft action is reachable on exactly the
 * same terms as an operations one, and that this is currently harmless because
 * of how the two admin permissions relate: canSeeBilling is a superset of
 * canConfigure (admin roles get both; a CPA gets billing only). RancherAI is
 * gated on canConfigure, so everybody who can reach it can already see billing.
 * There is no user today who could draft an invoice here that they could not
 * draft in the Billing screen.
 *
 * It stops being harmless the moment those two permissions diverge — if a role
 * ever gets canConfigure without canSeeBilling, or a CPA is given RancherAI.
 * Then this field has to start being enforced where the tools are assembled,
 * and leaving it unread would be a real hole rather than a tidy label.
 */
export type ActionTier = 'operations' | 'billing_draft'

export interface ActionContext {
  authUserId: string
  /** Today in the ranch's timezone, YYYY-MM-DD. Actions never read the clock. */
  today: string
  /** Whoever is responsible. Reaches the change log through the client header. */
  actorName: string
  /**
   * The confirming request's own cookies, when it had any.
   *
   * An action that calls back into the app's API forwards these so the call
   * carries exactly the authority of the person who pressed confirm — no more,
   * and through the same gate their button press goes through. Absent on the
   * voice path, which has no browser session; actions that need it say so
   * rather than finding a way round it.
   */
  cookieHeader?: string | null
}

export type Prepared =
  | { summary: string; payload: Record<string, unknown> }
  | { error: string }

export type Executed =
  | { confirmation: string; table: string; rowId: string | null }
  | { error: string }

export interface WriteAction {
  /** Stable id. Stored on ai_writes and carried in the proposal. */
  name: string
  tier: ActionTier
  /** What the model reads to decide whether this is the right tool. */
  description: string
  input: Record<string, unknown>
  required: string[]
  prepare: (input: Record<string, unknown>, ctx: ActionContext) => Promise<Prepared>
  execute: (payload: Record<string, unknown>, ctx: ActionContext) => Promise<Executed>
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
/**
 * A number, or null when there isn't one.
 *
 * The null and empty-string cases are spelled out because Number(null) and
 * Number('') are both 0, not NaN -- so "no weight given" came back as a weight
 * of zero. prepare() put `weaning_weight_lbs: null` in the payload, execute()
 * read it as 0, and the guard `lbs !== null && lbs < 20` saw 0, not null:
 * every one of seven weanings proposed without a weight was refused on confirm
 * as "not in a believable range". The weight was optional, as documented; it
 * was this helper that disagreed.
 *
 * Anything else that reads an absent number through num() was wrong the same
 * way, which is why the fix belongs here and not in the weaning check.
 */
const num = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
const isUuid = (v: unknown) =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)
const money = (n: number) => `$${n.toFixed(2)}`

const S  = (description: string) => ({ type: 'string', description })
const N  = (description: string) => ({ type: 'number', description })
const D  = (description: string) => ({ type: 'string', description: `${description} YYYY-MM-DD.` })
const EN = (values: readonly string[], description: string) =>
  ({ type: 'string', enum: [...values], description })

const TAG = S('Ear tag number, with or without the #.')

/** Every client an action writes with is named, so the change log has an actor. */
const db = (ctx: ActionContext) => createAdminClient(ctx.actorName)

/**
 * One animal from what the rancher called it.
 *
 * Exact tag first, then a name match. An ambiguous term returns the candidates
 * rather than picking one — writing to the wrong animal is the failure that
 * actually costs something, and it is silent.
 */
async function resolveAnimal(tag: string, earTagColor?: string | null): Promise<
  | { animal: { id: string; tag_number: string; name: string | null; sex: string | null; status: string | null; ear_tag_color: string | null; owner_id: string | null } }
  | { error: string }
> {
  const supabase = createAdminClient()

  // Tag colour is part of the identity here, not decoration. Two animals can
  // carry the same number in different colours — this ranch runs a Yellow cow
  // and a Green calf both tagged 45 — so a number on its own does not name an
  // animal, and treating it as if it did is what stopped a pregnancy check
  // going on the Yellow 45 at all.
  //
  // The colour arrives either as its own argument, which is what the tools
  // pass, or said along with the number ("45 yellow"), which is how somebody
  // talking actually says it. Both work.
  const COLORS = ['yellow', 'green', 'white', 'red', 'blue', 'orange', 'pink', 'purple', 'black']
  const spoken = tag.replace(/^#/, '').trim()
  const trailing = COLORS.find(c => new RegExp(`(^|\\s)${c}$`, 'i').test(spoken))
  const colorHit = (earTagColor ?? '').trim() || trailing || ''
  const needle = (trailing ? spoken.slice(0, spoken.length - trailing.length) : spoken).trim()
  if (!needle) return { error: 'Which animal?' }

  const { data } = await supabase
    .from('animals')
    // owner_id comes along because several actions need to know whose animal
    // this is before they write -- a calf takes the dam's owner, and an expense
    // tagged to an animal lands on that animal's owner.
    .select('id, tag_number, name, sex, status, ear_tag_color, owner_id')
    .or(`tag_number.ilike.${needle},name.ilike.%${needle}%`)
    .limit(6)

  let rows = (data ?? []) as Array<{
    id: string; tag_number: string; name: string | null; sex: string | null
    status: string | null; ear_tag_color: string | null; owner_id: string | null
  }>

  if (rows.length === 0) return { error: `No animal matching "${tag}".` }

  if (colorHit) {
    const byColor = rows.filter(r => (r.ear_tag_color ?? '').toLowerCase() === colorHit.toLowerCase())
    if (byColor.length === 1) return { animal: byColor[0] }
    if (byColor.length > 1) rows = byColor
  }

  const exact = rows.filter(r => r.tag_number.toLowerCase() === needle.toLowerCase())
  if (exact.length === 1) return { animal: exact[0] }
  if (rows.length === 1)  return { animal: rows[0] }

  // Colour included, since with a duplicate number it is the only thing that
  // tells them apart.
  const candidates = exact.length > 1 ? exact : rows
  const list = candidates
    .map(r => `#${r.tag_number}${r.ear_tag_color ? ` ${r.ear_tag_color}` : ''}` +
              `${r.name ? ` (${r.name})` : ''}${r.sex ? ` — ${r.sex}` : ''}`)
    .join(', ')
  return { error: `"${tag}" matches more than one animal: ${list}. Which one? Say the tag colour.` }
}

/**
 * How an animal is named back to the rancher before he confirms.
 *
 * The colour is in here because the number alone is not always unique — a
 * Yellow cow and a Green calf both wear 45 — and a confirmation card that says
 * "#45" is asking him to approve a change to an animal it has not identified.
 * "#45 Yellow" is how he would say it anyway.
 */
const label = (a: { tag_number: string; name: string | null; ear_tag_color?: string | null }) =>
  `#${a.tag_number}${a.ear_tag_color ? ` ${a.ear_tag_color}` : ''}${a.name ? ` (${a.name})` : ''}`

/** Offered on every action that targets one animal, to tell duplicates apart. */
const COLOR = S('Ear tag colour — e.g. "Yellow", "Green". Give it when two animals share a tag number.')

/**
 * An owner by any of the names the rancher might use for them.
 *
 * A grazing_owners row carries three: `name`, `company_name` and `owner_name`.
 * Doug is "Doug Goldberg" in owner_name and "P&L Cattle, LLC" in company_name,
 * and he is called both. Matching one field only would miss half of what gets
 * said out loud.
 */
async function resolveOwner(term: string): Promise<
  { error: string } | { id: string; name: string }
> {
  const norm = (s: string) => s.toLowerCase().replace(/\band\b/g, '&').replace(/[^a-z0-9&]/g, '')
  const { data, error } = await createAdminClient()
    .from('grazing_owners').select('id, name, company_name, owner_name')
  if (error) return { error: error.message }

  const owners = (data ?? []) as Array<{
    id: string; name: string | null; company_name: string | null; owner_name: string | null
  }>
  const shown = (o: typeof owners[number]) => o.company_name || o.owner_name || o.name || ''
  const t = norm(term)
  if (!t) return { error: 'Which owner?' }

  const exact = owners.filter(o =>
    [o.company_name, o.owner_name, o.name].filter(Boolean).some(f => norm(String(f)) === t))
  const loose = owners.filter(o =>
    [o.company_name, o.owner_name, o.name].filter(Boolean).some(f => norm(String(f)).includes(t)))
  const hits = exact.length ? exact : loose

  if (hits.length === 0) return { error: `No owner matching "${term}".` }
  if (hits.length > 1) {
    return { error: `"${term}" matches more than one: ${hits.map(shown).join(', ')}. Which?` }
  }
  return { id: hits[0].id, name: shown(hits[0]) }
}

/**
 * One lease, from however the rancher names it. Lists the places on a miss,
 * because "no lease matching X" with nothing else is a dead end for somebody
 * who has forgotten whether it is "Samelson" or "Samelson Lease".
 */
async function resolveLease(term: string): Promise<
  { error: string } | { id: string; name: string; isHomeRanch: boolean }
> {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
  const t = norm(term)
  if (!t) return { error: 'Which lease?' }

  const { data, error } = await createAdminClient()
    .from('leases').select('id, property_name, is_home_ranch')
  if (error) return { error: error.message }

  const leases = (data ?? []) as Array<{ id: string; property_name: string | null; is_home_ranch: boolean | null }>
  const exact = leases.filter(l => norm(l.property_name ?? '') === t)
  const loose = leases.filter(l => norm(l.property_name ?? '').includes(t))
  const hits = exact.length ? exact : loose

  if (hits.length === 0) {
    return { error: `No lease matching "${term}". There is: ${leases.map(l => l.property_name).filter(Boolean).join(', ')}.` }
  }
  if (hits.length > 1) {
    return { error: `"${term}" matches more than one: ${hits.map(l => l.property_name).join(', ')}. Which?` }
  }
  return { id: hits[0].id, name: hits[0].property_name ?? 'that lease', isHomeRanch: Boolean(hits[0].is_home_ranch) }
}

/** Re-read the drug from the library at write time — see create_treatment. */
async function drugWithdrawal(brand: string) {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from('drug_library')
    .select('brand_name, withdrawal_days_meat')
    .ilike('brand_name', brand)
    .eq('is_active', true)
    .maybeSingle()
  return data as { brand_name: string; withdrawal_days_meat: number | null } | null
}

const addDays = (date: string, days: number) => {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

// ─── Animals ──────────────────────────────────────────────────────────────────

/**
 * The editable surface of an animal record.
 *
 * Deliberately not all 55 columns. Money fields (purchase_price, ai_cost,
 * fmv_at_transfer) and lineage (dam_id, sire_id) are left out: they feed cost
 * basis and invoices, and a spoken sentence is the wrong instrument for
 * changing a number that lands on somebody's bill. Everything here is
 * descriptive, and every change to it is in the log either way.
 */
const ANIMAL_EDITABLE = {
  name:           S("The animal's name, or an empty string to clear it."),
  tag_number:     S('A new ear tag number.'),
  ear_tag_color:  S('Ear tag colour.'),
  breed:          S('Breed.'),
  dob:            D('Date of birth.'),
  sex:            EN(['bull', 'cow', 'steer', 'heifer', 'calf'], 'Sex.'),
  status:         EN(['active', 'sold', 'deceased', 'transferred', 'harvested'],
                     'Status. Prefer sell_animal or cull_animal where they fit.'),
  breeding_eligible: { type: 'boolean', description: 'Whether she is in the breeding herd.' },
  notes:          S('Notes. Replaces what is there.'),
} as const

const updateAnimal: WriteAction = {
  name: 'update_animal',
  tier: 'operations',
  description:
    'Change fields on an animal record — name, tag, breed, date of birth, sex, status, notes. ' +
    "Use for 'change 41's name to Lola', 'set #26 breed to Angus', '#7 is a steer now'. " +
    'Only pass the fields being changed.',
  // `which_color` rather than `ear_tag_color`, because this is the one action
  // where ear_tag_color already means something else: the colour to CHANGE the
  // tag to. Two fields with one name would have made "set 45 Yellow to Green"
  // ambiguous in exactly the case colour exists to disambiguate.
  input: {
    tag: TAG,
    which_color: S('Ear tag colour of the animal to change, when two share a tag number. Not a new value — use ear_tag_color for that.'),
    ...ANIMAL_EDITABLE,
    left_on: D('With a status of deceased, harvested, sold or transferred: the day it left, which is when its grazing stops. Ask if it is not known. Defaults to today.'),
  },
  required: ['tag'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.which_color))
    if ('error' in found) return { error: found.error }
    const a = found.animal

    const changes: Record<string, unknown> = {}
    for (const key of Object.keys(ANIMAL_EDITABLE)) {
      if (!(key in input) || input[key] === undefined || input[key] === null) continue
      const raw = input[key]

      if (key === 'dob') {
        if (!isDate(raw)) return { error: `"${raw}" is not a date I can use for date of birth.` }
        changes.dob = raw
      } else if (key === 'sex') {
        const v = asAnimalSex(str(raw) ?? '')
        if (!v) return { error: `"${raw}" is not a sex I know. Bull, cow, steer, heifer or calf.` }
        changes.sex = v
      } else if (key === 'status') {
        const v = asAnimalStatus(str(raw) ?? '')
        if (!v) return { error: `"${raw}" is not a status I know.` }
        changes.status = v
      } else if (key === 'breeding_eligible') {
        changes.breeding_eligible = Boolean(raw)
      } else if (key === 'name' || key === 'notes') {
        // An empty string is a real instruction here: clear the field.
        changes[key] = typeof raw === 'string' ? (raw.trim() || null) : null
      } else {
        const v = str(raw)
        if (v) changes[key] = v
      }
    }

    if (Object.keys(changes).length === 0) {
      return { error: `Nothing to change on ${label(a)}. What should be different?` }
    }

    const described = Object.entries(changes)
      .map(([k, v]) => `${k.replace(/_/g, ' ')} → ${v === null ? '(cleared)' : String(v)}`)
      .join(', ')

    // An animal that dies or is butchered is off the grass from that day: it
    // stops earning a share of the hay, and its owner is credited the grazing
    // he paid ahead. Both hang on the date, so it is read back.
    let leftOn: string | null = null
    // Already gone and only the reason is being corrected: its date stands.
    const correcting = hasLeft(a.status) && input.left_on == null
    if (hasLeft(changes.status as string | undefined) && !correcting) {
      const when = input.left_on == null ? ctx.today : input.left_on
      if (!isDate(when)) return { error: `"${input.left_on}" is not a date I can use for the day it left.` }
      leftOn = when as string
    }

    return {
      summary: `Update ${label(a)}: ${described}${leftOn ? `, last day here ${leftOn}, grazing ends then` : ''}`,
      payload: { animal_id: a.id, changes, left_on: leftOn },
    }
  },

  async execute(payload, ctx) {
    const animalId = payload.animal_id
    if (!isUuid(animalId)) return { error: 'That animal reference is not valid' }

    const incoming = payload.changes
    if (!incoming || typeof incoming !== 'object') return { error: 'Nothing to change' }

    // Rebuilt from the allowlist rather than spread from the payload, so a key
    // that was never an editable field cannot arrive here and be written.
    const update: Update<'animals'> = {}
    for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
      if (!(k in ANIMAL_EDITABLE)) return { error: `${k} is not a field I can change.` }
      if (k === 'dob' && v !== null && !isDate(v)) return { error: 'That date of birth is not valid' }
      if (k === 'sex'    && v !== null && !asAnimalSex(String(v)))    return { error: 'That sex is not valid' }
      if (k === 'status' && v !== null && !asAnimalStatus(String(v))) return { error: 'That status is not valid' }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ;(update as any)[k] = v
    }

    const n = Object.keys(update).length
    if (hasLeft(update.status)) update.disposition = update.status
    const leaving = hasLeft(update.status) && payload.left_on != null
    if (leaving) {
      if (!isDate(payload.left_on)) return { error: 'I need the day it left' }
      update.disposition_date = payload.left_on as string
    }

    const { error } = await db(ctx).from('animals').update(update).eq('id', animalId as string)
    if (error) return { error: error.message }

    let grazeNote = ''
    if (leaving) {
      const ended = await stopGrazing(db(ctx), animalId as string, payload.left_on as string)
      grazeNote = ended.error
        ? ` Still shows as grazing, though (${ended.error}) — close that by hand or the quarter splits wrong.`
        : ended.closed > 0 ? ` Taken off the pasture as of ${payload.left_on}.` : ''
    }

    return {
      confirmation: `Updated — ${n} field${n === 1 ? '' : 's'} changed. It is in the animal's change log.${grazeNote}`,
      table: 'animals',
      rowId: animalId as string,
    }
  },
}

const createAnimal: WriteAction = {
  name: 'create_animal',
  tier: 'operations',
  description:
    'Add a new animal to the herd. ' +
    "Use for 'add a new heifer, tag 62, born March 3', 'put a bull calf on the books for #41'.",
  input: {
    tag_number: S('Ear tag number for the new animal.'),
    sex:        EN(['bull', 'cow', 'steer', 'heifer', 'calf'], 'Sex.'),
    name:       S('Name. Optional.'),
    dob:        D('Date of birth. Optional.'),
    breed:      S('Breed. Optional.'),
    ear_tag_color: S('Ear tag colour. Optional.'),
    owner:      S('Whose it is, e.g. "Doug" or "P&L Cattle". Defaults to the ranch\'s own.'),
    notes:      S('Notes. Optional.'),
  },
  required: ['tag_number', 'sex'],

  async prepare(input, _ctx) {
    const tag = str(input.tag_number)?.replace(/^#/, '')
    if (!tag) return { error: 'A new animal needs an ear tag number.' }

    const sex = asAnimalSex(str(input.sex) ?? '')
    if (!sex) return { error: 'A new animal needs a sex — bull, cow, steer, heifer or calf.' }

    const dob = input.dob == null ? null : (isDate(input.dob) ? (input.dob as string) : undefined)
    if (dob === undefined) return { error: `"${input.dob}" is not a date I can use.` }

    const color = str(input.ear_tag_color)
    const supabase = createAdminClient()

    // Tag + colour, not tag alone. Two animals legitimately wear #45 here in
    // different colours, and the old check had it both ways: with exactly one
    // #45 on the books it refused a second, and with two already there
    // .maybeSingle() errored, the error was discarded, and the duplicate went
    // straight in.
    const { data: sameTag } = await supabase
      .from('animals').select('id, status, ear_tag_color').ilike('tag_number', tag)

    const existing = (sameTag ?? []) as Array<{ id: string; status: string; ear_tag_color: string | null }>
    const sameColor = existing.filter(
      e => (e.ear_tag_color ?? '').toLowerCase() === (color ?? '').toLowerCase(),
    )
    if (sameColor.length > 0) {
      return {
        error: `${color ? `#${tag} ${color}` : `Tag ${tag}`} is already on the books ` +
               `(${sameColor[0].status}). Pick another, or tell me to edit that one.`,
      }
    }
    if (existing.length > 0 && !color) {
      return {
        error: `There ${existing.length === 1 ? 'is already a' : `are already ${existing.length}`} ` +
               `#${tag} on the books (${existing.map(e => e.ear_tag_color ?? 'no colour').join(', ')}). ` +
               'What colour is this one?',
      }
    }

    // Unowned is a real answer now -- it means the ranch -- so it is resolved
    // and named here rather than left blank for the billing to interpret.
    let ownerId: string | null = null
    let ownerName: string
    if (str(input.owner)) {
      const found = await resolveOwner(str(input.owner) ?? '')
      if ('error' in found) return { error: found.error }
      ownerId = found.id
      ownerName = found.name
    } else {
      const { data: self } = await supabase
        .from('grazing_owners').select('id, name, company_name, owner_name')
        .eq('is_self', true).maybeSingle()
      const s = self as { id: string; name: string | null; company_name: string | null; owner_name: string | null } | null
      ownerId = s?.id ?? null
      ownerName = s ? (s.company_name || s.owner_name || s.name || 'the ranch') : 'the ranch'
    }

    return {
      summary: `Add ${sex} #${tag}${color ? ` ${color}` : ''}${str(input.name) ? ` (${str(input.name)})` : ''}` +
               `${dob ? `, born ${dob}` : ''}${str(input.breed) ? `, ${str(input.breed)}` : ''}` +
               ` · ${ownerName}'s`,
      payload: {
        tag_number: tag,
        sex,
        name: str(input.name),
        dob,
        breed: str(input.breed),
        ear_tag_color: color,
        owner_id: ownerId,
        notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    const tag = str(payload.tag_number)
    const sex = asAnimalSex(str(payload.sex) ?? '')
    if (!tag) return { error: 'A new animal needs an ear tag number' }
    if (!sex) return { error: 'A new animal needs a valid sex' }
    if (payload.dob != null && !isDate(payload.dob)) return { error: 'That date of birth is not valid' }

    if (payload.owner_id != null && !isUuid(payload.owner_id)) {
      return { error: 'That owner reference is not valid' }
    }

    const supabase = db(ctx)
    const color = str(payload.ear_tag_color)

    // Re-checked on the same terms as the proposal: tag AND colour. Checking
    // the tag alone here would refuse a legitimate second #45 that prepare()
    // had already accepted.
    const { data: sameTag } = await supabase
      .from('animals').select('id, ear_tag_color').ilike('tag_number', tag)
    const clash = ((sameTag ?? []) as Array<{ ear_tag_color: string | null }>)
      .some(e => (e.ear_tag_color ?? '').toLowerCase() === (color ?? '').toLowerCase())
    if (clash) return { error: `${color ? `#${tag} ${color}` : `Tag ${tag}`} is already taken` }

    const { data, error } = await supabase.from('animals').insert({
      tag_number: tag,
      sex,
      status: 'active',
      name:  str(payload.name),
      dob:   (payload.dob as string) ?? null,
      breed: str(payload.breed),
      ear_tag_color: color,
      owner_id: (payload.owner_id as string) ?? null,
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }
    return {
      confirmation: `Added #${tag}${color ? ` ${color}` : ''} to the herd.`,
      table: 'animals',
      rowId: (data as { id: string }).id,
    }
  },
}

/**
 * Remove an animal that should never have been in the book.
 *
 * This is narrower than it sounds, deliberately. Deleting an animals row
 * cascades into thirteen tables — sales, weights, health_events,
 * reproduction_events, beef_inventory among them — and sets lease_expenses
 * .animal_id to null, so a billed expense loses the animal it was billed for.
 * Deleting a cow that was sold last year does not tidy the records, it destroys
 * the evidence behind an invoice somebody already paid.
 *
 * So: a delete is for a duplicate or a typo caught the same day. Anything with
 * history attached is refused, with the history named, and pointed at a status
 * change instead — which is what "this animal is gone" nearly always means.
 */
const deleteAnimal: WriteAction = {
  name: 'delete_animal',
  tier: 'operations',
  description:
    'Delete an animal record that was entered by mistake — a duplicate, or a wrong tag typed in. ' +
    'This is NOT how an animal leaves the herd: sold, butchered, died or transferred are all ' +
    'update_animal or sell_animal, which keep the record and its history. ' +
    'Refuses to delete anything that already has weights, health, breeding or sale records against it.',
  input: {
    tag:    TAG,
    ear_tag_color: COLOR,
    reason: S('Why this record should not exist. Required — it goes in the log.'),
  },
  required: ['tag', 'reason'],

  async prepare(input) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const reason = str(input.reason)
    if (!reason) return { error: 'Why is it being deleted? That goes in the log.' }

    const supabase = createAdminClient()
    const id = found.animal.id

    // Counted before proposing, so the refusal happens while there is still
    // somebody in the conversation to redirect — not after a yes.
    const [weights, health, repro, sales, expenses, calves] = await Promise.all([
      supabase.from('weights').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('health_events').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('reproduction_events').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('sales').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('lease_expenses').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('animals').select('id', { count: 'exact', head: true }).eq('dam_id', id),
    ])

    const held: string[] = []
    if (weights.count)  held.push(`${weights.count} weight${weights.count === 1 ? '' : 's'}`)
    if (health.count)   held.push(`${health.count} health event${health.count === 1 ? '' : 's'}`)
    if (repro.count)    held.push(`${repro.count} breeding record${repro.count === 1 ? '' : 's'}`)
    if (sales.count)    held.push(`${sales.count} sale record${sales.count === 1 ? '' : 's'}`)
    if (expenses.count) held.push(`${expenses.count} billed expense${expenses.count === 1 ? '' : 's'}`)
    if (calves.count)   held.push(`${calves.count} calf/calves out of her`)

    if (held.length > 0) {
      return {
        error:
          `${label(found.animal)} has ${held.join(', ')} against it, and deleting the animal would take all of ` +
          `that with it. If the animal is gone, set its status instead — sold, harvested, deceased or ` +
          `transferred — which keeps the history.`,
      }
    }

    return {
      summary: `DELETE ${label(found.animal)} permanently — ${reason}. No records attached; this cannot be undone.`,
      payload: { animal_id: id, label: label(found.animal), reason },
    }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.animal_id)) return { error: 'That animal reference is not valid' }
    const supabase = db(ctx)
    const id = payload.animal_id as string

    // Re-checked at write time rather than trusted from the payload. A
    // proposal can sit on screen while somebody else records a weight against
    // the same animal, and the count that mattered is the one at the moment of
    // deletion.
    const [weights, health, repro, sales] = await Promise.all([
      supabase.from('weights').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('health_events').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('reproduction_events').select('id', { count: 'exact', head: true }).eq('animal_id', id),
      supabase.from('sales').select('id', { count: 'exact', head: true }).eq('animal_id', id),
    ])

    const total = (weights.count ?? 0) + (health.count ?? 0) + (repro.count ?? 0) + (sales.count ?? 0)
    if (total > 0) {
      return { error: 'Records were attached to that animal since this was proposed. Nothing was deleted.' }
    }

    const { error } = await supabase.from('animals').delete().eq('id', id)
    if (error) return { error: error.message }

    return {
      confirmation: `Deleted ${str(payload.label) ?? 'that animal'}. It is gone for good.`,
      table: 'animals',
      rowId: null,
    }
  },
}

const recordWeight: WriteAction = {
  name: 'record_weight',
  tier: 'operations',
  description:
    "Record a weight on an animal. Use for '#41 weighed 1666 today', 'put 540 on the calf on 26 tag'.",
  input: {
    tag:         TAG,
    ear_tag_color: COLOR,
    weight_lbs:  N('Weight in pounds.'),
    weighed_at:  D('Date weighed. Defaults to today.'),
    notes:       S('Notes. Optional.'),
  },
  required: ['tag', 'weight_lbs'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const lbs = num(input.weight_lbs)
    if (lbs === null || lbs <= 0)  return { error: 'A weight has to be a number over zero.' }
    // A cow is not 40 lb and not 4,000. A misheard number should stop here
    // rather than become a data point in an average daily gain.
    if (lbs < 20 || lbs > 3500)    return { error: `${lbs} lb does not look right for a bovine. Say it again?` }

    const when = input.weighed_at == null ? ctx.today : input.weighed_at
    if (!isDate(when)) return { error: `"${input.weighed_at}" is not a date I can use.` }

    return {
      summary: `${label(found.animal)} — ${lbs} lb on ${when}`,
      payload: { animal_id: found.animal.id, weight_lbs: lbs, weighed_at: when, notes: str(input.notes) },
    }
  },

  async execute(payload, ctx) {
    const lbs = num(payload.weight_lbs)
    if (!isUuid(payload.animal_id))       return { error: 'That animal reference is not valid' }
    if (lbs === null || lbs < 20 || lbs > 3500) return { error: 'That weight is not in a believable range' }
    if (!isDate(payload.weighed_at))      return { error: 'A weight needs a real date' }

    const { data, error } = await db(ctx).from('weights').insert({
      animal_id:  payload.animal_id as string,
      weight_lbs: lbs,
      weighed_at: payload.weighed_at as string,
      source:     'rancher_ai',
      notes:      str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }
    return { confirmation: `Recorded — ${lbs} lb.`, table: 'weights', rowId: (data as { id: string }).id }
  },
}

const sellAnimal: WriteAction = {
  name: 'sell_animal',
  tier: 'operations',
  description:
    "Mark an animal sold. Use for 'sold #7 yesterday', 'mark 34 sold for 1850'. " +
    'Refuses while the animal is inside a drug withdrawal period.',
  input: {
    tag:        TAG,
    ear_tag_color: COLOR,
    sale_date:  D('Date of sale. Defaults to today.'),
    sale_price: N('Sale price in dollars. Optional.'),
    buyer:      S('Who bought it. Optional.'),
    notes:      S('Notes. Optional.'),
  },
  required: ['tag'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }
    const a = found.animal

    if (a.status !== 'active') return { error: `${label(a)} is already marked ${a.status}.` }

    const when = input.sale_date == null ? ctx.today : input.sale_date
    if (!isDate(when)) return { error: `"${input.sale_date}" is not a date I can use.` }

    const hold = await withdrawalHold(a.id, when as string)
    if (hold) return { error: hold }

    const price = num(input.sale_price)
    return {
      // The no-price case is said out loud, because a sale with no price is a
      // sale whose money never reaches the P&L and nothing later asks for it.
      summary: `Sell ${label(a)} on ${when}` +
               `${price ? ` for ${money(price)}` : ''}${str(input.buyer) ? ` to ${str(input.buyer)}` : ''}` +
               (price ? '' : ' · no price given, so nothing goes into Sales'),
      payload: {
        animal_id: a.id, sale_date: when,
        sale_price: price, buyer: str(input.buyer), notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    const animalId = payload.animal_id as string
    if (!isUuid(animalId))          return { error: 'That animal reference is not valid' }
    if (!isDate(payload.sale_date)) return { error: 'A sale needs a real date' }

    // Re-checked at write time, not just at proposal time. A treatment can be
    // logged in the gap between the two, and this is the check that keeps meat
    // with a drug still in it off a truck.
    const hold = await withdrawalHold(animalId, payload.sale_date as string)
    if (hold) return { error: hold }

    const when  = payload.sale_date as string
    const price = num(payload.sale_price)

    const { error } = await db(ctx).from('animals').update({
      status: 'sold',
      disposition: 'sold',
      disposition_date: when,
      disposition_notes: str(payload.notes),
    }).eq('id', animalId)

    if (error) return { error: error.message }

    // ── The money ───────────────────────────────────────────────────────────
    //
    // This used to stop at the line above: the tool took a sale_price, read it
    // back in the proposal, and then wrote nothing but a status, telling the
    // rancher to "record the money against it in Sales". #71 Yellow went out on
    // Oct 25, 2026 and the price went nowhere — the animal is marked sold and
    // the sale does not exist, so the proceeds are missing from the P&L and
    // Schedule F with nothing on screen to say so.
    //
    // A failure here does not undo the sale. The animal IS sold, and a wrong
    // status is worse than a missing receipt, so this reports instead.
    let moneyNote = ''
    if (price != null && price > 0) {
      // owner_id is snapshotted off the animal, as app/api/animals/[id]/sell
      // does: it records who sold it, which a later transfer must not rewrite.
      const { data: sellerRow } = await createAdminClient()
        .from('animals').select('owner_id, origin').eq('id', animalId).maybeSingle()
      const seller = sellerRow as { owner_id: string | null; origin: string | null } | null

      // A co-owned animal sells once and pays two people. One sales row per
      // owner, each carrying that owner's share of the proceeds, because every
      // report downstream -- P&L, Schedule F, lifetime revenue -- reads
      // sales.owner_id and sums gross_proceeds. Two half rows are therefore
      // correct everywhere without touching any of them.
      const { data: shareRows } = await createAdminClient()
        .from('animal_shares')
        .select('owner_id, share_pct')
        .eq('animal_id', animalId)
        .is('effective_to', null)

      const shares = (shareRows ?? []) as Array<{ owner_id: string; share_pct: number }>
      const whole = shares.reduce((t, sh) => t + Number(sh.share_pct), 0)

      const rows = shares.length > 1 && whole > 0
        ? shares.map(sh => ({
            animal_id:      animalId,
            sale_date:      when,
            buyer:          str(payload.buyer),
            gross_proceeds: Math.round((price * Number(sh.share_pct) / whole) * 100) / 100,
            notes:          `${str(payload.notes) ?? ''}${str(payload.notes) ? ' — ' : ''}` +
                            `${Number(sh.share_pct)}% share of ${money(price)}`,
            owner_id:       sh.owner_id,
            origin:         seller?.origin ?? null,
          }))
        : [{
            animal_id:      animalId,
            sale_date:      when,
            buyer:          str(payload.buyer),
            gross_proceeds: price,
            notes:          str(payload.notes),
            owner_id:       seller?.owner_id ?? null,
            origin:         seller?.origin ?? null,
          }]

      const { error: saleErr } = await db(ctx).from('sales').insert(rows)
      moneyNote = saleErr
        ? ` The ${money(price)} did NOT save (${saleErr.message}) — it has to go in under Sales.`
        : rows.length > 1
          ? ` ${money(price)} recorded in Sales, split across ${rows.length} owners.`
          : ` ${money(price)} recorded against it in Sales.`
    }

    // ── Off the pasture ─────────────────────────────────────────────────────
    //
    // Shared expenses are pro-rated by grazing_assignments, not by
    // animals.status, so an assignment left open keeps earning animal-days for
    // an animal that has gone — overcharging its owner and undercharging
    // everyone else for the rest of the quarter. The sell API route closes
    // these; this one did not, which is why #71 was still grazing Burgess Road
    // seven weeks after he was sold.
    const ended = await stopGrazing(db(ctx), animalId, when)

    const grazeNote = ended.error
      ? ` Still shows as grazing, though (${ended.error}) — close that by hand or the quarter splits wrong.`
      : ended.closed > 0 ? ' Taken off the pasture as of that date.' : ''

    return {
      confirmation: `Marked sold on ${when}.${moneyNote}${grazeNote}`,
      table: 'animals',
      rowId: animalId,
    }
  },
}

/** The one rule that outranks anything anybody says out loud. */
async function withdrawalHold(animalId: string, onDate: string): Promise<string | null> {
  const supabase = createAdminClient()
  const { data } = await supabase
    .from('health_events')
    .select('drug_name, withdrawal_clear_date')
    .eq('animal_id', animalId)
    .not('withdrawal_clear_date', 'is', null)
    .gte('withdrawal_clear_date', onDate)
    .order('withdrawal_clear_date', { ascending: false })
    .limit(1)

  const row = (data ?? [])[0] as { drug_name: string | null; withdrawal_clear_date: string } | null
  if (!row) return null
  return `Not on ${onDate} — ${row.drug_name ?? 'a treatment'} holds it until ${row.withdrawal_clear_date}.`
}

const cullAnimal: WriteAction = {
  name: 'cull_animal',
  tier: 'operations',
  description:
    "Flag an animal for culling, with a reason. Does not remove it from the herd. " +
    "Use for 'put 46 on the cull list, open again', 'flag #12 for bad feet'.",
  input: { tag: TAG, ear_tag_color: COLOR, reason: S('Why she is going.'), clear: { type: 'boolean', description: 'Pass true to take her back off the cull list.' } },
  required: ['tag'],

  async prepare(input, _ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }
    const a = found.animal

    if (input.clear === true) {
      return { summary: `Take ${label(a)} off the cull list`, payload: { animal_id: a.id, clear: true } }
    }
    const reason = str(input.reason)
    if (!reason) return { error: `Why is ${label(a)} going? A cull flag without a reason is no use in six months.` }

    return { summary: `Flag ${label(a)} for culling — ${reason}`, payload: { animal_id: a.id, reason } }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.animal_id)) return { error: 'That animal reference is not valid' }
    const clearing = payload.clear === true
    const reason = str(payload.reason)
    if (!clearing && !reason) return { error: 'A cull flag needs a reason' }

    const { error } = await db(ctx).from('animals').update(
      clearing
        ? { cull_flagged_at: null, cull_reason: null }
        : { cull_flagged_at: new Date().toISOString(), cull_reason: reason },
    ).eq('id', payload.animal_id as string)

    if (error) return { error: error.message }
    return {
      confirmation: clearing ? 'Taken off the cull list.' : `Flagged — ${reason}.`,
      table: 'animals',
      rowId: payload.animal_id as string,
    }
  },
}

// ─── Health ───────────────────────────────────────────────────────────────────

const createTreatment: WriteAction = {
  name: 'create_treatment',
  tier: 'operations',
  description:
    'Record a drug treatment on an animal. The withdrawal period is worked out from the drug library, ' +
    "not from what anyone says. Use for 'gave 41 12cc of Draxxin today'.",
  input: {
    tag:        TAG,
    ear_tag_color: COLOR,
    drug_name:  S('Product given, as it appears in the drug library.'),
    event_date: D('Date given. Defaults to today.'),
    dose_amount: N('Dose amount. Optional.'),
    dose_unit:   S('Dose unit, e.g. cc or ml. Optional.'),
    administered_by: S('Who gave it. Defaults to whoever is asking.'),
    notes:      S('Notes. Optional.'),
  },
  required: ['tag', 'drug_name'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const brand = str(input.drug_name)
    if (!brand) return { error: 'Which product?' }
    const drug = await drugWithdrawal(brand)
    if (!drug) return { error: `"${brand}" is not in the drug library. Add it there first.` }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    const days = drug.withdrawal_days_meat ?? 0
    return {
      summary: `${drug.brand_name} on ${label(found.animal)}, ${when}` +
               `${num(input.dose_amount) ? ` — ${num(input.dose_amount)}${str(input.dose_unit) ?? ''}` : ''}` +
               `${days ? ` · ${days} day withdrawal, clear ${addDays(when as string, days)}` : ''}`,
      payload: {
        animal_id: found.animal.id,
        drug_name: drug.brand_name,
        event_date: when,
        dose_amount: num(input.dose_amount),
        dose_unit: str(input.dose_unit),
        administered_by: str(input.administered_by),
        notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    const brand = str(payload.drug_name)
    if (!isUuid(payload.animal_id)) return { error: 'That animal reference is not valid' }
    if (!brand)                     return { error: 'A treatment needs a product' }
    if (!isDate(payload.event_date)) return { error: 'A treatment needs a real date' }

    // Re-derived from the library rather than trusted from the payload. This
    // number decides whether an animal can be sold, and it is the one nobody
    // should be able to talk the app out of — least of all over a phone.
    const drug = await drugWithdrawal(brand)
    if (!drug) return { error: `"${brand}" is not in the drug library any more.` }

    const days = drug.withdrawal_days_meat ?? 0
    const clearDate = addDays(payload.event_date as string, days)

    const { data, error } = await db(ctx).from('health_events').insert({
      animal_id: payload.animal_id as string,
      event_type: 'treatment',
      event_date: payload.event_date as string,
      drug_name: drug.brand_name,
      dose_amount: num(payload.dose_amount),
      dose_unit: str(payload.dose_unit),
      withdrawal_days: days,
      // withdrawal_clear_date is NOT sent: the column is generated ALWAYS as
      // (event_date + withdrawal_days), and Postgres refuses an insert that
      // supplies one. The value is the same either way -- clearDate above is
      // the same arithmetic -- so it is still what gets read back and still
      // what the confirmation quotes.
      administered_by: str(payload.administered_by) ?? ctx.actorName,
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }
    return {
      confirmation: days > 0
        ? `Recorded. ${days} day meat withdrawal — clear on ${clearDate}.`
        : 'Recorded. No meat withdrawal on that one.',
      table: 'health_events',
      rowId: (data as { id: string }).id,
    }
  },
}

const createHealthEvent: WriteAction = {
  name: 'create_health_event',
  tier: 'operations',
  description:
    'Record a health event that is not a drug treatment — a vaccination, a vet visit, an illness, ' +
    "or a body condition score. Use for 'vet looked at 26 today', 'scored 41 a 5'.",
  input: {
    tag:        TAG,
    ear_tag_color: COLOR,
    event_type: EN(['vaccine', 'vet_visit', 'illness', 'bcs_log'], 'What kind of event.'),
    event_date: D('Date. Defaults to today.'),
    bcs_score:  N('Body condition score 1-9. Only for bcs_log.'),
    notes:      S('What happened.'),
  },
  required: ['tag', 'event_type'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const kind = str(input.event_type)
    if (!kind || !['vaccine', 'vet_visit', 'illness', 'bcs_log'].includes(kind)) {
      return { error: 'That is not a health event type I know. For a drug, use a treatment instead.' }
    }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    const bcs = num(input.bcs_score)
    if (kind === 'bcs_log' && (bcs === null || bcs < 1 || bcs > 9)) {
      return { error: 'A body condition score runs 1 to 9.' }
    }

    return {
      summary: `${kind.replace(/_/g, ' ')} on ${label(found.animal)}, ${when}` +
               `${bcs !== null ? ` — BCS ${bcs}` : ''}${str(input.notes) ? ` — ${str(input.notes)}` : ''}`,
      payload: {
        animal_id: found.animal.id, event_type: kind, event_date: when,
        bcs_score: kind === 'bcs_log' ? bcs : null, notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    const kind = str(payload.event_type)
    if (!isUuid(payload.animal_id)) return { error: 'That animal reference is not valid' }
    if (!kind || !['vaccine', 'vet_visit', 'illness', 'bcs_log'].includes(kind)) {
      return { error: 'That is not a health event type I know' }
    }
    if (!isDate(payload.event_date)) return { error: 'A health event needs a real date' }

    const { data, error } = await db(ctx).from('health_events').insert({
      animal_id: payload.animal_id as string,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      event_type: kind as any,
      event_date: payload.event_date as string,
      bcs_score: num(payload.bcs_score),
      administered_by: ctx.actorName,
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }
    return { confirmation: 'Recorded.', table: 'health_events', rowId: (data as { id: string }).id }
  },
}

// ─── Reproduction ─────────────────────────────────────────────────────────────

// Gestation comes from preg-check-followup, which is also where the app's own
// preg-check flow reads it. This file used to carry its own copy of 283.

const recordBreeding: WriteAction = {
  name: 'record_breeding',
  tier: 'operations',
  description:
    "Record that a cow was bred, by AI or by a bull. Sets the expected calving date 283 days out " +
    "and a preg-check reminder. Use for 'bred 41 to Hot Lava on the 14th'.",
  input: {
    tag:          TAG,
    ear_tag_color: COLOR,
    event_date:   D('Date bred. Defaults to today.'),
    breed_method: EN(['ai', 'natural'], 'AI or natural service.'),
    sire_name:    S('Bull or semen sire, by name. Optional.'),
    notes:        S('Notes. Optional.'),
  },
  required: ['tag'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }
    const a = found.animal

    if (a.sex && !['cow', 'heifer'].includes(a.sex)) {
      return { error: `${label(a)} is a ${a.sex}. Did you mean a different animal?` }
    }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    const method = str(input.breed_method) === 'natural' ? 'natural' : 'ai'
    const due = addDays(when as string, GESTATION_DAYS)

    return {
      summary: `Bred ${label(a)} on ${when} by ${method === 'ai' ? 'AI' : 'natural service'}` +
               `${str(input.sire_name) ? ` to ${str(input.sire_name)}` : ''} — due ${due}`,
      payload: {
        animal_id: a.id, event_date: when, breed_method: method,
        sire_name_text: str(input.sire_name), expected_calving_date: due, notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.animal_id))  return { error: 'That animal reference is not valid' }
    if (!isDate(payload.event_date)) return { error: 'A breeding needs a real date' }

    const supabase = db(ctx)
    const due = addDays(payload.event_date as string, GESTATION_DAYS)

    const { data, error } = await supabase.from('reproduction_events').insert({
      animal_id: payload.animal_id as string,
      event_type: 'bred',
      event_date: payload.event_date as string,
      breed_method: str(payload.breed_method) === 'natural' ? 'natural' : 'ai',
      sire_name_text: str(payload.sire_name_text),
      expected_calving_date: due,
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }

    // The preg check is the point of recording the breeding. Logging the event
    // without it is how a cow gets bred and never looked at again.
    await supabase.from('reminders').insert({
      animal_id: payload.animal_id as string,
      reminder_type: 'preg_check',
      due_date: addDays(payload.event_date as string, 45),
      title: 'Preg check',
      reproduction_event_id: (data as { id: string }).id,
      is_dismissed: false,
    })

    return {
      confirmation: `Recorded. Due ${due}, preg check reminder set for 45 days out.`,
      table: 'reproduction_events',
      rowId: (data as { id: string }).id,
    }
  },
}

const recordPregCheck: WriteAction = {
  name: 'record_preg_check',
  tier: 'operations',
  description:
    "Record the result of a pregnancy check. Use for '41 is bred', '26 came up open'. " +
    'A confirmed result sets the calving reminder; an open one clears the outstanding preg-check reminder.',
  input: {
    tag:        TAG,
    ear_tag_color: COLOR,
    result:     EN(['confirmed', 'open', 'recheck'], 'Result of the check.'),
    event_date: D('Date checked. Defaults to today.'),
    notes:      S('Notes. Optional.'),
  },
  required: ['tag', 'result'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const result = str(input.result)
    if (!result || !['confirmed', 'open', 'recheck'].includes(result)) {
      return { error: 'Confirmed, open or recheck?' }
    }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    return {
      summary: `${label(found.animal)} — ${result} on ${when}`,
      payload: { animal_id: found.animal.id, result, event_date: when, notes: str(input.notes) },
    }
  },

  async execute(payload, ctx) {
    const result = str(payload.result)
    if (!isUuid(payload.animal_id)) return { error: 'That animal reference is not valid' }
    if (!result || !['confirmed', 'open', 'recheck'].includes(result)) return { error: 'That result is not valid' }
    if (!isDate(payload.event_date)) return { error: 'A preg check needs a real date' }

    return applyPregCheck(
      db(ctx),
      payload.animal_id as string,
      result,
      payload.event_date as string,
      str(payload.notes),
    )
  },
}

/**
 * One pregnancy check, written with all of its consequences.
 *
 * Pulled out of record_preg_check so the whole-herd version can reuse it rather
 * than grow a second copy. A preg check is not one insert — an open result has
 * to undo a confirmed one's forward-looking marks — and two implementations of
 * that would drift, with the drift showing up as a cow still on the calving
 * schedule months after she was found empty.
 */
async function applyPregCheck(
  supabase: ReturnType<typeof createAdminClient>,
  animalId: string,
  result: string,
  eventDate: string,
  notes: string | null,
): Promise<Executed> {
  {
    // The breeding this check belongs to, for its expected calving date.
    const { data: bredRow } = await supabase
      .from('reproduction_events')
      .select('id, event_date, expected_calving_date')
      .eq('animal_id', animalId).eq('event_type', 'bred')
      .order('event_date', { ascending: false }).limit(1).maybeSingle()

    const bred = bredRow as { id: string; event_date: string | null; expected_calving_date: string | null } | null
    const due = bred?.expected_calving_date
      ?? (bred?.event_date ? addDays(bred.event_date, GESTATION_DAYS) : null)

    const { data, error } = await supabase.from('reproduction_events').insert({
      animal_id: animalId,
      event_type: 'preg_check',
      event_date: eventDate,
      preg_check_result: result,
      // The due date is NOT copied onto the check. It lives on the breeding,
      // and exactly one row per animal may carry it.
      //
      // This used to write it here as well when the result was confirmed, and
      // every reader of the calving schedule asks the same question —
      // "reproduction_events where expected_calving_date is not null" — with no
      // filter on event type. So a confirmed cow held two dated rows and
      // appeared twice: twice on the calendar, twice in the dashboard's
      // 30-day count, twice in what the assistant reads out. All eight
      // confirmed cows were doubled by the 29 November round.
      //
      // The worse half was quieter. When a cow is later found open, the branch
      // below clears the date off the BRED row to drop her off the schedule —
      // it knows nothing about a second copy on an old check. She would have
      // gone on showing as due months after she was found empty, which is the
      // precise failure the comment down there warns about.
      expected_calving_date: null,
      notes,
    }).select('id').single()

    if (error) return { error: error.message }

    // Close the preg-check reminder either way — it has been answered.
    await supabase.from('reminders')
      .update({ is_dismissed: true, dismissed_at: new Date().toISOString() })
      .eq('animal_id', animalId).eq('reminder_type', 'preg_check').eq('is_dismissed', false)

    if (result === 'confirmed' && due) {
      // Her previous calving reminder goes first.
      //
      // This used to insert without clearing, so confirming a cow who was
      // already confirmed left her holding two reminders for one calf. The
      // round on 29 November did it to all seven confirmed cows: the app's own
      // preg-check flow had raised "Calving due — Yellow 41" back in August,
      // and this added "Calving watch" on the same date beside it. Two rows,
      // one calf, and a calving list that reads double.
      //
      // Dismissed rather than deleted: she WAS due then, and the old row is
      // how that is known. What is replaced is the live reminder.
      await supabase.from('reminders')
        .update({ is_dismissed: true, dismissed_at: new Date().toISOString() })
        .eq('animal_id', animalId).eq('reminder_type', 'calving').eq('is_dismissed', false)

      // Raised ahead of the due date, not on it — the point of the reminder is
      // to start watching her, and a heads-up that arrives the morning she
      // calves is not a heads-up. The same lead the app's own preg-check flow
      // uses, from the same constant, because these two were setting it on
      // different days and nobody could see the disagreement.
      const watch = addDays(due, -CALVING_LEAD_DAYS)
      await supabase.from('reminders').insert({
        animal_id: animalId, reminder_type: 'calving', due_date: watch,
        title: 'Calving watch', reproduction_event_id: (data as { id: string }).id, is_dismissed: false,
      })
      return {
        confirmation: `Confirmed bred — due ${due}, watch starts ${watch}.`,
        table: 'reproduction_events',
        rowId: (data as { id: string }).id,
      }
    }

    // ── A cow that was confirmed and is now open ──────────────────────────
    //
    // Recording the new result is not enough on its own. A confirmed check
    // leaves three other marks, and every one of them goes on saying she is
    // carrying a calf:
    //
    //   - a calving reminder, which keeps her on the dashboard
    //   - expected_calving_date on the BRED event, which is what the calving
    //     schedule actually reads — clearing the check's own copy does nothing
    //   - a calving reminder due date that no longer means anything
    //
    // The event history is left alone. She WAS checked confirmed in August;
    // that is a fact, and a recheck does not unmake it. What gets cleared is
    // only the forward-looking part.
    let cleared = 0

    const { count: remCount } = await supabase.from('reminders')
      .update({ is_dismissed: true, dismissed_at: new Date().toISOString() }, { count: 'exact' })
      .eq('animal_id', animalId).eq('reminder_type', 'calving').eq('is_dismissed', false)
    cleared += remCount ?? 0

    if (bred?.id) {
      await supabase.from('reproduction_events')
        .update({ expected_calving_date: null })
        .eq('id', bred.id)
    }

    return {
      confirmation: result === 'open'
        ? `Recorded open.${cleared > 0 ? ` Calving reminder cleared` : ''}` +
          `${bred?.id ? ' and she is off the calving schedule.' : '.'}`
        : 'Recorded for recheck — she is off the calving schedule until you check again.',
      table: 'reproduction_events',
      rowId: (data as { id: string }).id,
    }
  }
}

/**
 * A whole round of preg checking, in one proposal.
 *
 * The single-animal version is the right shape for "41 is bred". It is the
 * wrong shape for the thing that actually happens, which is a vet going down
 * the line and a list coming back: four open, the rest carrying. One at a time
 * that is four separate proposals and four separate taps, and the ranch gave up
 * on it on the 27th — three attempts, nothing recorded.
 *
 * Every animal is resolved before anything is written, so a list with one bad
 * tag in it is refused whole rather than half-applied.
 */
const recordPregChecks: WriteAction = {
  name: 'record_preg_checks',
  tier: 'operations',
  description:
    'Record a whole round of pregnancy checks at once. Use this whenever MORE THAN ONE animal was checked — ' +
    '"we preg checked today, 2, 36 and 43 are open, the rest are bred". ' +
    'Each entry is one animal and its own result, so a mixed round goes in as one proposal.',
  input: {
    checks: {
      type: 'array',
      description: 'One entry per animal checked.',
      items: {
        type: 'object',
        properties: {
          tag:    TAG,
          ear_tag_color: COLOR,
          result: EN(['confirmed', 'open', 'recheck'], 'Result for this animal.'),
        },
        required: ['tag', 'result'],
      },
    },
    event_date: D('Date checked. Defaults to today.'),
    notes:      S('Notes applied to every entry. Optional.'),
  },
  required: ['checks'],

  async prepare(input, ctx) {
    const raw = Array.isArray(input.checks) ? input.checks : null
    if (!raw || raw.length === 0) return { error: 'Which animals, and what did each one come up?' }
    if (raw.length > 100) return { error: 'That is more than one round. Break it up.' }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    const entries: Array<{ animal_id: string; result: string; label: string }> = []
    const seen = new Set<string>()

    for (const item of raw) {
      const row = (item ?? {}) as Record<string, unknown>
      const tag = str(row.tag)
      const result = str(row.result)
      if (!tag) return { error: 'One of those entries has no tag on it.' }
      if (!result || !['confirmed', 'open', 'recheck'].includes(result)) {
        return { error: `Confirmed, open or recheck for #${tag}?` }
      }

      const found = await resolveAnimal(tag, str(row.ear_tag_color))
      if ('error' in found) return { error: found.error }

      // The same animal twice with two answers is a misheard list, not an
      // instruction. Better to ask than to let the last one silently win.
      if (seen.has(found.animal.id)) {
        return { error: `${label(found.animal)} is in that list twice. Which result is right?` }
      }
      seen.add(found.animal.id)

      entries.push({ animal_id: found.animal.id, result, label: label(found.animal) })
    }

    const say = (r: string) => entries.filter(e => e.result === r).map(e => e.label).join(', ')
    const parts = (['open', 'confirmed', 'recheck'] as const)
      .filter(r => entries.some(e => e.result === r))
      .map(r => `${r}: ${say(r)}`)

    return {
      summary: `Preg checks on ${when} — ${parts.join('; ')}`,
      payload: { entries, event_date: when, notes: str(input.notes) },
    }
  },

  async execute(payload, ctx) {
    const entries = Array.isArray(payload.entries)
      ? (payload.entries as Array<{ animal_id: string; result: string; label: string }>)
      : []
    if (entries.length === 0) return { error: 'There is nothing in that round to record' }
    if (!isDate(payload.event_date)) return { error: 'A preg check needs a real date' }

    const supabase = db(ctx)
    const notes = str(payload.notes)

    // Sequential on purpose. Each one reads the animal's own breeding history
    // and clears her reminders; running them together would have several
    // writers on the reminders table for no gain on a list this size.
    const failed: string[] = []
    let saved = 0
    for (const e of entries) {
      if (!isUuid(e.animal_id) || !['confirmed', 'open', 'recheck'].includes(e.result)) {
        failed.push(e.label ?? 'one entry')
        continue
      }
      const out = await applyPregCheck(supabase, e.animal_id, e.result, payload.event_date as string, notes)
      if ('error' in out) failed.push(`${e.label} (${out.error})`)
      else saved++
    }

    if (saved === 0) return { error: `None of those saved: ${failed.join('; ')}` }

    const openCount = entries.filter(e => e.result === 'open').length
    return {
      confirmation:
        `Recorded ${saved} check${saved === 1 ? '' : 's'} on ${payload.event_date}` +
        `${openCount > 0 ? `, ${openCount} open` : ''}.` +
        `${failed.length ? ` Did not save: ${failed.join('; ')}.` : ''}`,
      table: 'reproduction_events',
      // A round is many rows; there is no single one to point the log at.
      rowId: null,
    }
  },
}

const recordCalving: WriteAction = {
  name: 'record_calving',
  tier: 'operations',
  description:
    "Record that a cow calved. Optionally adds the calf to the herd at the same time. " +
    "Use for '41 calved this morning, bull calf, tag 63'.",
  input: {
    tag:          TAG,
    ear_tag_color: COLOR,
    event_date:   D('Date calved. Defaults to today.'),
    calf_tag:     S('Ear tag for the new calf. Optional — leave it out to record the calving only.'),
    calf_sex:     EN(['bull', 'heifer'], 'Calf sex. Needed if a calf tag is given.'),
    birth_weight_lbs: N('Birth weight. Optional.'),
    calving_ease_score: N('Calving ease 1-5. Optional.'),
    notes:        S('Notes. Optional.'),
  },
  required: ['tag'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    const calfTag = str(input.calf_tag)?.replace(/^#/, '') ?? null
    let calfSex: string | null = null

    if (calfTag) {
      calfSex = str(input.calf_sex)
      if (!calfSex || !['bull', 'heifer'].includes(calfSex)) {
        return { error: `Is #${calfTag} a bull calf or a heifer calf?` }
      }
      const supabase = createAdminClient()
      const { data: clash } = await supabase.from('animals').select('id').ilike('tag_number', calfTag).maybeSingle()
      if (clash) return { error: `Tag ${calfTag} is already on the books.` }
    }

    // A calving date that is not the calf's date of birth.
    //
    // event_date defaults to today, which is right for "she calved this
    // morning" and wrong for a batch entered weeks later -- six of this
    // ranch's calvings are stamped 2026-06-02 because that is the day somebody
    // typed them in, one of them a calving from the previous March. Caught here
    // the first time rather than found in the records a season later.
    if (!calfTag && input.event_date == null) {
      const { data: recent } = await createAdminClient()
        .from('reproduction_events')
        .select('event_date, animals!reproduction_events_calf_id_fkey(tag_number, dob)')
        .eq('animal_id', found.animal.id)
        .eq('event_type', 'calved')
        .limit(1)
      const prior = (recent ?? []) as unknown as Array<{ event_date: string }>
      if (prior.length > 0) {
        return {
          error: `${label(found.animal)} already has a calving on file (${prior[0].event_date}). ` +
                 'If this is a second calf, give the date she calved; if you meant to correct the ' +
                 'one on file, use update_calving.',
        }
      }
    }

    // Whose calf it is, said in the proposal. It follows the dam and nobody
    // chooses it, so the only chance to catch a cow filed under the wrong owner
    // is before the calf is on the books under that owner too.
    let calfOwner = ''
    if (calfTag) {
      const supabase = createAdminClient()
      const { data: ownerRow } = await supabase
        .from('grazing_owners')
        .select('name, company_name, owner_name')
        .eq('id', found.animal.owner_id ?? '')
        .maybeSingle()
      const o = ownerRow as { name: string | null; company_name: string | null; owner_name: string | null } | null
      calfOwner = o ? `, ${o.company_name || o.owner_name || o.name}'s` : ', no owner on the dam'
    }

    return {
      summary: `${label(found.animal)} calved ${when}` +
               `${calfTag ? ` — ${calfSex} calf tagged #${calfTag}${calfOwner}` : ' (calving only, no calf record)'}`,
      payload: {
        animal_id: found.animal.id, event_date: when,
        calf_tag: calfTag, calf_sex: calfSex,
        birth_weight_lbs: num(input.birth_weight_lbs),
        calving_ease_score: num(input.calving_ease_score),
        notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.animal_id))  return { error: 'That animal reference is not valid' }
    if (!isDate(payload.event_date)) return { error: 'A calving needs a real date' }

    const supabase = db(ctx)
    const damId = payload.animal_id as string
    const calfTag = str(payload.calf_tag)
    let calfId: string | null = null

    if (calfTag) {
      const calfSex = str(payload.calf_sex)
      if (!calfSex || !['bull', 'heifer'].includes(calfSex)) return { error: 'A calf needs a sex' }

      const { data: clash } = await supabase.from('animals').select('id').ilike('tag_number', calfTag).maybeSingle()
      if (clash) return { error: `Tag ${calfTag} is already taken` }

      // The calf belongs to whoever owns the dam.
      //
      // It used to be inserted with no owner_id at all, so a calf out of one of
      // Doug's cows was born into the ranch's column: not his to sell, not a
      // pair calf against his dam for billing, and counted as a full animal-day
      // on the wrong side of every shared split for the rest of the quarter.
      const { data: damRow } = await supabase
        .from('animals').select('owner_id').eq('id', damId).maybeSingle()

      const { data: calf, error: calfErr } = await supabase.from('animals').insert({
        tag_number: calfTag,
        sex: 'calf',
        calf_sex: calfSex,
        status: 'active',
        dob: payload.event_date as string,
        dam_id: damId,
        owner_id: (damRow as { owner_id: string | null } | null)?.owner_id ?? null,
        birth_weight_lbs: num(payload.birth_weight_lbs),
        age_class: 'calf',
      }).select('id').single()

      if (calfErr) return { error: calfErr.message }
      calfId = (calf as { id: string }).id

      // A calf out of a co-owned cow is co-owned the same way. Grant's call:
      // the split carries down. Without this the calf would land wholly on
      // whoever is in the dam's owner_id and the other owner's half of her
      // increase would quietly vanish.
      const { data: damShares } = await supabase
        .from('animal_shares')
        .select('owner_id, share_pct')
        .eq('animal_id', damId)
        .is('effective_to', null)

      const inherited = (damShares ?? []) as Array<{ owner_id: string; share_pct: number }>
      if (inherited.length > 1) {
        const { error: shareErr } = await supabase.from('animal_shares').insert(
          inherited.map(sh => ({
            animal_id:      calfId as string,
            owner_id:       sh.owner_id,
            share_pct:      sh.share_pct,
            effective_from: payload.event_date as string,
            notes:          'Inherited from the dam at calving.',
          })),
        )
        // The calf exists either way; a missing share is a correction, not a
        // reason to lose the calving.
        if (shareErr) {
          return {
            error:
              `Calf #${calfTag} is on the books, but her shares did not copy from the dam ` +
              `(${shareErr.message}). She reads as wholly one owner's until that is set.`,
          }
        }
      }
    }

    const { data, error } = await supabase.from('reproduction_events').insert({
      animal_id: damId,
      event_type: 'calved',
      event_date: payload.event_date as string,
      calf_id: calfId,
      calving_ease_score: num(payload.calving_ease_score),
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }

    await supabase.from('reminders')
      .update({ is_dismissed: true, dismissed_at: new Date().toISOString() })
      .eq('animal_id', damId).eq('reminder_type', 'calving').eq('is_dismissed', false)

    return {
      confirmation: calfTag ? `Recorded — calf #${calfTag} is on the books.` : 'Calving recorded.',
      table: 'reproduction_events',
      rowId: (data as { id: string }).id,
    }
  },
}

/**
 * Correct the date on a calving that is already recorded.
 *
 * Six of this ranch's calving events were stamped with the day somebody sat
 * down to enter them rather than the day the calf hit the ground -- all six
 * dated 2026-06-02, one of them #26 Yellow's calving from fifteen months
 * earlier. The connector could read them and not touch them, so the only
 * advice available was "fix it in BrandBook".
 *
 * Deliberately narrow: the DATE, and nothing else. Re-pointing a calving at a
 * different calf, or deleting one, rewrites parentage, and a calving that
 * looks like a duplicate is usually two real calvings a year apart -- which is
 * exactly what #45 Yellow's pair turned out to be.
 */
const updateCalving: WriteAction = {
  name: 'update_calving',
  tier: 'operations',
  description:
    "Correct the date on a calving already on record. Use for 'that calving was the 15th of April, " +
    "not June 2nd'. Give the cow, and the calf when she has more than one calving on file. " +
    'Changes the date only — it cannot move a calving to a different calf or remove one.',
  input: {
    tag:           TAG,
    ear_tag_color: COLOR,
    calf_tag:      S('Which calving, by the calf, when the cow has several on file. Optional.'),
    event_date:    D('The date she actually calved.'),
  },
  required: ['tag', 'event_date'],

  async prepare(input, _ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }
    const dam = found.animal

    const when = str(input.event_date)
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use. YYYY-MM-DD.` }

    const supabase = createAdminClient()
    const { data: eventRows } = await supabase
      .from('reproduction_events')
      .select('id, event_date, calf_id')
      .eq('animal_id', dam.id)
      .eq('event_type', 'calved')
      .order('event_date')

    const events = (eventRows ?? []) as Array<{ id: string; event_date: string; calf_id: string | null }>
    if (events.length === 0) return { error: `${label(dam)} has no calving on record.` }

    // Name the calves, so a cow with several calvings can be told apart by the
    // only thing that distinguishes them to a person.
    const calfIds = events.map(e => e.calf_id).filter((x): x is string => Boolean(x))
    const calves = new Map<string, { tag: string; color: string | null; dob: string | null }>()
    if (calfIds.length) {
      const { data: calfRows } = await supabase
        .from('animals').select('id, tag_number, ear_tag_color, dob').in('id', calfIds)
      for (const c of (calfRows ?? []) as Array<{ id: string; tag_number: string; ear_tag_color: string | null; dob: string | null }>) {
        calves.set(c.id, { tag: c.tag_number, color: c.ear_tag_color, dob: c.dob })
      }
    }
    const calfLabel = (id: string | null) => {
      const c = id ? calves.get(id) : null
      return c ? `#${c.tag}${c.color ? ` ${c.color}` : ''}` : 'no calf linked'
    }

    let picked = events[0]
    if (events.length > 1) {
      const wanted = str(input.calf_tag)?.replace(/^#/, '').toLowerCase()
      if (!wanted) {
        return {
          error: `${label(dam)} has ${events.length} calvings on file: ` +
                 events.map(e => `${e.event_date} (${calfLabel(e.calf_id)})`).join(', ') +
                 '. Which one, by the calf?',
        }
      }
      const matches = events.filter(e => {
        const c = e.calf_id ? calves.get(e.calf_id) : null
        return c && c.tag.toLowerCase() === wanted
      })
      if (matches.length === 0) {
        return {
          error: `${label(dam)} has no calving on file for #${wanted}. She has: ` +
                 events.map(e => `${e.event_date} (${calfLabel(e.calf_id)})`).join(', ') + '.',
        }
      }
      if (matches.length > 1) return { error: `More than one of ${label(dam)}'s calvings is for #${wanted}.` }
      picked = matches[0]
    }

    if (picked.event_date === when) {
      return { error: `That calving is already dated ${when}. Nothing to change.` }
    }

    // The calf's own date of birth is the check that matters, and it is the one
    // that would have caught all six of these.
    const calf = picked.calf_id ? calves.get(picked.calf_id) : null
    const dobNote = calf?.dob
      ? calf.dob === when
        ? ` — matches ${calfLabel(picked.calf_id)}'s date of birth`
        : ` — NOTE ${calfLabel(picked.calf_id)} is recorded born ${calf.dob}, so one of the two is still wrong`
      : ''

    return {
      summary:
        `${label(dam)}'s calving of ${calfLabel(picked.calf_id)}: ${picked.event_date} → ${when}${dobNote}`,
      payload: { event_id: picked.id, event_date: when, was: picked.event_date, label: `${label(dam)} — ${calfLabel(picked.calf_id)}` },
    }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.event_id))   return { error: 'That calving reference is not valid' }
    if (!isDate(payload.event_date)) return { error: 'A calving needs a real date' }

    // Re-filtered on the date it had at proposal time, so a calving somebody
    // else corrected in the meantime is not quietly overwritten.
    const { data, error } = await db(ctx)
      .from('reproduction_events')
      .update({ event_date: payload.event_date as string })
      .eq('id', payload.event_id as string)
      .eq('event_date', payload.was as string)
      .select('id')

    if (error) return { error: error.message }
    if (((data ?? []) as unknown[]).length === 0) {
      return { error: 'That calving is no longer dated what it was when this was prepared, so it was left alone.' }
    }

    return {
      confirmation: `${str(payload.label) ?? 'That calving'} is now dated ${payload.event_date}.`,
      table: 'reproduction_events',
      rowId: payload.event_id as string,
    }
  },
}

const recordWeaning: WriteAction = {
  name: 'record_weaning',
  tier: 'operations',
  description: "Record a calf weaned, with its weaning weight. Use for 'weaned 63 at 540 today'.",
  input: {
    tag: TAG,
    ear_tag_color: COLOR,
    event_date: D('Date weaned. Defaults to today.'),
    weaning_weight_lbs: N('Weaning weight in pounds. Optional.'),
    notes: S('Notes. Optional.'),
  },
  required: ['tag'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }

    const when = input.event_date == null ? ctx.today : input.event_date
    if (!isDate(when)) return { error: `"${input.event_date}" is not a date I can use.` }

    const lbs = num(input.weaning_weight_lbs)
    if (lbs !== null && (lbs < 20 || lbs > 1500)) return { error: `${lbs} lb does not look right for a weaning weight.` }

    return {
      summary: `Weaned ${label(found.animal)} on ${when}${lbs ? ` at ${lbs} lb` : ''}`,
      payload: { animal_id: found.animal.id, event_date: when, weaning_weight_lbs: lbs, notes: str(input.notes) },
    }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.animal_id))  return { error: 'That animal reference is not valid' }
    if (!isDate(payload.event_date)) return { error: 'A weaning needs a real date' }
    const lbs = num(payload.weaning_weight_lbs)
    if (lbs !== null && (lbs < 20 || lbs > 1500)) return { error: 'That weaning weight is not in a believable range' }

    const supabase = db(ctx)
    const { data, error } = await supabase.from('reproduction_events').insert({
      animal_id: payload.animal_id as string,
      event_type: 'weaned',
      event_date: payload.event_date as string,
      weaning_date: payload.event_date as string,
      weaning_weight_lbs: lbs,
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }

    // The weaning weight belongs on the animal too — the performance reports
    // read it from there, not from the event.
    await supabase.from('animals').update({
      weaning_date: payload.event_date as string,
      weaning_weight_lbs: lbs,
    }).eq('id', payload.animal_id as string)

    return { confirmation: 'Weaning recorded.', table: 'reproduction_events', rowId: (data as { id: string }).id }
  },
}

// ─── Reminders and expenses ───────────────────────────────────────────────────

const createReminder: WriteAction = {
  name: 'create_reminder',
  tier: 'operations',
  description:
    "Set a reminder. Use for 'remind me to pull the bulls on August 15', 'recheck #42 in two weeks'.",
  input: {
    title:    S("What to be reminded of, in the rancher's own words."),
    due_date: D('When. Work out relative dates like "in two weeks" yourself from today.'),
    tag:      S('Attach it to an animal by tag number. Optional.'),
    notes:    S('Notes. Optional.'),
  },
  required: ['title', 'due_date'],

  async prepare(input, _ctx) {
    const due = input.due_date
    if (!isDate(due)) return { error: `"${due}" is not a date I can use. Needs to be YYYY-MM-DD.` }
    const title = str(input.title)
    if (!title) return { error: 'What should the reminder say?' }

    let animalId: string | null = null
    let animalLabel: string | null = null
    if (str(input.tag)) {
      const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
      if ('error' in found) return { error: found.error }
      animalId = found.animal.id
      animalLabel = label(found.animal)
    }

    return {
      summary: `Remind you on ${due}: ${title}${animalLabel ? ` — ${animalLabel}` : ''}`,
      payload: { title, due_date: due, animal_id: animalId, notes: str(input.notes) },
    }
  },

  async execute(payload, ctx) {
    const title = str(payload.title)
    if (!title)                     return { error: 'A reminder needs something to remind you of' }
    if (!isDate(payload.due_date))  return { error: 'A reminder needs a real date' }
    if (payload.animal_id != null && !isUuid(payload.animal_id)) {
      return { error: 'That animal reference is not valid' }
    }

    const { data, error } = await db(ctx).from('reminders').insert({
      title,
      due_date: payload.due_date as string,
      animal_id: (payload.animal_id as string) ?? null,
      notes: str(payload.notes),
      reminder_type: 'manual',
      is_dismissed: false,
    }).select('id').single()

    if (error) return { error: error.message }
    return { confirmation: `Set. You'll see it on ${payload.due_date}.`, table: 'reminders', rowId: (data as { id: string }).id }
  },
}

const dismissReminder: WriteAction = {
  name: 'dismiss_reminder',
  tier: 'operations',
  description: "Clear a reminder that has been dealt with. Use for 'I pulled the bulls, clear that reminder'.",
  input: { reminder_id: S('The id of the reminder, from list_reminders.') },
  required: ['reminder_id'],

  async prepare(input, _ctx) {
    const id = str(input.reminder_id)
    if (!isUuid(id)) return { error: 'Which reminder? Look them up first.' }

    const supabase = createAdminClient()
    const { data } = await supabase.from('reminders')
      .select('id, title, due_date, is_dismissed').eq('id', id as string).maybeSingle()
    const r = data as { id: string; title: string | null; due_date: string; is_dismissed: boolean } | null
    if (!r)              return { error: 'No reminder with that id.' }
    if (r.is_dismissed)  return { error: 'That one is already cleared.' }

    return { summary: `Clear reminder: ${r.title ?? 'reminder'} (${r.due_date})`, payload: { reminder_id: r.id } }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.reminder_id)) return { error: 'That reminder reference is not valid' }
    const { error } = await db(ctx).from('reminders')
      .update({ is_dismissed: true, dismissed_at: new Date().toISOString() })
      .eq('id', payload.reminder_id as string)
    if (error) return { error: error.message }
    return { confirmation: 'Cleared.', table: 'reminders', rowId: payload.reminder_id as string }
  },
}

const createExpense: WriteAction = {
  name: 'create_expense',
  tier: 'operations',
  description:
    "Record an expense. Use for 'bought 250 dollars of hay from Rockin B today'. " +
    'A herd expense is split across owners when the quarter is billed.',
  input: {
    description:  S('What it was for.'),
    total_amount: N('Amount in dollars.'),
    expense_date: D('Date. Defaults to today.'),
    vendor:       S('Who it was bought from. Optional.'),
    category:     S('Expense category by name, e.g. "Hay / Forage". Optional.'),
    owner:        S('Put the whole cost on one owner\'s bill, e.g. "Doug" or "P&L Cattle". Optional.'),
    tag:          S('Attach to one animal by tag, making it that owner\'s cost alone. Optional.'),
  },
  required: ['description', 'total_amount'],

  async prepare(input, ctx) {
    const description = str(input.description)
    const amount = num(input.total_amount)
    if (!description)                  return { error: 'What was the expense for?' }
    if (amount === null || amount <= 0) return { error: 'An expense needs an amount over zero.' }

    const when = input.expense_date == null ? ctx.today : input.expense_date
    if (!isDate(when)) return { error: `"${input.expense_date}" is not a date I can use.` }

    const supabase = createAdminClient()
    let categoryId: string | null = null
    let categoryName = 'Uncategorised'
    if (str(input.category)) {
      const { data } = await supabase.from('expense_categories')
        .select('id, name').ilike('name', `%${str(input.category)}%`).limit(2)
      const cats = (data ?? []) as Array<{ id: string; name: string }>
      if (cats.length === 1) { categoryId = cats[0].id; categoryName = cats[0].name }
      else if (cats.length > 1) {
        return { error: `"${str(input.category)}" matches ${cats.map(c => c.name).join(' and ')}. Which?` }
      }
    }

    let animalId: string | null = null
    let animalLabel: string | null = null
    if (str(input.tag)) {
      const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
      if ('error' in found) return { error: found.error }
      animalId = found.animal.id
      animalLabel = label(found.animal)
    }

    let ownerId: string | null = null
    let ownerName: string | null = null
    if (str(input.owner)) {
      const found = await resolveOwner(str(input.owner) ?? '')
      if ('error' in found) return { error: found.error }
      ownerId = found.id
      ownerName = found.name
    }

    // Who ends up paying is decided by the CATEGORY first, not by this row:
    // resolveExpenseKind() reads expense_categories.expense_type and only falls
    // back to the row's own. "Semen Straws" and "Preg Check" are owner_specific,
    // "Vet Bill" is animal_specific, "Hay / Forage" is shared. So an owner or a
    // tag that the category will not honour is worth saying out loud here
    // rather than letting the money quietly land somewhere else.
    const catType = categoryId
      ? ((await createAdminClient().from('expense_categories')
          .select('expense_type').eq('id', categoryId).maybeSingle()).data as
          { expense_type: string | null } | null)?.expense_type ?? null
      : null

    if (catType === 'owner_specific' && !ownerId) {
      return {
        error: `"${categoryName}" bills one owner, so it needs to know which. ` +
               `Whose is it? ${animalLabel ? `${animalLabel}'s owner, or somebody else?` : ''}`,
      }
    }
    if (catType === 'shared' && ownerId) {
      return {
        error: `"${categoryName}" is split across the herd, so it cannot go on ` +
               `${ownerName} alone. Either drop the owner or use a category that bills one owner.`,
      }
    }
    if (catType === 'animal_specific' && !animalId) {
      return { error: `"${categoryName}" attaches to an animal. Which one?` }
    }

    // With no category there is no category type to honour or contradict, so
    // the row's own shape decides -- and an owner handed in deliberately must
    // not be quietly dropped.
    //
    // It was, and worse than it looked. prepare() read whoPays off catType, so
    // an owner with no category produced a proposal that said "split across the
    // herd" -- while execute() fell back to owner_id and wrote the row as
    // owner_specific. Confirming it would have put the WHOLE cost of a sack of
    // chicken feed on Doug, from a proposal that promised it was shared. The
    // fix is that one value now decides both.
    const kind = catType
      ?? (ownerId ? 'owner_specific' : animalId ? 'animal_specific' : 'shared')

    const whoPays =
      kind === 'owner_specific' ? ` · all of it on ${ownerName}`
      : animalLabel ? ` · ${animalLabel} only`
      : ' · split across the herd'

    return {
      summary: `${description} — ${money(amount)} on ${when}` +
               `${str(input.vendor) ? ` from ${str(input.vendor)}` : ''}${whoPays}` +
               (categoryId ? '' : ' · no category, so it bills as "Uncategorised"'),
      payload: {
        description, total_amount: amount, expense_date: when,
        vendor: str(input.vendor), category_id: categoryId, category_name: categoryName,
        animal_id: animalId, owner_id: ownerId, expense_kind: kind,
      },
    }
  },

  async execute(payload, ctx) {
    const description = str(payload.description)
    const amount = num(payload.total_amount)
    if (!description)                   return { error: 'An expense needs a description' }
    if (amount === null || amount <= 0) return { error: 'An expense needs an amount over zero' }
    if (!isDate(payload.expense_date))  return { error: 'An expense needs a real date' }
    if (payload.category_id != null && !isUuid(payload.category_id)) return { error: 'That category is not valid' }
    if (payload.animal_id   != null && !isUuid(payload.animal_id))   return { error: 'That animal reference is not valid' }
    if (payload.owner_id    != null && !isUuid(payload.owner_id))    return { error: 'That owner reference is not valid' }

    const when = payload.expense_date as string
    // expense_type on the row is the fallback the category overrides, so it is
    // set to match what the category already says. Writing 'shared' under an
    // owner_specific category would be a contradiction sitting in the table
    // waiting for somebody to read the wrong one.
    const kind = str(payload.expense_kind)
      ?? (payload.owner_id ? 'owner_specific' : payload.animal_id ? 'animal_specific' : 'shared')

    const { data, error } = await db(ctx).from('lease_expenses').insert({
      description,
      total_amount: amount,
      expense_date: when,
      year:    Number(when.slice(0, 4)) % 100,
      quarter: Math.floor(Number(when.slice(5, 7)) / 3.01) + 1,
      category_id:   (payload.category_id as string) ?? null,
      category_name: str(payload.category_name) ?? 'Uncategorised',
      vendor:        str(payload.vendor),
      animal_id:     (payload.animal_id as string) ?? null,
      owner_id:      (payload.owner_id as string) ?? null,
      expense_type:  kind,
    }).select('id').single()

    if (error) return { error: error.message }
    return {
      // Says what actually happened to the money. This read "It will be split
      // across owners" on every expense without a tag, which meant a $20 preg
      // check booked entirely to one owner was confirmed as a herd split.
      confirmation: `Recorded — ${money(amount)} on ${when}.` +
        (kind === 'owner_specific' ? ' All of it is on that owner\'s bill.'
         : kind === 'animal_specific' ? ' It is on whoever owns that animal.'
         : ' It will be split across owners when the quarter is billed.'),
      table: 'lease_expenses',
      rowId: (data as { id: string }).id,
    }
  },
}

/**
 * Fields update_expense is allowed to change. `category` is the name the
 * rancher says; it is resolved to category_id + category_name before writing.
 */
const EXPENSE_EDITABLE = {
  vendor:       S('Who it was bought from. Pass an empty string to clear it.'),
  expense_date: D('Move it to a different date.'),
  total_amount: N('Correct the amount, in dollars.'),
  category:     S('Expense category by name, e.g. "Hay / Forage".'),
  description:  S('What it was for.'),
  owner:        S('Whose bill it belongs on, e.g. "Doug". Only for a category that bills one owner.'),
}

/**
 * The fields that move allocated money. Amount and date change what a quarter
 * adds up to; owner changes whose quarter it is, which is the same problem
 * pointed at a different person.
 */
const REALLOCATING = new Set(['total_amount', 'expense_date', 'owner_id'])

/**
 * Has this expense already been billed to somebody?
 *
 * Not a style question. The quarterly allocation is computed from the amount
 * and the date, so changing either after an invoice has gone out leaves the
 * invoice saying one thing and the expense saying another, and nothing
 * recomputes the invoice. Vendor, description and category do not enter the
 * split, so those stay editable for as long as the row exists -- which is the
 * point, since "whose hay was that" is usually asked months later.
 */
async function billedAlready(
  supabase: ReturnType<typeof createAdminClient>,
  expenseId: string,
): Promise<{ error: string } | { billed: boolean }> {
  const { data, error } = await supabase
    .from('expense_allocations')
    .select('invoice_id')
    .eq('expense_id', expenseId)
    .not('invoice_id', 'is', null)
    .limit(1)
  if (error) return { error: error.message }
  return { billed: (data ?? []).length > 0 }
}

const updateExpense: WriteAction = {
  name: 'update_expense',
  tier: 'operations',
  description:
    'Correct an expense already on the books — vendor, date, amount, category or description. ' +
    "Use for 'that hay was from Rockin B, not Miller', 'the fuel one was 240 not 420'. " +
    'Find the id with list_expenses first. Only pass the fields being changed.',
  input: {
    expense_id: S('The expense id, from list_expenses.'),
    ...EXPENSE_EDITABLE,
  },
  required: ['expense_id'],

  async prepare(input, _ctx) {
    const raw_id = str(input.expense_id)
    if (!isUuid(raw_id)) return { error: 'That is not an expense id I can use. Use list_expenses to find it.' }
    // isUuid is a check, not a type predicate, so narrow it once here.
    const id: string = raw_id as string

    const supabase = createAdminClient()
    const { data: row, error } = await supabase
      .from('lease_expenses')
      .select('id, description, total_amount, expense_date, vendor, category_name, ' +
              'category_id, owner_id, grazing_owners(name, company_name, owner_name)')
      .eq('id', id)
      .maybeSingle()
    if (error) return { error: error.message }
    if (!row) return { error: 'No expense with that id. Use list_expenses to find the right one.' }

    const r = row as unknown as {
      description: string | null; total_amount: number; expense_date: string | null
      vendor: string | null; category_name: string | null; category_id: string | null
      owner_id: string | null
      grazing_owners: { name: string | null; company_name: string | null; owner_name: string | null } | null
    }
    const was = {
      ...r,
      owner_name: r.grazing_owners
        ? (r.grazing_owners.company_name || r.grazing_owners.owner_name || r.grazing_owners.name)
        : null,
    }

    const changes: Record<string, unknown> = {}
    let ownerShown: string | null = null
    for (const key of Object.keys(EXPENSE_EDITABLE)) {
      if (!(key in input) || input[key] === undefined) continue
      const raw = input[key]

      if (key === 'total_amount') {
        const amt = num(raw)
        if (amt === null || amt <= 0) return { error: 'An expense needs an amount over zero.' }
        changes.total_amount = amt
      } else if (key === 'expense_date') {
        if (!isDate(raw)) return { error: `"${raw}" is not a date I can use.` }
        changes.expense_date = raw
      } else if (key === 'category') {
        const name = str(raw)
        if (!name) return { error: 'Which category?' }
        const { data } = await supabase.from('expense_categories')
          .select('id, name').ilike('name', `%${name}%`).limit(2)
        const cats = (data ?? []) as Array<{ id: string; name: string }>
        if (cats.length === 0)     return { error: `No expense category matches "${name}".` }
        if (cats.length > 1)       return { error: `"${name}" matches ${cats.map(c => c.name).join(' and ')}. Which?` }
        changes.category_id   = cats[0].id
        changes.category_name = cats[0].name
      } else if (key === 'owner') {
        const name = str(raw)
        if (!name) {
          changes.owner_id = null
          ownerShown = '(none)'
        } else {
          const found = await resolveOwner(name)
          if ('error' in found) return { error: found.error }
          changes.owner_id = found.id
          ownerShown = found.name
        }
      } else {
        // vendor and description: an empty string clears the field.
        changes[key] = typeof raw === 'string' ? (raw.trim() || null) : null
      }
    }

    if (Object.keys(changes).length === 0) {
      return { error: 'Nothing to change on that expense. What should be different?' }
    }

    // Same rule as create_expense: the category decides who pays, so an owner
    // the category will not honour is refused rather than written and ignored.
    const effectiveCategoryId = ('category_id' in changes
      ? changes.category_id : was.category_id) as string | null
    const catType = effectiveCategoryId
      ? ((await supabase.from('expense_categories')
          .select('expense_type').eq('id', effectiveCategoryId).maybeSingle()).data as
          { expense_type: string | null } | null)?.expense_type ?? null
      : null

    if ('owner_id' in changes && changes.owner_id && catType === 'shared') {
      return {
        error: `That expense is in "${was.category_name}", which is split across the herd, ` +
               `so it cannot go on ${ownerShown} alone. Change the category first if that is what he means.`,
      }
    }
    if ('owner_id' in changes && !changes.owner_id && catType === 'owner_specific') {
      return {
        error: `"${was.category_name}" bills one owner, so it cannot be left without one. ` +
               `Who should it be on instead?`,
      }
    }

    const touchesMoney = Object.keys(changes).some(k => REALLOCATING.has(k))
    if (touchesMoney) {
      const billed = await billedAlready(supabase, id)
      if ('error' in billed) return { error: billed.error }
      if (billed.billed) {
        return {
          error:
            'That expense is already on an invoice, so the amount and the date cannot be changed here — ' +
            "the invoice would still say the old figure and nothing recomputes it. Vendor, description and " +
            'category can still be corrected. Anything else has to be done in BrandBook.',
        }
      }
    }

    const shown: Record<string, [unknown, unknown]> = {
      vendor:       [was.vendor, changes.vendor],
      description:  [was.description, changes.description],
      total_amount: [was.total_amount, changes.total_amount],
      expense_date: [was.expense_date, changes.expense_date],
      category:     [was.category_name, changes.category_name],
      owner:        [was.owner_name, ownerShown],
    }
    const described = Object.entries(shown)
      .filter(([k]) =>
        k === 'category' ? 'category_name' in changes
        : k === 'owner'  ? 'owner_id' in changes
        : k in changes)
      .map(([k, [before, after]]) => {
        const fmt = (v: unknown) =>
          v === null || v === undefined || v === '' ? '(none)'
          : k === 'total_amount' ? money(Number(v) || 0)
          : String(v)
        return `${k.replace(/_/g, ' ')} ${fmt(before)} → ${fmt(after)}`
      })
      .join(', ')

    return {
      summary:
        `Change "${was.description ?? 'expense'}" of ${money(Number(was.total_amount) || 0)}` +
        `${was.expense_date ? ` on ${was.expense_date}` : ''} — ${described}` +
        `${touchesMoney ? ' · this moves what owners are charged for the quarter' : ''}`,
      payload: { expense_id: id, changes, touches_money: touchesMoney },
    }
  },

  async execute(payload, ctx) {
    const id = payload.expense_id
    if (!isUuid(id)) return { error: 'That expense reference is not valid' }

    const incoming = payload.changes
    if (!incoming || typeof incoming !== 'object') return { error: 'Nothing to change' }

    // Rebuilt from the allowlist rather than spread, so a key that was never an
    // editable field cannot arrive here and be written. category_id and
    // category_name are the resolved pair, not inputs.
    const WRITABLE = new Set([...Object.keys(EXPENSE_EDITABLE),
                              'category_id', 'category_name', 'owner_id'])
    WRITABLE.delete('category')
    WRITABLE.delete('owner')

    const update: Update<'lease_expenses'> = {}
    for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
      if (!WRITABLE.has(k)) return { error: `${k} is not a field I can change.` }
      if (k === 'expense_date' && !isDate(v))  return { error: 'That date is not valid' }
      if (k === 'total_amount') {
        const amt = num(v)
        if (amt === null || amt <= 0) return { error: 'An expense needs an amount over zero' }
      }
      if (k === 'category_id' && !isUuid(v)) return { error: 'That category is not valid' }
      if (k === 'owner_id' && v !== null && !isUuid(v)) return { error: 'That owner reference is not valid' }
      Object.assign(update, { [k]: v })
    }

    // Re-checked here, not trusted from prepare: an invoice can be drafted in
    // the gap between reading the summary back and saying yes, and the whole
    // point of the guard is that it holds at the moment of writing.
    if (payload.touches_money || 'total_amount' in update || 'expense_date' in update) {
      const billed = await billedAlready(createAdminClient(), id as string)
      if ('error' in billed) return { error: billed.error }
      if (billed.billed) {
        return { error: 'That expense has been invoiced since this change was proposed. Its amount and date are fixed now.' }
      }
    }

    // year and quarter are stored alongside the date and are what the quarterly
    // report buckets on, so a date change that left them behind would file the
    // money in the old quarter.
    if (typeof update.expense_date === 'string') {
      const when = update.expense_date
      update.year    = Number(when.slice(0, 4)) % 100
      update.quarter = Math.floor(Number(when.slice(5, 7)) / 3.01) + 1
    }

    const { data, error } = await db(ctx).from('lease_expenses')
      .update(update).eq('id', id as string).select('id').single()
    if (error) return { error: error.message }

    return {
      confirmation: 'Updated.',
      table: 'lease_expenses',
      rowId: (data as { id: string }).id,
    }
  },
}

const createLease: WriteAction = {
  name: 'create_lease',
  tier: 'operations',
  description:
    'Add a new lease — a piece of ground cattle stand on. ' +
    "Use for 'add a lease on the Henderson place, 240 acres, 40 a head'. " +
    'A lease is the ground and its landowner; it is not an owner of cattle.',
  input: {
    property_name:   S('What the place is called, e.g. "Henderson Lease".'),
    landowner_name:  S('Who owns the ground. Optional.'),
    landowner_email: S('Their email. Optional.'),
    landowner_phone: S('Their phone. Optional.'),
    acreage:         N('Acres. Optional.'),
    start_date:      D('When the lease starts. Optional.'),
    end_date:        D('When it ends. Optional.'),
    rate_per_head:   N('Dollars per head. Optional.'),
    rate_per_acre:   N('Dollars per acre. Optional.'),
    county:          S('County. Optional.'),
    state:           S('State, two letters. Optional.'),
    notes:           S('Anything else. Optional.'),
  },
  required: ['property_name'],

  async prepare(input, _ctx) {
    const name = str(input.property_name)
    if (!name) return { error: 'What is the place called?' }

    const supabase = createAdminClient()
    const { data: existing } = await supabase
      .from('leases').select('id, property_name')
    const clash = ((existing ?? []) as Array<{ id: string; property_name: string }>)
      .find(l => (l.property_name || '').trim().toLowerCase() === name.toLowerCase())
    if (clash) {
      return { error: `There is already a lease called "${clash.property_name}".` }
    }

    const dates: Record<string, string> = {}
    for (const k of ['start_date', 'end_date'] as const) {
      if (input[k] == null) continue
      if (!isDate(input[k])) return { error: `"${input[k]}" is not a date I can use for ${k.replace('_', ' ')}.` }
      dates[k] = input[k] as string
    }
    if (dates.start_date && dates.end_date && dates.end_date < dates.start_date) {
      return { error: `That lease ends before it starts — ${dates.start_date} to ${dates.end_date}.` }
    }

    const nums: Record<string, number> = {}
    for (const k of ['acreage', 'rate_per_head', 'rate_per_acre'] as const) {
      if (input[k] == null) continue
      const v = num(input[k])
      if (v === null || v < 0) return { error: `"${input[k]}" is not a number I can use for ${k.replace(/_/g, ' ')}.` }
      nums[k] = v
    }

    const state = str(input.state)
    if (state && state.length !== 2) {
      return { error: `"${state}" is not a two-letter state.` }
    }

    const bits = [
      nums.acreage ? `${nums.acreage} acres` : null,
      str(input.landowner_name) ? `landowner ${str(input.landowner_name)}` : null,
      nums.rate_per_head ? `${money(nums.rate_per_head)} a head` : null,
      nums.rate_per_acre ? `${money(nums.rate_per_acre)} an acre` : null,
      dates.start_date ? `from ${dates.start_date}` : null,
      dates.end_date ? `to ${dates.end_date}` : null,
    ].filter(Boolean)

    return {
      summary: `New lease "${name}"${bits.length ? ` — ${bits.join(', ')}` : ''}. ` +
               'No cattle are put on it; that is record_grazing.',
      payload: {
        property_name: name,
        landowner_name:  str(input.landowner_name),
        landowner_email: str(input.landowner_email),
        landowner_phone: str(input.landowner_phone),
        county: str(input.county), state: state ? state.toUpperCase() : null,
        notes: str(input.notes),
        ...dates, ...nums,
      },
    }
  },

  async execute(payload, ctx) {
    const name = str(payload.property_name)
    if (!name) return { error: 'A lease needs a name' }
    for (const k of ['start_date', 'end_date'] as const) {
      if (payload[k] != null && !isDate(payload[k])) return { error: `That ${k.replace('_', ' ')} is not valid` }
    }

    const { data, error } = await db(ctx).from('leases').insert({
      property_name:   name,
      landowner_name:  str(payload.landowner_name),
      landowner_email: str(payload.landowner_email),
      landowner_phone: str(payload.landowner_phone),
      acreage:         num(payload.acreage),
      start_date:      (payload.start_date as string) ?? null,
      end_date:        (payload.end_date as string) ?? null,
      rate_per_head:   num(payload.rate_per_head),
      rate_per_acre:   num(payload.rate_per_acre),
      county:          str(payload.county),
      state:           str(payload.state),
      notes:           str(payload.notes),
      status:          'active',
    }).select('id').single()

    if (error) return { error: error.message }
    return {
      confirmation: `"${name}" added. Nothing is grazing it yet.`,
      table: 'leases',
      rowId: (data as { id: string }).id,
    }
  },
}

/**
 * Cattle moved from one lease to another, on one date, in one step.
 *
 * This is how a move actually happens — they came off Burgess and went onto
 * Samelson the same morning — and doing it as end_grazing then record_grazing
 * is where the records go wrong. The Marissa move of Oct 2026 is the proof:
 * twelve head were put onto Marissa and nobody closed Burgess, so every one of
 * them grazed two leases at once for thirty-three days and both owners' shares
 * of the quarter were inflated. Nothing refused it, and with no way to read
 * grazing history back, nothing showed it either.
 *
 * THE DATE CONVENTION, which is the whole point of this action: the last day on
 * the old lease and the first day on the new one are THE SAME DATE. Cattle are
 * in one place on a given day. calcOverlapDays measures end minus start, so a
 * row ending the 19th and the next beginning the 19th meet exactly -- no day
 * counted twice, none lost. Writing "off on the 18th, on from the 19th" loses a
 * day from both bills; writing an end date after the next start date bills it
 * to two landowners. Neither is possible through here.
 */
const moveGrazing: WriteAction = {
  name: 'move_grazing',
  tier: 'operations',
  description:
    'Move cattle from one lease to another on a date — closes the old assignment and opens the new ' +
    "one in a single step, with the dates meeting exactly. Use for 'the herd went to Samelson today', " +
    "'moved Doug's nine from Burgess to the Vandermiller place on the 19th'. " +
    'ALWAYS use this for a move rather than end_grazing followed by record_grazing: the last day on ' +
    'the old lease and the first day on the new one are the same date, and doing it in two steps is ' +
    'how cattle end up billed on two leases at once.',
  input: {
    from_lease: S('The lease they are leaving.'),
    to_lease:   S('The lease they are going to.'),
    move_date:  D('The day they moved. Defaults to today. Counts as their last day on the old lease and their first on the new one.'),
    tags:       S('Tag numbers, comma separated. Add a colour to a shared number, e.g. "45 yellow". Omit to move everything on the old lease, or give owner for one person\'s.'),
    owner:      S("Move only this owner's cattle. Optional."),
    except:     S('Tag numbers to leave where they are, comma separated. Optional.'),
    notes:      S('Anything worth keeping with the record.'),
  },
  required: ['from_lease', 'to_lease'],

  async prepare(input, ctx) {
    const supabase = createAdminClient()

    const from = await resolveLease(str(input.from_lease) ?? '')
    if ('error' in from) return { error: from.error }
    const to = await resolveLease(str(input.to_lease) ?? '')
    if ('error' in to) return { error: to.error }
    if (from.id === to.id) return { error: `They are already on ${from.name}. Moving it to itself would do nothing.` }

    const when = input.move_date == null ? ctx.today : input.move_date
    if (!isDate(when)) return { error: `"${input.move_date}" is not a date I can use. YYYY-MM-DD.` }

    let ownerId: string | null = null
    let ownerName: string | null = null
    if (str(input.owner)) {
      const found = await resolveOwner(str(input.owner) ?? '')
      if ('error' in found) return { error: found.error }
      ownerId = found.id
      ownerName = found.name
    }

    // Only what is OPEN on the old lease. A stay already closed is somebody's
    // finished quarter and is never reopened or re-ended.
    let q = supabase
      .from('grazing_assignments')
      .select('id, animal_id, start_date, owner_id, animals(tag_number, name, ear_tag_color, owner_id)')
      .eq('lease_id', from.id)
      .is('end_date', null)
    if (ownerId) q = q.eq('owner_id', ownerId)

    const { data: openRows, error } = await q
    if (error) return { error: error.message }

    type Row = {
      id: string; animal_id: string; start_date: string | null; owner_id: string | null
      animals: { tag_number: string; name: string | null; ear_tag_color: string | null; owner_id: string | null } | null
    }
    let open = (openRows ?? []) as unknown as Row[]

    const shown = (r: Row) =>
      `#${r.animals?.tag_number}${r.animals?.ear_tag_color ? ` ${r.animals.ear_tag_color}` : ''}`

    if (open.length === 0) {
      return {
        error: ownerName
          ? `${ownerName} has nothing on ${from.name} right now.`
          : `Nothing is on ${from.name} right now, so there is nothing to move.`,
      }
    }

    const tags = (str(input.tags) ?? '').split(',').map(s => s.trim()).filter(Boolean)
    if (tags.length) {
      const wanted = new Set(tags.map(t => t.replace(/^#/, '').toLowerCase()))
      const matched = open.filter(r => wanted.has((r.animals?.tag_number ?? '').toLowerCase()))
      const foundTags = new Set(matched.map(r => (r.animals?.tag_number ?? '').toLowerCase()))
      const missing = [...wanted].filter(t => !foundTags.has(t))
      if (missing.length) {
        return {
          error: `Not on ${from.name} right now: ${missing.map(t => `#${t}`).join(', ')}. ` +
                 'Either they already came off or they were never put on.',
        }
      }
      open = matched
    }

    // "Everything except the black steer" is how a whole-herd move gets said.
    const except = (str(input.except) ?? '').split(',').map(s => s.trim()).filter(Boolean)
    let held: Row[] = []
    if (except.length) {
      const skip = new Set(except.map(t => t.replace(/^#/, '').toLowerCase()))
      held = open.filter(r => skip.has((r.animals?.tag_number ?? '').toLowerCase()))
      const heldTags = new Set(held.map(r => (r.animals?.tag_number ?? '').toLowerCase()))
      const unknown = [...skip].filter(t => !heldTags.has(t))
      if (unknown.length) {
        return { error: `Cannot hold back ${unknown.map(t => `#${t}`).join(', ')} — not on ${from.name} right now.` }
      }
      open = open.filter(r => !skip.has((r.animals?.tag_number ?? '').toLowerCase()))
      if (open.length === 0) return { error: 'That holds back every one of them, so nothing would move.' }
    }

    // A move dated before an animal went on would make its stay negative.
    const tooEarly = open.filter(r => r.start_date && r.start_date > when!)
    if (tooEarly.length) {
      const earliest = tooEarly.map(r => r.start_date!).sort()[0]
      return {
        error: `${tooEarly.map(shown).join(', ')} only went on ${from.name} later than ${when} ` +
               `(earliest ${earliest}), so they cannot have left on that date.`,
      }
    }

    // Already somewhere else on that day. Opening a second stay would put the
    // animal on two leases at once -- the exact fault this action exists to
    // stop, so it is checked rather than assumed.
    const { data: elsewhereRows } = await supabase
      .from('grazing_assignments')
      // Hinted: grazing_assignments has two foreign keys into leases, so a bare
      // leases(...) is PGRST201. This is the lease they are on.
      .select('animal_id, lease_id, start_date, end_date, ' +
              'leases!grazing_assignments_lease_id_fkey(property_name)')
      .in('animal_id', open.map(r => r.animal_id))
      .neq('lease_id', from.id)
      .lte('start_date', when!)
      .or(`end_date.is.null,end_date.gte.${when}`)

    const elsewhere = (elsewhereRows ?? []) as unknown as Array<{
      animal_id: string; lease_id: string; leases: { property_name: string | null } | null
    }>
    const clashing = elsewhere.filter(e => e.lease_id !== to.id)
    if (clashing.length) {
      const byId = new Map(open.map(r => [r.animal_id, shown(r)]))
      const names = [...new Set(clashing.map(e =>
        `${byId.get(e.animal_id) ?? 'one of them'} on ${e.leases?.property_name ?? 'another lease'}`))]
      return {
        error: `On ${when} these are already recorded somewhere else: ${names.join('; ')}. ` +
               'Sort that stay out first, or the same animal grazes two leases at once.',
      }
    }
    const alreadyThere = elsewhere.filter(e => e.lease_id === to.id).map(e => e.animal_id)
    if (alreadyThere.length === open.length) {
      return { error: `All of them are already recorded on ${to.name} on ${when}.` }
    }

    const moving = open.filter(r => !alreadyThere.includes(r.animal_id))

    return {
      summary:
        `Move ${moving.length} head from ${from.name} to ${to.name} on ${when}` +
        `${ownerName ? `, ${ownerName}'s` : ''} — ${moving.map(shown).join(', ')}.` +
        `${held.length ? ` ${held.map(shown).join(', ')} stay${held.length === 1 ? 's' : ''} on ${from.name}.` : ''}` +
        ` ${when} is their last day on ${from.name} and their first on ${to.name}.`,
      payload: {
        from_lease_id: from.id, from_lease_name: from.name,
        to_lease_id: to.id, to_lease_name: to.name,
        move_date: when, notes: str(input.notes),
        rows: moving.map(r => ({
          assignment_id: r.id,
          animal_id: r.animal_id,
          label: shown(r),
          // Whose it was on that grass, carried onto the new stay. Read off the
          // old assignment, not the animal: an animal that changed hands mid-
          // stay must not have its finished days reattributed.
          owner_id: r.owner_id ?? r.animals?.owner_id ?? null,
        })),
      },
    }
  },

  async execute(payload, ctx) {
    const rows = Array.isArray(payload.rows)
      ? payload.rows as Array<{ assignment_id: string; animal_id: string; label: string; owner_id: string | null }>
      : []
    if (rows.length === 0) return { error: 'There are no cattle in that to move' }
    if (!isUuid(payload.from_lease_id)) return { error: 'That lease reference is not valid' }
    if (!isUuid(payload.to_lease_id))   return { error: 'That lease reference is not valid' }
    if (!isDate(payload.move_date))     return { error: 'A move needs a real date' }

    const when = payload.move_date as string
    const supabase = db(ctx)

    // Close first, open second, and re-filter on end_date null so a stay closed
    // between the proposal and the yes is left exactly as it is.
    const { data: closed, error: closeErr } = await supabase
      .from('grazing_assignments')
      .update({ end_date: when, removal_reason: `moved to ${str(payload.to_lease_name) ?? 'another lease'}` })
      .in('id', rows.map(r => r.assignment_id))
      .is('end_date', null)
      .select('id, animal_id')

    if (closeErr) return { error: closeErr.message }

    const closedAnimals = new Set(((closed ?? []) as Array<{ animal_id: string }>).map(r => r.animal_id))
    const moved = rows.filter(r => closedAnimals.has(r.animal_id))

    if (moved.length === 0) {
      return { error: 'Every one of those came off that lease already. Nothing was changed.' }
    }

    const { error: openErr } = await supabase.from('grazing_assignments').insert(
      moved.map(r => ({
        animal_id:  r.animal_id,
        lease_id:   payload.to_lease_id as string,
        owner_id:   r.owner_id,
        start_date: when,
        end_date:   null,
        notes:      str(payload.notes),
      })),
    )

    // The old stay is closed and the new one is not open: the animals are
    // nowhere. Said plainly, with what to run, because a silent half-move is
    // the state that quietly costs a landowner a quarter.
    if (openErr) {
      return {
        error:
          `Half done — they are off ${str(payload.from_lease_name)} as of ${when}, but putting them on ` +
          `${str(payload.to_lease_name)} failed (${openErr.message}). They are on no lease right now. ` +
          `Run record_grazing for ${moved.map(r => r.label).join(', ')} on ${str(payload.to_lease_name)} ` +
          `from ${when} to finish it.`,
      }
    }

    const skipped = rows.length - moved.length
    return {
      confirmation:
        `${moved.length} head off ${str(payload.from_lease_name)} and onto ${str(payload.to_lease_name)} on ${when}.` +
        `${skipped > 0 ? ` ${skipped} had already come off and were left alone.` : ''}`,
      table: 'grazing_assignments',
      rowId: null,
    }
  },
}

const endGrazing: WriteAction = {
  name: 'end_grazing',
  tier: 'operations',
  description:
    'Take cattle off a lease — the other half of record_grazing. ' +
    "Use for 'Doug's nine came off Samelson yesterday', 'pull #42 off the home place'. " +
    'Closes the assignment with an end date rather than deleting it, so the quarter it ' +
    'already earned stays on the bill.',
  input: {
    tags:     S('Tag numbers, comma separated. Or omit and give owner to take all of theirs off.'),
    lease:    S('Which lease they are coming off.'),
    end_date: D('The day they came off. Defaults to today.'),
    owner:    S('Take every one of this owner\'s animals off that lease. Optional.'),
  },
  required: ['lease'],

  async prepare(input, ctx) {
    const supabase = createAdminClient()

    const leaseTerm = str(input.lease)
    if (!leaseTerm) return { error: 'Which lease?' }
    const { data: leaseRows } = await supabase.from('leases').select('id, property_name')
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const leases = (leaseRows ?? []) as Array<{ id: string; property_name: string }>
    const hits = leases.filter(l => norm(l.property_name || '').includes(norm(leaseTerm)))
    if (hits.length === 0) return { error: `No lease matching "${leaseTerm}".` }
    if (hits.length > 1) {
      return { error: `"${leaseTerm}" matches more than one: ${hits.map(l => l.property_name).join(', ')}. Which?` }
    }
    const lease = hits[0]

    const when = input.end_date == null ? ctx.today : input.end_date
    if (!isDate(when)) return { error: `"${input.end_date}" is not a date I can use.` }

    let ownerId: string | null = null
    let ownerName: string | null = null
    if (str(input.owner)) {
      const found = await resolveOwner(str(input.owner) ?? '')
      if ('error' in found) return { error: found.error }
      ownerId = found.id
      ownerName = found.name
    }

    const tags = (str(input.tags) ?? '').split(',').map(s => s.trim()).filter(Boolean)
    if (!tags.length && !ownerId) {
      return { error: 'Which cattle? Give the tags, or an owner to take all of theirs off.' }
    }

    // Only open assignments on this lease. One already closed is not reopened
    // and not closed twice -- a second end date would rewrite a quarter that
    // has already been billed.
    let q = supabase
      .from('grazing_assignments')
      .select('id, animal_id, start_date, owner_id, animals(tag_number, name, ear_tag_color, owner_id)')
      .eq('lease_id', lease.id)
      .is('end_date', null)
    if (ownerId) q = q.eq('owner_id', ownerId)

    const { data: openRows, error } = await q
    if (error) return { error: error.message }

    type Row = {
      id: string; animal_id: string; start_date: string | null; owner_id: string | null
      animals: { tag_number: string; name: string | null; ear_tag_color: string | null; owner_id: string | null } | null
    }
    let open = (openRows ?? []) as unknown as Row[]

    if (tags.length) {
      const wanted = new Set(tags.map(t => t.replace(/^#/, '').toLowerCase()))
      const matched = open.filter(r => wanted.has((r.animals?.tag_number ?? '').toLowerCase()))
      const foundTags = new Set(matched.map(r => (r.animals?.tag_number ?? '').toLowerCase()))
      const missing = [...wanted].filter(t => !foundTags.has(t))
      if (missing.length) {
        return {
          error: `Not on ${lease.property_name} right now: ${missing.map(t => `#${t}`).join(', ')}. ` +
                 `Either they already came off or they were never put on.`,
        }
      }
      open = matched
    }

    if (open.length === 0) {
      return {
        error: ownerName
          ? `${ownerName} has nothing on ${lease.property_name} right now.`
          : `Nothing is on ${lease.property_name} right now.`,
      }
    }

    // Colour included, not just the number: two animals share #45 here, so
    // "#45, #45" in an error names neither of them.
    const shown = (r: Row) =>
      `#${r.animals?.tag_number}${r.animals?.ear_tag_color ? ` ${r.animals.ear_tag_color}` : ''}`

    const tooEarly = open.filter(r => r.start_date && r.start_date > (when as string))
    if (tooEarly.length) {
      return {
        error: `${tooEarly.map(shown).join(', ')} went on after ${when} ` +
               `(${tooEarly.map(r => r.start_date).sort()[0]} at the earliest). ` +
               'A lease cannot end before it started.',
      }
    }

    const shownTags = open.map(shown)

    return {
      summary:
        `Take ${open.length} head off ${lease.property_name} on ${when}` +
        `${ownerName ? ` (${ownerName}'s)` : ''} — ${shownTags.join(', ')}. ` +
        'What they have already grazed stays on the bill.',
      payload: {
        assignment_ids: open.map(r => r.id),
        end_date: when,
        lease_name: lease.property_name,
        head: open.length,
      },
    }
  },

  async execute(payload, ctx) {
    const ids = payload.assignment_ids
    if (!Array.isArray(ids) || ids.length === 0) return { error: 'Nothing to take off' }
    if (!ids.every(isUuid)) return { error: 'One of those assignment references is not valid' }
    if (!isDate(payload.end_date)) return { error: 'That end date is not valid' }

    // Re-filtered on end_date null, so an assignment closed between proposing
    // and confirming is left exactly as it was rather than being re-dated.
    const { data, error } = await db(ctx).from('grazing_assignments')
      .update({ end_date: payload.end_date as string })
      .in('id', ids as string[])
      .is('end_date', null)
      .select('id')

    if (error) return { error: error.message }
    const closed = (data ?? []) as Array<{ id: string }>
    if (closed.length === 0) {
      return { error: 'Those had already come off before this was confirmed. Nothing changed.' }
    }

    const skipped = ids.length - closed.length
    return {
      confirmation:
        `${closed.length} head off ${str(payload.lease_name) ?? 'the lease'} on ${payload.end_date}.` +
        (skipped ? ` ${skipped} had already come off and were left alone.` : ''),
      table: 'grazing_assignments',
      rowId: closed[0].id,
    }
  },
}

// ─── Billing drafts ───────────────────────────────────────────────────────────
//
// These produce a DRAFT and stop. Nothing here sends an invoice, marks one
// paid, or reaches an owner — an invoice going out is a decision with a person
// on the other end of it, and the whole billing system was rebuilt around not
// being able to charge anyone twice. A draft you review is help; an invoice
// sent because a model misheard a quarter is the argument you said you never
// want to have.

const draftQuarterlyInvoice: WriteAction = {
  name: 'draft_quarterly_invoice',
  tier: 'billing_draft',
  description:
    'Build a DRAFT quarterly invoice for one owner — grazing for the coming quarter plus the last ' +
    "quarter's expense shares. It is left as a draft for the rancher to review and send. " +
    "Use for 'draft Andy's Q4 invoice'.",
  input: {
    owner:           S('Owner name.'),
    billing_quarter: N('Quarter of grazing being billed, 1-4.'),
    billing_year:    N('Two-digit year for the grazing quarter, e.g. 26.'),
    expense_quarter: N('Quarter of expenses being billed, 1-4.'),
    expense_year:    N('Two-digit year for the expense quarter, e.g. 26.'),
  },
  required: ['owner', 'billing_quarter', 'billing_year', 'expense_quarter', 'expense_year'],

  async prepare(input, _ctx) {
    const supabase = createAdminClient()
    const term = str(input.owner)
    if (!term) return { error: 'Which owner?' }

    const { data } = await supabase.from('grazing_owners')
      .select('id, name, company_name, owner_name, is_self').eq('is_self', false)
    const owners = (data ?? []) as Array<{
      id: string; name: string | null; company_name: string | null; owner_name: string | null
    }>
    const norm = (s: string) => s.toLowerCase().replace(/\band\b/g, '&').replace(/[^a-z0-9&]/g, '')
    const needle = norm(term)
    const hits = owners.filter(o =>
      [o.company_name, o.owner_name, o.name].filter(Boolean).some(f => norm(String(f)).includes(needle)))

    if (hits.length === 0) return { error: `No owner matching "${term}".` }
    if (hits.length > 1) {
      return { error: `"${term}" matches ${hits.map(o => o.company_name || o.owner_name || o.name).join(' and ')}. Which?` }
    }
    const owner = hits[0]
    const ownerName = owner.company_name || owner.owner_name || owner.name || 'owner'

    const bq = num(input.billing_quarter)
    const eq = num(input.expense_quarter)
    const by = num(input.billing_year)
    const ey = num(input.expense_year)
    if (bq === null || bq < 1 || bq > 4) return { error: 'The billing quarter has to be 1 to 4.' }
    if (eq === null || eq < 1 || eq > 4) return { error: 'The expense quarter has to be 1 to 4.' }
    if (by === null || ey === null)      return { error: 'I need both years.' }

    // The guard that refuses a second invoice for a quarter lives in the
    // database, but saying so here is better than proposing something that
    // will be rejected.
    const { data: existing } = await supabase.from('invoices')
      .select('invoice_number, status')
      .eq('owner_id', owner.id).eq('expense_quarter', eq).eq('expense_year', ey % 100)
      .neq('status', 'void').limit(1)
    const prior = (existing ?? [])[0] as { invoice_number: string; status: string } | undefined
    if (prior) {
      return { error: `${ownerName} was already invoiced for Q${eq} 20${ey % 100} expenses on ${prior.invoice_number} (${prior.status}).` }
    }

    return {
      summary: `Draft invoice for ${ownerName} — Q${bq} 20${by % 100} grazing + Q${eq} 20${ey % 100} expenses. ` +
               `Saved as a draft for you to review and send.`,
      payload: {
        owner_id: owner.id, owner_name: ownerName,
        billing_quarter: bq, billing_year: by % 100,
        expense_quarter: eq, expense_year: ey % 100,
      },
    }
  },

  async execute(payload, ctx) {
    if (!isUuid(payload.owner_id)) return { error: 'That owner reference is not valid' }

    // Goes through the app's own route so the invoice is built by exactly the
    // code a human's button press uses — numbering, allocations, the duplicate
    // guard and the single transaction. A second implementation here would be
    // a second set of billing rules, which is the one thing this system is not
    // allowed to have.
    //
    // It carries the confirming user's own cookie rather than any bypass, so
    // the route's gate applies unchanged and the AI has no authority of its
    // own. On the voice path there is no cookie and this stops — drafting an
    // invoice is worth being at a screen for.
    const base = process.env.NEXT_PUBLIC_APP_URL
    if (!base) return { error: 'The app URL is not configured, so I cannot build the invoice.' }
    if (!ctx.cookieHeader) {
      return { error: 'I can only draft an invoice from the app, not over the phone. Open Billing and ask me there.' }
    }

    const res = await fetch(`${base}/api/billing/generate-quarterly`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie: ctx.cookieHeader },
      body: JSON.stringify({
        owner_id:        payload.owner_id,
        billing_quarter: payload.billing_quarter,
        billing_year:    payload.billing_year,
        expense_quarter: payload.expense_quarter,
        expense_year:    payload.expense_year,
      }),
    })

    const json = await res.json().catch(() => ({}))
    if (!res.ok) return { error: json.error ?? 'The invoice could not be built.' }

    const invoice = json.invoice as { id: string; invoice_number: string; total_amount: number } | undefined
    if (!invoice) return { error: 'The invoice came back empty.' }

    return {
      confirmation:
        `Draft ${invoice.invoice_number} for ${payload.owner_name} — ${money(Number(invoice.total_amount))}. ` +
        `It is sitting in Billing as a draft. Nothing has been sent.`,
      table: 'invoices',
      rowId: invoice.id,
    }
  },
}

// ─── Grazing ──────────────────────────────────────────────────────────────────

/**
 * Which cattle were on which lease, and whose they were.
 *
 * Told after the fact, usually: "Doug's nine were on Samelson from May to the
 * end of September". Nothing could record that before — grazing_assignments
 * was only ever written as a side effect of a sale — so the one thing the
 * quarterly bill is built from had no way in except the screen.
 *
 * owner_id is carried on the assignment rather than read off the animal at
 * billing time, because an animal can change hands while it is standing on
 * somebody's grass. Whose it was THEN is what the invoice needs.
 */
/**
 * Who owns an animal, when more than one person does.
 *
 * A show heifer bought 50/50, a bull syndicated between neighbours. The split
 * drives her grazing fee, her share of the hay, her own vet bills, which
 * portals she shows on and how her sale is divided, so it is set here rather
 * than left to a note somebody has to remember.
 *
 * Shares are DATED. Setting a new split closes the old one the day before,
 * which is what stops a quarter that has been billed from changing underneath
 * an invoice somebody has paid.
 */
const setOwnership: WriteAction = {
  name: 'set_ownership',
  tier: 'operations',
  description:
    "Record that an animal is owned by more than one person, or change the split. " +
    "Use for 'that show heifer is half mine and half Doug's'. Give each owner and their " +
    'percentage; they must come to 100. Pass a single owner at 100 to put her back under one name. ' +
    'The split decides her grazing fee, her share of herd costs, her own vet bills, whose portal ' +
    'she appears on, and how a sale of her is divided.',
  input: {
    tag:           TAG,
    ear_tag_color: COLOR,
    shares: {
      type: 'array',
      description: 'Each owner and their percentage. Must total 100.',
      items: {
        type: 'object',
        properties: {
          owner:   S('Owner name as the rancher says it.'),
          percent: N('Their share, 0-100.'),
        },
        required: ['owner', 'percent'],
      },
    },
    effective_from: D('The day the split starts. Defaults to today.'),
    notes:          S('Anything worth keeping with it.'),
  },
  required: ['tag', 'shares'],

  async prepare(input, ctx) {
    const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
    if ('error' in found) return { error: found.error }
    const animal = found.animal

    const when = input.effective_from == null ? ctx.today : input.effective_from
    if (!isDate(when)) return { error: `"${input.effective_from}" is not a date I can use.` }

    const raw = Array.isArray(input.shares) ? input.shares as Array<Record<string, unknown>> : []
    if (raw.length === 0) return { error: 'Who owns her, and what share each?' }

    const resolved: Array<{ owner_id: string; name: string; pct: number }> = []
    for (const r of raw) {
      const who = await resolveOwner(str(r.owner) ?? '')
      if ('error' in who) return { error: who.error }
      const pct = num(r.percent)
      if (pct === null || pct <= 0 || pct > 100) {
        return { error: `"${r.percent}" is not a share I can use for ${who.name}. Give a number over 0 and up to 100.` }
      }
      if (resolved.some(x => x.owner_id === who.id)) {
        return { error: `${who.name} is in that list twice.` }
      }
      resolved.push({ owner_id: who.id, name: who.name, pct })
    }

    const total = resolved.reduce((t, r) => t + r.pct, 0)
    if (Math.abs(total - 100) > 0.001) {
      return {
        error: `Those shares come to ${total}%, not 100%. ` +
               resolved.map(r => `${r.name} ${r.pct}%`).join(', ') + '.',
      }
    }

    // Already recorded exactly this way is a repeated instruction, not a change.
    const supabase = createAdminClient()
    const { data: liveRows } = await supabase
      .from('animal_shares')
      .select('owner_id, share_pct')
      .eq('animal_id', animal.id)
      .is('effective_to', null)

    const live = (liveRows ?? []) as Array<{ owner_id: string; share_pct: number }>
    const same =
      live.length === resolved.length &&
      resolved.every(r => live.some(l => l.owner_id === r.owner_id && Math.abs(Number(l.share_pct) - r.pct) < 0.001))
    if (same) return { error: `${label(animal)} is already recorded that way. Nothing to change.` }

    const sole = resolved.length === 1
    return {
      summary:
        `${label(animal)} — ${resolved.map(r => `${r.name} ${r.pct}%`).join(', ')}, from ${when}` +
        (sole ? ' (back under one owner)' : '') +
        (live.length ? `. Replaces: ${live.length} share${live.length === 1 ? '' : 's'} on file.` : ''),
      payload: {
        animal_id: animal.id, label: label(animal), effective_from: when,
        notes: str(input.notes), sole,
        shares: resolved,
      },
    }
  },

  async execute(payload, ctx) {
    const animalId = payload.animal_id as string
    if (!isUuid(animalId)) return { error: 'That animal reference is not valid' }
    if (!isDate(payload.effective_from)) return { error: 'A split needs a real date' }

    const shares = Array.isArray(payload.shares)
      ? payload.shares as Array<{ owner_id: string; name: string; pct: number }>
      : []
    if (shares.length === 0) return { error: 'There are no shares in that to record' }
    for (const sh of shares) {
      if (!isUuid(sh.owner_id)) return { error: 'That owner reference is not valid' }
    }

    const from = payload.effective_from as string
    const supabase = db(ctx)

    // The old split ends the day before the new one starts, so the two never
    // overlap and a billed quarter keeps the split it was billed on.
    const dayBefore = new Date(`${from}T00:00:00Z`)
    dayBefore.setUTCDate(dayBefore.getUTCDate() - 1)
    const closeOn = dayBefore.toISOString().slice(0, 10)

    const { error: closeErr } = await supabase
      .from('animal_shares')
      .update({ effective_to: closeOn })
      .eq('animal_id', animalId)
      .is('effective_to', null)
    if (closeErr) return { error: closeErr.message }

    // One owner at 100% is "back under one name": the animal's own owner_id is
    // set and no share rows are left, which is the ordinary state every other
    // animal is in.
    if (payload.sole === true) {
      const { error: ownErr } = await supabase
        .from('animals').update({ owner_id: shares[0].owner_id }).eq('id', animalId)
      if (ownErr) return { error: ownErr.message }

      // With no shares left, whoever the grazing is stamped with is who pays,
      // so it has to change hands too.
      const handed = await handOverGrazing(supabase, animalId, closeOn, shares[0].owner_id, 'Opened on change of ownership')
      return {
        confirmation: `${str(payload.label)} is wholly ${shares[0].name}'s from ${from}.` +
          (handed.error ? ` The grazing did NOT change over (${handed.error}).` : ''),
        table: 'animals',
        rowId: animalId,
      }
    }

    const { error: insErr } = await supabase.from('animal_shares').insert(
      shares.map(sh => ({
        animal_id:      animalId,
        owner_id:       sh.owner_id,
        share_pct:      sh.pct,
        effective_from: from,
        notes:          str(payload.notes),
      })),
    )
    if (insErr) return { error: insErr.message }

    return {
      confirmation:
        `${str(payload.label)} — ${shares.map(sh => `${sh.name} ${sh.pct}%`).join(', ')}, from ${from}. ` +
        'Her grazing fee, her share of herd costs and her own bills all divide that way from now on.',
      table: 'animal_shares',
      rowId: null,
    }
  },
}

const recordGrazing: WriteAction = {
  name: 'record_grazing',
  tier: 'operations',
  description:
    'Record that cattle were on a lease for a period — the thing the quarterly bill is built from. ' +
    "Use for 'Doug's nine were on Samelson from May 1 to September 30', 'put 41 and 45 on Burgess from today'. " +
    'Leave end_date out while they are still there. Several animals go in one go.',
  input: {
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Ear tag numbers. Add the colour to a tag that is shared, e.g. "45 yellow".',
    },
    lease:      S('The lease or property name, as the rancher says it.'),
    start_date: D('First day on that grass.'),
    end_date:   D('Last day on it. Leave out if they are still there.'),
    owner:      S("Whose cattle they were, if not the animal's current owner. Name as the rancher says it."),
    notes:      S('Anything worth keeping with the record.'),
  },
  required: ['tags', 'lease', 'start_date'],

  async prepare(input, _ctx) {
    const tags = Array.isArray(input.tags) ? input.tags.map(t => str(t)).filter(Boolean) as string[] : []
    if (tags.length === 0) return { error: 'Which cattle?' }
    if (tags.length > 300) return { error: 'That is more head than the place runs. Break it up.' }

    const start = str(input.start_date)
    if (!isDate(start)) return { error: `"${input.start_date}" is not a date I can use. YYYY-MM-DD.` }
    const end = input.end_date == null ? null : str(input.end_date)
    if (end !== null && !isDate(end)) return { error: `"${input.end_date}" is not a date I can use. YYYY-MM-DD.` }
    if (end !== null && end < start!) return { error: 'They cannot have come off before they went on.' }

    const supabase = createAdminClient()

    const leaseTerm = str(input.lease)!
    const { data: leaseRows } = await supabase
      .from('leases').select('id, property_name, status').limit(50)
    const leases = (leaseRows ?? []) as Array<{ id: string; property_name: string | null; status: string | null }>
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const needle = norm(leaseTerm)
    const hits = leases.filter(l => norm(l.property_name ?? '').includes(needle))
    if (hits.length === 0) {
      return { error: `No lease matching "${leaseTerm}". There is: ${leases.map(l => l.property_name).filter(Boolean).join(', ')}.` }
    }
    if (hits.length > 1) {
      return { error: `"${leaseTerm}" matches more than one: ${hits.map(l => l.property_name).join(', ')}. Which?` }
    }
    const lease = hits[0]

    // Whose they were. An explicit owner wins; otherwise each animal's own.
    let ownerId: string | null = null
    let ownerName = ''
    if (str(input.owner)) {
      const { data: ownerRows } = await supabase
        .from('grazing_owners').select('id, name, company_name, owner_name')
      const owners = (ownerRows ?? []) as Array<{ id: string; name: string | null; company_name: string | null; owner_name: string | null }>
      const term = norm(str(input.owner)!)
      const found = owners.filter(o =>
        [o.company_name, o.owner_name, o.name].filter(Boolean).some(f => norm(String(f)).includes(term)))
      if (found.length === 0) return { error: `No owner matching "${str(input.owner)}".` }
      if (found.length > 1) {
        return { error: `"${str(input.owner)}" matches more than one: ${found.map(o => o.company_name || o.owner_name || o.name).join(', ')}. Which?` }
      }
      ownerId = found[0].id
      ownerName = found[0].company_name || found[0].owner_name || found[0].name || ''
    }

    // Every animal resolved before anything is written, so one bad tag refuses
    // the lot rather than putting half a bunch on the grass.
    const animals: Array<{ id: string; label: string; owner_id: string | null }> = []
    const seen = new Set<string>()
    for (const tag of tags) {
      const found = await resolveAnimal(tag)
      if ('error' in found) return { error: found.error }
      if (seen.has(found.animal.id)) return { error: `${label(found.animal)} is in that list twice.` }
      seen.add(found.animal.id)

      const { data: row } = await supabase
        .from('animals').select('owner_id').eq('id', found.animal.id).maybeSingle()
      animals.push({
        id: found.animal.id,
        label: label(found.animal),
        owner_id: ownerId ?? ((row as { owner_id: string | null } | null)?.owner_id ?? null),
      })
    }

    const period = end ? `${start} to ${end}` : `${start}, still on`
    return {
      summary: `${animals.length} head on ${lease.property_name} — ${period}` +
               `${ownerName ? `, as ${ownerName}'s` : ''}: ${animals.map(a => a.label).join(', ')}`,
      payload: {
        lease_id: lease.id, lease_name: lease.property_name,
        start_date: start, end_date: end, notes: str(input.notes),
        animals,
      },
    }
  },

  async execute(payload, ctx) {
    const animals = Array.isArray(payload.animals)
      ? payload.animals as Array<{ id: string; label: string; owner_id: string | null }>
      : []
    if (animals.length === 0) return { error: 'There are no cattle in that to record' }
    if (!isUuid(payload.lease_id)) return { error: 'That lease reference is not valid' }
    if (!isDate(payload.start_date)) return { error: 'A grazing record needs a real start date' }
    const end = payload.end_date == null ? null : payload.end_date
    if (end !== null && !isDate(end)) return { error: 'That end date is not valid' }

    const supabase = db(ctx)

    // An animal already on that lease over the same dates is a repeated
    // instruction, not a second stay -- and a duplicate would be billed twice.
    const { data: existingRows } = await supabase
      .from('grazing_assignments')
      .select('animal_id, start_date, end_date')
      .eq('lease_id', payload.lease_id as string)
      .in('animal_id', animals.map(a => a.id))

    const existing = (existingRows ?? []) as Array<{ animal_id: string; start_date: string | null; end_date: string | null }>
    const clash = new Set(
      existing.filter(e => e.start_date === payload.start_date).map(e => e.animal_id))

    const fresh = animals.filter(a => !clash.has(a.id))
    if (fresh.length === 0) {
      return { error: 'Every one of those is already recorded on that lease from that date. Nothing to add.' }
    }

    const { data, error } = await supabase.from('grazing_assignments').insert(
      fresh.map(a => ({
        animal_id: a.id,
        lease_id: payload.lease_id as string,
        owner_id: a.owner_id,
        start_date: payload.start_date as string,
        end_date: end as string | null,
        notes: str(payload.notes),
      })),
    ).select('id')

    if (error) return { error: error.message }

    const rows = (data ?? []) as Array<{ id: string }>
    const skipped = animals.length - fresh.length
    return {
      confirmation:
        `${fresh.length} head on ${str(payload.lease_name) ?? 'that lease'} from ${payload.start_date}` +
        `${end ? ` to ${end}` : ', still on'}.` +
        `${skipped > 0 ? ` ${skipped} were already recorded and left alone.` : ''}`,
      table: 'grazing_assignments',
      rowId: rows.length === 1 ? rows[0].id : null,
    }
  },
}

// ─── The tank ─────────────────────────────────────────────────────────────────

/**
 * Straws bought, going into the tank.
 *
 * Usually read off an invoice that arrived by email, which is why the fields
 * are the ones a semen invoice actually carries. Matching the bull to the sire
 * library is attempted but not required -- a straw with no library entry is
 * still a straw in the tank, and refusing to record it would lose the count.
 */
const addStraws: WriteAction = {
  name: 'add_straws',
  tier: 'operations',
  description:
    'Add straws to the tank, usually from a semen invoice. ' +
    "Use for 'put 10 straws of Hot Lava in the Legacy tank at $32 each'. " +
    'Adds to the count when that bull is already in that tank rather than making a second entry.',
  input: {
    sire_name:       S('The bull, as the invoice names him.'),
    straw_count:     N('How many straws.'),
    tank_name:       S('Which tank. Defaults to the only one in use when there is just one.'),
    price_per_straw: N('Price each, if the invoice shows it.'),
    reg_number:      S('Registration or NAAB code, if shown.'),
    straw_size:      EN(['0.5cc', '0.25cc'], 'Straw size.'),
    is_sexed:        { type: 'boolean', description: 'Sexed or sorted semen.' },
    canister:        S('Canister, if known.'),
    cane:            S('Cane, if known.'),
    purchase_date:   D('Invoice date.'),
    source:          S('Who it came from.'),
    notes:           S('Anything else worth keeping.'),
  },
  required: ['sire_name', 'straw_count'],

  async prepare(input, ctx) {
    const sire = str(input.sire_name)
    if (!sire) return { error: 'Which bull?' }

    const count = num(input.straw_count)
    if (count === null || !Number.isInteger(count) || count <= 0) {
      return { error: 'How many straws? A whole number above zero.' }
    }
    if (count > 1000) return { error: `${count} straws in one go looks like a typo.` }

    const price = num(input.price_per_straw)
    if (price !== null && (price < 0 || price > 10000)) return { error: `$${price} a straw looks wrong.` }

    const when = input.purchase_date == null ? ctx.today : (str(input.purchase_date) ?? '')
    if (!isDate(when)) return { error: `"${input.purchase_date}" is not a date I can use.` }

    const supabase = createAdminClient()

    // Which tank. With one tank in use, not naming it is not ambiguous.
    let tank = str(input.tank_name)
    if (!tank) {
      const { data: tankRows } = await supabase.from('semen_inventory').select('tank_name').limit(200)
      const names = [...new Set(((tankRows ?? []) as Array<{ tank_name: string | null }>)
        .map(r => r.tank_name).filter(Boolean) as string[])]
      if (names.length === 1) tank = names[0]
      else if (names.length === 0) return { error: 'Which tank? There is nothing in inventory to infer one from.' }
      else return { error: `Which tank — ${names.join(', ')}?` }
    }

    // The bull in the library, if he is there. Not required.
    const { data: sireRows } = await supabase
      .from('sire_library').select('id, bull_name, naab_code, breed')
      .or(`bull_name.ilike.%${sire}%,naab_code.ilike.%${sire}%`).limit(4)
    const sires = (sireRows ?? []) as Array<{ id: string; bull_name: string; naab_code: string | null; breed: string | null }>
    if (sires.length > 1) {
      return { error: `"${sire}" matches more than one bull: ${sires.map(s => s.bull_name).join(', ')}. Which?` }
    }
    const librarySire = sires[0] ?? null

    // An existing row for that bull in that tank is topped up, not duplicated:
    // two rows for one bull is how a straw count stops being trustworthy.
    const { data: existingRows } = await supabase
      .from('semen_inventory')
      .select('id, sire_name, straw_count, tank_name')
      .ilike('tank_name', tank)
      .ilike('sire_name', librarySire?.bull_name ?? sire)
      .limit(2)
    const existing = (existingRows ?? []) as Array<{ id: string; sire_name: string; straw_count: number | null; tank_name: string | null }>

    const name = librarySire?.bull_name ?? sire
    const cost = price === null ? null : price * count

    return {
      summary:
        `${count} straw${count === 1 ? '' : 's'} of ${name} into ${tank}` +
        `${price !== null ? ` at ${money(price)} each (${money(cost!)})` : ''}` +
        `${existing.length === 1 ? ` — topping up ${existing[0].straw_count ?? 0} already there, to ${(existing[0].straw_count ?? 0) + count}` : ''}`,
      payload: {
        existing_id: existing.length === 1 ? existing[0].id : null,
        existing_count: existing.length === 1 ? (existing[0].straw_count ?? 0) : null,
        sire_name: name, sire_library_id: librarySire?.id ?? null,
        reg_number: str(input.reg_number) ?? librarySire?.naab_code ?? null,
        straw_count: count, tank_name: tank,
        price_per_straw: price, purchase_date: when,
        straw_size: str(input.straw_size), is_sexed: Boolean(input.is_sexed),
        canister: str(input.canister), cane: str(input.cane),
        source: str(input.source), notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    const count = num(payload.straw_count)
    if (count === null || !Number.isInteger(count) || count <= 0) return { error: 'That straw count is not valid' }
    const tank = str(payload.tank_name)
    if (!tank) return { error: 'That tank is not valid' }

    const supabase = db(ctx)

    if (isUuid(payload.existing_id)) {
      // Re-read the count rather than trusting the one in the payload: a straw
      // may have been drawn between proposing and confirming, and adding to a
      // stale number would quietly lose it.
      const { data: nowRow } = await supabase
        .from('semen_inventory').select('straw_count').eq('id', payload.existing_id as string).maybeSingle()
      const current = (nowRow as { straw_count: number | null } | null)?.straw_count ?? 0
      const { error } = await supabase
        .from('semen_inventory')
        .update({ straw_count: current + count })
        .eq('id', payload.existing_id as string)
      if (error) return { error: error.message }
      return {
        confirmation: `${count} added — ${str(payload.sire_name)} in ${tank} now reads ${current + count}.`,
        table: 'semen_inventory',
        rowId: payload.existing_id as string,
      }
    }

    const { data, error } = await supabase.from('semen_inventory').insert({
      sire_name: str(payload.sire_name)!,
      sire_library_id: isUuid(payload.sire_library_id) ? payload.sire_library_id as string : null,
      reg_number: str(payload.reg_number),
      straw_count: count,
      tank_name: tank,
      price_per_straw: num(payload.price_per_straw),
      purchase_date: isDate(payload.purchase_date) ? payload.purchase_date as string : null,
      straw_size: str(payload.straw_size),
      is_sexed: Boolean(payload.is_sexed),
      canister: str(payload.canister),
      cane: str(payload.cane),
      source: str(payload.source),
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }
    return {
      confirmation: `${count} straw${count === 1 ? '' : 's'} of ${str(payload.sire_name)} logged into ${tank}.`,
      table: 'semen_inventory',
      rowId: (data as { id: string }).id,
    }
  },
}

/**
 * Topping the tank up with liquid nitrogen.
 *
 * The nitrogen boils off whether or not anybody opens the tank, so this is a
 * calendar job rather than a response to anything visible. By the time straws
 * are warm the genetics in them are gone and no record will bring them back,
 * which is why recording the fill also sets the reminder for the next one —
 * a fill nobody books a successor for is how a tank is found empty.
 */
const recordTankService: WriteAction = {
  name: 'record_tank_service',
  tier: 'operations',
  description:
    'Record that the semen tank was filled with liquid nitrogen, and set the reminder for the next fill. ' +
    "Use for 'filled the tank today', 'nitrogen went in on the 3rd, next one in 5 months'. " +
    'Also takes an inspection.',
  input: {
    tank_name:     S('Which tank. Defaults to the only one in use when there is just one.'),
    serviced_on:   D('Day it was filled. Defaults to today.'),
    service_type:  EN(['nitrogen', 'inspection'], 'What was done. Defaults to a nitrogen fill.'),
    interval_days: N('Days until the next one is due. Defaults to whatever was used last time for this tank.'),
    vendor:        S('Who filled it.'),
    cost:          N('What it cost.'),
    notes:         S('Anything worth keeping.'),
  },
  required: [],

  async prepare(input, ctx) {
    const when = input.serviced_on == null ? ctx.today : (str(input.serviced_on) ?? '')
    if (!isDate(when)) return { error: `"${input.serviced_on}" is not a date I can use.` }
    if (when > ctx.today) return { error: 'That fill is in the future. Record it when it happens.' }

    const kind = str(input.service_type) ?? 'nitrogen'
    if (!['nitrogen', 'inspection'].includes(kind)) return { error: 'A nitrogen fill or an inspection?' }

    const supabase = createAdminClient()

    let tank = str(input.tank_name)
    if (!tank) {
      const { data: fromService } = await supabase.from('tank_service').select('tank_name').limit(50)
      const { data: fromStraws } = await supabase.from('semen_inventory').select('tank_name').limit(200)
      const names = [...new Set([
        ...((fromService ?? []) as Array<{ tank_name: string | null }>).map(r => r.tank_name),
        ...((fromStraws ?? []) as Array<{ tank_name: string | null }>).map(r => r.tank_name),
      ].filter(Boolean) as string[])]
      if (names.length === 1) tank = names[0]
      else if (names.length === 0) return { error: 'Which tank? Name it the first time.' }
      else return { error: `Which tank — ${names.join(', ')}?` }
    }

    // The interval carries forward from this tank's last fill, so it is set
    // once rather than guessed at every time.
    const { data: lastRow } = await supabase
      .from('tank_service').select('interval_days, serviced_on')
      .ilike('tank_name', tank).order('serviced_on', { ascending: false }).limit(1).maybeSingle()
    const last = lastRow as { interval_days: number | null; serviced_on: string | null } | null

    const interval = num(input.interval_days) ?? last?.interval_days ?? 150
    if (!Number.isInteger(interval) || interval < 7 || interval > 730) {
      return { error: `${interval} days between fills is not a schedule I can use. Somewhere between a week and two years.` }
    }

    const due = addDays(when, interval)
    const cost = num(input.cost)

    return {
      summary:
        `${kind === 'nitrogen' ? 'Nitrogen fill' : 'Inspection'} on ${tank}, ${when}` +
        `${cost !== null ? `, ${money(cost)}` : ''} — next due ${due}` +
        `${num(input.interval_days) === null && last?.interval_days ? ` (same ${interval}-day interval as last time)` : ` (${interval} days)`}`,
      payload: {
        tank_name: tank, service_type: kind, serviced_on: when, interval_days: interval,
        due, vendor: str(input.vendor), cost, notes: str(input.notes),
      },
    }
  },

  async execute(payload, ctx) {
    const tank = str(payload.tank_name)
    if (!tank) return { error: 'That tank is not valid' }
    if (!isDate(payload.serviced_on)) return { error: 'That service date is not valid' }
    const interval = num(payload.interval_days)
    if (interval === null || !Number.isInteger(interval) || interval < 7 || interval > 730) {
      return { error: 'That interval is not valid' }
    }

    const supabase = db(ctx)
    const { data, error } = await supabase.from('tank_service').insert({
      tank_name: tank,
      service_type: str(payload.service_type) ?? 'nitrogen',
      serviced_on: payload.serviced_on as string,
      interval_days: interval,
      vendor: str(payload.vendor),
      cost: num(payload.cost),
      notes: str(payload.notes),
    }).select('id').single()

    if (error) return { error: error.message }

    // The old reminder goes before the new one, or the tank collects one
    // reminder per fill and the list stops meaning anything.
    //
    // Matched on the title, not just the type: the title carries the tank name,
    // and filtering on type alone would clear the OTHER tank's reminder every
    // time this one was filled. One tank today, but that is not a reason to
    // write it wrong.
    const title = `Nitrogen — ${tank}`
    await supabase.from('reminders')
      .update({ is_dismissed: true, dismissed_at: new Date().toISOString() })
      .is('animal_id', null)
      .eq('reminder_type', 'tank_service')
      .eq('title', title)
      .eq('is_dismissed', false)

    const due = addDays(payload.serviced_on as string, interval)
    await supabase.from('reminders').insert({
      animal_id: null, reminder_type: 'tank_service', due_date: due,
      title,
      notes: `Last filled ${payload.serviced_on}. Every ${interval} days.`,
      is_dismissed: false,
    })

    return {
      confirmation: `Recorded. ${tank} is next due ${due}, and the reminder is set.`,
      table: 'tank_service',
      rowId: (data as { id: string }).id,
    }
  },
}

// ─── The registry ─────────────────────────────────────────────────────────────

const recordPurchase = recordPurchaseAction({ resolveAnimal, label })
const correctGrazing = correctGrazingAction({ resolveAnimal, label })

export const WRITE_ACTIONS: readonly WriteAction[] = [
  // Animals
  updateAnimal, createAnimal, recordWeight, sellAnimal, cullAnimal, deleteAnimal, recordPurchase,
  // Health
  createTreatment, createHealthEvent,
  // Reproduction
  recordBreeding, recordPregCheck, recordPregChecks, recordCalving, updateCalving, recordWeaning,
  // Grazing — what the quarterly bill is built from
  recordGrazing, moveGrazing, endGrazing, correctGrazing, createLease, setOwnership,
  // The tank
  addStraws, recordTankService,
  // Day to day
  createReminder, dismissReminder, createExpense, updateExpense,
  // Billing — drafts and reversals. Nothing here sends.
  draftQuarterlyInvoice, voidInvoice, deleteInvoice,
]

const BY_NAME = new Map(WRITE_ACTIONS.map(a => [a.name, a]))

export function findWriteAction(name: string): WriteAction | undefined {
  return BY_NAME.get(name)
}

/** `propose_update_animal` etc. The prefix is what keeps the two halves apart. */
export const proposeToolName = (action: WriteAction) => `propose_${action.name}`

export function toolSpecFor(action: WriteAction): Anthropic.Tool {
  return {
    name: proposeToolName(action),
    description:
      `${action.description} ` +
      'Returns a proposal the rancher confirms before anything is saved.',
    input_schema: {
      type: 'object',
      properties: action.input,
      required: action.required,
    },
  }
}

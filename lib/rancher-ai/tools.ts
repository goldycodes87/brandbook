import type Anthropic from '@anthropic-ai/sdk'
import { createAdminClient } from '@/lib/supabase/admin'
import { buildAllocationReport } from '@/lib/expense-allocation-report'
import { asAnimalSex, asAnimalStatus } from '@/lib/db-enums'
import { WRITE_ACTIONS, toolSpecFor } from '@/lib/rancher-ai/write-actions'
import { GESTATION_DAYS, CALVING_LEAD_DAYS } from '@/lib/preg-check-followup'
import {
  grazingForQuarter as quarterGrazingFee,
  calcOverlapDays, calcAnimalCost, calcPeriodLevelCost, getRateLabel,
} from '@/lib/lease-calculations'
import { loadOwnerHerd, loadShares } from '@/lib/animal-shares'
import { grazingCatchUp } from '@/lib/grazing-catchup'
import { grazingCredits } from '@/lib/grazing-credit'
import { lateExpenses } from '@/lib/late-expenses'
import { buildReport, OWNER_REPORTS, REPORT_KINDS, type ReportKind } from '@/lib/ranch-reports'
import { generateReportPdfBuffer } from '@/lib/generate-invoice-pdf'
import { uploadToR2 } from '@/lib/r2'
import {
  adjustEpd, AB_TRAITS, TRAIT_LABEL, TRAIT_COLUMN,
  TABLE_EDITION, TABLE_SOURCE, TABLE_URL, type AbTrait,
} from '@/lib/across-breed-epd'

/**
 * What RancherAI can actually do.
 *
 * One definition per tool, holding both the schema Claude sees and the function
 * that runs. Keeping them together is the point: a tool whose description has
 * drifted from its behaviour is worse than no tool, because the model will
 * confidently call it.
 *
 * Two rules the handlers all follow:
 *
 * 1. Return shaped data, not table rows. The model is answering a rancher, so
 *    a tool returns "P&L Cattle Co" and "due May 14", not an owner_id and an
 *    ISO timestamp it has to reason about.
 * 2. Say when the answer is empty and why. `{ animals: [] }` invites the model
 *    to invent; `{ animals: [], note: 'No owner matched "P&L"' }` does not.
 *
 * Write tools are in this file too, but every one of them returns a proposal
 * rather than performing the write — see PROPOSE_ONLY below.
 */

export interface ToolResult {
  [k: string]: unknown
}

export interface RancherTool {
  spec: Anthropic.Tool
  run: (input: Record<string, unknown>, ctx: ToolContext) => Promise<ToolResult>
}

export interface ToolContext {
  ranchId: string | null
  /** Who is asking. Written onto anything this turn creates. */
  authUserId: string
  /** Today, in the ranch's timezone, as YYYY-MM-DD. Passed in so the tools stay pure of the clock. */
  today: string
  /** Display name for the person asking — reaches the change log as the actor. */
  actorName: string
}

type DB = ReturnType<typeof createAdminClient>

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
// Number(null) and Number('') are 0, not NaN, so an absent number read back as
// a real zero. See the fuller note on num() in write-actions.ts -- here it meant
// an explicit `quarter: null` became quarter 0 instead of the current quarter.
const num = (v: unknown) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}
const money = (n: number) => `$${n.toFixed(2)}`
const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)

/** Month name → 1-12, so "May" works as well as "2026-05". */
const MONTHS = ['january','february','march','april','may','june',
                'july','august','september','october','november','december']

/**
 * Turn what a person says about time into a date range.
 * Accepts "May", "May 2027", "2026-05", "Q3", "next 30 days", or a plain range.
 */
export function resolveRange(text: string, today: string): { start: string; end: string; label: string } | null {
  const t = text.trim().toLowerCase()
  const thisYear = Number(today.slice(0, 4))

  const days = t.match(/^next\s+(\d+)\s+days?$/)
  if (days) {
    const end = new Date(`${today}T00:00:00Z`)
    end.setUTCDate(end.getUTCDate() + Number(days[1]))
    return { start: today, end: end.toISOString().slice(0, 10), label: `the next ${days[1]} days` }
  }

  // Weeks and months, because "next 12 months" is how a calving question is
  // actually asked and this used to answer it with "I could not read that as a
  // time period" — which reads as a broken assistant, not a narrow parser.
  const weeks = t.match(/^next\s+(\d+)\s+weeks?$/)
  if (weeks) {
    const end = new Date(`${today}T00:00:00Z`)
    end.setUTCDate(end.getUTCDate() + Number(weeks[1]) * 7)
    return { start: today, end: end.toISOString().slice(0, 10), label: `the next ${weeks[1]} weeks` }
  }

  const months = t.match(/^next\s+(\d+)\s+months?$/)
  if (months) {
    const end = new Date(`${today}T00:00:00Z`)
    end.setUTCMonth(end.getUTCMonth() + Number(months[1]))
    return { start: today, end: end.toISOString().slice(0, 10), label: `the next ${months[1]} months` }
  }

  if (t === 'next year' || t === 'the next year' || t === 'next 12 months') {
    const end = new Date(`${today}T00:00:00Z`)
    end.setUTCFullYear(end.getUTCFullYear() + 1)
    return { start: today, end: end.toISOString().slice(0, 10), label: 'the next 12 months' }
  }

  if (t === 'this year') {
    return { start: `${thisYear}-01-01`, end: `${thisYear}-12-31`, label: String(thisYear) }
  }

  const year = t.match(/^(\d{4})$/)
  if (year) {
    return { start: `${year[1]}-01-01`, end: `${year[1]}-12-31`, label: year[1] }
  }

  const q = t.match(/^q([1-4])(?:\s+(\d{4}))?$/)
  if (q) {
    const year = q[2] ? Number(q[2]) : thisYear
    const startMonth = (Number(q[1]) - 1) * 3
    const start = new Date(Date.UTC(year, startMonth, 1))
    const end   = new Date(Date.UTC(year, startMonth + 3, 0))
    return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10), label: `Q${q[1]} ${year}` }
  }

  const month = t.match(/^([a-z]+)(?:\s+(\d{4}))?$/)
  if (month) {
    const idx = MONTHS.indexOf(month[1])
    if (idx >= 0) {
      const year = month[2] ? Number(month[2]) : thisYear
      const start = new Date(Date.UTC(year, idx, 1))
      const end   = new Date(Date.UTC(year, idx + 1, 0))
      return {
        start: start.toISOString().slice(0, 10),
        end:   end.toISOString().slice(0, 10),
        label: `${month[1][0].toUpperCase()}${month[1].slice(1)} ${year}`,
      }
    }
  }

  const iso = t.match(/^(\d{4})-(\d{2})$/)
  if (iso) {
    const start = new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, 1))
    const end   = new Date(Date.UTC(Number(iso[1]), Number(iso[2]), 0))
    return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10), label: t }
  }

  return null
}

/**
 * Find one owner from however the rancher said their name.
 *
 * "P&L", "P and L Cattle", "Andy", "Holloman" all have to land on the right
 * row, and landing on the WRONG row is the failure that matters — it would put
 * one man's cattle on another man's bill. So an ambiguous match returns the
 * candidates instead of guessing.
 */
async function matchOwner(supabase: DB, term: string) {
  const { data } = await supabase
    .from('grazing_owners')
    .select('id, name, company_name, owner_name, email, phone, is_self')

  const owners = (data ?? []) as Array<{
    id: string; name: string | null; company_name: string | null
    owner_name: string | null; email: string | null; phone: string | null; is_self: boolean | null
  }>

  // Compared with the punctuation and spaces taken out, because "P&L",
  // "P & L" and "P and L" are one ranch with three spellings.
  const norm = (s: string) => s.toLowerCase().replace(/\band\b/g, '&').replace(/[^a-z0-9&]/g, '')
  const needle = norm(term)
  if (!needle) return { match: null, candidates: [] as typeof owners }

  const scored = owners
    .map(o => {
      const fields = [o.company_name, o.owner_name, o.name].filter(Boolean).map(f => norm(String(f)))
      if (fields.some(f => f === needle))            return { o, rank: 3 }
      if (fields.some(f => f.startsWith(needle)))    return { o, rank: 2 }
      if (fields.some(f => f.includes(needle)))      return { o, rank: 1 }
      return { o, rank: 0 }
    })
    .filter(s => s.rank > 0)
    .sort((a, b) => b.rank - a.rank)

  if (scored.length === 0) return { match: null, candidates: [] }
  // A single best rank wins; a tie is genuinely ambiguous.
  const top = scored.filter(s => s.rank === scored[0].rank)
  if (top.length === 1) return { match: top[0].o, candidates: [] }
  return { match: null, candidates: top.map(s => s.o) }
}

const ownerLabel = (o: { company_name: string | null; owner_name: string | null; name: string | null }) =>
  o.company_name || o.owner_name || o.name || 'Unnamed owner'

/**
 * `animals.owner_id` is NULL for the ranch's own cattle.
 *
 * That is the stored convention and it is load-bearing: the P&L, Schedule F
 * and home-lease-billing routes all read NULL to tell a lessor's animal from
 * one of Grant's, and lib/expense-allocation.ts already folds NULL into the
 * `is_self` owner so the money lands in one column. The column is therefore
 * left alone and resolved HERE, at the point where a person asks a question.
 *
 * Without this, find_animals(owner: "Legacy Land & Cattle (Me)") matched the
 * owner row, filtered on owner_id = that row, and answered "Nothing matched"
 * about twelve head standing in the home pasture — a confident zero, which is
 * the worst thing a herd tool can return.
 */
const ownedByRanch = (match: { id: string; is_self: boolean | null }) => Boolean(match.is_self)

/** Owner labels by id, plus the name that `owner_id` NULL stands for. */
async function ownerLabels(supabase: DB): Promise<{ byId: Map<string, string>; ranch: string }> {
  const { data } = await supabase
    .from('grazing_owners')
    .select('id, name, company_name, owner_name, is_self')

  const rows = (data ?? []) as Array<{
    id: string; name: string | null; company_name: string | null
    owner_name: string | null; is_self: boolean | null
  }>

  const self = rows.find(o => o.is_self)
  return {
    byId: new Map(rows.map(o => [o.id, ownerLabel(o)])),
    // Named rather than "the home ranch" so the answer uses the same words as
    // the owner list, the invoices and the expense splits.
    ranch: self ? ownerLabel(self) : 'the home ranch',
  }
}

// ─── Tools ────────────────────────────────────────────────────────────────────

const findAnimals: RancherTool = {
  spec: {
    name: 'find_animals',
    description:
      "Find animals in the herd. Use for questions like 'what tag numbers belong to P&L Cattle', " +
      "'how many bred heifers do I have', 'show me everything on the cull list'. " +
      'Returns tag numbers with the details that identify an animal, not full records.',
    input_schema: {
      type: 'object',
      properties: {
        owner:  { type: 'string', description: "Owner name as the rancher said it, e.g. 'P&L', 'Andy Holloman'. Omit for the whole herd." },
        status: { type: 'string', enum: ['active', 'sold', 'deceased', 'transferred', 'harvested'], description: 'Defaults to active.' },
        sex:    { type: 'string', description: "e.g. 'cow', 'heifer', 'bull', 'steer'." },
        on_cull_list: { type: 'boolean', description: 'Only animals flagged for culling.' },
        tag:    { type: 'string', description: 'A specific tag number, or part of one.' },
        limit:  { type: 'number', description: 'Default 50, max 200.' },
      },
    },
  },
  async run(input) {
    const supabase = createAdminClient()
    let ownerId: string | null = null
    let ownerName = ''
    let ownerIsRanch = false

    if (str(input.owner)) {
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { animals: [], note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { animals: [], note: `No owner matches "${str(input.owner)}"` }
      }
      ownerId = match.id
      ownerName = ownerLabel(match)
      ownerIsRanch = ownedByRanch(match)
    }

    const limit = Math.min(Math.max(num(input.limit) ?? 50, 1), 200)

    // A named tag searches the whole book; everything else defaults to what is
    // on the ground.
    //
    // This used to force status=active always, so asking after a specific tag
    // that had been sold came back "Nothing matched those filters" — which
    // reads as "no such animal". Steer #77 was sold, and that is exactly what
    // happened: find_animals said he did not exist while animal_detail found
    // him in the same breath. Somebody asking about one tag by number wants
    // that animal whatever became of it.
    const askedStatus = asAnimalStatus(str(input.status))
    const byTag = Boolean(str(input.tag))

    let q = supabase
      .from('animals')
      .select('tag_number, name, sex, breed, dob, status, ear_tag_color, cull_flagged_at, cull_reason, owner_id')
      .order('tag_number')
      .limit(limit)

    if (askedStatus)           q = q.eq('status', askedStatus)
    else if (!byTag)           q = q.eq('status', 'active')

    // The ranch's own animals carry owner_id NULL, so asking for them by name
    // has to take both. See ownedByRanch.
    if (ownerId && ownerIsRanch) q = q.or(`owner_id.is.null,owner_id.eq.${ownerId}`)
    else if (ownerId)            q = q.eq('owner_id', ownerId)
    const wantedSex = asAnimalSex(str(input.sex).toLowerCase())
    if (wantedSex)             q = q.eq('sex', wantedSex)
    if (input.on_cull_list)    q = q.not('cull_flagged_at', 'is', null)
    if (str(input.tag))        q = q.ilike('tag_number', `%${str(input.tag)}%`)

    const { data, error } = await q
    if (error) return { error: error.message }

    const rows = (data ?? []) as Array<Record<string, unknown>>
    const labels = await ownerLabels(supabase)

    return {
      count: rows.length,
      owner: ownerName || 'the whole herd',
      animals: rows.map(a => ({
        tag:    a.tag_number,
        name:   a.name || null,
        sex:    a.sex,
        breed:  a.breed,
        dob:    a.dob,
        // Returned so a sold or harvested animal cannot be read back as if it
        // were still on the ground.
        status: a.status,
        tag_color: a.ear_tag_color,
        // Named on every row, so "whose cow is this" never needs a second call
        // and a ranch-owned animal reads as owned rather than as a blank.
        owner: a.owner_id ? (labels.byId.get(a.owner_id as string) ?? 'unknown owner') : labels.ranch,
        on_cull_list: Boolean(a.cull_flagged_at),
        cull_reason:  a.cull_reason || null,
      })),
      note: rows.length === 0 ? 'Nothing matched those filters.' : undefined,
      truncated: rows.length === limit ? `Showing the first ${limit}.` : undefined,
    }
  },
}

const calvingSchedule: RancherTool = {
  spec: {
    name: 'calving_schedule',
    description:
      "Which cows are due to calve in a period. Use for 'which cows are due in May', " +
      "'what's calving in the next 30 days'. Reads confirmed pregnancies and their expected calving dates.",
    input_schema: {
      type: 'object',
      properties: {
        when: { type: 'string', description: "How the rancher said it: 'May', 'May 2027', 'Q2', 'next 30 days', '2027-05'." },
        owner: { type: 'string', description: 'Limit to one owner. Optional.' },
      },
      required: ['when'],
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const range = resolveRange(str(input.when), ctx.today)
    if (!range) return { note: `I could not read "${str(input.when)}" as a time period. Try a month, a quarter, or "next 30 days".` }

    const { data, error } = await supabase
      .from('reproduction_events')
      // animals! names the foreign key. reproduction_events points at animals
      // four times -- animal_id, sire_id, calf_id, donor_dam_id -- so a bare
      // animals(...) is ambiguous and PostgREST refuses the whole query with
      // PGRST201. The dam is the one being asked about here.
      .select('expected_calving_date, event_date, preg_check_result, breed_method, sire_name_text, animal_id, animals!reproduction_events_animal_id_fkey(tag_number, name, owner_id, status)')
      .not('expected_calving_date', 'is', null)
      .gte('expected_calving_date', range.start)
      .lte('expected_calving_date', range.end)
      .order('expected_calving_date')

    if (error) return { error: error.message }

    // Via `unknown`: PostgREST models the to-one animals join as an array.
    const rows = (data ?? []) as unknown as Array<{
      expected_calving_date: string; preg_check_result: string | null
      breed_method: string | null; sire_name_text: string | null
      animals: { tag_number: string; name: string | null; owner_id: string | null; status: string } | null
    }>

    let ownerId: string | null = null
    let ownerName = ''
    let ownerIsRanch = false
    if (str(input.owner)) {
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { due: [], note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { due: [], note: `No owner matches "${str(input.owner)}"` }
      }
      ownerId = match.id
      ownerName = ownerLabel(match)
      ownerIsRanch = ownedByRanch(match)
    }

    // A sold or dead cow's old due date is not news.
    const live = rows.filter(r => r.animals && r.animals.status === 'active')
    // NULL owner_id is the ranch's own, so "what of mine is due" has to take it.
    const scoped = ownerId
      ? live.filter(r => (r.animals?.owner_id ?? null) === ownerId || (ownerIsRanch && !r.animals?.owner_id))
      : live

    return {
      period: range.label,
      owner: ownerName || undefined,
      count: scoped.length,
      due: scoped.map(r => ({
        tag:  r.animals?.tag_number,
        name: r.animals?.name || null,
        due:  r.expected_calving_date,
        preg_check: r.preg_check_result,
        bred_by: r.breed_method,
        sire: r.sire_name_text || null,
      })),
      note: scoped.length === 0 ? `Nothing is due in ${range.label}.` : undefined,
    }
  },
}

type InvoiceLine = { description?: string | null; amount?: number | null; quantity?: number | null; unit_price?: number | null; is_header?: boolean }

type InvoiceRow = {
  invoice_number: string | null
  status: string | null
  invoice_quarter: number | null
  expense_quarter: number | null
  expense_year: number | null
  period_start: string | null
  period_end: string | null
  total_amount: number | null
  line_items: unknown
}

/** The grazing fee is the first line on a quarterly invoice and starts with this word. */
const GRAZING_LINE = /^grazing/i

/**
 * An owner's grazing fee for a quarter — head count times the contract rate,
 * times three months.
 *
 * It has to be read separately from the expense shares because it is not an
 * expense: the quarterly generator computes it from grazing_contracts and
 * writes it straight into invoices.line_items, so it never appears in
 * expense_allocations and buildAllocationReport cannot see it.
 *
 * That gap is not academic. owner_bill reported only the allocation side, the
 * assistant read Doug's $1,429.65 invoice as $529.65, concluded he was never
 * charged the $50/head/month he has been paying since June, and filed it as a
 * billing bug. Nothing was wrong with the billing. The tool simply could not
 * see the biggest line on the page.
 */
async function grazingForQuarter(
  supabase: DB,
  owner: { id: string; label: string; is_self: boolean | null },
  quarter: number,
  year: number,
  invoices: InvoiceRow[],
): Promise<ToolResult> {
  const period = `Q${quarter} ${year}`

  // The ranch does not bill itself, so there is no fee to look for and an
  // empty answer here would read as a missing charge.
  if (owner.is_self) {
    return { for_period: period, status: 'not billed', why: `${owner.label} is the ranch itself — it pays no grazing fee.` }
  }

  // Grazing is billed a quarter ahead, so the invoice carrying Q4's grazing is
  // the one whose PERIOD is Q4 — not the one whose expense quarter is.
  const billed = invoices
    .filter(i => i.invoice_quarter === quarter && (i.period_start ?? '').slice(0, 4) === String(year))
    .flatMap(i =>
      (Array.isArray(i.line_items) ? (i.line_items as InvoiceLine[]) : [])
        .filter(l => !l.is_header && GRAZING_LINE.test(String(l.description ?? '')))
        .map(l => ({
          amount:   money(Number(l.amount) || 0),
          head:     l.quantity ?? null,
          rate:     l.unit_price != null ? `${money(Number(l.unit_price))}/head/month` : null,
          status:   i.status,
          invoice:  i.invoice_number,
          as_billed: l.description ?? null,
        })),
    )

  if (billed.length > 0) {
    return { for_period: period, status: 'billed', charges: billed }
  }

  // Nothing billed yet — say what it would come to, so "no grazing on this
  // invoice" can be told apart from "nobody has raised the invoice".
  const { data: contract } = await supabase
    .from('grazing_contracts')
    .select('rate_per_head_month')
    .eq('owner_id', owner.id)
    .eq('is_active', true)
    .maybeSingle()

  const rate = Number((contract as { rate_per_head_month: number | null } | null)?.rate_per_head_month ?? 0)
  if (rate <= 0) {
    return {
      for_period: period,
      status: 'no rate set',
      why: `${owner.label} has no active grazing contract with a per-head rate, so nothing would be charged. Set one in Settings → Grazing.`,
    }
  }

  // The same herd the invoice generator bills: wholly-owned plus share-held,
  // each carrying its fraction. Asking animals.owner_id alone would quote a
  // figure the invoice then disagrees with.
  const { start, end } = quarterBounds(quarter, year)
  const animals = await loadOwnerHerd(supabase, owner.id, end)
  const q = quarterGrazingFee(animals, rate, start, end)

  return {
    for_period:  period,
    status:      'not billed yet',
    rate:        `${money(rate)}/head/month`,
    would_be:    money(q.total),
    head_count:  q.fullUnits === q.head
      ? `${q.head} head`
      : `${q.fullUnits} full units of ${q.head} head` +
        (q.pairCalves ? `, ${q.pairCalves} pair calf${q.pairCalves === 1 ? '' : 's'} billing with their dams` : '') +
        (q.partCharges.length ? `, ${q.partCharges.length} billed part of the quarter` : '') +
        (q.partShares.length ? `, ${q.partShares.length} owned in part` : ''),
    // Every head that is not a whole unit is named. A head count of "9 full
    // units of 10 head" with no account of the tenth is the sort of answer
    // that sends somebody hunting for a bug.
    part_quarter: q.partCharges.length
      ? q.partCharges.map(p =>
          `${p.label} ${p.reason === 'weaned' ? 'weaned' : 'joined the herd'} ${p.from} — ` +
          `${p.months} of 3 months, ${money(p.amount)}`)
      : undefined,
    owned_in_part: q.partShares.length
      ? q.partShares.map(p =>
          `${p.label} — ${(p.share * 100).toFixed(0)}% share, owned jointly, ${money(p.amount)} for the quarter`)
      : undefined,
    why: `No invoice has been raised carrying ${period} grazing. At today's head count it would be ${money(q.total)}.`,
  }
}

/** Calendar bounds of a quarter, as the invoice generator reckons them. */
function quarterBounds(quarter: number, year: number): { start: string; end: string } {
  const startMonth = (quarter - 1) * 3
  const start = new Date(Date.UTC(year, startMonth, 1))
  const end   = new Date(Date.UTC(year, startMonth + 3, 0))
  return { start: start.toISOString().slice(0, 10), end: end.toISOString().slice(0, 10) }
}

/** Money that may be owed the other way. */
const signed = (n: number) => (n < 0 ? `-${money(-n)}` : money(n))

const ownerBill: RancherTool = {
  spec: {
    name: 'owner_bill',
    description:
      "What an owner owes for a quarter, as it stands right now. Use for 'how much is the expected bill " +
      "for Q3 for Andy Holloman'. Returns BOTH halves of the bill: the grazing fee " +
      '(head count times the per-head-month rate — billed a quarter ahead) and the share of ranch ' +
      'expenses, which are billed a quarter behind, plus any grazing credit for an animal that left ' +
      'partway through a quarter already paid for, and any late expense entered after its own quarter ' +
      'was invoiced. Separates what has been invoiced from what is ' +
      'still pending, because pending can still change.',
    input_schema: {
      type: 'object',
      properties: {
        owner:   { type: 'string', description: 'Owner name as the rancher said it.' },
        quarter: { type: 'number', description: '1-4. Defaults to the quarter we are in.' },
        year:    { type: 'number', description: 'Four digits. Defaults to this year.' },
      },
      required: ['owner'],
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const { match, candidates } = await matchOwner(supabase, str(input.owner))
    if (!match) {
      return candidates.length
        ? { note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
        : { note: `No owner matches "${str(input.owner)}"` }
    }

    const todayMonth = Number(ctx.today.slice(5, 7))
    const quarter = num(input.quarter) ?? Math.floor((todayMonth - 1) / 3) + 1
    const year    = num(input.year)    ?? Number(ctx.today.slice(0, 4))

    // Every live invoice this owner has, read once and used for both the
    // grazing lookup and the list below. Voided ones are left out — they are
    // superseded paper, and showing one next to its replacement reads as a
    // double charge.
    const { data: invoiceRows } = await supabase
      .from('invoices')
      .select('invoice_number, status, invoice_quarter, expense_quarter, expense_year, ' +
              'period_start, period_end, total_amount, line_items')
      .eq('owner_id', match.id)
      .neq('status', 'void')
      .order('period_start')

    const invoices = (invoiceRows ?? []) as unknown as InvoiceRow[]

    const grazing = await grazingForQuarter(
      supabase,
      { id: match.id, label: ownerLabel(match), is_self: match.is_self },
      quarter, year, invoices,
    )

    // What earlier quarters turned out to be worth once a calf was weaned or
    // an animal arrived after their invoice had gone out. Computed by the same
    // function the invoice generator uses, so this cannot quote a figure the
    // bill then disagrees with. It appears on the NEXT invoice raised.
    const { data: rateRow } = await supabase
      .from('grazing_contracts')
      .select('rate_per_head_month')
      .eq('owner_id', match.id)
      .eq('is_active', true)
      .maybeSingle()
    const theirRate = Number((rateRow as { rate_per_head_month: number | null } | null)?.rate_per_head_month ?? 0)

    // Reaches through the quarter being asked about, so a calf weaned in
    // February shows when the question is asked in March.
    const nextQStart = quarter === 4 ? `${year + 1}-01-01` : `${year}-${String(quarter * 3 + 1).padStart(2, '0')}-01`
    const catchUp = theirRate > 0 && !match.is_self
      ? await grazingCatchUp(supabase, match.id, nextQStart, theirRate)
      : []
    const catchUpTotal = Math.round(catchUp.reduce((t, l) => t + (Number(l.amount) || 0), 0) * 100) / 100

    // Paid ahead for an animal that then left.
    const credits = match.is_self ? [] : await grazingCredits(supabase, match.id, nextQStart)
    const creditTotal = Math.round(credits.reduce((t, l) => t + (Number(l.amount) || 0), 0) * 100) / 100
    const creditBlock = credits.length
      ? {
          total: signed(creditTotal),
          why: 'Grazing was paid ahead for these and they left partway through. It comes off the next ' +
               'invoice raised. Grazing only: hay and other costs are billed behind, by days actually here.',
          lines: credits.map(l => `${l.description} — ${signed(Number(l.amount) || 0)}`),
        }
      : undefined

    // Entered after its quarter was invoiced, so it goes on the next one. Only
    // quarters BEFORE the one asked about: this quarter's own are in `expenses`.
    const late = match.is_self ? null : await lateExpenses(supabase, match.id, { quarter, year })
    const lateBlock = late && late.rows.length
      ? {
          total: signed(late.total),
          why: `Dated in ${late.quarters.join(' and ')}, but entered after that quarter's invoice had ` +
               'gone out. It goes on the next invoice raised, in its own section.',
          lines: late.lines.filter(l => !l.is_header && !l.is_subtotal)
            .map(l => `${l.description} — ${signed(l.amount)}`),
        }
      : undefined

    // Invoices that touch this quarter from either side, so the whole-invoice
    // totals are visible and a section subtotal can never be mistaken for one.
    const touching = invoices
      .filter(i =>
        (i.invoice_quarter === quarter && (i.period_start ?? '').slice(0, 4) === String(year)) ||
        (i.expense_quarter === quarter && i.expense_year === year % 100),
      )
      .map(i => {
        const lines = Array.isArray(i.line_items) ? (i.line_items as InvoiceLine[]) : []
        const hasGrazing = lines.some(l => !l.is_header && GRAZING_LINE.test(String(l.description ?? '')))
        return {
          invoice: i.invoice_number,
          status:  i.status,
          covers: [
            hasGrazing ? `Q${i.invoice_quarter} ${(i.period_start ?? '').slice(0, 4)} grazing` : null,
            i.expense_quarter ? `Q${i.expense_quarter} 20${String(i.expense_year).padStart(2, '0')} expenses` : null,
          ].filter(Boolean).join(' + ') || null,
          // The WHOLE invoice. A section subtotal read as the total is how
          // $1,429.65 got reported as $529.65.
          invoice_total: money(Number(i.total_amount) || 0),
        }
      })

    const report = await buildAllocationReport(supabase, { quarter, year, ownerId: match.id })
    const summary = report.owners.find(o => o.owner_id === match.id)

    // A catch-up is for the quarters BEHIND this one, so it is most often asked
    // about a quarter with no expenses allocated yet — which is exactly this
    // branch. Leaving it out here hid Doug's $365.21 in the one place the
    // question gets asked.
    const catchUpBlock = catchUp.length
      ? {
          total: money(catchUpTotal),
          why: 'Grazing is billed a quarter ahead, so these became billable after that ' +
               "quarter's invoice had gone out. They will appear on the next invoice raised.",
          lines: catchUp.map(l => `${l.description} — ${money(Number(l.amount) || 0)}`),
        }
      : undefined

    if (!summary) {
      return {
        owner: ownerLabel(match),
        period: `Q${quarter} ${year}`,
        grazing,
        expenses: { note: `No ranch expenses are allocated to ${ownerLabel(match)} for Q${quarter} ${year} yet.` },
        catch_up_owed: catchUpBlock,
        grazing_credit: creditBlock,
        late_expenses: lateBlock,
        invoices: touching.length ? touching : undefined,
      }
    }

    const mine = report.rows.filter(r => r.owner_id === match.id)

    // Vendor is read here rather than threaded through buildAllocationReport,
    // which the owner portal also renders -- the split arithmetic has no
    // business knowing who sold the hay, and this keeps that file untouched.
    const vendors = new Map<string, string | null>()
    const ids = [...new Set(mine.map(r => r.expense_id))]
    if (ids.length) {
      const { data } = await supabase
        .from('lease_expenses')
        .select('id, vendor')
        .in('id', ids)
      for (const e of (data ?? []) as Array<{ id: string; vendor: string | null }>) {
        vendors.set(e.id, e.vendor)
      }
    }

    // Grazing and expenses are deliberately separate objects rather than four
    // bare money fields at the top. A flat `total` that silently meant
    // "expenses only" is what got read as the whole bill.
    const grazingBilled = Array.isArray(grazing.charges)
      ? (grazing.charges as Array<{ amount: string }>)
          .reduce((s, c) => s + (Number(String(c.amount).replace(/[^0-9.-]/g, '')) || 0), 0)
      : 0

    return {
      owner:  ownerLabel(match),
      period: `Q${quarter} ${year}`,
      grazing,
      expenses: {
        pending:  money(summary.pending),
        invoiced: money(summary.invoiced),
        paid:     money(summary.paid),
        total:    money(summary.total),
      },
      // Owed, but not on any invoice yet: it lands on the next one raised.
      // Left out of the figures above because nothing has been billed, and
      // shown here because "what does Doug owe" is wrong without it.
      catch_up_owed: catchUpBlock,
      grazing_credit: creditBlock,
      late_expenses: lateBlock,
      bill_total: signed(summary.total + grazingBilled + catchUpTotal + creditTotal + (late?.total ?? 0)),
      how_it_works:
        `Q${quarter} grazing is charged ahead on the Q${quarter} invoice; Q${quarter} expenses are ` +
        'charged behind, on the NEXT quarter\'s invoice. One invoice therefore carries two different ' +
        'quarters, which is why its total is larger than either half.',
      // The model should be able to say WHAT the bill is made of, not just how big.
      lines: mine
        .map(r => ({
          date: r.expense_date,
          what: r.description,
          vendor: vendors.get(r.expense_id) ?? null,
          category: r.category_name,
          this_owners_share: money(r.amount),
          whole_expense: money(r.expense_total),
          how_split: r.share_note,
          status: r.status,
          invoice: r.invoice_number,
        })),
      invoices: touching.length ? touching : undefined,
      caveat: summary.pending > 0
        ? 'Pending shares are calculated live and can still move as expenses are added or animals change hands.'
        : undefined,
    }
  },
}

/**
 * Where cattle have stood, and when.
 *
 * There was no way to read this. The only window onto grazing was whether a
 * stay is open RIGHT NOW, inferred from what end_grazing refused — so the
 * assistant guessed, and guessed wrong twice in one report: it said two animals
 * had no open assignment on the home place when both did, and counted eleven
 * head double-booked when it was all twelve.
 *
 * The overlap check is the point of it. Twelve head were put onto the Marissa
 * lease in October and nobody closed their stay on Burgess, so each grazed two
 * leases for thirty-three days and both owners' share of the quarter was
 * inflated. Nothing in the system said so. Now a single call does.
 */
const grazingHistory: RancherTool = {
  spec: {
    name: 'grazing_history',
    description:
      'Where cattle have grazed and when — every stay, not just the open one. ' +
      "Use for 'where has #45 been this year', 'who is on Samelson', 'what was on the home place in " +
      "October', and ALWAYS before proposing a move, so the dates line up with what is on record. " +
      'Reports any animal recorded on two leases at the same time, which is a fault worth raising: ' +
      'it counts its days twice and inflates its owner’s share of the quarter.',
    input_schema: {
      type: 'object',
      properties: {
        tag:           { type: 'string', description: 'One animal by tag number. Optional.' },
        ear_tag_color: { type: 'string', description: 'Which one, when a tag number is shared.' },
        lease:         { type: 'string', description: 'One lease by name. Optional.' },
        owner:         { type: 'string', description: 'One owner, as the rancher says it. Optional.' },
        when:          { type: 'string', description: "Period to cover: 'Q4', 'October', '2026-10', 'next 30 days'. Omit for everything on file." },
        open_only:     { type: 'boolean', description: 'Only stays that have not ended. Default false.' },
      },
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const labels = await ownerLabels(supabase)

    let range: { start: string; end: string; label: string } | null = null
    if (str(input.when)) {
      range = resolveRange(str(input.when), ctx.today)
      if (!range) return { note: `I could not read "${str(input.when)}" as a time period.` }
    }

    let animalId: string | null = null
    let animalName = ''
    if (str(input.tag)) {
      const tag = str(input.tag).replace(/^#/, '')
      let q = supabase.from('animals').select('id, tag_number, ear_tag_color').ilike('tag_number', tag)
      if (str(input.ear_tag_color)) q = q.ilike('ear_tag_color', str(input.ear_tag_color))
      const { data } = await q
      const hits = (data ?? []) as Array<{ id: string; tag_number: string; ear_tag_color: string | null }>
      if (hits.length === 0) return { note: `No animal matching "${str(input.tag)}".` }
      if (hits.length > 1) {
        return {
          note: `More than one animal wears #${tag}. Which colour?`,
          candidates: hits.map(h => `#${h.tag_number}${h.ear_tag_color ? ` ${h.ear_tag_color}` : ''}`),
        }
      }
      animalId = hits[0].id
      animalName = `#${hits[0].tag_number}${hits[0].ear_tag_color ? ` ${hits[0].ear_tag_color}` : ''}`
    }

    let leaseId: string | null = null
    let leaseName = ''
    if (str(input.lease)) {
      const { data } = await supabase.from('leases').select('id, property_name')
      const leases = (data ?? []) as Array<{ id: string; property_name: string | null }>
      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
      const needle = norm(str(input.lease))
      const hits = leases.filter(l => norm(l.property_name ?? '').includes(needle))
      if (hits.length === 0) {
        return { note: `No lease matching "${str(input.lease)}". There is: ${leases.map(l => l.property_name).filter(Boolean).join(', ')}.` }
      }
      if (hits.length > 1) return { note: `"${str(input.lease)}" matches: ${hits.map(l => l.property_name).join(', ')}. Which?` }
      leaseId = hits[0].id
      leaseName = hits[0].property_name ?? ''
    }

    let ownerId: string | null = null
    let ownerName = ''
    let ownerIsRanch = false
    if (str(input.owner)) {
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { note: `No owner matches "${str(input.owner)}"` }
      }
      ownerId = match.id
      ownerName = ownerLabel(match)
      ownerIsRanch = ownedByRanch(match)
    }

    let q = supabase
      .from('grazing_assignments')
      // leases! names the foreign key. grazing_assignments points at leases TWICE --
      // lease_id and moved_from_lease_id -- so a bare leases(...) is ambiguous and
      // PostgREST refuses the whole query with PGRST201, which is exactly how this
      // tool failed on every call the day after it shipped. This is the lease they are ON.
      .select('id, animal_id, lease_id, start_date, end_date, owner_id, removal_reason, ' +
              'animals(tag_number, ear_tag_color, sex, weaning_date, owner_id, status), ' +
              'leases!grazing_assignments_lease_id_fkey(property_name)')
      .order('start_date', { ascending: false })
      .limit(500)

    if (animalId)       q = q.eq('animal_id', animalId)
    if (leaseId)        q = q.eq('lease_id', leaseId)
    if (input.open_only) q = q.is('end_date', null)
    // The window test is "did the stay overlap it", not "did it start in it" —
    // a stay that began in July and is still open was there in December.
    if (range) {
      q = q.lte('start_date', range.end).or(`end_date.is.null,end_date.gte.${range.start}`)
    }

    const { data, error } = await q
    if (error) return { error: error.message }

    type Row = {
      id: string; animal_id: string; lease_id: string | null
      start_date: string; end_date: string | null; owner_id: string | null; removal_reason: string | null
      animals: { tag_number: string; ear_tag_color: string | null; sex: string | null; weaning_date: string | null; owner_id: string | null; status: string | null } | null
      leases: { property_name: string | null } | null
    }
    let rows = (data ?? []) as unknown as Row[]

    if (ownerId) {
      rows = rows.filter(r => {
        const key = r.owner_id ?? r.animals?.owner_id ?? null
        return key === ownerId || (ownerIsRanch && key === null)
      })
    }

    const shown = (r: Row) =>
      `#${r.animals?.tag_number}${r.animals?.ear_tag_color ? ` ${r.animals.ear_tag_color}` : ''}`

    // Two stays on different leases covering the same day. This is a fault, not
    // a quirk: the animal's days are counted on both, so its owner pays twice
    // over for that stretch and everybody else's share is diluted.
    const overlaps: string[] = []
    const byAnimal = new Map<string, Row[]>()
    for (const r of rows) {
      byAnimal.set(r.animal_id, [...(byAnimal.get(r.animal_id) ?? []), r])
    }
    for (const stays of byAnimal.values()) {
      for (let i = 0; i < stays.length; i++) {
        for (let j = i + 1; j < stays.length; j++) {
          const a = stays[i], b = stays[j]
          if (a.lease_id === b.lease_id) continue
          const aEnd = a.end_date ?? '9999-12-31'
          const bEnd = b.end_date ?? '9999-12-31'
          // Touching at a single date is a move, not an overlap: the last day on
          // one lease IS the first day on the next.
          if (a.start_date < bEnd && b.start_date < aEnd) {
            overlaps.push(
              `${shown(a)} is on ${a.leases?.property_name} (${a.start_date} to ${a.end_date ?? 'still on'}) ` +
              `and ${b.leases?.property_name} (${b.start_date} to ${b.end_date ?? 'still on'}) at the same time`,
            )
          }
        }
      }
    }

    return {
      period: range?.label ?? 'everything on file',
      animal: animalName || undefined,
      lease:  leaseName || undefined,
      owner:  ownerName || undefined,
      count:  rows.length,
      stays: rows.map(r => ({
        animal: shown(r),
        animal_status: r.animals?.status,
        lease:  r.leases?.property_name ?? 'unknown lease',
        from:   r.start_date,
        to:     r.end_date ?? 'still on',
        days:   Math.max(0, Math.round(
          (new Date(`${r.end_date ?? ctx.today}T00:00:00Z`).getTime()
            - new Date(`${r.start_date}T00:00:00Z`).getTime()) / 86400000)),
        // Whose it was on that grass, which is what the bill uses — not whose
        // it is today.
        owner_then: r.owner_id
          ? (labels.byId.get(r.owner_id) ?? 'unknown owner')
          : (r.animals?.owner_id ? (labels.byId.get(r.animals.owner_id) ?? 'unknown owner') : labels.ranch),
        came_off_because: r.removal_reason || undefined,
        // A calf on its dam bills as one unit with her and adds no days of its
        // own, so a stay that looks uncounted may be correct.
        pair_calf: r.animals?.sex?.toLowerCase() === 'calf' && !r.animals?.weaning_date ? true : undefined,
      })),
      double_booked: overlaps.length
        ? {
            note: 'These are recorded on two leases at once. Their days count twice, which inflates ' +
                  'that owner’s share of the quarter. Worth raising before any new move is proposed.',
            rows: [...new Set(overlaps)],
          }
        : undefined,
      note: rows.length === 0 ? 'No grazing on record for that.' : undefined,
      truncated: rows.length === 500 ? 'Only the 500 most recent stays are listed.' : undefined,
    }
  },
}

/**
 * What a stretch of somebody else's grass will cost.
 *
 * The other direction of money from owner_bill: this is what the RANCH owes a
 * landowner, not what an owner owes the ranch. They are different rates on
 * different bases — Samelson and Vandermiller are $30/head, Marissa is $1/head
 * /day, the home place is $30/head/month — and reading one as the other is an
 * easy and expensive mistake.
 *
 * Asked before the cattle move, so the money can be put aside: "if I run
 * twenty head on Samelson from 5 January and pull them 15 March, what do I owe
 * Linda?" Several stretches in one answer, because a season is usually on,
 * off, and back on again.
 *
 * Writes NOTHING. No grazing record is created, nothing is scheduled, and the
 * herd is not touched — it is arithmetic on dates the rancher is still
 * thinking about.
 */
const leaseEstimate: RancherTool = {
  spec: {
    name: 'lease_estimate',
    description:
      'What the ranch will OWE A LANDOWNER for running cattle on their ground over dates that have ' +
      "not happened yet. Use for 'what will Samelson cost me if I put 20 head on in January and pull " +
      "them in March', 'how much should I set aside for Marissa'. Takes several stretches at once, " +
      'for cattle going on and coming off and going back. ' +
      'This is money the ranch PAYS OUT — the opposite direction from owner_bill, which is what an ' +
      'owner owes the ranch. It is an estimate only: nothing is recorded, no cattle are moved, and ' +
      'no grazing record is created.',
    input_schema: {
      type: 'object',
      properties: {
        lease: { type: 'string', description: "Whose ground, e.g. 'Samelson', 'Marissa'." },
        periods: {
          type: 'array',
          description: 'Each stretch the cattle are on. Several for a season that comes and goes.',
          items: {
            type: 'object',
            properties: {
              start: { type: 'string', description: 'First day on, YYYY-MM-DD.' },
              end:   { type: 'string', description: 'Last day on, YYYY-MM-DD. Leave out for an open-ended stretch and give `through`.' },
              head:  { type: 'number', description: 'How many head. Omit to use the number currently on the place.' },
            },
            required: ['start'],
          },
        },
        through: { type: 'string', description: 'Reckon an open-ended stretch up to this date, YYYY-MM-DD.' },
        head:    { type: 'number', description: 'Head count for every stretch that does not name its own.' },
      },
      required: ['lease', 'periods'],
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()

    const term = str(input.lease)
    const { data: leaseRows } = await supabase
      .from('leases')
      .select('id, property_name, landowner_name, rate_type, rate_per_head, rate_per_acre, ' +
              'rate_per_aum, flat_rate, acreage, is_home_ranch')
    const leases = (leaseRows ?? []) as unknown as Array<{
      id: string; property_name: string | null; landowner_name: string | null
      rate_type: string | null; rate_per_head: number | null; rate_per_acre: number | null
      rate_per_aum: number | null; flat_rate: number | null; acreage: number | null
      is_home_ranch: boolean | null
    }>
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
    const hits = leases.filter(l => norm(l.property_name ?? '').includes(norm(term)))
    if (hits.length === 0) {
      return { note: `No lease matching "${term}". There is: ${leases.map(l => l.property_name).filter(Boolean).join(', ')}.` }
    }
    if (hits.length > 1) return { note: `"${term}" matches: ${hits.map(l => l.property_name).join(', ')}. Which?` }
    const lease = hits[0]

    const rateType = lease.rate_type
    const perHead  = Number(lease.rate_per_head) || 0
    const perAcre  = Number(lease.rate_per_acre) || 0
    const perAum   = Number(lease.rate_per_aum)  || 0
    const flat     = Number(lease.flat_rate)     || 0
    const acreage  = Number(lease.acreage)       || 0

    if (!rateType) {
      return { note: `${lease.property_name} has no rate set, so there is nothing to reckon with. Add one first.` }
    }
    // per_acre and flat do not vary with head, and per_acre needs an acreage.
    if (rateType === 'per_acre' && acreage <= 0) {
      return {
        note: `${lease.property_name} is priced per acre but has no acreage recorded, so it would ` +
              'come to nothing. Put the acreage on the lease, or correct the rate type.',
      }
    }

    // How many head to reckon with, when a stretch does not say.
    const { count: onNow } = await supabase
      .from('grazing_assignments')
      .select('id', { count: 'exact', head: true })
      .eq('lease_id', lease.id)
      .is('end_date', null)

    const defaultHead = num(input.head) ?? (onNow ?? 0)

    const raw = Array.isArray(input.periods) ? input.periods : []
    if (raw.length === 0) return { note: 'Give at least one stretch — a start date, and an end date if you have one.' }

    const through = str(input.through)
    if (through && !isDate(through)) return { note: `"${through}" is not a date I can use. YYYY-MM-DD.` }

    const rows: Array<Record<string, unknown>> = []
    let total = 0

    for (const p of raw as Array<Record<string, unknown>>) {
      const start = str(p.start)
      if (!isDate(start)) return { note: `"${p.start}" is not a date I can use. YYYY-MM-DD.` }

      const endGiven = str(p.end)
      if (endGiven && !isDate(endGiven)) return { note: `"${p.end}" is not a date I can use. YYYY-MM-DD.` }
      const end = endGiven || through
      if (!end) {
        return { note: `The stretch from ${start} has no end date. Give one, or pass \`through\` to reckon it up to a date.` }
      }
      if (end < start) return { note: `That stretch ends before it starts — ${start} to ${end}.` }

      const head = num(p.head) ?? defaultHead
      if (head <= 0) {
        return { note: `How many head for the stretch from ${start}? Nothing is on ${lease.property_name} right now, so there is no count to borrow.` }
      }

      const days = calcOverlapDays(start, end, start, end)

      // Per-head bases multiply by the count; per-acre and flat do not care
      // how many are standing on it.
      const perAnimal = calcAnimalCost(days, 'cow', rateType, rateType === 'per_aum' ? perAum : perHead)
      const periodLevel = calcPeriodLevelCost(days, rateType, rateType === 'per_acre' ? perAcre : flat, acreage)
      const cost = Math.round((perAnimal * head + periodLevel) * 100) / 100
      total += cost

      rows.push({
        from: start,
        to: end,
        days,
        head: periodLevel > 0 && perAnimal === 0 ? 'not charged by head' : head,
        cost: money(cost),
      })
    }

    return {
      lease: lease.property_name,
      landowner: lease.landowner_name ?? 'not recorded',
      rate: getRateLabel(rateType, {
        rate_per_head: perHead, rate_per_acre: perAcre, rate_per_aum: perAum,
        flat_rate: flat, acreage,
      }),
      periods: rows,
      total: money(Math.round(total * 100) / 100),
      // The home place is Grant's own ground, so an estimate against it is a
      // cost to himself, which is worth saying before he sets money aside.
      note: lease.is_home_ranch
        ? `${lease.property_name} is the home place — this is what it would cost on paper, not money going to anybody else.`
        : undefined,
      estimate_only:
        'Nothing has been recorded. No cattle were moved and no grazing record was created — ' +
        'use propose_move_grazing when they actually go.',
      // An AUM rate weights by class of animal, and a bare head count cannot.
      caveat: rateType === 'per_aum'
        ? 'Reckoned at one animal unit a head. A bull counts 1.5 and a yearling 0.75, so the real ' +
          'figure moves with what is actually turned out.'
        : undefined,
    }
  },
}

/**
 * What an owner's cattle cost him, and where each came from.
 *
 * The fields have been on the animal all along — purchase_date, purchase_price,
 * vendor, fmv_at_transfer — and nothing read them back. animal_detail did not
 * carry them and find_animals did not either, so "what did I pay for Doug's
 * cows and who from" could not be answered through the connector at all, for
 * data that was sitting right there.
 *
 * Two ways an animal arrives and both are shown, because they are different
 * money: BOUGHT, at a purchase price from a vendor, and TRANSFERRED from
 * another owner here, at the value agreed at transfer. Home-raised animals
 * cost nothing to acquire and say so rather than showing a blank.
 */
/**
 * The same five reports as the Reports page, from the same calculation. The
 * figures come back already formatted, so what the assistant reads out and what
 * is printed on the PDF cannot differ.
 */
const runReport: RancherTool = {
  spec: {
    name: 'run_report',
    description:
      "Runs one of the yearly reports from the Reports page and returns its figures and notes. " +
      "schedule_f: an owner's farm income and expenses for his accountant (not available for the ranch itself). " +
      "pl: profit and loss for one owner, or for the ranch when the owner is Legacy or 'me'. " +
      "grazing: what every owner was billed and has paid. " +
      "herd: head counts, sales, breeding, calving, weaning and health for the whole herd. " +
      "owner_summary: one owner's cattle, sales and invoices. " +
      "Read the notes out with the numbers: they say what is not counted. " +
      "For what an owner owes for a quarter use owner_bill, and for what he paid for cattle use purchase_report.",
    input_schema: {
      type: 'object',
      properties: {
        report: { type: 'string', enum: [...REPORT_KINDS], description: 'Which report.' },
        owner:  { type: 'string', description: "Whose, as the rancher says it. Required for schedule_f, pl and owner_summary." },
        year:   { type: 'number', description: 'Four digits. Defaults to this year.' },
        pdf:    { type: 'boolean', description: 'True to also make the PDF and return a link to it. Only when he asks for a file or a printout.' },
      },
      required: ['report'],
    },
  },
  async run(input, ctx) {
    const kind = str(input.report) as ReportKind
    if (!REPORT_KINDS.includes(kind)) return { note: `There is no "${str(input.report)}" report.`, reports: [...REPORT_KINDS] }

    const year = num(input.year) ?? Number(ctx.today.slice(0, 4))
    if (!Number.isInteger(year) || year < 2000 || year > 2100) return { note: 'Give the year as four digits.' }

    const supabase = createAdminClient()
    let ownerId: string | undefined
    if (OWNER_REPORTS.includes(kind)) {
      if (!str(input.owner)) return { note: 'That report is for one owner. Ask whose.' }
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { note: `No owner matches "${str(input.owner)}"` }
      }
      if (kind === 'schedule_f' && ownedByRanch(match)) {
        return { note: "There is no Schedule F for the ranch itself. Run 'pl' for the ranch instead; its accountant decides how that goes on a return." }
      }
      ownerId = match.id
    }

    const { title, sections } = await buildReport(supabase, kind, { ownerId, year })
    let link: Record<string, string> = {}
    if (input.pdf === true) {
      const url = await uploadToR2(
        `reports/${kind}/${ownerId ?? 'ranch'}-${year}.pdf`, await generateReportPdfBuffer(title, sections), 'application/pdf')
      link = { pdf_url: url }
    }
    return {
      report: title,
      ...link,
      sections: sections.map(s => ({
        heading: s.heading,
        ...(s.rows.length ? { figures: Object.fromEntries(s.rows.map(r => [r.label.trim(), r.value])) } : {}),
        ...(s.table ? { columns: s.table.columns, rows: s.table.rows } : {}),
        ...(s.notes?.length ? { notes: s.notes } : {}),
      })),
      ...(!OWNER_REPORTS.includes(kind) && str(input.owner)
        ? { note: 'This report covers every owner. For one owner run owner_summary.' } : {}),
    }
  },
}

const purchaseReport: RancherTool = {
  spec: {
    name: 'purchase_report',
    description:
      "What an owner paid for the cattle he holds and where they came from: date bought, who from, " +
      "price. An animal bought from another owner here shows that owner as the seller and what THIS " +
      "owner paid, with what it cost before that kept separate. " +
      "Use for 'what has Doug bought', 'what did we pay for his cows', 'give me a buyer's report " +
      "for P&L'. Totals what was spent. Omit the owner for the whole herd.",
    input_schema: {
      type: 'object',
      properties: {
        owner:  { type: 'string', description: "Whose cattle, as the rancher says it. Omit for every animal." },
        when:   { type: 'string', description: "Limit to animals acquired in a period: '2026', 'Q2', 'May'. Optional." },
        status: { type: 'string', enum: ['active', 'sold', 'deceased', 'transferred', 'harvested'], description: 'Defaults to every status.' },
      },
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const labels = await ownerLabels(supabase)

    let ownerId: string | null = null
    let ownerName = ''
    let ownerIsRanch = false
    if (str(input.owner)) {
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { note: `No owner matches "${str(input.owner)}"` }
      }
      ownerId = match.id
      ownerName = ownerLabel(match)
      ownerIsRanch = ownedByRanch(match)
    }

    let range: { start: string; end: string; label: string } | null = null
    if (str(input.when)) {
      range = resolveRange(str(input.when), ctx.today)
      if (!range) return { note: `I could not read "${str(input.when)}" as a time period.` }
    }

    // Co-owned animals count for every owner who holds a share of them.
    let sharedIds: string[] = []
    if (ownerId) {
      const { data: sh } = await supabase
        .from('animal_shares').select('animal_id').eq('owner_id', ownerId).is('effective_to', null)
      sharedIds = [...new Set(((sh ?? []) as Array<{ animal_id: string }>).map(r => r.animal_id))]
    }

    let q = supabase
      .from('animals')
      .select('id, tag_number, ear_tag_color, name, sex, breed, status, owner_id, ' +
              'origin, purchase_date, purchase_price, vendor, purchased_as_pair, dam_id')
      .order('tag_number', { ascending: true })
      .limit(300)

    if (ownerId) {
      q = sharedIds.length
        ? q.or(`owner_id.eq.${ownerId},id.in.(${sharedIds.join(',')})${ownerIsRanch ? ',owner_id.is.null' : ''}`)
        : (ownerIsRanch ? q.or(`owner_id.is.null,owner_id.eq.${ownerId}`) : q.eq('owner_id', ownerId))
    }
    if (str(input.status)) {
      const st = asAnimalStatus(str(input.status))
      if (st) q = q.eq('status', st)
    }

    const { data, error } = await q
    if (error) return { error: error.message }

    type Row = {
      id: string; tag_number: string | null; ear_tag_color: string | null; name: string | null
      sex: string | null; breed: string | null; status: string | null; owner_id: string | null
      origin: string | null; purchase_date: string | null; purchase_price: number | null
      vendor: string | null; purchased_as_pair: boolean | null; dam_id: string | null
    }
    let rows = (data ?? []) as unknown as Row[]
    const byId = new Map(rows.map(r => [r.id, r]))

    // How each animal reached the owner it has NOW.
    //
    // purchase_price and vendor belong to whoever FIRST bought the animal, and
    // they do not change when it is sold on inside the ranch. Totalling them
    // reported Doug as having paid $14,100: that was largely what Andy had paid
    // Ben Perez, and it left out the $15,000 Doug paid Andy.
    type Transfer = {
      animal_id: string | null; from_owner_id: string | null; to_owner_id: string | null
      transfer_type: string | null; transfer_date: string | null; fmv_at_transfer: number | null
    }
    const arrivedBy = new Map<string, Transfer>()
    if (rows.length) {
      const { data: tr, error: trErr } = await supabase
        .from('calf_transfers')
        .select('animal_id, from_owner_id, to_owner_id, transfer_type, transfer_date, fmv_at_transfer')
        .in('animal_id', rows.map(r => r.id))
        .order('transfer_date', { ascending: false })
        .order('created_at', { ascending: false })
      // Not swallowed: without these the figures are the wrong owner's.
      if (trErr) return { error: trErr.message }

      // A null owner is the ranch, on the transfer and on the animal alike.
      const nameOf = (id: string | null) => (id ? labels.byId.get(id) ?? id : labels.ranch)
      for (const t of (tr ?? []) as Transfer[]) {
        const animal = t.animal_id ? byId.get(t.animal_id) : undefined
        if (!animal || arrivedBy.has(animal.id)) continue
        if (nameOf(t.to_owner_id) === nameOf(animal.owner_id)) arrivedBy.set(animal.id, t)
      }
    }

    const acquiredOn = (r: Row) => {
      const t = arrivedBy.get(r.id)
      return t ? t.transfer_date : r.purchase_date
    }

    if (range) {
      rows = rows.filter(r => {
        const on = acquiredOn(r)
        return !!on && on >= range!.start && on <= range!.end
      })
    }
    rows.sort((a, b) => (acquiredOn(b) ?? '').localeCompare(acquiredOn(a) ?? ''))

    // Shares, so a half-owned animal reports what THIS owner's half cost.
    const shares = ownerId ? await loadShares(supabase, rows.map(r => r.id), ctx.today) : new Map()

    const tagOf = (r: Row) => `#${r.tag_number}${r.ear_tag_color ? ` ${r.ear_tag_color}` : ''}`

    let spent = 0
    const unpriced: string[] = []
    const animals = rows.map(r => {
      const mine = shares.get(r.id)
      const whole = mine?.reduce((t: number, x: { pct: number }) => t + x.pct, 0) ?? 0
      const held = mine && whole > 0
        ? (mine.find((x: { owner_id: string }) => x.owner_id === ownerId)?.pct ?? 0) / whole
        : 1

      const t = arrivedBy.get(r.id)
      // Only a sale is money paid. A calf taken as a share of the crop, or one
      // given, carries a value that nobody handed over.
      // The animal page writes 'purchase'; the September 2026 rows say 'sale'.
      const sold = t?.transfer_type === 'sale' || t?.transfer_type === 'purchase'
      const bought = t
        ? sold
        : r.origin === 'purchased' ||
          (r.origin !== 'home_raised' && (r.purchase_price != null || !!r.vendor || !!r.purchase_date))

      const value = t
        ? (t.fmv_at_transfer != null ? Number(t.fmv_at_transfer) : null)
        : (r.purchase_price != null ? Number(r.purchase_price) : null)
      const price = bought ? value : null
      const theirs = price != null ? Math.round(price * held * 100) / 100 : null
      if (theirs != null) spent += theirs

      const on = acquiredOn(r)
      const from = t
        ? (t.from_owner_id ? labels.byId.get(t.from_owner_id) ?? 'unknown owner' : labels.ranch)
        : r.vendor

      // A calf with no price that came with its dam, on the same day and the
      // same way, is not a gap. Said as what the records show, not as a claim
      // that the dam's price covered it.
      const dam = r.dam_id ? byId.get(r.dam_id) : undefined
      const damT = dam ? arrivedBy.get(dam.id) : undefined
      const withDam = !!dam && bought && price == null && !!on && acquiredOn(dam) === on &&
        (t ? damT?.from_owner_id === t.from_owner_id : !!r.purchased_as_pair && !damT)

      const gaps = bought
        ? [
            price == null && !withDam ? 'price' : null,
            !on ? 'date bought' : null,
            !from ? 'who from' : null,
          ].filter(Boolean)
        : []
      if (bought && price == null) unpriced.push(tagOf(r))

      return {
        tag: tagOf(r),
        name: r.name || null,
        sex: r.sex,
        breed: r.breed,
        status: r.status,
        owner: r.owner_id ? (labels.byId.get(r.owner_id) ?? 'unknown owner') : labels.ranch,
        // Said plainly, because a blank price on a home-raised calf is not a
        // gap in the records and a blank on a purchased cow is.
        how_acquired: t
          ? (sold ? 'Bought from another owner here' : `Transferred, not a sale (${(t.transfer_type ?? 'type not recorded').replace(/_/g, ' ')})`)
          : bought ? 'Bought'
          : r.origin === 'home_raised' ? 'Born here — nothing paid' : 'Not recorded',
        bought_on: on,
        bought_from: from,
        price: price != null ? money(price) : null,
        price_note: withDam ? `No price of its own; came with its dam ${tagOf(dam!)}` : undefined,
        this_owners_share_of_price: held < 1 && theirs != null
          ? `${money(theirs)} (${(held * 100).toFixed(0)}% of ${money(price!)})`
          : undefined,
        value_at_transfer: t && !sold && value != null ? money(value) : undefined,
        before_this_owner: t && (r.purchase_price != null || r.vendor || r.purchase_date)
          ? {
              note: 'What an earlier owner paid. Not in the total.',
              price: r.purchase_price != null ? money(Number(r.purchase_price)) : null,
              bought_from: r.vendor,
              bought_on: r.purchase_date,
            }
          : undefined,
        // Worth naming rather than leaving the reader to notice a blank.
        missing: gaps.length ? `${gaps.join(', ')} not recorded` : undefined,
      }
    })

    return {
      owner: ownerName || 'the whole herd',
      period: range?.label ?? 'everything on file',
      count: animals.length,
      total_paid: money(Math.round(spent * 100) / 100),
      total_leaves_out: unpriced.length
        ? `${unpriced.join(', ')} — bought, with no price recorded against them`
        : undefined,
      animals,
      note: animals.length === 0 ? 'Nothing matched that.' : undefined,
      caveat:
        'Each price is what the CURRENT owner paid, so an animal sold from one owner here to another ' +
        'shows that sale. before_this_owner is what it cost earlier and is never in the total. Cattle ' +
        'this owner has since sold to another owner here are not listed.',
    }
  },
}

const findContact: RancherTool = {
  spec: {
    name: 'find_contact',
    description:
      "Look up somebody the ranch calls — the AI technician, the vet, a hauler, the brand inspector. " +
      "Use for 'what is Spencer's phone number for AI'. Searches by name or by role.",
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Who they are looking for.' },
        role: { type: 'string', description: "Narrow by role, e.g. 'ai_tech', 'vet', 'hauler'." },
      },
    },
  },
  async run(input) {
    const supabase = createAdminClient()
    let q = supabase
      .from('ranch_contacts')
      .select('name, role, company, phone, email, notes')
      .eq('is_active', true)
      .order('name')
      .limit(25)

    if (str(input.name)) q = q.ilike('name', `%${str(input.name)}%`)
    if (str(input.role)) q = q.eq('role', str(input.role))

    const { data, error } = await q
    if (error) return { error: error.message }

    const rows = (data ?? []) as Array<Record<string, unknown>>
    if (rows.length === 0) {
      return {
        contacts: [],
        note: str(input.name)
          ? `Nobody called "${str(input.name)}" is saved in the ranch contacts. They can be added under Admin → Ranch.`
          : 'No contacts are saved yet.',
      }
    }
    return { count: rows.length, contacts: rows }
  },
}

const animalDetail: RancherTool = {
  spec: {
    name: 'animal_detail',
    description:
      'Everything about one animal by tag number: owner, breeding, last weight, recent health events, ' +
      'and whether it is inside a drug withdrawal period right now.',
    input_schema: {
      type: 'object',
      properties: {
        tag: { type: 'string', description: 'The tag number.' },
        ear_tag_color: {
          type: 'string',
          description: 'Which one, when two animals share a tag number — e.g. "Yellow", "Green".',
        },
      },
      required: ['tag'],
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const tag = str(input.tag).replace(/^#/, '')
    const wantColor = str(input.ear_tag_color).trim().toLowerCase()

    // Two animals can carry the same number in different tag colours, and the
    // ranch has such a pair right now (45 Yellow cow and 45 Green calf).
    //
    // This used to be .maybeSingle(), which errors on more than one row and
    // hands back null — and the null was read as "no such animal". So a
    // duplicate tag did not make RancherAI ask which one, it made BOTH animals
    // invisible: "No animal with tag 45" while find_animals was listing 45 in
    // the same turn. Fetch them all and let the colour decide, or ask.
    const { data: animalRows, error: lookupError } = await supabase
      .from('animals')
      .select('id, tag_number, name, sex, breed, dob, status, owner_id, ear_tag_color, cull_flagged_at, cull_reason, notes')
      .ilike('tag_number', tag)
      .limit(10)

    if (lookupError) return { error: lookupError.message }

    const matches = (animalRows ?? []) as Array<Record<string, unknown>>
    if (matches.length === 0) return { note: `No animal with tag ${tag}.` }

    const picked = matches.length === 1
      ? matches[0]
      : matches.find(m => String(m.ear_tag_color ?? '').toLowerCase() === wantColor)

    if (!picked) {
      return {
        note: `More than one animal carries tag ${tag}. Ask which one, by tag colour.`,
        candidates: matches.map(m => ({
          tag:       m.tag_number,
          tag_color: m.ear_tag_color,
          sex:       m.sex,
          name:      m.name || null,
          status:    m.status,
        })),
      }
    }

    const animal = picked

    const [labels, weights, health, repro] = await Promise.all([
      ownerLabels(supabase),
      supabase.from('weights').select('weighed_at, weight_lbs').eq('animal_id', animal.id as string)
        .order('weighed_at', { ascending: false }).limit(3),
      supabase.from('health_events')
        .select('event_date, event_type, drug_name, withdrawal_clear_date, administered_by, notes')
        .eq('animal_id', animal.id as string).order('event_date', { ascending: false }).limit(5),
      supabase.from('reproduction_events')
        .select('event_date, event_type, preg_check_result, expected_calving_date, sire_name_text, breed_method')
        .eq('animal_id', animal.id as string).order('event_date', { ascending: false }).limit(5),
    ])

    const healthRows = (health.data ?? []) as Array<{ withdrawal_clear_date: string | null; drug_name: string | null }>
    const inWithdrawal = healthRows.filter(h => h.withdrawal_clear_date && h.withdrawal_clear_date > ctx.today)

    return {
      tag: animal.tag_number,
      name: animal.name || null,
      sex: animal.sex,
      breed: animal.breed,
      dob: animal.dob,
      status: animal.status,
      // NULL owner_id means the ranch owns her, which is a real answer and gets
      // the real name -- not a blank and not "the home ranch", which reads like
      // a place rather than an owner.
      owner: animal.owner_id
        ? (labels.byId.get(animal.owner_id as string) ?? 'unknown owner')
        : labels.ranch,
      tag_color: animal.ear_tag_color,
      on_cull_list: Boolean(animal.cull_flagged_at),
      cull_reason: animal.cull_reason || null,
      weights: weights.data ?? [],
      recent_health: health.data ?? [],
      recent_breeding: repro.data ?? [],
      // Stated rather than implied. Selling an animal inside withdrawal is the
      // mistake this whole record exists to prevent.
      withdrawal: inWithdrawal.length
        ? { clear: false, until: inWithdrawal.map(h => `${h.drug_name} until ${h.withdrawal_clear_date}`) }
        : { clear: true },
    }
  },
}

/**
 * Bulls of different breeds, on one scale.
 *
 * Until now the honest answer to "is my Beefmaster bull better than this
 * Angus" was that the numbers are not comparable — each association computes
 * EPDs against its own base population. That is true of the raw EPDs and it is
 * why USMARC publishes adjustment factors: add the breed's factor and every
 * bull sits on a common (Angus) base, which is exactly the comparison a
 * commercial crossbreeding decision needs.
 *
 * Bulls can come from the ranch's own library by name, or be given inline for
 * a bull being considered at a sale. A breed with no published factor is
 * refused rather than guessed at — the library's one "Crossbred" entry has no
 * factor and never will.
 */
const compareAcrossBreed: RancherTool = {
  spec: {
    name: 'compare_across_breed',
    description:
      'Put bulls of DIFFERENT breeds on one scale so their EPDs can be compared, using the USMARC ' +
      `across-breed adjustment factors (${TABLE_EDITION} table). Use this whenever a comparison crosses ` +
      'a breed line — "is this Charolais bull better than my Angus for weaning weight". ' +
      'Bulls already in the sire library can be named; a bull being considered elsewhere can be given ' +
      'inline with his breed and EPD. Within ONE breed do not use this: the published EPDs already ' +
      'compare directly and the adjustment would cancel out.',
    input_schema: {
      type: 'object',
      properties: {
        trait: {
          type: 'string',
          enum: [...AB_TRAITS],
          description: 'Which trait to compare on. One trait per call.',
        },
        library_bulls: {
          type: 'array',
          items: { type: 'string' },
          description: "Bull names, registration numbers or NAAB codes already in the ranch's sire library.",
        },
        bulls: {
          type: 'array',
          description: 'Bulls given directly — for one not in the library.',
          items: {
            type: 'object',
            properties: {
              name:  { type: 'string', description: 'What to call him in the answer.' },
              breed: { type: 'string', description: 'His breed.' },
              epd:   { type: 'number', description: 'His published EPD for this trait, from his own breed evaluation.' },
            },
            required: ['name', 'breed', 'epd'],
          },
        },
      },
      required: ['trait'],
    },
  },
  async run(input) {
    const trait = str(input.trait) as AbTrait
    if (!AB_TRAITS.includes(trait)) {
      return { error: `USMARC publishes factors for: ${AB_TRAITS.join(', ')}. Nothing else can be put on a common scale.` }
    }

    type Candidate = { name: string; breed: string | null; epd: number | null; from: string; acc?: number | null; epd_updated?: string | null }
    const candidates: Candidate[] = []

    // From the library.
    const wanted = Array.isArray(input.library_bulls) ? input.library_bulls.map(b => str(b)).filter(Boolean) : []
    if (wanted.length > 0) {
      const supabase = createAdminClient()
      const column = TRAIT_COLUMN[trait]
      const accColumn = ({ birth_weight: 'acc_bw', weaning_weight: 'acc_ww', yearling_weight: 'acc_yw' } as Record<string, string>)[trait]

      for (const term of wanted) {
        const { data } = await supabase
          .from('sire_library')
          .select('*')
          .or(`bull_name.ilike.%${term}%,registration_number.ilike.%${term}%,naab_code.ilike.%${term}%`)
          .limit(4)

        const rows = (data ?? []) as Array<Record<string, unknown>>
        if (rows.length === 0) { candidates.push({ name: term, breed: null, epd: null, from: 'not in the library' }); continue }
        if (rows.length > 1) {
          return {
            note: `"${term}" matches more than one bull. Which one?`,
            candidates: rows.map(r => `${r.bull_name}${r.naab_code ? ` (${r.naab_code})` : ''}${r.breed ? ` — ${r.breed}` : ''}`),
          }
        }
        const r = rows[0]
        candidates.push({
          name: String(r.bull_name ?? term),
          breed: (r.breed as string) ?? null,
          epd: r[column] == null ? null : Number(r[column]),
          from: 'sire library',
          acc: accColumn && r[accColumn] != null ? Number(r[accColumn]) : null,
          epd_updated: (r.epd_updated_at as string) ?? null,
        })
      }
    }

    // Given inline.
    for (const raw of (Array.isArray(input.bulls) ? input.bulls : [])) {
      const b = (raw ?? {}) as Record<string, unknown>
      candidates.push({
        name:  str(b.name) || 'that bull',
        breed: str(b.breed),
        epd:   num(b.epd),
        from:  'given by the rancher',
      })
    }

    if (candidates.length === 0) return { error: 'Which bulls? Name them from the library, or give breed and EPD.' }

    const compared: Array<Record<string, unknown>> = []
    const skipped:  Array<Record<string, unknown>> = []

    for (const c of candidates) {
      if (c.epd == null) {
        skipped.push({ bull: c.name, breed: c.breed, why: c.from === 'not in the library'
          ? 'not found in the sire library'
          : `no ${TRAIT_LABEL[trait].toLowerCase()} EPD on file` })
        continue
      }
      const out = adjustEpd(c.breed, trait, c.epd)
      if (!out.ok) { skipped.push({ bull: c.name, breed: c.breed, why: out.reason }); continue }
      compared.push({
        bull: c.name,
        breed: out.breed,
        published_epd: out.epd,
        adjustment: out.factor,
        across_breed_epd: out.ab_epd,
        accuracy: c.acc ?? undefined,
        epd_last_updated: c.epd_updated ?? undefined,
        source: c.from,
        note: out.note,
      })
    }

    compared.sort((a, b) => (b.across_breed_epd as number) - (a.across_breed_epd as number))

    const breeds = new Set(compared.map(c => c.breed))

    return {
      trait: TRAIT_LABEL[trait],
      basis: 'Angus base — the scale USMARC adjusts onto. It is a common ruler, not a statement that Angus is the standard.',
      table: `${TABLE_SOURCE}. ${TABLE_URL}`,
      compared,
      skipped: skipped.length ? skipped : undefined,
      // The spread between adjusted figures is the answer somebody actually wants.
      spread: compared.length > 1
        ? `${Math.round(((compared[0].across_breed_epd as number) - (compared[compared.length - 1].across_breed_epd as number)) * 1000) / 1000} between ${compared[0].bull} and ${compared[compared.length - 1].bull}`
        : undefined,
      caution: breeds.size <= 1
        ? 'These bulls are all one breed. Their published EPDs already compared directly — the adjustment changed every one of them by the same amount and told you nothing new.'
        : 'Valid only against EPDs from each breed\'s current evaluation. The difference predicts how their calves differ when both are mated to cows of a third, unrelated breed.',
    }
  },
}

/**
 * What is in the tank, and when it next needs nitrogen.
 *
 * Two questions that look unrelated and are not: a tank that runs dry does not
 * tell you, it just quietly ruins everything in it. The straws are the value;
 * the fill date is whether that value still exists. So they are answered
 * together, and the days-overdue figure is stated rather than left to be
 * worked out from two dates.
 */
const tankStatus: RancherTool = {
  spec: {
    name: 'tank_status',
    description:
      "What is in the semen tank and when it is next due liquid nitrogen. " +
      "Use for 'what's in the tank', 'how many straws of Hot Lava have I got', " +
      "'when do I need to fill the tank', 'is the nitrogen due'.",
    input_schema: {
      type: 'object',
      properties: {
        tank: { type: 'string', description: 'Which tank. Omit for all of them.' },
      },
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const wanted = str(input.tank)

    let q = supabase
      .from('semen_inventory')
      .select('sire_name, reg_number, straw_count, tank_name, canister, cane, straw_size, is_sexed, price_per_straw')
      .order('sire_name')
      .limit(500)
    if (wanted) q = q.ilike('tank_name', `%${wanted}%`)

    const { data: strawRows, error } = await q
    if (error) return { error: error.message }

    const straws = (strawRows ?? []) as Array<{
      sire_name: string | null; reg_number: string | null; straw_count: number | null
      tank_name: string | null; canister: string | null; cane: string | null
      straw_size: string | null; is_sexed: boolean | null; price_per_straw: number | null
    }>

    const { data: serviceRows } = await supabase
      .from('tank_service')
      .select('tank_name, service_type, serviced_on, interval_days, vendor, cost')
      .order('serviced_on', { ascending: false })
      .limit(100)

    const services = (serviceRows ?? []) as Array<{
      tank_name: string; service_type: string; serviced_on: string
      interval_days: number; vendor: string | null; cost: number | null
    }>

    const shift = (date: string, days: number) => {
      const d = new Date(`${date}T00:00:00Z`)
      d.setUTCDate(d.getUTCDate() + days)
      return d.toISOString().slice(0, 10)
    }
    const daysBetween = (a: string, b: string) =>
      Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

    const names = [...new Set([
      ...straws.map(s => s.tank_name).filter(Boolean) as string[],
      ...services.map(s => s.tank_name),
    ])].filter(n => !wanted || n.toLowerCase().includes(wanted.toLowerCase()))

    const tanks = names.map(name => {
      const inIt = straws.filter(s => (s.tank_name ?? '') === name)
      const lastFill = services.find(s => s.tank_name === name && s.service_type === 'nitrogen')

      const due = lastFill ? shift(lastFill.serviced_on, lastFill.interval_days) : null
      const daysAway = due ? daysBetween(ctx.today, due) : null

      return {
        tank: name,
        straws_on_hand: inIt.reduce((n, s) => n + (s.straw_count ?? 0), 0),
        bulls: inIt.filter(s => (s.straw_count ?? 0) > 0).map(s => ({
          sire: s.sire_name, straws: s.straw_count, reg: s.reg_number || undefined,
          size: s.straw_size || undefined, sexed: s.is_sexed || undefined,
          canister: s.canister || undefined, cane: s.cane || undefined,
        })),
        nitrogen: lastFill
          ? {
              last_filled: lastFill.serviced_on,
              every_days: lastFill.interval_days,
              next_due: due,
              // Said plainly rather than left as two dates to subtract. A tank
              // that is overdue is the one fact on this screen that matters.
              status: daysAway === null ? 'unknown'
                : daysAway < 0 ? `OVERDUE by ${-daysAway} days`
                : daysAway === 0 ? 'due today'
                : daysAway <= 14 ? `due in ${daysAway} days`
                : `fine for another ${daysAway} days`,
              filled_by: lastFill.vendor || undefined,
            }
          : {
              status: 'never recorded',
              note: 'No nitrogen fill has ever been logged for this tank, so nothing can say when the next one is due. Record one with propose_record_tank_service.',
            },
      }
    })

    if (tanks.length === 0) {
      return { note: wanted ? `No tank matching "${wanted}".` : 'There are no tanks on record.' }
    }
    return { today: ctx.today, count: tanks.length, tanks }
  },
}

/**
 * Dates, worked out rather than looked up.
 *
 * Every other tool here reads a record. This one answers the question that has
 * no record behind it yet: "if I breed her on the first, when does she calve",
 * "what do I have to breed by to calve in March". There was nothing for that,
 * and the prompt tells the model never to estimate a due date — so the honest
 * outcomes were a refusal or a number it was told not to produce. Neither is
 * much use to somebody planning a breeding season.
 *
 * It uses the ranch's own gestation length, the same constant the app writes
 * into a record, so a date quoted in conversation matches the date that lands
 * in the book afterwards. The optional override is there because gestation is
 * a breed and an individual trait, not a universal 283 — a Brahman-influenced
 * cow carries longer — and the rancher knows his herd better than a constant.
 */
const breedingDates: RancherTool = {
  spec: {
    name: 'breeding_dates',
    description:
      'Work out calving dates arithmetically, for an animal that may not be in the records at all. ' +
      'Give bred_on to get the calving date and when to start watching her; give calve_by to get the ' +
      'date she has to be bred. Use this for any "if I breed on…", "when is she due", "what do I need ' +
      'to breed by…" question about a date that is not already recorded. ' +
      'For a cow whose breeding IS on file, read her record with herd_status or animal_detail instead.',
    input_schema: {
      type: 'object',
      properties: {
        bred_on:  { type: 'string', description: 'Date she was or would be bred, YYYY-MM-DD.' },
        calve_by: { type: 'string', description: 'Target calving date, YYYY-MM-DD, to work backwards from.' },
        gestation_days: {
          type: 'number',
          description: `Override the ranch default of ${GESTATION_DAYS} days. Only when the rancher gives one.`,
        },
      },
    },
  },
  async run(input, ctx) {
    const gestation = num(input.gestation_days) ?? GESTATION_DAYS
    if (gestation < 240 || gestation > 320) {
      return { error: `${gestation} days is not a cattle gestation. Did you mean something near ${GESTATION_DAYS}?` }
    }

    const shift = (date: string, days: number) => {
      const d = new Date(`${date}T00:00:00Z`)
      d.setUTCDate(d.getUTCDate() + days)
      return d.toISOString().slice(0, 10)
    }
    const daysBetween = (a: string, b: string) =>
      Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000)

    const bredOn  = str(input.bred_on)
    const calveBy = str(input.calve_by)

    if (!bredOn && !calveBy) return { error: 'Give me either a breeding date or a target calving date.' }
    if (bredOn && !isDate(bredOn))   return { error: `"${bredOn}" is not a date I can use. YYYY-MM-DD.` }
    if (calveBy && !isDate(calveBy)) return { error: `"${calveBy}" is not a date I can use. YYYY-MM-DD.` }

    if (bredOn) {
      const due   = shift(bredOn, gestation)
      const watch = shift(due, -CALVING_LEAD_DAYS)
      const along = daysBetween(bredOn, ctx.today)
      return {
        bred_on: bredOn,
        gestation_days: gestation,
        calving_date: due,
        start_watching: watch,
        // Only meaningful once the breeding is in the past.
        days_along_today: along >= 0 && along <= gestation ? along : null,
        note: gestation === GESTATION_DAYS
          ? `Using the ranch's ${GESTATION_DAYS}-day gestation.`
          : `Using ${gestation} days rather than the ranch default of ${GESTATION_DAYS}.`,
      }
    }

    const breedBy = shift(calveBy as string, -gestation)
    return {
      calve_by: calveBy,
      gestation_days: gestation,
      breed_by: breedBy,
      start_watching: shift(calveBy as string, -CALVING_LEAD_DAYS),
      already_passed: breedBy < ctx.today ? `That breeding date is already behind you (${breedBy}).` : undefined,
      note: `Using ${gestation === GESTATION_DAYS ? `the ranch's ${GESTATION_DAYS}-day` : `${gestation}-day`} gestation.`,
    }
  },
}

/**
 * Where every breeding female stands, in one call.
 *
 * This exists because of what "which cows came up open?" used to cost. There
 * was no herd-wide view, so the model did the only thing it could: find_animals
 * to get the tags, then animal_detail once per animal. Eleven cows and two
 * heifers meant fourteen round trips, each one a full model turn, and the
 * answer took forty seconds. Asked at a chute that is not an answer at all.
 *
 * Two queries, no matter how big the herd: the animals, then every breeding
 * event belonging to them, reduced per animal here.
 */
const herdStatus: RancherTool = {
  spec: {
    name: 'herd_status',
    description:
      'Where the whole breeding herd stands in one call: for every animal, the latest pregnancy check and ' +
      'what it said, when she was last bred and to whom, and when she is due. ' +
      'USE THIS — not animal_detail one animal at a time — for any question about several animals: ' +
      "'which cows are open', 'who is bred', 'what is due in May', 'who needs rebreeding'. " +
      'Only reach for animal_detail when the question is about one named animal.',
    input_schema: {
      type: 'object',
      properties: {
        owner: { type: 'string', description: "Owner name as the rancher said it. Omit for the whole herd." },
        sex:   { type: 'string', description: "Narrow to one class, e.g. 'cow', 'heifer'. Omit for every breeding female." },
        repro: {
          type: 'string',
          enum: ['open', 'confirmed', 'unchecked', 'any'],
          description:
            "Filter on the LATEST check: 'open' came up empty, 'confirmed' is bred, " +
            "'unchecked' has never been checked. Defaults to any.",
        },
      },
    },
  },
  async run(input) {
    const supabase = createAdminClient()

    let ownerId: string | null = null
    let ownerName = ''
    let ownerIsRanch = false
    if (str(input.owner)) {
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { animals: [], note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { animals: [], note: `No owner matches "${str(input.owner)}"` }
      }
      ownerId = match.id
      ownerName = ownerLabel(match)
      ownerIsRanch = ownedByRanch(match)
    }

    let q = supabase
      .from('animals')
      .select('id, tag_number, name, sex, status, ear_tag_color, owner_id, cull_flagged_at, cull_reason')
      .eq('status', 'active')
      .order('tag_number')
      .limit(500)

    // The ranch's own animals carry owner_id NULL. See ownedByRanch.
    if (ownerId && ownerIsRanch) q = q.or(`owner_id.is.null,owner_id.eq.${ownerId}`)
    else if (ownerId)            q = q.eq('owner_id', ownerId)

    const wantedSex = asAnimalSex(str(input.sex).toLowerCase())
    if (wantedSex) q = q.eq('sex', wantedSex)
    // No sex given means the breeding females, which is who a pregnancy
    // question is ever about. A steer has no preg check to report.
    else q = q.in('sex', ['cow', 'heifer'])

    const { data: animalRows, error } = await q
    if (error) return { error: error.message }

    const animals = (animalRows ?? []) as Array<Record<string, unknown>>
    if (animals.length === 0) return { count: 0, animals: [], note: 'Nothing matched those filters.' }

    const ids = animals.map(a => a.id as string)

    const [{ data: eventRows }, labels] = await Promise.all([
      supabase
        .from('reproduction_events')
        .select('animal_id, event_date, event_type, preg_check_result, expected_calving_date, sire_name_text')
        .in('animal_id', ids)
        .order('event_date', { ascending: false }),
      ownerLabels(supabase),
    ])

    const events = (eventRows ?? []) as Array<{
      animal_id: string; event_date: string; event_type: string
      preg_check_result: string | null; expected_calving_date: string | null; sire_name_text: string | null
    }>


    // Events arrive newest first, so the first of each kind per animal is the
    // latest one.
    const latest = new Map<string, { check?: typeof events[number]; bred?: typeof events[number] }>()
    for (const e of events) {
      const slot = latest.get(e.animal_id) ?? {}
      if (e.event_type === 'preg_check' && !slot.check) slot.check = e
      if (e.event_type === 'bred'       && !slot.bred)  slot.bred  = e
      latest.set(e.animal_id, slot)
    }

    const wanted = str(input.repro).toLowerCase() || 'any'

    const rows = animals.map(a => {
      const slot  = latest.get(a.id as string) ?? {}
      const check = slot.check
      const bred  = slot.bred
      return {
        tag:       a.tag_number,
        tag_color: a.ear_tag_color,
        name:      a.name || null,
        sex:       a.sex,
        owner:     a.owner_id ? (labels.byId.get(a.owner_id as string) ?? 'unknown owner') : labels.ranch,
        last_preg_check:        check ? { on: check.event_date, result: check.preg_check_result } : null,
        last_bred:              bred  ? { on: bred.event_date, sire: bred.sire_name_text } : null,
        // Taken from whichever event carries one; a check can supersede the
        // date the breeding predicted.
        expected_calving_date:  check?.expected_calving_date ?? bred?.expected_calving_date ?? null,
        on_cull_list: Boolean(a.cull_flagged_at),
        cull_reason:  a.cull_reason || null,
      }
    })

    const filtered = rows.filter(r => {
      if (wanted === 'any')       return true
      if (wanted === 'unchecked') return r.last_preg_check === null
      return r.last_preg_check?.result === wanted
    })

    return {
      count: filtered.length,
      owner: ownerName || 'the whole herd',
      filter: wanted === 'any' ? undefined : wanted,
      animals: filtered,
      note: filtered.length === 0 ? 'Nothing matched those filters.' : undefined,
    }
  },
}

const expenseSummary: RancherTool = {
  spec: {
    name: 'expense_summary',
    description:
      "What the ranch spent over a period, totalled by category. Use for 'what did I spend on hay this year', " +
      "'how much have I put into vet bills since January'.",
    input_schema: {
      type: 'object',
      properties: {
        when:     { type: 'string', description: "'Q3', 'May', '2026-05', 'next 30 days', or omit for this year." },
        category: { type: 'string', description: 'Narrow to one category, matched loosely.' },
      },
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const year = ctx.today.slice(0, 4)
    const range = str(input.when)
      ? resolveRange(str(input.when), ctx.today)
      : { start: `${year}-01-01`, end: `${year}-12-31`, label: year }

    if (!range) return { note: `I could not read "${str(input.when)}" as a time period.` }

    let q = supabase
      .from('lease_expenses')
      .select('category_name, description, total_amount, expense_date, vendor')
      .gte('expense_date', range.start)
      .lte('expense_date', range.end)
      .order('expense_date', { ascending: false })
      .limit(500)

    if (str(input.category)) q = q.ilike('category_name', `%${str(input.category)}%`)

    const { data, error } = await q
    if (error) return { error: error.message }

    const rows = (data ?? []) as Array<{ category_name: string | null; total_amount: number; description: string | null; expense_date: string; vendor: string | null }>
    const byCategory = new Map<string, number>()
    let total = 0
    for (const r of rows) {
      const amt = Number(r.total_amount) || 0
      total += amt
      const k = r.category_name || 'Uncategorised'
      byCategory.set(k, (byCategory.get(k) ?? 0) + amt)
    }

    return {
      period: range.label,
      total: money(total),
      count: rows.length,
      by_category: [...byCategory.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([category, amount]) => ({ category, amount: money(amount) })),
      largest: rows
        .slice()
        .sort((a, b) => (Number(b.total_amount) || 0) - (Number(a.total_amount) || 0))
        .slice(0, 5)
        .map(r => ({ date: r.expense_date, what: r.description, vendor: r.vendor, amount: money(Number(r.total_amount) || 0) })),
      note: rows.length === 0 ? `Nothing recorded in ${range.label}.` : undefined,
      truncated: rows.length === 500 ? 'Only the first 500 expenses were totalled.' : undefined,
    }
  },
}

/**
 * The individual expenses, not the totals. expense_summary answers "how much on
 * hay this year"; this answers "which ones", and is how anything gets corrected,
 * since update_expense needs an id and there is no other way to learn one.
 */
const listExpenses: RancherTool = {
  spec: {
    name: 'list_expenses',
    description:
      'Every expense over a period, one row each, with its id. ' +
      "Use for 'what did I buy in May', 'show me the fuel expenses', and whenever an expense has to be " +
      'corrected — propose_update_expense needs the id from here. ' +
      'For a total by category rather than a list, use expense_summary.',
    input_schema: {
      type: 'object',
      properties: {
        start:    { type: 'string', description: 'First date to include, YYYY-MM-DD.' },
        end:      { type: 'string', description: 'Last date to include, YYYY-MM-DD.' },
        when:     { type: 'string', description: "Instead of start and end: 'Q3', 'May', '2026-05', 'last 30 days'." },
        category: { type: 'string', description: 'Narrow to one category, matched loosely.' },
        vendor:   { type: 'string', description: 'Narrow to one vendor, matched loosely.' },
        owner:    { type: 'string', description: "Only expenses billed to one owner, e.g. 'Doug'." },
      },
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()

    const start = str(input.start)
    const end   = str(input.end)
    let range: { start: string; end: string; label: string } | null

    if (start || end) {
      // A half-open range is a typo often enough that guessing the other end
      // would be the wrong kindness -- it would silently return a year.
      if (!start || !end)       return { note: 'Give both start and end, or use `when` for a named period.' }
      if (!isDate(start))       return { note: `"${start}" is not a date I can use. Use YYYY-MM-DD.` }
      if (!isDate(end))         return { note: `"${end}" is not a date I can use. Use YYYY-MM-DD.` }
      if (start > end)          return { note: `That range ends before it starts — ${start} to ${end}.` }
      range = { start, end, label: `${start} to ${end}` }
    } else if (str(input.when)) {
      range = resolveRange(str(input.when), ctx.today)
      if (!range) return { note: `I could not read "${str(input.when)}" as a time period.` }
    } else {
      const year = ctx.today.slice(0, 4)
      range = { start: `${year}-01-01`, end: `${year}-12-31`, label: year }
    }

    let ownerId: string | null = null
    let ownerName = ''
    let ownerIsRanch = false
    if (str(input.owner)) {
      const { match, candidates } = await matchOwner(supabase, str(input.owner))
      if (!match) {
        return candidates.length
          ? { note: `More than one owner matches "${str(input.owner)}"`, candidates: candidates.map(ownerLabel) }
          : { note: `No owner matches "${str(input.owner)}"` }
      }
      ownerId = match.id
      ownerName = ownerLabel(match)
      ownerIsRanch = ownedByRanch(match)
    }

    let q = supabase
      .from('lease_expenses')
      // animal_id and the animal's owner, because an animal_specific row often
      // carries no owner_id of its own -- it bills whoever owns the animal, and
      // showing that as a blank made eight vet bills look unassigned.
      .select('id, expense_date, total_amount, category_name, description, vendor, ' +
              'expense_type, owner_id, animal_id, grazing_owners(name, company_name, owner_name), ' +
              'animals(tag_number, ear_tag_color, owner_id)')
      .gte('expense_date', range.start)
      .lte('expense_date', range.end)
      .order('expense_date', { ascending: false })
      .limit(200)

    if (str(input.category)) q = q.ilike('category_name', `%${str(input.category)}%`)
    if (str(input.vendor))   q = q.ilike('vendor', `%${str(input.vendor)}%`)
    // An owner filter is applied after the fetch, because an expense can reach
    // an owner through its animal rather than its own owner_id -- see billedTo.
    const { data, error } = await q
    if (error) return { error: error.message }

    const rows = (data ?? []) as unknown as Array<{
      id: string; expense_date: string | null; total_amount: number
      category_name: string | null; description: string | null; vendor: string | null
      expense_type: string | null; owner_id: string | null; animal_id: string | null
      grazing_owners: { name: string | null; company_name: string | null; owner_name: string | null } | null
      animals: { tag_number: string | null; ear_tag_color: string | null; owner_id: string | null } | null
    }>

    const labels = await ownerLabels(supabase)

    /**
     * Who this expense lands on, by the same precedence the allocator uses:
     * the row's own owner, then the animal's owner, then the ranch. A shared
     * row belongs to no one owner and says so.
     */
    const billedTo = (r: typeof rows[number]): { label: string; ownerId: string | null } => {
      if (r.grazing_owners) {
        return {
          label: r.grazing_owners.company_name || r.grazing_owners.owner_name || r.grazing_owners.name || 'Unnamed owner',
          ownerId: r.owner_id,
        }
      }
      if (r.expense_type === 'shared') return { label: 'split across the herd', ownerId: null }
      if (r.animal_id) {
        const viaAnimal = r.animals?.owner_id ?? null
        return {
          label: viaAnimal ? (labels.byId.get(viaAnimal) ?? 'unknown owner') : labels.ranch,
          ownerId: viaAnimal,
        }
      }
      return { label: 'nobody — no owner set', ownerId: null }
    }

    const scoped = ownerId
      ? rows.filter(r => {
          const to = billedTo(r)
          return to.ownerId === ownerId || (ownerIsRanch && to.ownerId === null && to.label === labels.ranch)
        })
      : rows

    // An owner_specific expense with nobody on it is money that lands in no
    // column at all, so it is worth naming rather than showing as a blank.
    const orphaned = scoped.filter(r => r.expense_type === 'owner_specific' && !r.owner_id)

    return {
      period: range.label,
      owner: ownerName || undefined,
      count: scoped.length,
      total: money(scoped.reduce((s, r) => s + (Number(r.total_amount) || 0), 0)),
      expenses: scoped.map(r => ({
        id: r.id,
        date: r.expense_date,
        amount: money(Number(r.total_amount) || 0),
        category: r.category_name || 'uncategorised — it will show that way on the bill',
        description: r.description,
        vendor: r.vendor,
        animal: r.animals?.tag_number
          ? `#${r.animals.tag_number}${r.animals.ear_tag_color ? ` ${r.animals.ear_tag_color}` : ''}`
          : null,
        billed_to: billedTo(r).label,
      })),
      needs_an_owner: orphaned.length
        ? `${orphaned.length} of these bill one owner but have none set, so they are on nobody's bill: ` +
          orphaned.map(r => `${r.description} (${money(Number(r.total_amount) || 0)})`).join(', ') +
          '. propose_update_expense can set the owner.'
        : undefined,
      note: scoped.length === 0
        ? ownerName
          ? `Nothing in ${range.label} is billed to ${ownerName}.`
          : `Nothing recorded in ${range.label}.`
        : undefined,
      // Counted on the fetch, not the filtered list: an owner filter applied
      // after the fetch can only ever see the 200 rows that came back.
      truncated: rows.length === 200
        ? 'Only the 200 most recent are listed. Narrow the dates or the category for the rest.'
        : undefined,
    }
  },
}

const listReminders: RancherTool = {
  spec: {
    name: 'list_reminders',
    description: "What is coming up: preg checks, calvings, recheck dates. Use for 'what do I have coming up', 'what's due this week'.",
    input_schema: {
      type: 'object',
      properties: {
        when: { type: 'string', description: "Defaults to the next 30 days. Accepts 'next 7 days', 'May', 'Q3'." },
      },
    },
  },
  async run(input, ctx) {
    const supabase = createAdminClient()
    const range = resolveRange(str(input.when) || 'next 30 days', ctx.today)
    if (!range) return { note: `I could not read "${str(input.when)}" as a time period.` }

    const { data, error } = await supabase
      .from('reminders')
      .select('due_date, title, reminder_type, notes, animal_id, animals(tag_number, name)')
      .eq('is_dismissed', false)
      .gte('due_date', range.start)
      .lte('due_date', range.end)
      .order('due_date')
      .limit(100)

    if (error) return { error: error.message }

    const rows = (data ?? []) as unknown as Array<{
      due_date: string; title: string | null; reminder_type: string | null; notes: string | null
      animals: { tag_number: string; name: string | null } | null
    }>

    return {
      period: range.label,
      count: rows.length,
      reminders: rows.map(r => ({
        due: r.due_date,
        what: r.title || r.reminder_type,
        animal: r.animals ? `#${r.animals.tag_number}${r.animals.name ? ` (${r.animals.name})` : ''}` : null,
        notes: r.notes,
      })),
      note: rows.length === 0 ? `Nothing is due in ${range.label}.` : undefined,
    }
  },
}

const searchSires: RancherTool = {
  spec: {
    name: 'search_sires',
    description:
      'Search the ranch\'s own sire library — bulls already imported with their EPDs. ' +
      'Use this BEFORE searching the web when the rancher asks about a bull, because a bull ' +
      'they already own data on is the one they probably mean.',
    input_schema: {
      type: 'object',
      properties: { query: { type: 'string', description: 'Bull name, registration number, or stud code.' } },
      required: ['query'],
    },
  },
  async run(input) {
    const supabase = createAdminClient()
    const term = str(input.query)
    const { data, error } = await supabase
      .from('sire_library')
      .select('*')
      .or(`name.ilike.%${term}%,registration_number.ilike.%${term}%`)
      .limit(5)

    if (error) return { error: error.message, note: 'The sire library could not be searched.' }
    const rows = (data ?? []) as Array<Record<string, unknown>>
    if (rows.length === 0) return { sires: [], note: `Nothing in the sire library matches "${term}". The web search tool may know him.` }

    // The library is 52 columns wide. Hand back what is not empty rather than
    // 47 nulls the model has to wade through.
    return {
      count: rows.length,
      sires: rows.map(r => Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null && v !== ''))),
    }
  },
}

// ─── Write tools ──────────────────────────────────────────────────────────────
//
// Generated, not written. Every capability RancherAI has to change something
// is declared once in lib/rancher-ai/write-actions.ts; the specs below and the
// executor in execute.ts are both built from that same list, so a tool's
// schema and the code that honours it cannot drift apart. They used to be two
// hand-written halves, and the second half was where a check went missing.
//
// PROPOSE_ONLY: none of these write. Each validates what was asked, resolves
// the names into real ids, and hands back a proposal for the rancher to
// confirm. The confirmed proposal is what actually gets executed, by the
// caller.
//
// That split is deliberate and it is the whole safety story. Voice makes it
// non-negotiable: a misheard "twelve" for "twenty" has to be visible before it
// becomes a treatment record, and a treatment record sets a withdrawal date
// that decides whether an animal can be sold.

const proposeTools: RancherTool[] = WRITE_ACTIONS.map(action => ({
  spec: toolSpecFor(action),
  async run(input, ctx) {
    const prepared = await action.prepare(input, {
      authUserId: ctx.authUserId,
      today:      ctx.today,
      actorName:  ctx.actorName,
    })
    if ('error' in prepared) return { error: prepared.error }
    return {
      proposal: { action: action.name, summary: prepared.summary, payload: prepared.payload },
      needs_confirmation: true,
    }
  },
}))

/**
 * Voice only. The tap-to-confirm card does not exist on a phone call, so a
 * spoken yes needs somewhere to land — otherwise voice can describe a job it
 * can never finish.
 *
 * Not in RANCHER_TOOLS: the text agent must never reach this, because on
 * screen the confirmation IS the button, and a model that can write without
 * one would make the button decorative.
 *
 * The safety is that this takes no arguments worth mishearing. It commits the
 * proposal already on the table, exactly as it was read back.
 */
export const confirmLastProposal: RancherTool = {
  spec: {
    name: 'confirm_last_proposal',
    description:
      'Save the proposal you just read out, after the rancher has said yes. ' +
      'Only call this when you have read the whole thing back and heard a clear yes. ' +
      'Anything less than a yes is a no — say you have left it alone.',
    input_schema: {
      type: 'object',
      properties: {
        heard: { type: 'string', description: 'What the rancher actually said, word for word.' },
      },
      required: ['heard'],
    },
  },
  async run() {
    // Executed by the voice webhook, which holds the proposal for the call.
    // Reaching this body means it was called outside that path.
    return { error: 'There is nothing waiting to be confirmed.' }
  },
}

export const RANCHER_TOOLS: RancherTool[] = [
  findAnimals,
  calvingSchedule,
  ownerBill,
  findContact,
  animalDetail,
  herdStatus,
  breedingDates,
  compareAcrossBreed,
  tankStatus,
  expenseSummary,
  listExpenses,
  grazingHistory,
  leaseEstimate,
  purchaseReport,
  runReport,
  listReminders,
  searchSires,
  ...proposeTools,
]

export const TOOLS_BY_NAME = new Map(RANCHER_TOOLS.map(t => [t.spec.name, t]))

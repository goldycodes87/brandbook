// What an owner is short on a quarter already billed.
//
// Grazing is billed a quarter AHEAD, so the head count is fixed on the
// quarter's first day. Anything that becomes billable later goes uncharged:
// a calf weaned off its dam partway through, an animal that arrived partway
// through. Both are the same fact and are settled the same way, on the next
// invoice, one line each.
//
// This lives on its own because the invoice generator is not the only thing
// that must know the figure -- owner_bill quotes it when Grant asks what Doug
// owes, and a second implementation would drift from this one. That exact
// failure has already cost this project a fortnight once.
//
// From Q1 2027 every head charged is named, so a finished quarter is settled day
// by day against who held what (uncharged, below). What follows is the rule for
// the quarters before that, which were billed as a bare head count.
//
// What it will NOT do is re-audit one of THOSE head counts. Cattle change hands:
// recomputing Q3 2026 against today's herd would bill Doug for seven head that
// were Andy's at the time. An animal is picked up only if it became billable
// INSIDE the quarter, it was this owner's ON THAT DAY, and no line anywhere
// already names it against that quarter -- which is also what makes running
// this every quarter forever safe.

import type { SupabaseClient } from '@supabase/supabase-js'
import { grazingForQuarter } from '@/lib/lease-calculations'
import { loadOwnerHerd } from '@/lib/animal-shares'
import { fmtDate } from '@/lib/format'
import { loadHoldings, must, LEFT_AS, paidLedger, quarterEndOf, runsOf } from '@/lib/ownership-history'
import type { LineItem } from '@/lib/invoice-line-items'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

const money = (n: number) => `$${n.toFixed(2)}`

/**
 * From this quarter on, grazing lines name every animal they charge for, so a
 * quarter can be settled exactly, day by day, in both directions. Quarters
 * before it were billed without names and are not reopened (Grant, Dec 2026).
 */
export const SETTLED_FROM = '2027-01-01'

const DAY = 86_400_000
const ms  = (d: string) => new Date(`${d}T00:00:00Z`).getTime()
const iso = (t: number) => new Date(t).toISOString().slice(0, 10)

/**
 * Catch-up lines for every finished quarter before `billingQuarterStart`.
 * Empty when the owner is square, which is the ordinary case.
 */
export async function grazingCatchUp(
  supabase: DB,
  ownerId: string,
  billingQuarterStart: string,
  monthlyRate: number,
): Promise<LineItem[]> {
  if (monthlyRate <= 0) return []

  // A failed read here would look like nothing had ever been charged.
  const prior = must<{ line_items: unknown }>(await supabase
    .from('invoices')
    .select('line_items')
    .eq('owner_id', ownerId)
    .neq('status', 'void'))
  const ledger = paidLedger(prior)

  // Quarters this owner has been billed grazing for, and the animals already
  // charged against each -- whether in-quarter or by an earlier catch-up.
  const billedQuarters = new Set<string>()
  const chargedAnimals = new Map<string, Set<string>>()
  // Quarters with a grazing line that does not say whose head it was, so an
  // animal missing from the names is not proof it went uncharged.
  const unnamed = new Set<string>()
  for (const inv of prior) {
    const lines = Array.isArray(inv.line_items) ? (inv.line_items as LineItem[]) : []
    for (const l of lines) {
      if (!l.grazing_for) continue
      billedQuarters.add(l.grazing_for)
      if (!l.grazing_head && !l.grazing_credit) unnamed.add(l.grazing_for)
      if (l.weaned_calf) {
        const set = chargedAnimals.get(l.grazing_for) ?? new Set<string>()
        set.add(l.weaned_calf)
        chargedAnimals.set(l.grazing_for, set)
      }
    }
  }

  const out: LineItem[] = []

  for (const qStart of [...billedQuarters].filter(q => q < billingQuarterStart).sort()) {
    const qEnd = quarterEndOf(qStart)

    if (qStart >= SETTLED_FROM) {
      out.push(...await uncharged(supabase, ownerId, qStart, qEnd, monthlyRate,
        ledger.on, unnamed.has(qStart)))
      continue
    }

    const herdThen = await loadOwnerHerd(supabase, ownerId, qEnd)

    const candidates = herdThen.filter(h => {
      const weanedInside =
        h.sex?.toLowerCase() === 'calf' && h.weaning_date &&
        h.weaning_date > qStart && h.weaning_date <= qEnd
      const joinedInside = h.joinedOn && h.joinedOn > qStart && h.joinedOn <= qEnd
      return weanedInside || joinedInside
    })
    if (candidates.length === 0) continue

    // Who held it ON THE DAY it became billable, off the grazing assignment
    // covering that date -- the same record the expense split trusts.
    const { data: holdRows } = await supabase
      .from('grazing_assignments')
      .select('animal_id, owner_id, start_date, end_date')
      .in('animal_id', candidates.map(c => c.id))

    const holds = (holdRows ?? []) as unknown as Array<{
      animal_id: string; owner_id: string | null; start_date: string; end_date: string | null
    }>

    const mine = candidates.filter(c => {
      const day = (c.sex?.toLowerCase() === 'calf' && c.weaning_date && c.weaning_date > qStart)
        ? c.weaning_date : (c.joinedOn ?? qStart)
      const hit = holds.find(h =>
        h.animal_id === c.id && h.start_date <= day && (h.end_date === null || h.end_date >= day))
      // A co-owned animal has no single holder; its share already says this
      // owner holds part of it, so it qualifies on that basis.
      if (c.share < 1) return true
      return (hit?.owner_id ?? null) === ownerId
    })
    if (mine.length === 0) continue

    const already = chargedAnimals.get(qStart) ?? new Set<string>()
    const owing = mine.filter(m => !already.has(m.label))
    if (owing.length === 0) continue

    // Priced by the same function the invoice uses, over that quarter, so a
    // catch-up and an in-quarter part charge cannot come to different money.
    const priced = grazingForQuarter(
      owing.map(w => ({
        id: w.id, sex: w.sex, weaning_date: w.weaning_date, dam_id: w.dam_id,
        label: w.label, share: w.share, joinedOn: w.joinedOn,
      })),
      monthlyRate,
      qStart,
      qEnd,
      // Calves here are priced on their own, without their dams in the list.
      { assumeOnDam: true },
    )

    for (const part of priced.partCharges) {
      out.push({
        // The quantity column is months, and nothing on the page says so
        // unless the description does.
        description: part.reason === 'weaned'
          ? `Weaned calf on ${fmtDate(part.from)}, grazing prorated from ` +
            `${fmtDate(part.from)} to ${fmtDate(qEnd)}. ${part.label} — ` +
            `${part.months} months at ${money(monthlyRate)}/head/month`
          : `Joined the herd on ${fmtDate(part.from)}, grazing prorated from ` +
            `${fmtDate(part.from)} to ${fmtDate(qEnd)}. ${part.label} — ` +
            `${part.months} months at ${money(monthlyRate)}/head/month`,
        quantity:    part.months,
        unit_price:  monthlyRate,
        amount:      part.amount,
        grazing_for: qStart,
        weaned_calf: part.label,
        grazing_head: [{ id: part.id, label: part.label, share: part.share, from: part.from }],
      })
    }
  }

  return out
}

/**
 * Days this owner had an animal, or a share of one, that he has not paid for.
 *
 * Works from who held what on each day, not from the herd as it stands now. The
 * herd now is exactly where the money went missing: a calf weaned in February
 * and sold in March is in nobody's herd by the April invoice, an animal bought
 * from another owner here looks as if it had always been there, and one that
 * arrived on the 30th after invoices went out on the 28th missed the quarter.
 * A half owner who buys the other half owes the second half from that day.
 */
async function uncharged(
  supabase: DB, ownerId: string, qStart: string, qEnd: string, rate: number,
  paidOn: ReturnType<typeof paidLedger>['on'], unnamed: boolean,
): Promise<LineItem[]> {
  const [ownRes, stayRes, shareRes] = await Promise.all([
    // In his name now, in case the grazing never changed over when it was bought.
    supabase.from('animals').select('id').eq('owner_id', ownerId),
    supabase.from('grazing_assignments').select('animal_id, end_date')
      .eq('owner_id', ownerId).lte('start_date', qEnd),
    supabase.from('animal_shares').select('animal_id, effective_to')
      .eq('owner_id', ownerId).lte('effective_from', qEnd),
  ])
  const ids = [...new Set([
    ...must<{ id: string }>(ownRes).map(a => a.id),
    ...must<{ animal_id: string; end_date: string | null }>(stayRes)
      .filter(s => !s.end_date || s.end_date >= qStart).map(s => s.animal_id),
    ...must<{ animal_id: string; effective_to: string | null }>(shareRes)
      .filter(s => !s.effective_to || s.effective_to >= qStart).map(s => s.animal_id),
  ])]
  if (ids.length === 0) return []

  const { data: damRows, error } = await supabase.from('animals').select('dam_id').in('id', ids)
  if (error) throw new Error(`Could not work out the grazing: ${error.message}`)
  const dams = ((damRows ?? []) as Array<{ dam_id: string | null }>).map(d => d.dam_id).filter(Boolean) as string[]
  const { animals, held, lastDay, firstDay } = await loadHoldings(supabase, [...new Set([...ids, ...dams])])

  const quarterDays = Math.round((ms(qEnd) - ms(qStart)) / DAY) + 1
  const out: LineItem[] = []

  for (const id of ids) {
    const a = animals.get(id)
    const arrived = firstDay(id)
    if (!a || !arrived) continue
    const isCalf = a.sex?.toLowerCase() === 'calf'

    // Free beside a dam he is paying for, as on the invoice itself. Once she
    // goes, her calf is a head of its own.
    const onDam = (day: string) =>
      Boolean(a.dam_id) && (a.weaning_date ? day < a.weaning_date : isCalf) && held(ownerId, a.dam_id!, day) > 0

    const label = `#${a.tag_number}${a.ear_tag_color ? ` ${a.ear_tag_color}` : ''}`
    const last  = lastDay(id)

    const runs = runsOf(qStart, qEnd, day => ({
      part: day < arrived || onDam(day) ? 0 : held(ownerId, id, day) - paidOn(id, day).share,
      rate,
    }))
    for (const { from, to, days, part } of runs) {
      // Billable from the first day, and the invoice does not name its head: it
      // was almost certainly in the count.
      if (from === qStart && unnamed) continue

      const amount = Math.round((days * part / quarterDays) * 3 * rate * 100) / 100
      if (amount < 0.01) continue

      const months = Math.round((days / quarterDays) * 3 * 100) / 100
      const dayBefore = iso(ms(from) - DAY)
      const had = dayBefore < arrived ? 0 : held(ownerId, id, dayBefore)
      const has = held(ownerId, id, from)
      const pct = (n: number) => `${Math.round(n * 1000) / 10}%`

      const why =
        a.weaning_date === from || (a.weaning_date && a.weaning_date < from && from === qStart && a.weaning_date > iso(ms(qStart) - 31 * DAY))
          ? `Weaned calf on ${fmtDate(a.weaning_date)}`
          : from > qStart && a.dam_id && from !== arrived && onDam(dayBefore)
            ? `Calf on its own from ${fmtDate(from)}, its dam gone`
            : had > 0 && Math.abs(has - had) > 0.001
              ? `Share went from ${pct(had)} to ${pct(has)} on ${fmtDate(from)}`
              : from === qStart
                ? (paidOn(id, from).share > 0 ? 'Share short on the invoice for the quarter' : 'Not on the invoice for the quarter')
                : `Joined the herd on ${fmtDate(from)}`

      // Why it stops short of the quarter's end. A change of share needs no
      // word here: the next line says it.
      const stopped = to >= qEnd ? ''
        : last === to ? `${LEFT_AS[a.status ?? ''] ?? 'left'} ${fmtDate(to)}, `
        : held(ownerId, id, iso(ms(to) + DAY)) <= 0 ? `changed hands ${fmtDate(to)}, ` : ''

      out.push({
        description:
          `${why}, ${stopped}grazing prorated from ${fmtDate(from)} to ${fmtDate(to)}. ${label} — ` +
          `${months} months at ${money(rate)}/head/month` + (part < 0.999 ? `, ${pct(part)} share` : ''),
        quantity:     months,
        unit_price:   rate,
        amount,
        grazing_for:  qStart,
        weaned_calf:  label,
        grazing_head: [{ id, label, share: part, from, ...(to < qEnd ? { to } : {}) }],
      })
    }
  }
  return out
}

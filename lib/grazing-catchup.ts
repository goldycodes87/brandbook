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
import { loadHoldings, must, LEFT_AS } from '@/lib/ownership-history'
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

/** Last day of the quarter a date falls in. Grazing lines are keyed by first day. */
export function quarterEndOf(start: string): string {
  const d = new Date(`${start}T00:00:00Z`)
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 0))
  return end.toISOString().slice(0, 10)
}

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

  const { data: priorRows } = await supabase
    .from('invoices')
    .select('line_items')
    .eq('owner_id', ownerId)
    .neq('status', 'void')

  const prior = (priorRows ?? []) as unknown as Array<{ line_items: unknown }>

  // Quarters this owner has been billed grazing for, and the animals already
  // charged against each -- whether in-quarter or by an earlier catch-up.
  const billedQuarters = new Set<string>()
  const chargedAnimals = new Map<string, Set<string>>()
  const chargedIds = new Map<string, Set<string>>()
  // Quarters with a grazing line that does not say whose head it was, so an
  // animal missing from the names is not proof it went uncharged.
  const unnamed = new Set<string>()
  for (const inv of prior) {
    const lines = Array.isArray(inv.line_items) ? (inv.line_items as LineItem[]) : []
    for (const l of lines) {
      if (!l.grazing_for) continue
      billedQuarters.add(l.grazing_for)
      if (!l.grazing_head && !l.grazing_credit) unnamed.add(l.grazing_for)
      const ids = chargedIds.get(l.grazing_for) ?? new Set<string>()
      for (const h of l.grazing_head ?? []) ids.add(h.id)
      chargedIds.set(l.grazing_for, ids)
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
        chargedIds.get(qStart) ?? new Set(), unnamed.has(qStart)))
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
 * Animals that ate this owner's grass in a quarter and are on no line for it.
 *
 * Works from who held what on each day, not from the herd as it stands now. The
 * herd now is exactly where the money went missing: a calf weaned in February
 * and sold in March is in nobody's herd by the April invoice, an animal bought
 * from another owner here looks as if it had always been there, and one that
 * arrived on the 30th after invoices went out on the 28th missed the quarter.
 */
async function uncharged(
  supabase: DB, ownerId: string, qStart: string, qEnd: string, rate: number,
  charged: Set<string>, unnamed: boolean,
): Promise<LineItem[]> {
  const [stayRes, shareRes] = await Promise.all([
    supabase.from('grazing_assignments').select('animal_id, end_date')
      .eq('owner_id', ownerId).lte('start_date', qEnd),
    supabase.from('animal_shares').select('animal_id, effective_to')
      .eq('owner_id', ownerId).lte('effective_from', qEnd),
  ])
  const ids = [...new Set([
    ...must<{ animal_id: string; end_date: string | null }>(stayRes)
      .filter(s => !s.end_date || s.end_date >= qStart).map(s => s.animal_id),
    ...must<{ animal_id: string; effective_to: string | null }>(shareRes)
      .filter(s => !s.effective_to || s.effective_to >= qStart).map(s => s.animal_id),
  ])].filter(id => !charged.has(id))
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

    let from: string | null = null, to = '', days = 0, parts = 0
    for (let t = ms(qStart); t <= ms(qEnd); t += DAY) {
      const day = iso(t)
      if (day < arrived || onDam(day)) continue
      const part = held(ownerId, id, day)
      if (part <= 0) continue
      from ??= day
      to = day; days++; parts += part
    }
    if (!from) continue
    // Billable from the first day, and the invoice does not name its head: it
    // was almost certainly in the count.
    if (from === qStart && unnamed) continue

    const amount = Math.round((parts / quarterDays) * 3 * rate * 100) / 100
    if (amount < 0.01) continue

    const label  = `#${a.tag_number}${a.ear_tag_color ? ` ${a.ear_tag_color}` : ''}`
    const months = Math.round((days / quarterDays) * 3 * 100) / 100
    const share  = held(ownerId, id, to)
    const last   = lastDay(id)
    const why =
      a.weaning_date === from || (a.weaning_date && a.weaning_date < from && from === qStart && a.weaning_date > iso(ms(qStart) - 31 * DAY))
        ? `Weaned calf on ${fmtDate(a.weaning_date)}`
        : from !== arrived && a.dam_id && from > qStart && onDam(iso(ms(from) - DAY))
          ? `Calf on its own from ${fmtDate(from)}, its dam gone`
          : from === qStart ? 'Not on the invoice for the quarter' : `Joined the herd on ${fmtDate(from)}`

    out.push({
      description:
        `${why}, ${to < qEnd ? `${last === to ? LEFT_AS[a.status ?? ''] ?? 'left' : 'changed hands'} ${fmtDate(to)}, ` : ''}` +
        `grazing prorated from ${fmtDate(from)} to ${fmtDate(to)}. ${label} — ` +
        `${months} months at ${money(rate)}/head/month` +
        (share < 1 ? `, ${Math.round(share * 1000) / 10}% share` : ''),
      quantity:     months,
      unit_price:   rate,
      amount,
      grazing_for:  qStart,
      weaned_calf:  label,
      grazing_head: [{ id, label, share, from, ...(to < qEnd ? { to } : {}) }],
    })
  }
  return out
}

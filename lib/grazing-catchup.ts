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
// What it will NOT do is re-audit a quarter's head count. Cattle change hands:
// recomputing Q3 2026 against today's herd would bill Doug for seven head that
// were Andy's at the time. An animal is picked up only if it became billable
// INSIDE the quarter, it was this owner's ON THAT DAY, and no line anywhere
// already names it against that quarter -- which is also what makes running
// this every quarter forever safe.

import type { SupabaseClient } from '@supabase/supabase-js'
import { grazingForQuarter } from '@/lib/lease-calculations'
import { loadOwnerHerd } from '@/lib/animal-shares'
import { fmtDate } from '@/lib/format'
import type { LineItem } from '@/lib/invoice-line-items'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

const money = (n: number) => `$${n.toFixed(2)}`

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
  for (const inv of prior) {
    const lines = Array.isArray(inv.line_items) ? (inv.line_items as LineItem[]) : []
    for (const l of lines) {
      if (!l.grazing_for) continue
      billedQuarters.add(l.grazing_for)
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

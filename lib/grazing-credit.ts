// Grazing paid for and not used.
//
// The fee is paid a quarter ahead. When an animal is sold, dies, is butchered
// or changes hands partway through, the days after it left were paid for and
// not grazed, and go back to the owner on his next invoice.
//
// It works only from what was CHARGED. Every grazing line names the animals it
// covers (grazing_head), so a credit can never exceed what that animal cost, a
// calf that was free beside its dam earns none, and an animal sold between the
// invoice going out and the quarter starting is credited in full. Lines from
// before Q1 2027 carry no names, which is where this begins.

import type { SupabaseClient } from '@supabase/supabase-js'
import { quarterEndOf } from '@/lib/grazing-catchup'
import { selfOwnerId } from '@/lib/ranch-owned'
import { hasLeft } from '@/lib/grazing-end'
import { fmtDate } from '@/lib/format'
import type { LineItem } from '@/lib/invoice-line-items'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

/** Grant's call, Dec 23 2026: credits start here and nothing earlier reopens. */
export const CREDITS_FROM = '2027-01-01'

const DAY = 86_400_000
const ms  = (d: string) => new Date(`${d}T00:00:00Z`).getTime()
const iso = (t: number) => new Date(t).toISOString().slice(0, 10)
const usd = (n: number) => `$${n.toFixed(2)}`

const WHY: Record<string, string> = {
  sold: 'Sold', deceased: 'Died', harvested: 'Butchered', transferred: 'Left the herd',
}

/** A failed read must not look like "nothing owed" on a man's bill. */
function must<T>(r: { data: unknown; error: { message: string } | null }): T[] {
  if (r.error) throw new Error(`Grazing credit: ${r.error.message}`)
  return (r.data ?? []) as T[]
}

/**
 * Credit lines for quarters starting before `before`, less anything already
 * credited. Amounts are negative. Empty when nothing left, the ordinary case.
 */
export async function grazingCredits(supabase: DB, ownerId: string, before: string): Promise<LineItem[]> {
  const invoices = must<{ line_items: unknown }>(await supabase
    .from('invoices').select('line_items').eq('owner_id', ownerId).neq('status', 'void'))

  const charged: Array<{ quarter: string; rate: number; id: string; label: string; share: number; from: string }> = []
  const credited = new Map<string, number>()
  for (const inv of invoices) {
    for (const l of (Array.isArray(inv.line_items) ? inv.line_items : []) as LineItem[]) {
      const q = l.grazing_for
      if (!q || q < CREDITS_FROM || q >= before) continue
      if (l.grazing_credit) {
        const key = `${l.grazing_credit}|${q}`
        credited.set(key, (credited.get(key) ?? 0) + Math.abs(Number(l.amount) || 0))
      }
      for (const h of l.grazing_head ?? []) {
        charged.push({ quarter: q, rate: Number(l.unit_price) || 0, ...h })
      }
    }
  }
  if (charged.length === 0) return []

  const ids = [...new Set(charged.map(c => c.id))]
  const [aRes, tRes, sRes, shRes, gRes, self] = await Promise.all([
    supabase.from('animals').select('id, status, owner_id, disposition_date').in('id', ids),
    supabase.from('calf_transfers').select('animal_id, from_owner_id, transfer_date').in('animal_id', ids),
    supabase.from('sales').select('animal_id, owner_id, buyer_owner_id, sale_date').in('animal_id', ids),
    supabase.from('animal_shares').select('animal_id, owner_id, share_pct, effective_from, effective_to').in('animal_id', ids),
    supabase.from('grazing_assignments').select('animal_id, start_date, end_date, owner_id').in('animal_id', ids),
    selfOwnerId(supabase),
  ])
  type A = { id: string; status: string | null; owner_id: string | null; disposition_date: string | null }
  const animals = new Map(must<A>(aRes).map(a => [a.id, a]))
  const shares  = must<{ animal_id: string; owner_id: string; share_pct: number; effective_from: string; effective_to: string | null }>(shRes)
  const stays   = must<{ animal_id: string; start_date: string; end_date: string | null; owner_id: string | null }>(gRes)
  // A sale to another owner here is the same event as a transfer.
  const handovers = [
    ...must<{ animal_id: string; from_owner_id: string | null; transfer_date: string | null }>(tRes)
      .map(t => ({ animal: t.animal_id, from: t.from_owner_id, on: t.transfer_date })),
    ...must<{ animal_id: string; owner_id: string | null; buyer_owner_id: string | null; sale_date: string }>(sRes)
      .filter(s => s.buyer_owner_id).map(s => ({ animal: s.animal_id, from: s.owner_id, on: s.sale_date })),
  ].filter(h => h.on).sort((a, b) => a.on!.localeCompare(b.on!))

  /** Its last day here, when it has gone. */
  const lastDay = (a: A): string | null => {
    if (!hasLeft(a.status)) return null
    if (a.disposition_date) return a.disposition_date
    // No date on the record: the day its grazing ended is the next best thing,
    // unless a stay is still open and there is nothing to go on.
    const mine = stays.filter(s => s.animal_id === a.id)
    return mine.length && mine.every(s => s.end_date) ? mine.map(s => s.end_date!).sort().at(-1)! : null
  }

  /** How much of it this owner held, and had here, on a day. */
  const held = (a: A, day: string): number => {
    const last = lastDay(a)
    if (last && day > last) return 0
    const live = shares.filter(s =>
      s.animal_id === a.id && s.effective_from <= day && (!s.effective_to || s.effective_to >= day))
    const whole = live.reduce((t, s) => t + Number(s.share_pct), 0)
    if (whole > 0) return live.filter(s => s.owner_id === ownerId).reduce((t, s) => t + Number(s.share_pct), 0) / whole
    const own = (id: string | null) => ((id ?? self) === ownerId ? 1 : 0)
    const mine = handovers.filter(h => h.animal === a.id)
    if (mine.length) return own((mine.find(h => h.on! >= day) ?? { from: a.owner_id }).from)
    // No recorded handover, so whose grass it was standing on that day decides,
    // the same record the hay is split by. Correcting a wrong owner on the
    // animal's page is not a sale and must not look like one.
    const stay = stays.find(s => s.animal_id === a.id && s.start_date <= day && (!s.end_date || s.end_date >= day))
    return own(stay?.owner_id ?? a.owner_id)
  }

  const out: LineItem[] = []
  for (const c of charged) {
    const a = animals.get(c.id)
    if (!a || c.rate <= 0) continue
    const qEnd = quarterEndOf(c.quarter)
    const quarterDays = Math.round((ms(qEnd) - ms(c.quarter)) / DAY) + 1

    // Back from the last day of the quarter for as long as he holds less than
    // he paid for. Going backwards is what makes this a departure and not a
    // purchase: an animal he bought late and still has stops at once.
    let days = 0, lost = 0
    for (let t = ms(qEnd); t >= ms(c.from); t -= DAY) {
      const short = c.share - held(a, iso(t))
      if (short <= 0.0001) break
      days++; lost += short
    }
    if (days === 0) continue

    const owed = Math.round((lost / quarterDays) * 3 * c.rate * 100) / 100
    const amount = Math.round((owed - (credited.get(`${c.id}|${c.quarter}`) ?? 0)) * 100) / 100
    if (amount < 0.01) continue

    const from   = iso(ms(qEnd) - (days - 1) * DAY)
    const last   = lastDay(a)
    const months = Math.round((days / quarterDays) * 3 * 100) / 100
    out.push({
      description:
        `${last && last < qEnd ? `${WHY[a.status ?? ''] ?? 'Left'} ${fmtDate(last)}` : 'Changed hands'}, ` +
        `grazing credited from ${fmtDate(from)} to ${fmtDate(qEnd)}. ${c.label} — ` +
        `${months} months at ${usd(c.rate)}/head/month` +
        (c.share < 1 ? `, ${Math.round(c.share * 1000) / 10}% share` : ''),
      quantity:       months,
      unit_price:     -c.rate,
      amount:         -amount,
      grazing_for:    c.quarter,
      grazing_credit: c.id,
    })
  }
  return out
}

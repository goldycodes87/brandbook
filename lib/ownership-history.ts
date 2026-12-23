// Who held an animal, and how much of it, on any given day.
//
// One answer, used both to charge an owner for days he had an animal and to
// credit him for days he did not. If the two ever judged ownership differently
// a sale would bill and refund different weeks.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selfOwnerId } from '@/lib/ranch-owned'
import { hasLeft } from '@/lib/grazing-end'
import type { LineItem } from '@/lib/invoice-line-items'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export interface HeldAnimal {
  id: string; status: string | null; owner_id: string | null; disposition_date: string | null
  sex: string | null; dam_id: string | null; weaning_date: string | null
  tag_number: string | null; ear_tag_color: string | null
}

/** A failed read must not look like "nothing owed" on a man's bill. */
export function must<T>(r: { data: unknown; error: { message: string } | null }): T[] {
  if (r.error) throw new Error(`Could not work out the bill: ${r.error.message}`)
  return (r.data ?? []) as T[]
}

export async function loadHoldings(supabase: DB, ids: string[]) {
  const [aRes, tRes, sRes, shRes, gRes, self] = await Promise.all([
    supabase.from('animals')
      .select('id, status, owner_id, disposition_date, sex, dam_id, weaning_date, tag_number, ear_tag_color').in('id', ids),
    supabase.from('calf_transfers').select('animal_id, from_owner_id, transfer_date').in('animal_id', ids),
    supabase.from('sales').select('animal_id, owner_id, buyer_owner_id, sale_date').in('animal_id', ids),
    supabase.from('animal_shares').select('animal_id, owner_id, share_pct, effective_from, effective_to').in('animal_id', ids),
    supabase.from('grazing_assignments').select('animal_id, start_date, end_date, owner_id').in('animal_id', ids),
    selfOwnerId(supabase),
  ])
  const animals = new Map(must<HeldAnimal>(aRes).map(a => [a.id, a]))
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
  const lastDay = (id: string): string | null => {
    const a = animals.get(id)
    if (!a || !hasLeft(a.status)) return null
    if (a.disposition_date) return a.disposition_date
    // No date on the record: the day its grazing ended is the next best thing,
    // unless a stay is still open and there is nothing to go on.
    const mine = stays.filter(s => s.animal_id === id)
    return mine.length && mine.every(s => s.end_date) ? mine.map(s => s.end_date!).sort().at(-1)! : null
  }

  /** The first day it was on grass here at all. */
  const firstDay = (id: string): string | null =>
    stays.filter(s => s.animal_id === id).map(s => s.start_date).sort()[0] ?? null

  /** Whose it was on a day, leaving shares aside. */
  const ownerOn = (id: string, day: string): string | null => {
    const mine = handovers.filter(h => h.animal === id)
    const next = mine.find(h => h.on! >= day)
    if (next) return next.from ?? self
    // No recorded handover still to come, so whose grass it was standing on that
    // day decides, the same record the hay is split by. Correcting a wrong owner
    // on the animal's page is not a sale and must not look like one, and an
    // animal bought from Andy in September can change hands again in March by a
    // change of shares, which writes no transfer: today's owner is not March's.
    const stay = stays.find(s => s.animal_id === id && s.start_date <= day && (!s.end_date || s.end_date >= day))
    // Unless that stay runs straight through the last handover, never having
    // been split. Then it still carries the seller's name.
    const sold = mine.at(-1)
    const now  = animals.get(id)?.owner_id
    if (stay && sold && stay.start_date <= sold.on!) return now ?? self
    return stay?.owner_id ?? now ?? self
  }

  /** The fraction this owner held, of an animal still here, on a day. */
  const held = (ownerId: string, id: string, day: string): number => {
    if (!animals.has(id)) return 0
    const last = lastDay(id)
    if (last && day > last) return 0
    const live = shares.filter(s =>
      s.animal_id === id && s.effective_from <= day && (!s.effective_to || s.effective_to >= day))
    const whole = live.reduce((t, s) => t + Number(s.share_pct), 0)
    if (whole > 0) return live.filter(s => s.owner_id === ownerId).reduce((t, s) => t + Number(s.share_pct), 0) / whole
    return ownerOn(id, day) === ownerId ? 1 : 0
  }

  return { animals, held, ownerOn, lastDay, firstDay }
}

/** "sold", "died", "butchered": how an animal left, for a line on a bill. */
export const LEFT_AS: Record<string, string> = {
  sold: 'sold', deceased: 'died', harvested: 'butchered', transferred: 'left the herd',
}

/** Last day of the quarter a date falls in. Grazing lines are keyed by first day. */
export function quarterEndOf(start: string): string {
  const d = new Date(`${start}T00:00:00Z`)
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 0))
  return end.toISOString().slice(0, 10)
}

/**
 * What an owner has paid for, by animal and day: every share charged on his
 * invoices, less every share credited back. Both the catch-up and the credit
 * settle against this, so a day is never charged twice, never credited twice,
 * and half a heifer already billed is not billed again when he buys the rest.
 */
export function paidLedger(invoices: Array<{ line_items: unknown }>) {
  const rows: Array<{ id: string; label: string; quarter: string; from: string; to: string; share: number; rate: number }> = []
  for (const inv of invoices) {
    for (const l of (Array.isArray(inv.line_items) ? inv.line_items : []) as LineItem[]) {
      const q = l.grazing_for
      if (!q) continue
      for (const h of l.grazing_head ?? []) {
        rows.push({ id: h.id, label: h.label, quarter: q, from: h.from, to: h.to ?? quarterEndOf(q), share: h.share, rate: Number(l.unit_price) || 0 })
      }
      if (l.grazing_credit && l.grazing_credit_days) {
        const d = l.grazing_credit_days
        rows.push({ id: l.grazing_credit, label: '', quarter: q, from: d.from, to: d.to, share: -d.share, rate: 0 })
      }
    }
  }
  const byId = new Map<string, typeof rows>()
  for (const r of rows) byId.set(r.id, [...(byId.get(r.id) ?? []), r])

  /** Share paid for on a day, and the monthly rate it was paid at. */
  const on = (id: string, day: string) => {
    let share = 0, charged = 0, value = 0
    for (const r of byId.get(id) ?? []) {
      if (day < r.from || day > r.to) continue
      share += r.share
      if (r.share > 0) { charged += r.share; value += r.share * r.rate }
    }
    return { share, rate: charged > 0 ? value / charged : 0 }
  }
  return { rows, on }
}

export interface Run { from: string; to: string; days: number; part: number; rate: number }

/** Consecutive days with the same figure, gathered so each prints as one line. */
export function runsOf(first: string, last: string, at: (day: string) => { part: number; rate: number }): Run[] {
  const out: Run[] = []
  let open: Run | null = null
  for (let t = Date.parse(`${first}T00:00:00Z`); t <= Date.parse(`${last}T00:00:00Z`); t += 86_400_000) {
    const day = new Date(t).toISOString().slice(0, 10)
    const { part, rate } = at(day)
    // Thirds do not add up to a whole in decimals. A tenth of a percent is
    // rounding, not a share of a cow.
    if (part <= 0.001) { open = null; continue }
    if (open && Math.abs(open.part - part) < 0.001 && Math.abs(open.rate - rate) < 0.005) {
      open.to = day; open.days++
    } else {
      open = { from: day, to: day, days: 1, part, rate }
      out.push(open)
    }
  }
  return out
}

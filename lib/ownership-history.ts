// Who held an animal, and how much of it, on any given day.
//
// One answer, used both to charge an owner for days he had an animal and to
// credit him for days he did not. If the two ever judged ownership differently
// a sale would bill and refund different weeks.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selfOwnerId } from '@/lib/ranch-owned'
import { hasLeft } from '@/lib/grazing-end'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export interface HeldAnimal {
  id: string; status: string | null; owner_id: string | null; disposition_date: string | null
  sex: string | null; dam_id: string | null; weaning_date: string | null
  tag_number: string | null; ear_tag_color: string | null
}

/** A failed read must not look like "nothing owed" on a man's bill. */
export function must<T>(r: { data: unknown; error: { message: string } | null }): T[] {
  if (r.error) throw new Error(`Could not work out the grazing: ${r.error.message}`)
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

  /** The fraction this owner held, of an animal still here, on a day. */
  const held = (ownerId: string, id: string, day: string): number => {
    const a = animals.get(id)
    if (!a) return 0
    const last = lastDay(id)
    if (last && day > last) return 0
    const live = shares.filter(s =>
      s.animal_id === id && s.effective_from <= day && (!s.effective_to || s.effective_to >= day))
    const whole = live.reduce((t, s) => t + Number(s.share_pct), 0)
    if (whole > 0) return live.filter(s => s.owner_id === ownerId).reduce((t, s) => t + Number(s.share_pct), 0) / whole

    const own = (o: string | null) => ((o ?? self) === ownerId ? 1 : 0)
    const mine = handovers.filter(h => h.animal === id)
    if (mine.length) return own((mine.find(h => h.on! >= day) ?? { from: a.owner_id }).from)
    // No recorded handover, so whose grass it was standing on that day decides,
    // the same record the hay is split by. Correcting a wrong owner on the
    // animal's page is not a sale and must not look like one.
    const stay = stays.find(s => s.animal_id === id && s.start_date <= day && (!s.end_date || s.end_date >= day))
    return own(stay?.owner_id ?? a.owner_id)
  }

  return { animals, held, lastDay, firstDay }
}

/** "sold", "died", "butchered": how an animal left, for a line on a bill. */
export const LEFT_AS: Record<string, string> = {
  sold: 'sold', deceased: 'died', harvested: 'butchered', transferred: 'left the herd',
}

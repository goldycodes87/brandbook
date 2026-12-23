// Ending an animal's grazing, and handing it to a new owner.
//
// Shared costs are split by grazing_assignments, not by animals.status, so an
// assignment left open keeps earning animal-days for an animal that is gone:
// its owner overpays and everyone else underpays. Selling closed it; butchering
// did not, a death recorded by the assistant did not, and neither did a sale to
// another owner here. Every way out now goes through this file.

import type { SupabaseClient } from '@supabase/supabase-js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export const LEFT_HERD = ['sold', 'deceased', 'transferred', 'harvested'] as const
export const hasLeft = (status: string | null | undefined) =>
  (LEFT_HERD as readonly string[]).includes(status ?? '')

/**
 * End its grazing. `on` is its last day here.
 *
 * Catches stays that END later as well as open ones: a sale typed in a month
 * late can find the animal already moved to another lease in the meantime, and
 * none of those days happened.
 */
export async function endGrazing(supabase: DB, animalId: string, on: string) {
  const { data, error } = await supabase
    .from('grazing_assignments')
    .update({ end_date: on })
    .eq('animal_id', animalId)
    .or(`end_date.is.null,end_date.gt.${on}`)
    .select('id')
  return { closed: (data ?? []).length, error: error?.message ?? null }
}

/**
 * The animal stays where it is and changes hands: the seller's grazing ends on
 * the day, the buyer's starts the next. Without the split the whole stay reads
 * as one man's, and a quarter already paid for moves onto the other's bill.
 *
 * Call it AFTER animals.owner_id is updated. A trigger fills a missing owner
 * from the animal, and would otherwise stamp the buyer's row with the seller.
 */
export async function handOverGrazing(
  supabase: DB, animalId: string, on: string, buyerOwnerId: string | null, note: string,
) {
  const { data: openRows, error } = await supabase
    .from('grazing_assignments')
    .select('id, lease_id, start_date, owner_id')
    .eq('animal_id', animalId)
    .is('end_date', null)
  if (error) return { closed: 0, reopened: 0, error: error.message }
  const rows = (openRows ?? []) as Array<{ id: string; lease_id: string | null; start_date: string; owner_id: string | null }>

  const next = new Date(`${on}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  const nextDay = next.toISOString().slice(0, 10)

  let reopened = 0
  for (const row of rows) {
    // Already the buyer's: nothing changes hands.
    if (row.owner_id && row.owner_id === buyerOwnerId) continue
    // Not started yet: it belongs wholly to the buyer, and splitting it would
    // leave a row that ends before it begins.
    if (row.start_date > on) {
      await supabase.from('grazing_assignments').update({ owner_id: buyerOwnerId }).eq('id', row.id)
      continue
    }
    const { error: endErr } = await supabase.from('grazing_assignments')
      .update({ end_date: on, removal_reason: 'ownership transfer' }).eq('id', row.id)
    if (endErr) return { closed: rows.length, reopened, error: endErr.message }

    // An assignment needs a lease; one without is not something to invent.
    if (!row.lease_id) continue
    const { error: insErr } = await supabase.from('grazing_assignments').insert({
      animal_id: animalId, lease_id: row.lease_id, start_date: nextDay, end_date: null,
      owner_id: buyerOwnerId, notes: note,
    })
    if (insErr) return { closed: rows.length, reopened, error: insErr.message }
    reopened++
  }
  return { closed: rows.length, reopened, error: null }
}

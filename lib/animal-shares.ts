// Who owns a share of which animal, and how much.
//
// animals.owner_id holds one owner. That is true of all but a handful of head
// — a show heifer bought 50/50, a bull syndicated between neighbours — and the
// whole of the billing engine was written on the assumption that it is always
// true. This resolves the exception without making every caller think about it.
//
// The contract that keeps this safe: AN ANIMAL WITH NO SHARE ROWS IS WHOLLY ITS
// animals.owner_id. Every animal on this ranch is in that state today, so
// adding this changes no figure anywhere until somebody records a share.
//
// Shares are read AS OF A DATE, like grazing_assignments.owner_id, so a quarter
// that has been invoiced does not change when a half-interest is later sold.

import type { SupabaseClient } from '@supabase/supabase-js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export interface Share {
  owner_id: string
  /** 0–100. The shares live on a given day total 100. */
  pct: number
}

export type SharesByAnimal = Map<string, Share[]>

/**
 * Shares for these animals as they stood on `asOf`.
 *
 * Animals with no share rows are simply absent from the map — callers fall
 * back to the animal's own owner_id, which is what `splitByShares` does.
 */
export async function loadShares(
  supabase: DB,
  animalIds: string[],
  asOf: string,
): Promise<SharesByAnimal> {
  const out: SharesByAnimal = new Map()
  if (animalIds.length === 0) return out

  const { data } = await supabase
    .from('animal_shares')
    .select('animal_id, owner_id, share_pct, effective_from, effective_to')
    .in('animal_id', animalIds)
    .lte('effective_from', asOf)

  const rows = (data ?? []) as Array<{
    animal_id: string; owner_id: string; share_pct: number
    effective_from: string; effective_to: string | null
  }>

  for (const r of rows) {
    // Filtered here rather than in the query: "ended, or not ended yet" is an
    // OR across a nullable column, and getting it wrong silently drops a share.
    if (r.effective_to !== null && r.effective_to < asOf) continue
    out.set(r.animal_id, [...(out.get(r.animal_id) ?? []), {
      owner_id: r.owner_id,
      pct: Number(r.share_pct) || 0,
    }])
  }

  return out
}

/**
 * How one animal's something — days, a cost, a head — divides between owners.
 *
 * Returns a single whole portion for the ordinary case, so a caller that never
 * meets a shared animal behaves exactly as it did before shares existed.
 */
export function splitByShares(
  animalId: string,
  ownAnimalOwnerId: string | null,
  shares: SharesByAnimal,
  amount: number,
): Array<{ owner_id: string | null; amount: number }> {
  const mine = shares.get(animalId)
  if (!mine || mine.length === 0) {
    return [{ owner_id: ownAnimalOwnerId, amount }]
  }

  // Normalised against the shares actually present rather than assumed to be
  // 100. The database trigger enforces the total, but a split that silently
  // lost a percent would be a billing error nobody could see.
  const total = mine.reduce((s, x) => s + x.pct, 0)
  if (total <= 0) return [{ owner_id: ownAnimalOwnerId, amount }]

  return mine.map(s => ({ owner_id: s.owner_id, amount: (amount * s.pct) / total }))
}

/**
 * An owner's herd for billing: the animals wholly theirs, plus the ones they
 * hold a share of, each carrying the fraction they hold.
 *
 * This exists because `animals.owner_id = X` is not the same question as "what
 * is X billed for" once an animal can be co-owned. The quarterly generator and
 * owner_bill both asked the first and meant the second, so a heifer recorded
 * under Grant's name would never have reached Doug's invoice and he would have
 * paid nothing for the half he owns.
 */
export async function loadOwnerHerd(
  supabase: DB,
  ownerId: string,
  asOf: string,
): Promise<Array<{
  id: string; sex: string | null; weaning_date: string | null; dam_id: string | null
  tag_number: string | null; ear_tag_color: string | null; label: string; share: number
  joinedOn: string | null
}>> {
  const { data: shareRows } = await supabase
    .from('animal_shares')
    .select('animal_id, share_pct, effective_from, effective_to')
    .eq('owner_id', ownerId)
    .lte('effective_from', asOf)

  const live = ((shareRows ?? []) as Array<{
    animal_id: string; share_pct: number; effective_from: string; effective_to: string | null
  }>).filter(r => r.effective_to === null || r.effective_to >= asOf)

  const heldPct = new Map(live.map(r => [r.animal_id, Number(r.share_pct) || 0]))

  // Own outright, or hold a piece of. A co-owned animal appears once whichever
  // name is on animals.owner_id.
  const ids = [...heldPct.keys()]
  const { data: rows } = ids.length
    ? await supabase
        .from('animals')
        .select('id, sex, weaning_date, dam_id, tag_number, ear_tag_color, owner_id')
        .eq('status', 'active')
        .or(`owner_id.eq.${ownerId},id.in.(${ids.join(',')})`)
    : await supabase
        .from('animals')
        .select('id, sex, weaning_date, dam_id, tag_number, ear_tag_color, owner_id')
        .eq('status', 'active')
        .eq('owner_id', ownerId)

  const animals = (rows ?? []) as unknown as Array<{
    id: string; sex: string | null; weaning_date: string | null; dam_id: string | null
    tag_number: string | null; ear_tag_color: string | null; owner_id: string | null
  }>

  // Shares for every animal in the set, so a co-owned one knows its whole.
  const allShares = await loadShares(supabase, animals.map(a => a.id), asOf)

  // The first day each animal was on grass at all. An animal that arrived
  // partway through a quarter owes that quarter in part, not in full, and
  // this is the date that says so.
  const { data: firstRows } = animals.length
    ? await supabase
        .from('grazing_assignments')
        .select('animal_id, start_date, owner_id')
        .in('animal_id', animals.map(a => a.id))
        .order('start_date')
    : { data: [] }

  const firstDay = new Map<string, string>()
  // Bought from another owner here, it joined THIS herd the day it changed
  // hands, not the day the last man brought it in. A co-owned one is stamped
  // with a single name, so there the first day of all stands.
  let before: { animal_id: string; owner_id: string | null } | null = null
  const rowsByAnimal = ((firstRows ?? []) as Array<{ animal_id: string; start_date: string; owner_id: string | null }>)
    .slice().sort((a, b) => a.animal_id.localeCompare(b.animal_id) || a.start_date.localeCompare(b.start_date))
  for (const r of rowsByAnimal) {
    const bought = before?.animal_id === r.animal_id && before.owner_id !== ownerId &&
      r.owner_id === ownerId && !heldPct.has(r.animal_id)
    if (!firstDay.has(r.animal_id) || bought) firstDay.set(r.animal_id, r.start_date)
    before = r
  }

  return animals.map(a => {
    const mine = allShares.get(a.id)
    let share = 1
    if (mine && mine.length > 0) {
      const whole = mine.reduce((t, x) => t + x.pct, 0)
      share = whole > 0 ? (heldPct.get(a.id) ?? 0) / whole : 0
    }
    return {
      id: a.id, sex: a.sex, weaning_date: a.weaning_date, dam_id: a.dam_id,
      tag_number: a.tag_number, ear_tag_color: a.ear_tag_color,
      label: `#${a.tag_number}${a.ear_tag_color ? ` ${a.ear_tag_color}` : ''}`,
      share,
      joinedOn: firstDay.get(a.id) ?? null,
    }
  }).filter(a => a.share > 0)
}

/** What fraction of an animal one owner holds, 0–1. Used for the grazing fee. */
export function shareOf(
  animalId: string,
  ownAnimalOwnerId: string | null,
  shares: SharesByAnimal,
  ownerId: string | null,
): number {
  const mine = shares.get(animalId)
  if (!mine || mine.length === 0) return ownAnimalOwnerId === ownerId ? 1 : 0
  const total = mine.reduce((s, x) => s + x.pct, 0)
  if (total <= 0) return ownAnimalOwnerId === ownerId ? 1 : 0
  const hit = mine.find(s => s.owner_id === ownerId)
  return hit ? hit.pct / total : 0
}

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

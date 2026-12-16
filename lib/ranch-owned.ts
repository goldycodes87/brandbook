// Is this animal the ranch's own, or a lessor's?
//
// Two things have meant "the ranch owns it" at different times:
//
//   - owner_id NULL          — the original convention
//   - owner_id = the is_self — `Legacy Land & Cattle (Me)` in grazing_owners
//     grazing_owners row
//
// Both now read the same way, everywhere, so a herd report cannot say twelve
// head are ranch-owned while lease billing reckons they belong to a lessor.
// Code that asks "is it a lessor's?" must go through here rather than testing
// `owner_id !== null` by hand, because one such test — the home-lease billing
// guard — is the difference between Grant grazing his own cattle for nothing
// and being invoiced for them on his own place.
//
// The expense allocator does the equivalent normalisation in its own
// ownerKeyOf(); this is the same idea for everything that is not a split.

import type { SupabaseClient } from '@supabase/supabase-js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

/** The grazing_owners row flagged is_self, or null when none is configured. */
export async function selfOwnerId(supabase: DB): Promise<string | null> {
  const { data } = await supabase
    .from('grazing_owners')
    .select('id')
    .eq('is_self', true)
    .maybeSingle()
  return (data as { id: string } | null)?.id ?? null
}

/** True when the ranch itself owns the animal, under either convention. */
export function isRanchOwned(ownerId: string | null | undefined, selfId: string | null): boolean {
  return ownerId == null || (selfId != null && ownerId === selfId)
}

/** True when a lessor owns it — the one that decides whether it gets billed. */
export function isLessorOwned(ownerId: string | null | undefined, selfId: string | null): boolean {
  return !isRanchOwned(ownerId, selfId)
}

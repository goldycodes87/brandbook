export const dynamic = 'force-dynamic'

import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getOwnerSession } from '@/lib/owner-auth'

export async function GET() {
  const session = await getOwnerSession()
  if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const supabase = createAdminClient()

  // Animals this owner holds a share of, as well as the ones wholly theirs.
  // A show heifer owned 50/50 belongs on both men's screens; without this she
  // appears only for whoever happens to be in animals.owner_id and the other
  // owner cannot see the animal he is being billed for.
  const { data: shareRows } = await supabase
    .from('animal_shares')
    .select('animal_id')
    .eq('owner_id', session.id)
    .is('effective_to', null)
  const sharedIds = [...new Set(
    ((shareRows ?? []) as Array<{ animal_id: string }>).map(r => r.animal_id),
  )]

  const { data, error } = await supabase
    .from('animals')
    // photos and dob were missing, which is why every card in the portal
    // showed a cow emoji: the page has rendered a photo since it shipped and
    // was never sent one. Four of Doug's six head have a picture on file.
    .select('id, tag_number, name, sex, breed, status, photos, dob, ear_tag_color')
    .or(
      sharedIds.length
        ? `owner_id.eq.${session.id},id.in.(${sharedIds.join(',')})`
        : `owner_id.eq.${session.id}`,
    )
    // What he owns now, not everything that was ever his.
    //
    // There was no status filter, so an owner's herd screen listed animals he
    // had already sold. Andy is the live example: he sold out, and the one row
    // still carrying his name is steer #77 marked sold — so his portal opened
    // on "My Cattle: 1 head" for cattle he no longer has and has been paid for.
    //
    // The sale itself is not hidden by this; it is in his statement and his
    // sale history, which is where a sold animal belongs. This screen answers
    // "what is standing in the pasture with my brand on it".
    .eq('status', 'active')
    .order('tag_number', { ascending: true, nullsFirst: false })
    .limit(200)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data: data ?? [] })
}

// BROKEN AGAINST THE SCHEMA — the queries below, not the types.
//
// This file asks for columns that do not exist. vet_cases has vet_id, not
// vet_invite_id; vet_messages has sender_id/sender_role and no direction;
// treatment_plans has no case_id, withdrawal_days or instructions. Every one
// of those calls fails at runtime and has since the schema moved under this
// code. vet_cases, vet_messages, treatment_plans and vet_invites all hold
// zero rows and no profile has role=vet, which is the evidence: nothing has
// ever run through here.
//
// It is not a rename. vet_cases.vet_id and vet_messages.sender_id are
// foreign keys to profiles, while getVetSession() returns a portal_memberships
// id — the portal was moved to portal_people and these tables were not. There
// is no value this code could pass that the foreign key would accept, so the
// fix is a migration plus a rebuild, not an edit. Guessing a mapping would
// ship invented behaviour into a portal a real vet is meant to use.
//
// Each broken line carries its own @ts-expect-error rather than the file
// carrying @ts-nocheck, so the REST of the file stays type-checked and a
// directive starts erroring the moment its line is genuinely fixed. Delete
// them as the rebuild lands and let the compiler list what is left.
export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getVetSession } from '@/lib/vet-auth'

export async function GET() {
  const vet = await getVetSession()
  if (!vet) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const supabase = createAdminClient()
  const { data, error } = await supabase
    .from('vet_cases')
    .select('id, title, status, description, created_at, updated_at, animal:animal_id ( id, tag_number, name )')
    // @ts-expect-error -- vet_cases has vet_id (FK to profiles), not vet_invite_id; see the banner at the top of this file.
    .eq('vet_invite_id', vet.id)
    .order('updated_at', { ascending: false })
    .limit(50)

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data })
}

export async function POST(req: NextRequest) {
  const vet = await getVetSession()
  if (!vet) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { animal_id, title, description } = body

  if (!title) return NextResponse.json({ error: 'title is required' }, { status: 400 })

  const supabase = createAdminClient()
  const { data, error } = await supabase
    .from('vet_cases')
    .insert({
      animal_id: animal_id || null,
      // @ts-expect-error -- vet_cases has vet_id (FK to profiles), not vet_invite_id; see the banner at the top of this file.
      vet_invite_id: vet.id,
      title,
      description: description || null,
      status: 'open',
    })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data }, { status: 201 })
}

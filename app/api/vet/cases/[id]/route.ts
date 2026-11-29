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

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const vet = await getVetSession()
  if (!vet) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('vet_cases')
    .select('*, animal:animal_id ( id, tag_number, name, breed, sex, dob ), notes:case_notes ( * )')
    .eq('id', id)
    // @ts-expect-error -- vet_cases has vet_id (FK to profiles), not vet_invite_id; see the banner at the top of this file.
    .eq('vet_invite_id', vet.id)
    .maybeSingle()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  return NextResponse.json({ data })
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const vet = await getVetSession()
  if (!vet) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { id } = await params
  const body = await req.json()
  const { status, title, description } = body

  const supabase = createAdminClient()
  const update: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (status !== undefined) {
    update.status = status
    if (status === 'resolved') update.resolved_at = new Date().toISOString()
  }
  if (title !== undefined) update.title = title
  if (description !== undefined) update.description = description

  const { data, error } = await supabase
    .from('vet_cases')
    // @ts-expect-error -- the update object is poisoned by vet_invite_id below; see the banner at the top of this file.
    .update(update)
    .eq('id', id)
    // @ts-expect-error -- vet_cases has vet_id (FK to profiles), not vet_invite_id; see the banner at the top of this file.
    .eq('vet_invite_id', vet.id)
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data })
}

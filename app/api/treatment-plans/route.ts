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

export async function GET(req: NextRequest) {
  const vet = await getVetSession()
  if (!vet) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const caseId    = req.nextUrl.searchParams.get('case_id')
  const animalId  = req.nextUrl.searchParams.get('animal_id')
  const supabase  = createAdminClient()

  let query = supabase
    .from('treatment_plans')
    .select('*, animal:animal_id ( id, tag_number, name )')
    .order('created_at', { ascending: false })
    .limit(200)

  // @ts-expect-error -- treatment_plans has no case_id column; see the banner at the top of this file.
  if (caseId) query = query.eq('case_id', caseId)
  if (animalId) query = query.eq('animal_id', animalId)

  const { data, error } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data })
}

export async function POST(req: NextRequest) {
  const vet = await getVetSession()
  if (!vet) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const body = await req.json()
  const { case_id, animal_id, drug_name, dose_amount, dose_unit, frequency, duration_days, withdrawal_days, instructions } = body

  const supabase = createAdminClient()
  const { data, error } = await supabase
    .from('treatment_plans')
    .insert({
      // @ts-expect-error -- treatment_plans has no case_id column; see the banner at the top of this file.
      case_id: case_id || null,
      animal_id: animal_id || null,
      drug_name: drug_name || null,
      dose_amount: dose_amount || null,
      dose_unit: dose_unit || null,
      frequency: frequency || null,
      duration_days: duration_days || null,
      // @ts-expect-error -- treatment_plans has no withdrawal_days column; see the banner at the top of this file.
      withdrawal_days: withdrawal_days || null,
      // @ts-expect-error -- treatment_plans has no instructions column; see the banner at the top of this file.
      instructions: instructions || null,
    })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data }, { status: 201 })
}

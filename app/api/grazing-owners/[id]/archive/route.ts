export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'

type Params = { params: Promise<{ id: string }> }

/**
 * Archive an owner who has gone, or reinstate one who came back.
 *
 * Archiving is not deleting and must never become it. Andy Holloman sold out
 * on 30 September 2026; his id is still on 35 grazing assignments, 34 expense
 * allocations, 14 expenses, a sale and two paid invoices worth $6,217.10. All
 * of that stays exactly where it is — the only change is that he stops being
 * offered when you pick who to bill or whose animal this is.
 *
 * Reinstating is the same switch the other way, which is the whole point: a
 * man who brings cattle back should not need his history rebuilt.
 */
export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params
  const supabase = createAdminClient()

  const body = await req.json().catch(() => ({}))
  // Default is to archive; pass { archived: false } to reinstate.
  const archiving = body.archived !== false

  const { data: ownerRow, error: readErr } = await supabase
    .from('grazing_owners')
    .select('id, name, company_name, owner_name, is_self, archived_at')
    .eq('id', id)
    .maybeSingle()

  if (readErr) return NextResponse.json({ error: readErr.message }, { status: 500 })
  if (!ownerRow) return NextResponse.json({ error: 'Owner not found' }, { status: 404 })

  const owner = ownerRow as {
    id: string; name: string | null; company_name: string | null
    owner_name: string | null; is_self: boolean | null; archived_at: string | null
  }
  const label = owner.company_name || owner.owner_name || owner.name || 'That owner'

  if (archiving && owner.is_self) {
    return NextResponse.json(
      { error: `${label} is the ranch itself. Every ranch-owned animal points at it, so it cannot be archived.` },
      { status: 400 },
    )
  }

  // Cattle still on the place is the one thing that makes this wrong rather
  // than merely premature: an archived owner is invisible in the pickers, so
  // their animals would quietly become unbillable.
  if (archiving) {
    const { count } = await supabase
      .from('animals')
      .select('id', { count: 'exact', head: true })
      .eq('owner_id', id)
      .eq('status', 'active')

    if ((count ?? 0) > 0) {
      return NextResponse.json(
        {
          error:
            `${label} still has ${count} head on the place. Move or sell them first — ` +
            `archiving now would hide an owner who is still being billed.`,
        },
        { status: 400 },
      )
    }
  }

  const { data, error } = await supabase
    .from('grazing_owners')
    .update({ archived_at: archiving ? new Date().toISOString() : null })
    .eq('id', id)
    .select('id, name, company_name, owner_name, archived_at')
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  return NextResponse.json({
    ok: true,
    owner: data,
    // Said plainly, because "archive" reads like "delete" to most people and
    // this is the sentence that tells them it is not.
    message: archiving
      ? `${label} is archived. Every invoice, grazing record and expense of theirs is untouched — ` +
        'they are just no longer offered when you pick an owner. Reinstate them any time.'
      : `${label} is back. They will show up in the owner lists again.`,
  })
}

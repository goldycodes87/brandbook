export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { selfOwnerId } from '@/lib/ranch-owned'
import { notifyTransfer } from '@/lib/notify-transactions'
import { describeAnimal } from '@/lib/animal-label'
import { fmtDate } from '@/lib/format'

type Params = { params: Promise<{ id: string }> }

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params
  const supabase = createAdminClient()

  const { data, error } = await supabase
    .from('calf_transfers')
    .select(`
      *,
      animal:animal_id ( id, tag_number, name, sex, calf_sex, ear_tag_color )
    `)
    .or(`from_owner_id.eq.${id},to_owner_id.eq.${id}`)
    .order('transfer_date', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data: data ?? [] })
}

export async function POST(req: NextRequest, { params }: Params) {
  const { id } = await params
  const body = await req.json()
  const supabase = createAdminClient()

  const { animal_id, to_owner_id, transfer_type, fmv_at_transfer, transfer_date, notes, settlement_id } = body

  if (!animal_id) return NextResponse.json({ error: 'animal_id required' }, { status: 400 })

  const { data, error } = await supabase
    .from('calf_transfers')
    .insert({
      animal_id,
      from_owner_id:   id,
      to_owner_id:     to_owner_id     || null,
      transfer_type:   transfer_type   || 'calf_share',
      fmv_at_transfer: fmv_at_transfer ?? null,
      transfer_date:   transfer_date   || new Date().toISOString().slice(0, 10),
      notes:           notes           || null,
      settlement_id:   settlement_id   || null,
    })
    .select()
    .single()

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const on = (transfer_date as string) || new Date().toISOString().slice(0, 10)

  // Update animal owner and FMV.
  //
  // ORDER MATTERS, and it is not obvious: this must happen BEFORE the new
  // grazing assignment is written. grazing_assignments_stamp_owner fills a
  // null owner_id from the animal, and "sold back to the ranch" is expressed
  // as owner_id null — so with the animal not yet updated, the trigger reads
  // the seller and stamps the buyer's new assignment with the seller's name.
  // Tested: doing it the other way round left two head billed to Andy in Q4.
  //
  // "Back to the ranch" now names the ranch rather than blanking the column,
  // so an animal bought back shows Legacy Land & Cattle as its owner like any
  // other. isRanchOwned() still reads a legacy NULL the same way.
  const buyerOwnerId = to_owner_id || (await selfOwnerId(supabase))

  await supabase
    .from('animals')
    .update({
      owner_id:        buyerOwnerId,
      fmv_at_transfer: fmv_at_transfer ?? null,
    })
    .eq('id', animal_id)

  // ── Close the seller's grazing, open the buyer's ────────────────────────────
  //
  // Without this the animal keeps one unbroken assignment and the whole of it
  // reads as the new owner's, so a finished quarter the seller already paid
  // for silently moves onto the buyer's next bill. The seller's row ends on
  // the transfer date and the buyer's begins the day after, which puts the
  // boundary exactly where the money changes hands and leaves neither quarter
  // counted twice.
  const { data: openRows } = await supabase
    .from('grazing_assignments')
    .select('id, lease_id, start_date')
    .eq('animal_id', animal_id)
    .is('end_date', null)

  const open = (openRows ?? []) as Array<{ id: string; lease_id: string | null; start_date: string }>
  const dayAfter = new Date(`${on}T00:00:00Z`)
  dayAfter.setUTCDate(dayAfter.getUTCDate() + 1)
  const nextDay = dayAfter.toISOString().slice(0, 10)

  let reopened = 0
  for (const row of open) {
    // An assignment that had not started yet belongs wholly to the buyer;
    // moving its owner is right and splitting it would leave a zero-day row.
    if (row.start_date > on) {
      await supabase.from('grazing_assignments')
        .update({ owner_id: buyerOwnerId }).eq('id', row.id)
      continue
    }

    await supabase.from('grazing_assignments')
      .update({ end_date: on, removal_reason: 'ownership transfer' })
      .eq('id', row.id)

    // A lease is required on an assignment; an open row without one is not
    // something this should invent a replacement for.
    if (!row.lease_id) continue

    const { error: reErr } = await supabase.from('grazing_assignments').insert({
      animal_id,
      lease_id:   row.lease_id,
      start_date: nextDay,
      end_date:   null,
      owner_id:   buyerOwnerId,
      notes:      `Opened on transfer from ${id}`,
    })
    if (!reErr) reopened++
  }

  // ── Tell both sides ─────────────────────────────────────────────────────────
  //
  // One event, two statements: the buyer gets what he bought, the seller gets
  // what he sold and what to do with the money. Deliberately after everything
  // above has landed, and deliberately unable to fail the request — the cattle
  // moved whether or not Resend answered, and a route that reports failure
  // because of the mail leaves somebody re-running a transfer that already
  // happened.
  let notified: unknown = null
  try {
    const { data: a } = await supabase
      .from('animals')
      .select('id, pair_animal_id, purchased_as_pair, tag_number, name, sex, breed, ear_tag_color')
      .eq('id', animal_id)
      .maybeSingle()

    const animal = a as {
      id: string; pair_animal_id: string | null; purchased_as_pair: boolean | null
      tag_number: string | null; name: string | null; sex: string | null
      breed: string | null; ear_tag_color: string | null
    } | null

    // A calf moving with its dam is covered by the dam's line. Mailing a
    // second statement for the calf would double the head count and the money.
    const isPairCalf = animal?.purchased_as_pair && animal.sex?.toLowerCase() === 'calf'

    if (animal && !isPairCalf) {
      const pairId = animal.purchased_as_pair ? animal.pair_animal_id : null
      const price  = fmv_at_transfer != null ? Number(fmv_at_transfer) : null

      const [{ data: fromOwner }, { data: toOwner }] = await Promise.all([
        supabase.from('grazing_owners').select('name, owner_name, company_name').eq('id', id).maybeSingle(),
        to_owner_id
          ? supabase.from('grazing_owners').select('name, owner_name, company_name').eq('id', to_owner_id).maybeSingle()
          : Promise.resolve({ data: null }),
      ])
      const nameOf = (o: unknown) => {
        const x = o as { name?: string | null; owner_name?: string | null; company_name?: string | null } | null
        return x?.company_name || x?.owner_name || x?.name || 'the ranch'
      }

      let pairTag: string | null = null
      if (pairId) {
        const { data: p } = await supabase.from('animals').select('tag_number').eq('id', pairId).maybeSingle()
        pairTag = (p as { tag_number: string | null } | null)?.tag_number ?? null
      }
      const label = describeAnimal({
        sex: animal.sex, breed: animal.breed, ear_tag_color: animal.ear_tag_color,
        tag_number: animal.tag_number, name: animal.name,
        isPair: Boolean(pairId), pairTag,
      })

      notified = await notifyTransfer({
        fromOwnerId: id,
        toOwnerId:   to_owner_id || null,
        fromName:    nameOf(fromOwner),
        toName:      nameOf(toOwner),
        date:        fmtDate(on),
        head:        [{ animalId: animal.id, pairAnimalId: pairId, amount: price }],
        saleLines: [{
          what: label.title, tag: label.tagLine, date: fmtDate(on),
          basis: 'head', head: pairId ? 2 : 1, pricePerHead: price ?? 0,
        }],
        // Cattle changing hands between two owners on the same place did not
        // go through a barn, so nothing is ticked by default. The operator
        // adds brand inspection and the rest on the sale record if they apply.
        fees: [],
      })
    }
  } catch (e) {
    console.error('[transfer notify]', (e as Error).message)
  }

  return NextResponse.json(
    { data, grazing: { closed: open.length, reopened, effective: on }, notified },
    { status: 201 },
  )
}

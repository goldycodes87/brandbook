import { createAdminClient } from '@/lib/supabase/admin'

/**
 * What an owner bought: when, what, from whom, for how much.
 *
 * ── The thing this gets right that the first version did not ──────────────
 *
 * A purchase belongs to an OWNER, not to an animal. An animal changes hands
 * and each owner has their own purchase of it — their own date, their own
 * seller, their own price. animals.purchase_price / purchase_date / vendor
 * hold exactly one of those, whichever was typed in first, and it belongs to
 * whoever owned the animal then.
 *
 * So Doug's report was showing him that he bought Daphne from Ben Perez for
 * $2,000 and Lola from Gnoll Ranch. He bought neither. He bought both from
 * Andy Holloman on 30 September. Ben Perez and Gnoll Ranch are Andy's
 * history, and they belong on the ranch's side of the app, not on Doug's.
 *
 * The ownership chain is in calf_transfers — from, to, date, price — and that
 * is what an owner's purchase actually is. So:
 *
 *   1. Every transfer TO this owner is a purchase: seller, date and price
 *      come from the transfer.
 *   2. An animal with purchase fields and NO transfer to this owner is one
 *      they bought from outside themselves — an auction, a neighbour — and
 *      those fields are theirs.
 *
 * Anything else on the animal is a previous owner's business.
 *
 * ── Pairs ─────────────────────────────────────────────────────────────────
 * One transaction, one date, and the price on the cow. The calf carries no
 * price of its own; showing it separately either doubles the money or claims
 * a calf was free.
 *
 * ── Why this lives in lib ─────────────────────────────────────────────────
 * Three things read it: the portal screen, the purchases PDF, and the annual
 * report. A second copy of the rules above is a second set of numbers, and
 * two reports that disagree about what a man paid is the argument this app
 * exists to prevent.
 */

export interface PurchaseRow {
  animal_ids: string[]
  date: string | null
  description: string
  tag: string
  cost: number | null
  seller: string | null
  source: 'transfer' | 'outside'
}

export async function buildOwnerPurchases(ownerId: string): Promise<PurchaseRow[]> {
  const supabase = createAdminClient()

  // A co-owned animal carries one name in animals.owner_id and may be bought by
  // both. Going by that column alone left Doug's half of a $6,000 heifer off
  // his purchases, and off his annual report with them.
  const sharedRes = await supabase
    .from('animal_shares').select('animal_id').eq('owner_id', ownerId)
  if (sharedRes.error) throw new Error(sharedRes.error.message)
  const sharedIds = [...new Set(((sharedRes.data ?? []) as Array<{ animal_id: string }>).map(r => r.animal_id))]

  const herd = supabase
    .from('animals')
    .select('id, owner_id, tag_number, name, sex, breed, ear_tag_color, purchase_date, purchase_price, vendor, origin, purchased_as_pair, pair_animal_id')
    .order('tag_number', { ascending: true })

  const [animalsRes, transfersRes] = await Promise.all([
    sharedIds.length
      ? herd.or(`owner_id.eq.${ownerId},id.in.(${sharedIds.join(',')})`)
      : herd.eq('owner_id', ownerId),
    supabase
      .from('calf_transfers')
      .select('animal_id, from_owner_id, transfer_date, fmv_at_transfer')
      .eq('to_owner_id', ownerId)
      .order('transfer_date', { ascending: false }),
  ])

  if (animalsRes.error)   throw new Error(animalsRes.error.message)
  if (transfersRes.error) throw new Error(transfersRes.error.message)

  type Animal = {
    id: string; owner_id: string | null; tag_number: string; name: string | null; sex: string | null
    breed: string | null; ear_tag_color: string | null
    purchase_date: string | null; purchase_price: number | null; vendor: string | null
    origin: string | null; purchased_as_pair: boolean | null; pair_animal_id: string | null
  }
  type Transfer = {
    animal_id: string; from_owner_id: string | null
    transfer_date: string; fmv_at_transfer: number | null
  }

  const animals   = (animalsRes.data ?? []) as Animal[]
  const transfers = (transfersRes.data ?? []) as Transfer[]
  const byId      = new Map(animals.map(a => [a.id, a]))

  const sharesRes = animals.length
    ? await supabase
        .from('animal_shares')
        .select('animal_id, owner_id, share_pct, effective_from, effective_to')
        .in('animal_id', animals.map(a => a.id))
    : { data: [], error: null }
  if (sharesRes.error) throw new Error(sharesRes.error.message)
  const shareRows = (sharesRes.data ?? []) as Array<{
    animal_id: string; owner_id: string; share_pct: number; effective_from: string; effective_to: string | null
  }>

  /**
   * How much of an outside purchase was this owner's: the share he held the day
   * it was bought. Zero when he came in later, which makes the price on the
   * animal somebody else's.
   */
  const boughtShare = (a: Animal): number => {
    const all = shareRows.filter(s => s.animal_id === a.id)
    if (all.length === 0) return 1
    const on = a.purchase_date ?? all.map(s => s.effective_from).sort()[0]
    const live = all.filter(s => s.effective_from <= on && (!s.effective_to || s.effective_to >= on))
    const whole = live.reduce((t, s) => t + Number(s.share_pct), 0)
    if (whole <= 0) return a.owner_id === ownerId ? 1 : 0
    return live.filter(s => s.owner_id === ownerId).reduce((t, s) => t + Number(s.share_pct), 0) / whole
  }
  const joinedLater = (a: Animal) =>
    shareRows.filter(s => s.animal_id === a.id && s.owner_id === ownerId).map(s => s.effective_from).sort()[0] ?? null

  // Who they bought from, by name.
  const sellerIds = [...new Set(transfers.map(t => t.from_owner_id).filter((x): x is string => Boolean(x)))]
  const sellerNames = new Map<string, string>()
  if (sellerIds.length > 0) {
    const { data: owners } = await supabase
      .from('grazing_owners')
      .select('id, name, owner_name, company_name, is_self')
      .in('id', sellerIds)
    for (const o of (owners ?? []) as Array<{ id: string; name: string | null; owner_name: string | null; company_name: string | null; is_self: boolean | null }>) {
      sellerNames.set(o.id, o.company_name || o.owner_name || o.name || 'the ranch')
    }
  }

  // The most recent transfer per animal — if it changed hands twice, what
  // they paid is what they paid the last time.
  const latestTransfer = new Map<string, Transfer>()
  for (const t of transfers) {
    if (!latestTransfer.has(t.animal_id)) latestTransfer.set(t.animal_id, t)
  }

  const describe = (a: Animal, isPair: boolean) => {
    const bits = [a.ear_tag_color, a.breed].filter(Boolean).join(' ')
    const kind = isPair ? 'pair' : (a.sex ?? 'animal')
    return `${bits ? bits + ' ' : ''}${kind}`.trim()
  }

  const used = new Set<string>()
  const rows: PurchaseRow[] = []

  for (const a of animals) {
    if (used.has(a.id)) continue

    const pair = a.purchased_as_pair && a.pair_animal_id ? byId.get(a.pair_animal_id) : undefined

    // The cow carries the price. Between a pair, she is the record of it.
    const cow = pair
      ? (a.sex === 'calf' ? pair : a)
      : a
    const calf = pair ? (cow === a ? pair : a) : undefined

    const transfer = latestTransfer.get(cow.id) ?? (calf ? latestTransfer.get(calf.id) : undefined)

    let row: PurchaseRow | null = null

    if (transfer) {
      row = {
        animal_ids: calf ? [cow.id, calf.id] : [cow.id],
        date:   transfer.transfer_date,
        cost:   transfer.fmv_at_transfer != null ? Number(transfer.fmv_at_transfer) : null,
        seller: transfer.from_owner_id ? (sellerNames.get(transfer.from_owner_id) ?? 'the ranch') : 'the ranch',
        description: describe(cow, Boolean(calf)),
        tag: calf ? `${cow.tag_number} & ${calf.tag_number}` : cow.tag_number,
        source: 'transfer',
      }
    } else if (cow.purchase_price != null || cow.purchase_date != null || cow.vendor) {
      // Bought from outside by this owner — an auction, a neighbour. A
      // co-owner's row is his part of the price, and says so. If he bought in
      // after the animal was here, what he paid for his part is not recorded.
      const share = boughtShare(cow)
      const pct = Math.round(share * 1000) / 10
      row = {
        animal_ids: calf ? [cow.id, calf.id] : [cow.id],
        date:   share > 0 ? cow.purchase_date : joinedLater(cow),
        cost:   share > 0 && cow.purchase_price != null
          ? Math.round(Number(cow.purchase_price) * share * 100) / 100 : null,
        seller: share > 0 ? cow.vendor : null,
        // The share goes first: the PDF cuts a long description short, and half
        // a price with nothing to say it is half looks like a wrong one.
        description: (share <= 0 ? 'Part of ' : share < 1 ? `${pct}% of ` : '') +
          describe(cow, Boolean(calf)),
        tag: calf ? `${cow.tag_number} & ${calf.tag_number}` : cow.tag_number,
        source: 'outside',
      }
    }

    // Both halves, by their own ids -- not `a` and `calf`.
    //
    // When the loop reached the CALF first, cow resolved to its dam and calf
    // resolved back to `a`, so this marked the calf twice and never marked the
    // dam. Her turn came round, she re-paired with the same calf, and the pair
    // was listed again: Doug's report showed the 41 & 38 pair twice and put him
    // $3,500 over at $17,300.
    used.add(cow.id)
    if (calf) used.add(calf.id)
    if (row) rows.push(row)
  }

  rows.sort((a, b) => {
    if (a.date && b.date) return b.date.localeCompare(a.date)
    if (a.date) return -1
    if (b.date) return 1
    return a.tag.localeCompare(b.tag)
  })

  return rows
}

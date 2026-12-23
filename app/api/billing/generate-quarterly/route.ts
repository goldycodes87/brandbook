export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadQuarterAllocations, quarterRange, type ExpenseMeta } from '@/lib/expense-allocation-data'
import type { Allocation } from '@/lib/expense-allocation'
import { fmtDate } from '@/lib/format'
import { grazingForQuarter } from '@/lib/lease-calculations'
import { loadOwnerHerd } from '@/lib/animal-shares'
import { buildExpenseSections, invoiceTotal, type LineItem } from '@/lib/invoice-line-items'

/** Last day of the quarter a date falls in. Grazing lines are keyed by first day. */
const money = (n: number) => `$${n.toFixed(2)}`

function quarterEndOf(start: string): string {
  const d = new Date(`${start}T00:00:00Z`)
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 0))
  return end.toISOString().slice(0, 10)
}

export async function POST(req: NextRequest) {
  const body = await req.json()
  const {
    owner_id,
    billing_quarter,
    billing_year,
    expense_quarter,
    expense_year,
    due_date,
    dry_run = false,
    expenses_only = false,
  }: {
    owner_id: string
    billing_quarter: number
    billing_year: number
    expense_quarter: number
    expense_year: number
    due_date: string
    dry_run?: boolean
    /** Bill the expense quarter alone — no grazing for the coming quarter. */
    expenses_only?: boolean
  } = body

  if (!owner_id || !billing_quarter || !billing_year) {
    return NextResponse.json({ error: 'owner_id, billing_quarter, billing_year required' }, { status: 400 })
  }

  const supabase = createAdminClient()

  // ── Step 1: Fetch owner ──────────────────────────────────────────────────────
  const { data: owner } = await supabase
    .from('grazing_owners')
    .select('id, name, company_name, owner_name, email, address, city, state, zip')
    .eq('id', owner_id)
    .single()

  if (!owner) return NextResponse.json({ error: 'Owner not found' }, { status: 404 })

  // ── Step 2: Fetch active contract for grazing rate ───────────────────────────
  const { data: contract } = await supabase
    .from('grazing_contracts')
    .select('rate_per_head_month, expense_share_pct, expense_share_method')
    .eq('owner_id', owner_id)
    .eq('is_active', true)
    .maybeSingle()

  const monthlyRate = contract?.rate_per_head_month ?? 0

  // The quarter's last day, needed before Step 3 so shares are read as they
  // stand for the quarter being billed rather than as they stand today.
  const { end: bEndEarly } = quarterRange(billing_year, billing_quarter)

  // ── Step 3: Fetch active owner animals ───────────────────────────────────────
  //
  // "Whose animals are these" is not the same question as "what is this owner
  // billed for" once an animal can be co-owned. loadOwnerHerd answers the
  // second: the ones wholly theirs plus the ones they hold a share of, each
  // carrying the fraction. Asking animals.owner_id alone would leave a heifer
  // recorded under one man's name entirely off the other's invoice.
  const ownerAnimalsFull = await loadOwnerHerd(supabase, owner_id, bEndEarly)

  const sexBreakdown: Record<string, number> = {}
  for (const a of ownerAnimalsFull) {
    const sex = (a.sex || 'other').toLowerCase()
    sexBreakdown[sex] = (sexBreakdown[sex] || 0) + 1
  }

  // ── Step 4: Billing quarter date range ──────────────────────────────────────
  const { start: bStart, end: bEnd } = quarterRange(billing_year, billing_quarter)
  const bStartLabel = fmtDate(bStart)
  const bEndLabel   = fmtDate(bEnd)

  // The fee, with a calf weaned inside this quarter charged only from the day
  // it came off its dam. grazingForQuarter is shared with the AI tools, so what
  // Doug owes cannot read one way here and another when he asks.
  const grazing = grazingForQuarter(ownerAnimalsFull, Number(monthlyRate) || 0, bStart, bEnd)
  const billableUnits        = grazing.fullUnits
  const billingPairCalfCount = grazing.pairCalves
  const quarterlyGrazing     = grazing.total

  const lineItems: LineItem[] = []

  // An owner who is leaving still owes for the quarter that has finished, but
  // must not be charged grazing for one they will not be here for. Without
  // this the generator bills head count as it stands today, which for a man
  // selling out is exactly the wrong number.
  if (!expenses_only && monthlyRate > 0 &&
      (billableUnits > 0 || grazing.partCharges.length > 0 || grazing.partShares.length > 0)) {
    if (billableUnits > 0) {
      const pairNote = billingPairCalfCount > 0
        ? ` (${billingPairCalfCount} pair calf${billingPairCalfCount > 1 ? 's' : ''} counted as 1 unit with dam)`
        : ''
      lineItems.push({
        description: `Grazing Per Head/Month (Q${billing_quarter} ${2000 + billing_year} — ${bStartLabel} – ${bEndLabel})${pairNote}`,
        quantity:    billableUnits,
        unit_price:  monthlyRate,
        amount:      Math.round(billableUnits * Number(monthlyRate) * 3 * 100) / 100,
        grazing_for: bStart,
      })
    }

    // A calf weaned inside the quarter gets its own line, naming the animal and
    // the day it came off. Folding it into the head count would leave a line
    // whose quantity times unit price does not equal its amount, on a bill the
    // owner is going to check.
    // An animal owned in part is billed in part, on its own line. Folding half
    // a heifer into the head count would print a quantity of 9.5 head, which
    // reads as an error to the man paying the bill.
    for (const part of grazing.partShares) {
      lineItems.push({
        description:
          `Grazing Per Head/Month — ${part.label}, ${(part.share * 100).toFixed(0)}% share ` +
          `(owned jointly), 3 months at ${money(Number(monthlyRate))}/head/month`,
        quantity:    Math.round(part.share * 3 * 100) / 100,
        unit_price:  Number(monthlyRate),
        amount:      part.amount,
        grazing_for: bStart,
      })
    }

    for (const part of grazing.partCharges) {
      lineItems.push({
        description: part.reason === 'weaned'
          ? `Grazing Per Head/Month — ${part.label}, weaned ${fmtDate(part.from)} ` +
            `(${part.months} of 3 months, prorated from the weaning date)`
          : `Grazing Per Head/Month — ${part.label}, joined the herd ${fmtDate(part.from)} ` +
            `(${part.months} of 3 months, prorated from that date)`,
        quantity:   part.months,
        unit_price: Number(monthlyRate),
        amount:     part.amount,
        grazing_for: bStart,
        weaned_calf: part.label,
      })
    }
  }

  // ── Weaning catch-up ─────────────────────────────────────────────────────────
  //
  // Grazing is billed a quarter AHEAD, so the fee is set on the quarter's first
  // day — before anybody knows which calves will come off their dams inside it.
  // Weanings are recorded weeks later. Doug's Q4 2026 went out on 1 October at
  // six flat units; three of his calves were weaned on the 19th and recorded in
  // December, so 2.41 months of three head grazed uncharged.
  //
  // This charges EXACTLY those calves and nothing else. It deliberately does
  // not re-audit the quarter's head count: cattle change hands, and recomputing
  // Q3 2026 against today's herd would bill Doug for seven head that were
  // Andy's at the time — a $750 charge out of thin air. A calf is picked up
  // only if it was weaned inside a quarter already billed, it belonged to this
  // owner ON THE DAY IT WAS WEANED, and no line anywhere already names it
  // against that quarter.
  const catchUpLines: LineItem[] = []
  if (!expenses_only && Number(monthlyRate) > 0) {
    const { data: priorRows } = await supabase
      .from('invoices')
      .select('line_items')
      .eq('owner_id', owner_id)
      .neq('status', 'void')

    const prior = (priorRows ?? []) as unknown as Array<{ line_items: unknown }>

    // Quarters this owner has been billed grazing for, and the calves already
    // charged against each — whether in-quarter or by an earlier catch-up.
    const billedQuarters = new Set<string>()
    const chargedCalves  = new Map<string, Set<string>>()
    for (const inv of prior) {
      const lines = Array.isArray(inv.line_items) ? (inv.line_items as LineItem[]) : []
      for (const l of lines) {
        if (!l.grazing_for) continue
        billedQuarters.add(l.grazing_for)
        if (l.weaned_calf) {
          const set = chargedCalves.get(l.grazing_for) ?? new Set<string>()
          set.add(l.weaned_calf)
          chargedCalves.set(l.grazing_for, set)
        }
      }
    }

    const finished = [...billedQuarters].filter(q => q < bStart).sort()

    for (const qStart of finished) {
      const qEnd = quarterEndOf(qStart)

      // Everything that became billable to this owner INSIDE this quarter and
      // so was not in the head count when the invoice went out on day one:
      // calves weaned off their dams, and animals that arrived. Both are the
      // same fact and are priced the same way.
      const herdThen = await loadOwnerHerd(supabase, owner_id, qEnd)

      const candidates = herdThen.filter(h => {
        const weanedInside =
          h.sex?.toLowerCase() === 'calf' && h.weaning_date &&
          h.weaning_date > qStart && h.weaning_date <= qEnd
        const joinedInside = h.joinedOn && h.joinedOn > qStart && h.joinedOn <= qEnd
        return weanedInside || joinedInside
      })
      if (candidates.length === 0) continue

      // Who held it on the day it became billable — read off the grazing
      // assignment covering that date, the same record the expense split
      // trusts. An animal that changed hands since must not be caught up
      // against its new owner for a quarter it spent with somebody else.
      const { data: holdRows } = await supabase
        .from('grazing_assignments')
        .select('animal_id, owner_id, start_date, end_date')
        .in('animal_id', candidates.map(c => c.id))

      const holds = (holdRows ?? []) as unknown as Array<{
        animal_id: string; owner_id: string | null; start_date: string; end_date: string | null
      }>

      const mine = candidates.filter(c => {
        const day = (c.sex?.toLowerCase() === 'calf' && c.weaning_date && c.weaning_date > qStart)
          ? c.weaning_date : (c.joinedOn ?? qStart)
        const hit = holds.find(h =>
          h.animal_id === c.id && h.start_date <= day && (h.end_date === null || h.end_date >= day))
        // A co-owned animal has no single holder; its share already says this
        // owner holds part of it, so it qualifies on that basis.
        if (c.share < 1) return true
        return (hit?.owner_id ?? null) === owner_id
      })
      if (mine.length === 0) continue

      const already = chargedCalves.get(qStart) ?? new Set<string>()
      const owing = mine.filter(m => !already.has(m.label))
      if (owing.length === 0) continue

      // Priced by the same function the invoice uses, over that quarter, so a
      // catch-up and an in-quarter part charge cannot come to different money.
      const priced = grazingForQuarter(
        owing.map(w => ({
          id: w.id, sex: w.sex, weaning_date: w.weaning_date, dam_id: w.dam_id,
          label: w.label, share: w.share, joinedOn: w.joinedOn,
        })),
        Number(monthlyRate),
        qStart,
        qEnd,
        // Calves here are priced on their own, without their dams in the list.
        { assumeOnDam: true },
      )

      for (const part of priced.partCharges) {
        catchUpLines.push({
          // The quantity column is months, and nothing on the page says so
          // unless the description does.
          description: part.reason === 'weaned'
            ? `Weaned calf on ${fmtDate(part.from)}, grazing prorated from ` +
              `${fmtDate(part.from)} to ${fmtDate(qEnd)}. ${part.label} — ` +
              `${part.months} months at ${money(Number(monthlyRate))}/head/month`
            : `Joined the herd on ${fmtDate(part.from)}, grazing prorated from ` +
              `${fmtDate(part.from)} to ${fmtDate(qEnd)}. ${part.label} — ` +
              `${part.months} months at ${money(Number(monthlyRate))}/head/month`,
          quantity:    part.months,
          unit_price:  Number(monthlyRate),
          amount:      part.amount,
          grazing_for: qStart,
          weaned_calf: part.label,
        })
      }
    }

    if (catchUpLines.length > 0) {
      lineItems.push({
        description: 'WEANING CATCH UP',
        quantity: null, unit_price: null, amount: 0, is_header: true,
      })
      lineItems.push(...catchUpLines)
      lineItems.push({
        description: 'Subtotal',
        quantity: null, unit_price: null,
        amount: Math.round(catchUpLines.reduce((t, l) => t + l.amount, 0) * 100) / 100,
        is_subtotal: true,
      })
    }
  }

  // ── Step 5: Expense quarter — every owner's share, computed once ─────────────
  //
  // The herd-days math lives in lib/expense-allocation.ts and nowhere else. The
  // pending view calls the same loader with the same arguments, so a share
  // cannot read one way on screen and another on the invoice.
  const { start: eStart, end: eEnd } = quarterRange(expense_year, expense_quarter)

  const { allocations, expenses, herdDays } = await loadQuarterAllocations(supabase, {
    quarter:     expense_quarter,
    year:        expense_year,
    windowStart: eStart,
    windowEnd:   eEnd,
  })

  const ownerAllocationsAll = allocations.filter(a => a.owner_id === owner_id && a.amount !== 0)

  // Drop anything this owner has already been charged for on a live invoice —
  // a hauling bill sent early as a one-off, say. The database refuses it either
  // way; filtering here means one early charge trims a line off this invoice
  // instead of blocking the whole quarter.
  const billedElsewhere = new Map<string, string>()
  if (ownerAllocationsAll.length > 0) {
    const { data: priorRows } = await supabase
      .from('expense_allocations')
      .select('expense_id, invoices(invoice_number, status)')
      .eq('owner_id', owner_id)
      .in('expense_id', ownerAllocationsAll.map(a => a.expense_id))

    const prior = (priorRows ?? []) as unknown as Array<{
      expense_id: string
      invoices: { invoice_number: string | null; status: string | null } | null
    }>

    for (const row of prior) {
      if (row.invoices && row.invoices.status !== 'void') {
        billedElsewhere.set(row.expense_id, row.invoices.invoice_number ?? 'an earlier invoice')
      }
    }
  }

  const ownerAllocations   = ownerAllocationsAll.filter(a => !billedElsewhere.has(a.expense_id))
  const excludedAsBilled   = ownerAllocationsAll
    .filter(a => billedElsewhere.has(a.expense_id))
    .map(a => ({
      expense_id:  a.expense_id,
      amount:      a.amount,
      description: expenses.get(a.expense_id)?.description
                ?? expenses.get(a.expense_id)?.category_name
                ?? 'Expense',
      on_invoice:  billedElsewhere.get(a.expense_id)!,
    }))

  const ownerHerdDays = herdDays.byOwner.get(owner_id) ?? 0
  const ownerHerdPct  = herdDays.total > 0 ? ownerHerdDays / herdDays.total : 0

  // ── Step 6: Group this owner's shares into line items ───────────────────────
  //
  // Collected first, grouped after. Grouping needs to see every share in a
  // category at once to know whether they are uniform, so a line cannot be
  // built one allocation at a time.
  const wholeHerdRows: Array<{ alloc: Allocation; meta: ExpenseMeta }> = []
  const leaseRows = new Map<string, { lease_name: string; rows: Array<{ alloc: Allocation; meta: ExpenseMeta }> }>()

  // Every SINGLE-OWNER lease_expenses row on this invoice. Shared rows are
  // pro-rated across several owners and invoice_id is one column, so they are
  // tracked in expense_allocations instead — see the upsert at the end.
  const billedExpenseIds = new Set<string>()

  for (const alloc of ownerAllocations) {
    const meta = expenses.get(alloc.expense_id)
    if (!meta) continue

    if (alloc.kind !== 'shared') billedExpenseIds.add(alloc.expense_id)

    if (!meta.is_lease_specific) {
      wholeHerdRows.push({ alloc, meta })
      continue
    }

    const key   = meta.lease_id ?? 'unknown'
    const group = leaseRows.get(key) ?? { lease_name: meta.lease_name ?? 'Lease', rows: [] }
    group.rows.push({ alloc, meta })
    leaseRows.set(key, group)
  }

  // ── Step 7: Build final line items ───────────────────────────────────────────
  //
  // Sectioned by what kind of cost it is, with a subtotal under each, because
  // that is how a bill gets checked: agree the herd percentage, agree the work
  // on your own animals, then agree the sum. Lease-specific rows keep their
  // property name in the description rather than getting a section of their
  // own — the lease matters for WHICH herd split applies, not for how the
  // money is read.
  const tagsById = new Map<string, string>()
  const animalIds = [...new Set(
    [...wholeHerdRows, ...[...leaseRows.values()].flatMap(g => g.rows)]
      .map(r => r.meta.animal_id).filter((x): x is string => Boolean(x)),
  )]
  if (animalIds.length > 0) {
    const { data: tagRows } = await supabase
      .from('animals').select('id, tag_number').in('id', animalIds)
    for (const a of (tagRows ?? []) as Array<{ id: string; tag_number: string }>) {
      tagsById.set(a.id, a.tag_number)
    }
  }

  const leaseLabelled = [...leaseRows.values()].flatMap(g =>
    g.rows.map(r => ({ ...r, meta: { ...r.meta, category_name: `${r.meta.category_name ?? 'Expense'} (${g.lease_name})` } })),
  )

  lineItems.push(...buildExpenseSections([...wholeHerdRows, ...leaseLabelled], {
    quarter: expense_quarter,
    year:    expense_year,
    herdPct: ownerHerdPct * 100,
    tags:    tagsById,
  }))

  // Headers carry no money and subtotals carry money already counted above
  // them — summing the array raw would bill every expense twice.
  const total        = invoiceTotal(lineItems)
  const ownerName    = owner.company_name || owner.owner_name || owner.name
  const expenseCount = ownerAllocations.length

  // ── Step 8: Get invoice number ───────────────────────────────────────────────
  //
  // Highest sequence so far, not how many rows exist. count(*) + 1 reuses a
  // number the moment an invoice is voided or deleted, and invoice_number is
  // uniquely indexed, so the next generate would fail with a raw 500.
  const { data: lastSeq } = await supabase
    .from('invoices')
    .select('invoice_sequence')
    .eq('invoice_quarter', billing_quarter)
    .gte('created_at', `20${String(billing_year).padStart(2, '0')}-01-01`)
    .lte('created_at', `20${String(billing_year).padStart(2, '0')}-12-31`)
    .order('invoice_sequence', { ascending: false, nullsFirst: false })
    .limit(1)
    .maybeSingle()

  const sequence      = ((lastSeq as { invoice_sequence: number | null } | null)?.invoice_sequence ?? 0) + 1
  const yy            = String(billing_year).padStart(2, '0')
  const qq            = String(billing_quarter).padStart(2, '0')
  const seq           = String(sequence).padStart(3, '0')
  const invoiceNumber = `${yy}${qq}${seq}`

  const preview = {
    invoice_number:    invoiceNumber,
    owner_name:        ownerName,
    head_count:        billableUnits,
    monthly_rate:      monthlyRate,
    quarterly_grazing: quarterlyGrazing,
    expense_count:     expenseCount,
    line_items:        lineItems,
    total,
    sex_breakdown:     sexBreakdown,
    pair_calves:       billingPairCalfCount,
    herd_pct:          Math.round(ownerHerdPct * 1000) / 10,
    // Shown so a trimmed invoice reads as deliberate rather than as a
    // number that quietly came up short.
    excluded_already_billed: excludedAsBilled,
    // So a dry run reads as "no grazing on purpose" rather than looking short.
    expenses_only,
  }

  // ── Step 9: Has this owner already been billed for this expense quarter? ────
  //
  // The unique index invoices_one_per_owner_expense_quarter is the guarantee.
  // This lookup exists to turn its 23505 into a sentence a person can act on,
  // and to warn in a dry run before anybody presses the button.
  const expYY = expense_year % 100
  const { data: alreadyBilledRows } = await supabase
    .from('invoices')
    .select('invoice_number, status, total_amount, created_at')
    .eq('owner_id', owner_id)
    .eq('expense_quarter', expense_quarter)
    .eq('expense_year', expYY)
    .neq('status', 'void')
    .limit(1)

  const alreadyBilled = (alreadyBilledRows ?? [])[0] ?? null

  if (dry_run) {
    return NextResponse.json({ preview: { ...preview, already_billed: alreadyBilled } })
  }

  if (alreadyBilled) {
    return NextResponse.json(
      {
        error:
          `${ownerName} was already invoiced for Q${expense_quarter} ${2000 + expYY} expenses ` +
          `on invoice ${alreadyBilled.invoice_number} (${alreadyBilled.status}). ` +
          `Void that invoice if it needs reissuing.`,
        existing_invoice: alreadyBilled,
      },
      { status: 409 },
    )
  }

  // ── Step 10: Create the invoice, its allocations and the stamps atomically ──
  //
  // One transaction inside Postgres. These used to be three separate writes
  // with the last two non-fatal, which is how the June 2026 invoices ended up
  // with no record of which expenses they covered — the invoice was real, the
  // evidence was not. Now either all three land or none do.
  //
  // Only this owner's shares are frozen. Everyone else's stays pending and
  // keeps recomputing from live herd-days; storing it now would freeze a
  // number that changes the moment an animal moves.
  const { data: invoice, error: invErr } = await supabase.rpc('create_quarterly_invoice', {
    p_owner_id:           owner_id,
    p_invoice_number:     invoiceNumber,
    p_invoice_quarter:    billing_quarter,
    p_invoice_sequence:   sequence,
    // An expenses-only invoice covers the quarter that has finished, not the
    // one being billed ahead, so it carries that period and says so. Stamping
    // it with the grazing quarter would put a period on the page that nothing
    // on the page belongs to.
    p_period_start:       expenses_only ? eStart : bStart,
    p_period_end:         expenses_only ? eEnd   : bEnd,
    ...(due_date ? { p_due_date: due_date } : {}),
    p_line_items:         lineItems,
    p_total:              total,
    p_notes: expenses_only
      ? `Q${expense_quarter} ${2000 + expYY} expenses only — no grazing billed`
      : `Q${billing_quarter} ${2000 + billing_year} grazing + Q${expense_quarter} ${2000 + expYY} expenses`,
    p_expense_quarter:    expense_quarter,
    p_expense_year:       expYY,
    p_allocations:        ownerAllocations.map(a => ({
      expense_id: a.expense_id,
      owner_id:   a.owner_id,
      amount:     a.amount,
      share_note: a.share_note,
    })),
    p_billed_expense_ids: [...billedExpenseIds],
  })

  if (invErr) {
    // Lost the race between the check above and the insert.
    if (invErr.code === '23505' && invErr.message.includes('invoices_one_per_owner_expense_quarter')) {
      return NextResponse.json(
        { error: `${ownerName} already has a live invoice for Q${expense_quarter} ${2000 + expYY} expenses.` },
        { status: 409 },
      )
    }
    return NextResponse.json({ error: invErr.message }, { status: 500 })
  }

  return NextResponse.json(
    {
      invoice,
      preview,
      expenses_linked:     billedExpenseIds.size,
      allocations_written: ownerAllocations.length,
    },
    { status: 201 },
  )
}

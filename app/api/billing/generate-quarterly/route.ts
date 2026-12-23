export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadQuarterAllocations, quarterRange, type ExpenseMeta } from '@/lib/expense-allocation-data'
import type { Allocation } from '@/lib/expense-allocation'
import { fmtDate } from '@/lib/format'
import { grazingForQuarter } from '@/lib/lease-calculations'
import { loadOwnerHerd } from '@/lib/animal-shares'
import { grazingCatchUp } from '@/lib/grazing-catchup'
import { grazingCredits } from '@/lib/grazing-credit'
import { lateExpenses, type LateExpenses } from '@/lib/late-expenses'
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
        grazing_head: grazing.fullHead.map(h => ({ ...h, share: 1, from: bStart })),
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
        grazing_head: [{ id: part.id, label: part.label, share: part.share, from: bStart }],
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
        grazing_head: [{ id: part.id, label: part.label, share: part.share, from: part.from }],
      })
    }
  }

  // ── Grazing catch-up ────────────────────────────────────────────────────────
  //
  // Lives in lib/grazing-catchup.ts because owner_bill has to quote the same
  // figure. Two implementations of "what is Doug short" would drift, and the
  // day they disagree is the day neither can be trusted -- which is exactly
  // how a fortnight went on a billing bug that did not exist.
  // On an expenses-only invoice as well: these are finished quarters, and an
  // owner who is leaving may never get another.
  let catchUpLines: LineItem[]
  try {
    catchUpLines = await grazingCatchUp(supabase, owner_id, bStart, Number(monthlyRate) || 0)
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 })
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

  // ── Grazing credit ──────────────────────────────────────────────────────────
  //
  // Paid ahead for an animal that has since gone. This runs on an expenses-only
  // invoice too: the owner who has just sold out is the one most likely to be
  // owed something, and it may be the last invoice he gets.
  let creditLines: LineItem[]
  try {
    creditLines = await grazingCredits(supabase, owner_id, bStart)
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 })
  }
  if (creditLines.length > 0) {
    lineItems.push(
      { description: 'GRAZING CREDIT', quantity: null, unit_price: null, amount: 0, is_header: true },
      ...creditLines,
      { description: 'Subtotal', quantity: null, unit_price: null, amount: invoiceTotal(creditLines), is_subtotal: true },
    )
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

  // ── Late expenses ───────────────────────────────────────────────────────────
  //
  // Dated in a quarter this owner has already been invoiced for, and entered
  // since. Frozen below with everything else, so each is charged once. On an
  // expenses-only invoice too, which may be the last an owner gets.
  let late: LateExpenses
  try {
    late = await lateExpenses(supabase, owner_id, { quarter: expense_quarter, year: expense_year })
  } catch (err) {
    return NextResponse.json({ error: (err as Error).message }, { status: 500 })
  }
  lineItems.push(...late.lines)
  for (const { alloc } of late.rows) {
    ownerAllocations.push(alloc)
    if (alloc.kind !== 'shared') billedExpenseIds.add(alloc.expense_id)
  }
  const lateNote = late.quarters.length ? ` + late ${late.quarters.join(', ')} expenses` : ''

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
      ? `Q${expense_quarter} ${2000 + expYY} expenses only — no grazing billed ahead${lateNote}`
      : `Q${billing_quarter} ${2000 + billing_year} grazing + Q${expense_quarter} ${2000 + expYY} expenses${lateNote}`,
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

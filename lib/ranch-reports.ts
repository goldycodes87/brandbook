// The five reports, computed in one place.
//
// The Reports page, the owner portal's Schedule F and the assistant all read
// from here. They used to have a copy each, and the copies had drifted: one
// de-duplicated expenses and another did not, none of them left out a voided
// invoice, and every one of them charged an owner for a cow's costs from
// before he bought her.
//
// Three rules hold throughout:
//
//   1. Only an ISSUED invoice counts. A draft was never sent and a void was
//      taken back.
//   2. An owner's costs ARE his invoices. Everything the ranch pays on his
//      behalf -- his share of the hay, his AI fees, his vet bills -- reaches
//      him as a line on one, so adding the expense rows as well counts it twice.
//   3. What happened to an animal belongs to whoever owned it THAT DAY, not to
//      whoever owns it now.

import type { SupabaseClient } from '@supabase/supabase-js'
import { selfOwnerId, isRanchOwned, isLessorOwned } from '@/lib/ranch-owned'
import { loadShares, shareOf } from '@/lib/animal-shares'
import type { LineItem } from '@/lib/invoice-line-items'
import type { ReportSection } from '@/lib/generate-invoice-pdf'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export const REPORT_KINDS = ['schedule_f', 'pl', 'grazing', 'herd', 'owner_summary'] as const
export type ReportKind = typeof REPORT_KINDS[number]

/** Reports about one owner, which cannot run without being told whose. */
export const OWNER_REPORTS: readonly ReportKind[] = ['schedule_f', 'pl', 'owner_summary']

const RANCH_TZ = 'America/Denver'

const cents = (n: number) => Math.round(n * 100) / 100
const $$ = (n: number) =>
  `${n < 0 ? '-' : ''}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const nn = (n: number) => n.toLocaleString('en-US')
const day = (d: string | null | undefined) =>
  d ? new Date(`${d.slice(0, 10)}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '—'

/** A failed query must not read as an empty one: that is a report of zeros. */
function must<T>(r: { data: unknown; error: { message: string } | null }): T[] {
  if (r.error) throw new Error(r.error.message)
  return (r.data ?? []) as T[]
}

// ─── Loading ─────────────────────────────────────────────────────────────────

interface Owner {
  id: string; name: string | null; owner_name: string | null; company_name: string | null
  email: string | null; phone: string | null; is_self: boolean | null
}
const nameOf = (o: Owner) => o.company_name || o.owner_name || o.name || 'Owner'

async function loadOwner(supabase: DB, id: string): Promise<Owner> {
  const rows = must<Owner>(await supabase
    .from('grazing_owners')
    .select('id, name, owner_name, company_name, email, phone, is_self')
    .eq('id', id))
  if (!rows[0]) throw new Error('Owner not found')
  return rows[0]
}

export interface ReportInvoice {
  id: string; owner_id: string | null; invoice_number: string | null
  period_start: string | null; period_end: string | null
  total_amount: number | null; paid_amount: number | null; paid_at: string | null
  status: string | null; line_items: LineItem[] | null
  payment_method: string | null; payment_reference: string | null
}

async function loadInvoices(supabase: DB, ownerId?: string): Promise<ReportInvoice[]> {
  let q = supabase
    .from('invoices')
    .select('id, owner_id, invoice_number, period_start, period_end, total_amount, paid_amount, paid_at, status, line_items, payment_method, payment_reference')
    .order('period_start')
  if (ownerId) q = q.eq('owner_id', ownerId)
  return must<ReportInvoice>(await q)
}

const isIssued = (i: ReportInvoice) => i.status === 'sent' || i.status === 'paid' || i.status === 'approved'
const billed = (i: ReportInvoice) => Number(i.total_amount) || 0
const paid = (i: ReportInvoice) =>
  i.paid_amount != null ? Number(i.paid_amount) : i.status === 'paid' ? billed(i) : 0
const forYear = (i: ReportInvoice, year: number) => (i.period_start ?? '').slice(0, 4) === String(year)

/** The year the money arrived, on the ranch's calendar rather than UTC's. */
const paidYear = (i: ReportInvoice) =>
  i.paid_at
    ? Number(new Date(i.paid_at).toLocaleDateString('en-CA', { timeZone: RANCH_TZ }).slice(0, 4))
    : i.status === 'paid' ? Number((i.period_start ?? '').slice(0, 4)) : null

/**
 * Issued invoices for a year-end report, each in one year only: the year it was
 * paid, or the year of its grazing period while it is still owed. Schedule F
 * goes by the payment too, so an invoice paid in December for the first quarter
 * is on both or on neither.
 */
export async function invoicesOfYear(supabase: DB, ownerId: string, year: number): Promise<ReportInvoice[]> {
  return (await loadInvoices(supabase, ownerId)).filter(i =>
    isIssued(i) && (paid(i) > 0 ? paidYear(i) === year : forYear(i, year)))
}

/** What an invoice was made of. The parts always add back to its total. */
function invoiceParts(invs: ReportInvoice[]) {
  const p = { grazing: 0, herd: 0, own: 0, other: 0 }
  for (const i of invs) {
    let seen = 0
    for (const l of i.line_items ?? []) {
      if (l.is_header || l.is_subtotal) continue
      const amt = Number(l.amount) || 0
      seen += amt
      if (l.expense_type === 'shared') p.herd += amt
      else if (l.expense_type) p.own += amt
      else if (l.grazing_for || /^grazing/i.test(l.description ?? '')) p.grazing += amt
      else p.other += amt
    }
    p.other += billed(i) - seen
  }
  return { grazing: cents(p.grazing), herd: cents(p.herd), own: cents(p.own), other: cents(p.other) }
}

function voidNote(invs: ReportInvoice[], year: number): string | null {
  const out = invs.filter(i => forYear(i, year) && !isIssued(i))
  return out.length
    ? `Not counted: ${out.map(i => `invoice ${i.invoice_number ?? '(no number)'} (${i.status ?? 'no status'}, ${$$(billed(i))})`).join('; ')}.`
    : null
}

interface Animal {
  id: string; tag_number: string | null; ear_tag_color: string | null; sex: string | null
  breed: string | null; dob: string | null; status: string | null; owner_id: string | null
  dam_id: string | null; origin: string | null; purchase_price: number | null
  purchase_date: string | null; disposition_date: string | null
}
interface Transfer {
  animal_id: string | null; from_owner_id: string | null; to_owner_id: string | null
  transfer_type: string | null; transfer_date: string | null; fmv_at_transfer: number | null
}
export interface Sale {
  animal_id: string; owner_id: string | null; sale_date: string
  gross_proceeds: number | null; origin: string | null
  buyer: string | null; destination: string | null
}
const tag = (a: Animal | undefined) =>
  a ? `#${a.tag_number}${a.ear_tag_color ? ` ${a.ear_tag_color}` : ''}` : 'an unknown animal'

/** The herd with its history, so an event can be put against the right owner. */
async function loadHerd(supabase: DB) {
  const [aRes, tRes, self] = await Promise.all([
    supabase.from('animals').select(
      'id, tag_number, ear_tag_color, sex, breed, dob, status, owner_id, dam_id, origin, purchase_price, purchase_date, disposition_date'),
    supabase.from('calf_transfers')
      .select('animal_id, from_owner_id, to_owner_id, transfer_type, transfer_date, fmv_at_transfer')
      .order('transfer_date'),
    selfOwnerId(supabase),
  ])
  const animals = must<Animal>(aRes)
  const byId = new Map(animals.map(a => [a.id, a]))
  const moves = new Map<string, Transfer[]>()
  for (const t of must<Transfer>(tRes)) {
    if (t.animal_id) moves.set(t.animal_id, [...(moves.get(t.animal_id) ?? []), t])
  }

  /**
   * Whose animal it was on a day. The transfer date is the seller's last day,
   * matching how a transfer closes his grazing. Null when it had not been
   * bought yet and so was nobody's here.
   */
  const ownerOn = (a: Animal, on: string): string | null => {
    if (a.purchase_date && on < a.purchase_date) return null
    const next = (moves.get(a.id) ?? []).find(t => t.transfer_date && t.transfer_date >= on)
    return (next ? next.from_owner_id : a.owner_id) ?? self
  }
  return { animals, byId, moves, self, ownerOn }
}
type Herd = Awaited<ReturnType<typeof loadHerd>>

/** Sales in a year credited to one owner. A co-owned animal has a row each. */
async function ownerSales(supabase: DB, herd: Herd, ownerId: string, year: number): Promise<Sale[]> {
  const rows = must<Sale>(await supabase
    .from('sales')
    .select('animal_id, owner_id, sale_date, gross_proceeds, origin, buyer, destination')
    .gte('sale_date', `${year}-01-01`).lte('sale_date', `${year}-12-31`))
  return rows.filter(s => {
    if (s.owner_id) return s.owner_id === ownerId
    const a = herd.byId.get(s.animal_id)
    return !!a && herd.ownerOn(a, s.sale_date) === ownerId
  })
}
const proceeds = (sales: Sale[]) => cents(sales.reduce((t, s) => t + (Number(s.gross_proceeds) || 0), 0))

// ─── Schedule F ──────────────────────────────────────────────────────────────

export interface ScheduleFFigures {
  owner: { id: string; name: string }
  year: number
  income: { line1: number; line2: number; costBasis: number; calfShareMemo: string | null }
  expenses: Array<{ line: string; label: string; total: number }>
  unmapped: Array<{ label: string; total: number }>
  notes: string[]
}

/**
 * One lessor's farm figures for his accountant.
 *
 * Invoices count in the year they were PAID. Going by the period instead would
 * put an invoice paid in December for the first quarter into the wrong year,
 * which is the one thing paying it in December is meant to achieve.
 */
export async function scheduleFFigures(supabase: DB, ownerId: string, year: number): Promise<ScheduleFFigures> {
  const owner = await loadOwner(supabase, ownerId)
  if (owner.is_self) {
    throw new Error("There is no Schedule F for the ranch itself. Run the P&L and give that to the accountant.")
  }
  const [herd, invs] = await Promise.all([loadHerd(supabase), loadInvoices(supabase, ownerId)])
  const sales = await ownerSales(supabase, herd, ownerId, year)
  const notes: string[] = []

  let line1 = 0, line2 = 0, costBasis = 0
  const noBasis: string[] = [], noOrigin: string[] = []
  for (const s of sales) {
    const a = herd.byId.get(s.animal_id)
    const amt = Number(s.gross_proceeds) || 0
    // Bought from another owner here is bought, whatever the animal's own
    // origin says: that records how the FIRST owner came by it.
    const inbound = (herd.moves.get(s.animal_id) ?? [])
      .filter(t => t.to_owner_id === ownerId && (t.transfer_date ?? '') <= s.sale_date).at(-1)
    const boughtHere = inbound?.transfer_type === 'sale' || inbound?.transfer_type === 'purchase'
    const origin = s.origin || a?.origin
    if (boughtHere || (!inbound && origin === 'purchased')) {
      line1 += amt
      const cost = boughtHere ? inbound!.fmv_at_transfer : a?.purchase_price
      if (cost == null) noBasis.push(tag(a))
      else {
        const shares = await loadShares(supabase, [s.animal_id], s.sale_date)
        costBasis += Number(cost) * (shares.has(s.animal_id) ? shareOf(s.animal_id, a?.owner_id ?? null, shares, ownerId) : 1)
      }
    } else {
      line2 += amt
      if (!origin && !inbound) noOrigin.push(tag(a))
    }
  }
  if (noBasis.length) notes.push(`No purchase price on record for ${noBasis.join(', ')}, so the cost of livestock sold is too low.`)
  if (noOrigin.length) notes.push(`${noOrigin.join(', ')}: the records do not say whether it was bought or raised. Shown as raised.`)
  if (sales.length) notes.push('Sales of breeding stock may belong on a different form. Ask your accountant.')

  // Calves of his weaned this year. A weaning is recorded either on the cow with
  // the calf named, or on the calf itself.
  const weaned = must<{ animal_id: string | null; calf_id: string | null; event_date: string; weaning_weight_lbs: number | null }>(await supabase
    .from('reproduction_events').select('animal_id, calf_id, event_date, weaning_weight_lbs')
    .eq('event_type', 'weaned').gte('event_date', `${year}-01-01`).lte('event_date', `${year}-12-31`))
  const memo = weaned.flatMap(w => {
    const calf = herd.byId.get(w.calf_id ?? w.animal_id ?? '')
    return w.weaning_weight_lbs && calf && herd.ownerOn(calf, w.event_date) === ownerId
      ? [`${w.weaning_weight_lbs} lbs (calf ${tag(calf)})`] : []
  })

  const issued = invs.filter(isIssued)
  const settled = issued.filter(i => paid(i) > 0 && paidYear(i) === year)
  const total = cents(settled.reduce((t, i) => t + paid(i), 0))
  if (settled.length) {
    const p = invoiceParts(settled)
    notes.push(
      `Ranch invoices paid in ${year}: ${settled.map(i => i.invoice_number ?? '(no number)').join(', ')}. ` +
      `They were made up of grazing ${$$(p.grazing)}, a share of herd costs (hay, mineral and so on) ${$$(p.herd)}` +
      `, and this owner's own AI, vet and animal costs ${$$(p.own)}${Math.abs(p.other) >= 0.01 ? `, other ${$$(p.other)}` : ''}. ` +
      'All of it is shown on one line; your accountant may want it split.')
  }
  const owing = issued.filter(i => forYear(i, year) && billed(i) - paid(i) > 0.005)
  if (owing.length) {
    notes.push(`Not counted until paid: ${owing.map(i => `invoice ${i.invoice_number} (${$$(billed(i) - paid(i))} owing)`).join('; ')}.`)
  }
  const v = voidNote(invs, year)
  if (v) notes.push(v)

  return {
    owner: { id: owner.id, name: nameOf(owner) },
    year,
    income: { line1: cents(line1), line2: cents(line2), costBasis: cents(costBasis), calfShareMemo: memo.join('; ') || null },
    expenses: total > 0 ? [{ line: '24b', label: 'Paid to the ranch — grazing and shared costs', total }] : [],
    unmapped: [],
    notes,
  }
}

function scheduleFSections(f: ScheduleFFigures): ReportSection[] {
  const { line1, line2, costBasis, calfShareMemo } = f.income
  const income = cents(line1 - costBasis + line2)
  const spent = cents(f.expenses.reduce((s, e) => s + e.total, 0))
  return [
    { heading: 'Part I — Farm Income', rows: [
      { label: '1a — Livestock bought for resale, sold for', value: $$(line1) },
      { label: '1b — Cost of that livestock', value: $$(costBasis) },
      { label: '2 — Raised livestock sold', value: $$(line2) },
      { label: 'Total farm income', value: $$(income) },
    ], notes: calfShareMemo ? [`Calves weaned: ${calfShareMemo}`] : undefined },
    { heading: 'Part II — Farm Expenses', rows: [
      ...f.expenses.map(e => ({ label: `${e.line} — ${e.label}`, value: $$(e.total) })),
      { label: 'Total farm expenses', value: $$(spent) },
    ] },
    { heading: 'Net Farm Profit / Loss', rows: [{ label: 'Net farm profit / loss', value: $$(cents(income - spent)) }], notes: f.notes },
  ]
}

// ─── P&L ─────────────────────────────────────────────────────────────────────

export interface ProfitLossFigures {
  owner: { id: string; name: string; is_self: boolean }
  year: number
  income: Array<{ label: string; total: number }>
  expenses: Array<{ label: string; total: number }>
  totalIncome: number
  totalExpenses: number
  net: number
  billed: number
  paid: number
  notes: string[]
}

export async function profitLossFigures(supabase: DB, ownerId: string, year: number): Promise<ProfitLossFigures> {
  const owner = await loadOwner(supabase, ownerId)
  const self = !!owner.is_self
  const [herd, allInvs] = await Promise.all([loadHerd(supabase), loadInvoices(supabase, self ? undefined : ownerId)])
  const sales = await ownerSales(supabase, herd, ownerId, year)

  const issued = allInvs.filter(i => isIssued(i) && forYear(i, year))
  const parts = invoiceParts(issued)
  const totalBilled = cents(issued.reduce((t, i) => t + billed(i), 0))
  const totalPaid = cents(issued.reduce((t, i) => t + paid(i), 0))
  const notes: string[] = [`Invoices count in the year of the grazing period they bill, paid or not.`]

  const income = [{ label: 'Cattle sales', total: proceeds(sales) }]
  let expenses: Array<{ label: string; total: number }>

  if (self) {
    // The ranch pays every bill and gets part of it back through the invoices,
    // so both sides belong here in full. Showing only its own named expenses
    // left out all the hay, and showing no invoices left out all the grazing.
    income.push(
      { label: 'Grazing billed to owners', total: parts.grazing },
      { label: 'Ranch costs billed back to owners', total: cents(parts.herd + parts.own) },
    )
    if (Math.abs(parts.other) >= 0.01) income.push({ label: 'Other invoice lines', total: parts.other })

    const rows = must<{ category_name: string; total_amount: number }>(await supabase
      .from('lease_expenses').select('category_name, total_amount')
      .gte('expense_date', `${year}-01-01`).lte('expense_date', `${year}-12-31`).limit(5000))
    const by = new Map<string, number>()
    for (const e of rows) by.set(e.category_name, (by.get(e.category_name) ?? 0) + (Number(e.total_amount) || 0))
    expenses = [...by].map(([label, t]) => ({ label, total: cents(t) })).sort((a, b) => b.total - a.total)
    notes.push('Every expense entered for the ranch is here, including the part billed back to owners, which is also in income.')
    notes.push('What was paid to buy cattle is not included, and neither is landowner rent that has not been entered as an expense.')
  } else {
    expenses = [
      { label: 'Grazing', total: parts.grazing },
      { label: 'Share of herd costs', total: parts.herd },
      { label: 'Own AI, vet and animal costs', total: parts.own },
      ...(Math.abs(parts.other) >= 0.01 ? [{ label: 'Other invoice lines', total: parts.other }] : []),
    ]
    notes.push('What was paid to buy cattle is not included. Costs the ranch has not invoiced yet are not included either.')
  }
  const v = voidNote(allInvs, year)
  if (v) notes.push(v)

  const totalIncome = cents(income.reduce((t, x) => t + x.total, 0))
  const totalExpenses = cents(expenses.reduce((t, x) => t + x.total, 0))
  return {
    owner: { id: owner.id, name: nameOf(owner), is_self: self }, year, income, expenses,
    totalIncome, totalExpenses, net: cents(totalIncome - totalExpenses), billed: totalBilled, paid: totalPaid, notes,
  }
}

function profitLossSections(f: ProfitLossFigures): ReportSection[] {
  const rows = (xs: Array<{ label: string; total: number }>) => xs.map(x => ({ label: x.label, value: $$(x.total) }))
  return [
    { heading: 'Income', rows: [...rows(f.income), { label: 'Total income', value: $$(f.totalIncome) }] },
    { heading: 'Expenses', rows: [...rows(f.expenses), { label: 'Total expenses', value: $$(f.totalExpenses) }] },
    { heading: 'Net Profit / Loss', rows: [{ label: 'Net P&L', value: $$(f.net) }] },
    { heading: f.owner.is_self ? 'Invoices to Owners' : 'Invoices from the Ranch', rows: [
      { label: 'Billed', value: $$(f.billed) },
      { label: 'Paid', value: $$(f.paid) },
      { label: 'Unpaid', value: $$(cents(f.billed - f.paid)) },
    ], notes: f.notes },
  ]
}

// ─── Grazing billing ─────────────────────────────────────────────────────────

export async function billingFigures(supabase: DB, year: number) {
  const [all, owners] = await Promise.all([
    loadInvoices(supabase),
    supabase.from('grazing_owners').select('id, name, owner_name, company_name, email, phone, is_self').then(r => must<Owner>(r)),
  ])
  const names = new Map(owners.map(o => [o.id, nameOf(o)]))
  const issued = all.filter(i => isIssued(i) && forYear(i, year) && i.owner_id)

  const summary = [...new Set(issued.map(i => i.owner_id as string))].map(id => {
    const invoices = issued.filter(i => i.owner_id === id)
    return {
      owner_id: id,
      owner_name: names.get(id) ?? 'Unknown',
      totalBilled: cents(invoices.reduce((t, i) => t + billed(i), 0)),
      totalPaid: cents(invoices.reduce((t, i) => t + paid(i), 0)),
      grazing: invoiceParts(invoices).grazing,
      invoiceCount: invoices.length,
      invoices: invoices.map(i => ({
        id: i.id, invoice_number: i.invoice_number, period_start: i.period_start,
        period_end: i.period_end, total_amount: i.total_amount, status: i.status,
      })),
    }
  }).sort((a, b) => a.owner_name.localeCompare(b.owner_name))

  const grandTotal = cents(summary.reduce((t, o) => t + o.totalBilled, 0))
  const grandPaid = cents(summary.reduce((t, o) => t + o.totalPaid, 0))
  const v = voidNote(all, year)
  return {
    year, summary, grandTotal, grandPaid, grandUnpaid: cents(grandTotal - grandPaid),
    grandGrazing: cents(summary.reduce((t, o) => t + o.grazing, 0)),
    notes: ['Billed is the whole invoice: grazing plus each owner’s share of ranch costs.', ...(v ? [v] : [])],
  }
}

function billingSections(f: Awaited<ReturnType<typeof billingFigures>>): ReportSection[] {
  return [
    { heading: `Grazing Billing — ${f.year}`, rows: [
      { label: 'Total billed', value: $$(f.grandTotal) },
      { label: '  of which grazing', value: $$(f.grandGrazing) },
      { label: 'Total paid', value: $$(f.grandPaid) },
      { label: 'Outstanding', value: $$(f.grandUnpaid) },
      { label: 'Owners with invoices', value: nn(f.summary.length) },
    ], notes: f.notes },
    { heading: 'Per-Owner Breakdown', rows: [], table: {
      columns: ['Owner', 'Invoices', 'Grazing', 'Billed', 'Paid', 'Outstanding'],
      rows: [
        ...f.summary.map(o => [o.owner_name, nn(o.invoiceCount), $$(o.grazing), $$(o.totalBilled), $$(o.totalPaid), $$(cents(o.totalBilled - o.totalPaid))]),
        ['TOTAL', '', $$(f.grandGrazing), $$(f.grandTotal), $$(f.grandPaid), $$(f.grandUnpaid)],
      ],
    } },
  ]
}

// ─── Herd ────────────────────────────────────────────────────────────────────

export async function herdFigures(supabase: DB, year: number) {
  const from = `${year}-01-01`, to = `${year}-12-31`
  const [herd, salesRes, reproRes, healthRes] = await Promise.all([
    loadHerd(supabase),
    supabase.from('sales').select('animal_id, owner_id, sale_date, gross_proceeds, origin, buyer, destination').gte('sale_date', from).lte('sale_date', to),
    supabase.from('reproduction_events').select('animal_id, calf_id, event_date, event_type, preg_check_result, weaning_weight_lbs, conception_method').gte('event_date', from).lte('event_date', to).limit(5000),
    supabase.from('health_events').select('event_type').gte('event_date', from).lte('event_date', to).limit(5000),
  ])
  const sales = must<Sale>(salesRes)
  const repro = must<{ animal_id: string | null; calf_id: string | null; event_date: string; event_type: string; preg_check_result: string | null; weaning_weight_lbs: number | null; conception_method: string | null }>(reproRes)

  const active = herd.animals.filter(a => a.status === 'active')
  const today = new Date().toLocaleDateString('en-CA', { timeZone: RANCH_TZ })
  const shares = await loadShares(supabase, active.map(a => a.id), today)
  const bySex: Record<string, number> = {}
  for (const a of active) bySex[a.sex ?? 'unknown'] = (bySex[a.sex ?? 'unknown'] ?? 0) + 1
  const left = (status: string) => herd.animals.filter(a =>
    a.status === status && (a.disposition_date ?? '') >= from && (a.disposition_date ?? '') <= to).length

  const of = (t: string) => repro.filter(e => e.event_type === t)
  const bred = of('bred'), preg = of('preg_check'), weaned = of('weaned')
  // A weaning with no weight is still a weaning. Counting only the weighed ones
  // reported one calf weaned in a year that weaned nine.
  // Counted by calf, because one calf can carry two entries.
  const calves = new Map<string, number | null>()
  for (const e of weaned) {
    const id = e.calf_id ?? e.animal_id
    if (id) calves.set(id, e.weaning_weight_lbs != null ? Number(e.weaning_weight_lbs) : calves.get(id) ?? null)
  }
  const weights = [...calves.values()].filter((w): w is number => w != null)
  // A cow bought with a calf at foot carries his birth, but it was not here.
  const calved = of('calved').filter(e => {
    const dam = e.animal_id ? herd.byId.get(e.animal_id) : undefined
    return !dam || herd.ownerOn(dam, e.event_date) !== null
  })
  const health: Record<string, number> = {}
  for (const h of must<{ event_type: string | null }>(healthRes)) {
    health[h.event_type ?? 'unknown'] = (health[h.event_type ?? 'unknown'] ?? 0) + 1
  }
  const result = (r: string) => preg.filter(e => e.preg_check_result === r).length

  return {
    year,
    herd: {
      activeTotal: active.length, bySex,
      owned: active.filter(a => !shares.has(a.id) && isLessorOwned(a.owner_id, herd.self)).length,
      unowned: active.filter(a => !shares.has(a.id) && isRanchOwned(a.owner_id, herd.self)).length,
      coOwned: active.filter(a => shares.has(a.id)).length,
      deaths: left('deceased'), harvested: left('harvested'),
    },
    // A co-owned animal is sold once, with a row for each owner.
    sales: { count: new Set(sales.map(s => s.animal_id)).size, revenue: proceeds(sales) },
    repro: {
      bred: bred.length,
      ai: bred.filter(e => e.conception_method === 'ai').length,
      natural: bred.filter(e => e.conception_method !== 'ai').length,
      calved: calved.length,
      pregChecks: { confirmed: result('confirmed'), open: result('open'), recheck: result('recheck'), total: preg.length },
      weanings: calves.size, weighed: weights.length,
      avgWeanWt: weights.length ? Math.round(weights.reduce((t, w) => t + w, 0) / weights.length) : null,
    },
    health,
  }
}

function herdSections(f: Awaited<ReturnType<typeof herdFigures>>): ReportSection[] {
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).replace(/_/g, ' ')
  const r = f.repro
  return [
    { heading: 'Active Herd (today)', rows: [
      { label: 'Total active', value: nn(f.herd.activeTotal) },
      ...Object.entries(f.herd.bySex).sort().map(([s, n]) => ({ label: cap(s), value: nn(n) })),
      { label: 'Owned by lessors', value: nn(f.herd.owned) },
      { label: 'Ranch-owned', value: nn(f.herd.unowned) },
      { label: 'Co-owned', value: nn(f.herd.coOwned) },
      { label: `Deaths in ${f.year}`, value: nn(f.herd.deaths) },
      { label: `Harvested in ${f.year}`, value: nn(f.herd.harvested) },
    ] },
    { heading: `Sales — ${f.year}`, rows: [
      { label: 'Animals sold', value: nn(f.sales.count) },
      { label: 'Gross revenue', value: $$(f.sales.revenue) },
    ] },
    { heading: `Reproduction — ${f.year}`, rows: [
      { label: 'Total breedings', value: nn(r.bred) },
      { label: 'AI breedings', value: nn(r.ai) },
      { label: 'Natural service', value: nn(r.natural) },
      { label: 'Calved here', value: nn(r.calved) },
      { label: 'Preg checks total', value: nn(r.pregChecks.total) },
      { label: '  Confirmed', value: nn(r.pregChecks.confirmed) },
      { label: '  Open', value: nn(r.pregChecks.open) },
      { label: '  Recheck', value: nn(r.pregChecks.recheck) },
      { label: 'Calves weaned', value: nn(r.weanings) },
      { label: 'Avg weaning weight', value: r.avgWeanWt != null ? `${r.avgWeanWt} lbs (${r.weighed} of ${r.weanings} weighed)` : '—' },
    ], notes: ['Preg checks count every check, so a cow checked three times is there three times.'] },
    ...(Object.keys(f.health).length
      ? [{ heading: `Health Events — ${f.year}`, rows: Object.entries(f.health).sort().map(([t, n]) => ({ label: cap(t), value: nn(n) })) }]
      : []),
  ]
}

// ─── Owner summary ───────────────────────────────────────────────────────────

/**
 * One owner's herd today, and what was born, died and sold in a year. Co-owned
 * animals are his too, with the part he holds.
 */
export async function ownerYear(supabase: DB, ownerId: string, year: number, loaded?: Herd) {
  const herd = loaded ?? await loadHerd(supabase)
  const inYear = (d: string | null) => !!d && d.slice(0, 4) === String(year)
  const active = herd.animals.filter(a => a.status === 'active')
  const today = new Date().toLocaleDateString('en-CA', { timeZone: RANCH_TZ })
  const shares = await loadShares(supabase, active.map(a => a.id), today)
  const held = active
    .map(a => ({ a, share: shareOf(a.id, a.owner_id ?? herd.self, shares, ownerId) }))
    .filter(x => x.share > 0)
    .sort((x, y) => (x.a.tag_number ?? '').localeCompare(y.a.tag_number ?? '', undefined, { numeric: true }))
  // Whoever owned the cow that day. A calf bought at her side was not born to
  // the man who bought the pair.
  const calves = herd.animals.filter(c => {
    const dam = c.dam_id ? herd.byId.get(c.dam_id) : undefined
    return inYear(c.dob) && dam && herd.ownerOn(dam, c.dob!) === ownerId
  })
  const deaths = herd.animals.filter(a =>
    a.status === 'deceased' && inYear(a.disposition_date) && herd.ownerOn(a, a.disposition_date!) === ownerId)
  const sales = await ownerSales(supabase, herd, ownerId, year)
  return { held, calves, deaths, sales, tagOf: (id: string) => tag(herd.byId.get(id)) }
}

async function ownerSummary(supabase: DB, ownerId: string, year: number): Promise<{ name: string; sections: ReportSection[] }> {
  const owner = await loadOwner(supabase, ownerId)
  const self = !!owner.is_self
  const [herd, invs] = await Promise.all([loadHerd(supabase), loadInvoices(supabase, ownerId)])
  const { held, calves, deaths, sales } = await ownerYear(supabase, ownerId, year, herd)
  const partHeld = held.filter(x => x.share < 1)

  const issued = invs.filter(i => isIssued(i) && forYear(i, year))
  const parts = invoiceParts(issued)
  const total = cents(issued.reduce((t, i) => t + billed(i), 0))
  const settled = cents(issued.reduce((t, i) => t + paid(i), 0))
  const gross = proceeds(sales)
  const v = voidNote(invs, year)

  const sections: ReportSection[] = [
    { heading: 'Owner Overview', rows: [
      { label: 'Owner', value: nameOf(owner) },
      { label: 'Year', value: String(year) },
      { label: 'Contact', value: [owner.email, owner.phone].filter(Boolean).join(' · ') || '—' },
      { label: 'Active herd (today)', value: `${held.length} head${partHeld.length ? `, ${partHeld.length} of them co-owned` : ''}` },
      { label: 'Calves born', value: nn(calves.length) },
      { label: 'Deaths', value: nn(deaths.length) },
    ], notes: ['Calves count for whoever owned the cow on the day they were born.'] },
    { heading: `Sales — ${year}`, rows: [
      { label: 'Animals sold', value: nn(new Set(sales.map(s => s.animal_id)).size) },
      { label: 'Gross proceeds', value: $$(gross) },
    ] },
  ]
  // The ranch does not invoice itself, so a page of zeros and a "net" that
  // leaves out every bill it paid would be worse than nothing.
  if (self) {
    sections.push({ heading: 'Money', rows: [], notes: ['For the ranch’s own income and costs, run the Financial P&L.'] })
  } else {
    sections.push({ heading: `Ranch Invoices — ${year}`, rows: [
      { label: 'Grazing', value: $$(parts.grazing) },
      { label: 'Share of herd costs', value: $$(parts.herd) },
      { label: 'Own AI, vet and animal costs', value: $$(parts.own) },
      ...(Math.abs(parts.other) >= 0.01 ? [{ label: 'Other', value: $$(parts.other) }] : []),
      { label: 'Total billed', value: $$(total) },
      { label: 'Paid', value: $$(settled) },
      { label: 'Sales less invoices', value: $$(cents(gross - total)) },
    ], notes: v ? [v] : undefined })
  }
  if (held.length) {
    sections.push({ heading: 'Current Herd', rows: [], table: {
      columns: ['Tag', 'Sex', 'Breed', 'DOB', 'Share'],
      align: ['left', 'left', 'left', 'left', 'right'],
      rows: held.map(({ a, share }) => [tag(a), a.sex ?? '—', a.breed ?? '—', day(a.dob), share < 1 ? `${Math.round(share * 1000) / 10}%` : 'All']),
    } })
  }
  const listed = invs.filter(i => forYear(i, year))
  if (listed.length) {
    sections.push({ heading: `Invoices — ${year}`, rows: [], table: {
      columns: ['Period', 'Inv #', 'Amount', 'Status'],
      rows: [...listed].reverse().map(i => [
        `${day(i.period_start)} – ${day(i.period_end)}`, i.invoice_number ?? '—', $$(billed(i)), (i.status ?? '—').toUpperCase(),
      ]),
    } })
  }
  return { name: nameOf(owner), sections }
}

// ─── Any of them ─────────────────────────────────────────────────────────────

export interface BuiltReport { title: string; sections: ReportSection[] }

export async function buildReport(
  supabase: DB, kind: ReportKind, opts: { ownerId?: string; year: number },
): Promise<BuiltReport> {
  const { ownerId, year } = opts
  if (OWNER_REPORTS.includes(kind) && !ownerId) throw new Error('This report needs an owner.')

  switch (kind) {
    case 'schedule_f': {
      const f = await scheduleFFigures(supabase, ownerId!, year)
      return { title: `Schedule F — ${f.owner.name} — ${year}`, sections: scheduleFSections(f) }
    }
    case 'pl': {
      const f = await profitLossFigures(supabase, ownerId!, year)
      return { title: `Financial P&L — ${f.owner.name} — ${year}`, sections: profitLossSections(f) }
    }
    case 'grazing':
      return { title: `Grazing Billing Summary — ${year}`, sections: billingSections(await billingFigures(supabase, year)) }
    case 'herd':
      return { title: `Herd / Repro / Health Report — ${year}`, sections: herdSections(await herdFigures(supabase, year)) }
    case 'owner_summary': {
      const f = await ownerSummary(supabase, ownerId!, year)
      return { title: `Owner Annual Summary — ${f.name} — ${year}`, sections: f.sections }
    }
  }
}

// Expenses that turned up after their quarter had already been invoiced.
//
// Expenses are billed one quarter at a time and each quarter is invoiced once,
// so a vet bill dated July and typed in on 16 December belonged to a quarter
// that was closed. It sat as "pending" for ever and nobody was ever charged.
//
// A quarter counts here only once this owner HAS a live invoice for it. One
// that was never invoiced is not late, it is simply still to be billed, and
// putting it on another quarter's invoice would hide that.
//
// Shared by the invoice generator and owner_bill, for the same reason the
// grazing catch-up is: a figure quoted and a figure billed must be one figure.

import type { SupabaseClient } from '@supabase/supabase-js'
import type { Allocation } from '@/lib/expense-allocation'
import { loadQuarterAllocations, quarterRange, type ExpenseMeta } from '@/lib/expense-allocation-data'
import { buildLateSection, invoiceTotal, type LineItem } from '@/lib/invoice-line-items'
import { must } from '@/lib/ownership-history'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

export interface LateExpenses {
  /** Ready to go on an invoice: a header, the lines and a subtotal per quarter. */
  lines: LineItem[]
  /** To be frozen against that invoice, so none of it is ever charged again. */
  rows: Array<{ alloc: Allocation; meta: ExpenseMeta; quarter: number; year: number }>
  /** "Q3 2026", oldest first. */
  quarters: string[]
  total: number
}

/** This owner's unbilled shares from already-invoiced quarters before the one given. */
export async function lateExpenses(
  supabase: DB,
  ownerId: string,
  before: { quarter: number; year: number },
): Promise<LateExpenses> {
  const limit = (before.year % 100) * 4 + before.quarter

  const invoiced = must<{ expense_quarter: number | null; expense_year: number | null }>(
    await supabase.from('invoices').select('expense_quarter, expense_year')
      .eq('owner_id', ownerId).neq('status', 'void'))
  const closed = [...new Set(invoiced
    .filter(i => i.expense_quarter != null && i.expense_year != null)
    .map(i => (i.expense_year! % 100) * 4 + i.expense_quarter!))]
    .filter(k => k < limit)
    .sort((a, b) => a - b)
    .map(k => ({ quarter: ((k - 1) % 4) + 1, year: Math.floor((k - 1) / 4) }))

  const found = (await Promise.all(closed.map(async ({ quarter, year }) => {
    const { start, end } = quarterRange(year, quarter)
    const { allocations, expenses } = await loadQuarterAllocations(supabase, {
      quarter, year, windowStart: start, windowEnd: end,
    })
    return allocations
      .filter(a => a.owner_id === ownerId && a.amount !== 0 && expenses.has(a.expense_id))
      .map(alloc => ({ alloc, meta: expenses.get(alloc.expense_id)!, quarter, year: 2000 + year }))
  }))).flat()
  if (found.length === 0) return { lines: [], rows: [], quarters: [], total: 0 }

  // In batches: a read is capped at 1,000 rows, and one that came back short
  // would make something he has already paid for look unbilled.
  const charged = new Set<string>()
  const ids = found.map(r => r.alloc.expense_id)
  for (let i = 0; i < ids.length; i += 100) {
    for (const r of must<{ expense_id: string; invoices: { status: string | null } | null }>(
      await supabase.from('expense_allocations').select('expense_id, invoices(status)')
        .eq('owner_id', ownerId).in('expense_id', ids.slice(i, i + 100)))) {
      if (r.invoices && r.invoices.status !== 'void') charged.add(r.expense_id)
    }
  }
  const rows = found.filter(r => !charged.has(r.alloc.expense_id))

  const tags = new Map<string, string>()
  const animalIds = [...new Set(rows.map(r => r.meta.animal_id).filter((x): x is string => !!x))]
  if (animalIds.length > 0) {
    for (const a of must<{ id: string; tag_number: string | null }>(
      await supabase.from('animals').select('id, tag_number').in('id', animalIds))) {
      if (a.tag_number) tags.set(a.id, a.tag_number)
    }
  }

  const quarters = [...new Set(rows.map(r => `Q${r.quarter} ${r.year}`))]
  const lines = quarters.flatMap(q =>
    buildLateSection(rows.filter(r => `Q${r.quarter} ${r.year}` === q), { period: q, tags }))

  return { lines, rows, quarters, total: invoiceTotal(lines) }
}

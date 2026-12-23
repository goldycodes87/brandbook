// Grazing paid for and not used.
//
// The fee is paid a quarter ahead. When an animal is sold, dies, is butchered
// or changes hands (all of it or a share) partway through, the days after it left were paid for and
// not grazed, and go back to the owner on his next invoice.
//
// It works only from what was CHARGED. Every grazing line names the animals it
// covers (grazing_head), so a credit can never exceed what that animal cost, a
// calf that was free beside its dam earns none, and an animal sold between the
// invoice going out and the quarter starting is credited in full. Lines from
// before Q1 2027 carry no names, which is where this begins.

import type { SupabaseClient } from '@supabase/supabase-js'
import { SETTLED_FROM } from '@/lib/grazing-catchup'
import { loadHoldings, must, LEFT_AS, paidLedger, quarterEndOf, runsOf } from '@/lib/ownership-history'
import { fmtDate } from '@/lib/format'
import type { LineItem } from '@/lib/invoice-line-items'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

const DAY = 86_400_000
const ms  = (d: string) => new Date(`${d}T00:00:00Z`).getTime()
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * Credit lines for quarters starting before `before`: every day he paid for
 * more of an animal than he had. Days already credited are off the ledger, so
 * this can run every quarter. Amounts are negative. Empty when nothing left.
 */
export async function grazingCredits(supabase: DB, ownerId: string, before: string): Promise<LineItem[]> {
  const ledger = paidLedger(must<{ line_items: unknown }>(await supabase
    .from('invoices').select('line_items').eq('owner_id', ownerId).neq('status', 'void')))

  const charged = new Map<string, { id: string; label: string; quarter: string }>()
  for (const r of ledger.rows) {
    if (r.share <= 0 || r.quarter < SETTLED_FROM || r.quarter >= before) continue
    if (!charged.has(`${r.quarter}|${r.id}`)) charged.set(`${r.quarter}|${r.id}`, r)
  }
  if (charged.size === 0) return []

  const { animals, held, lastDay } = await loadHoldings(supabase, [...new Set([...charged.values()].map(x => x.id))])

  const out: LineItem[] = []
  for (const { id, label, quarter } of [...charged.values()].sort((a, b) => a.quarter.localeCompare(b.quarter))) {
    const a = animals.get(id)
    if (!a) continue
    const qEnd = quarterEndOf(quarter)
    const quarterDays = Math.round((ms(qEnd) - ms(quarter)) / DAY) + 1
    const last = lastDay(id)

    const runs = runsOf(quarter, qEnd, day => {
      const paid = ledger.on(id, day)
      return { part: paid.share - held(ownerId, id, day), rate: paid.rate }
    })
    for (const r of runs) {
      const amount = Math.round((r.days * r.part / quarterDays) * 3 * r.rate * 100) / 100
      if (amount < 0.01) continue
      const months = Math.round((r.days / quarterDays) * 3 * 100) / 100
      const why = last && last < r.from ? `${cap(LEFT_AS[a.status ?? ''] ?? 'left')} ${fmtDate(last)}`
        : held(ownerId, id, r.from) > 0 ? 'Share sold' : 'Changed hands'
      out.push({
        description:
          `${why}, grazing credited from ${fmtDate(r.from)} to ${fmtDate(r.to)}. ${label} — ` +
          `${months} months at ${usd(r.rate)}/head/month` +
          (r.part < 0.999 ? `, ${Math.round(r.part * 1000) / 10}% share` : ''),
        quantity:       months,
        unit_price:     -r.rate,
        amount:         -amount,
        grazing_for:    quarter,
        grazing_credit: id,
        grazing_credit_days: { from: r.from, to: r.to, share: r.part },
      })
    }
  }
  return out
}

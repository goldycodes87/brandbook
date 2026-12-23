// Grazing paid for and not used.
//
// The fee is paid a quarter ahead. When an animal is sold, dies, is butchered
// or changes hands partway through, the days after it left were paid for and
// not grazed, and go back to the owner on his next invoice.
//
// It works only from what was CHARGED. Every grazing line names the animals it
// covers (grazing_head), so a credit can never exceed what that animal cost, a
// calf that was free beside its dam earns none, and an animal sold between the
// invoice going out and the quarter starting is credited in full. Lines from
// before Q1 2027 carry no names, which is where this begins.

import type { SupabaseClient } from '@supabase/supabase-js'
import { quarterEndOf, SETTLED_FROM } from '@/lib/grazing-catchup'
import { loadHoldings, must, LEFT_AS } from '@/lib/ownership-history'
import { fmtDate } from '@/lib/format'
import type { LineItem } from '@/lib/invoice-line-items'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DB = SupabaseClient<any, 'public', any>

const DAY = 86_400_000
const ms  = (d: string) => new Date(`${d}T00:00:00Z`).getTime()
const iso = (t: number) => new Date(t).toISOString().slice(0, 10)
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
const usd = (n: number) => `$${n.toFixed(2)}`

/**
 * Credit lines for quarters starting before `before`, less anything already
 * credited. Amounts are negative. Empty when nothing left, the ordinary case.
 */
export async function grazingCredits(supabase: DB, ownerId: string, before: string): Promise<LineItem[]> {
  const invoices = must<{ line_items: unknown }>(await supabase
    .from('invoices').select('line_items').eq('owner_id', ownerId).neq('status', 'void'))

  const charged: Array<{ quarter: string; rate: number; id: string; label: string; share: number; from: string; to?: string }> = []
  const credited = new Map<string, number>()
  for (const inv of invoices) {
    for (const l of (Array.isArray(inv.line_items) ? inv.line_items : []) as LineItem[]) {
      const q = l.grazing_for
      if (!q || q < SETTLED_FROM || q >= before) continue
      if (l.grazing_credit) {
        const key = `${l.grazing_credit}|${q}`
        credited.set(key, (credited.get(key) ?? 0) + Math.abs(Number(l.amount) || 0))
      }
      for (const h of l.grazing_head ?? []) {
        charged.push({ quarter: q, rate: Number(l.unit_price) || 0, ...h })
      }
    }
  }
  if (charged.length === 0) return []

  const { animals, held, lastDay } = await loadHoldings(supabase, [...new Set(charged.map(x => x.id))])

  const out: LineItem[] = []
  for (const c of charged) {
    const a = animals.get(c.id)
    if (!a || c.rate <= 0) continue
    const quarterEnd = quarterEndOf(c.quarter)
    // A catch-up for an animal already gone was only charged up to its last day.
    const qEnd = c.to ?? quarterEnd
    const quarterDays = Math.round((ms(quarterEnd) - ms(c.quarter)) / DAY) + 1

    // Back from the last day of the quarter for as long as he holds less than
    // he paid for. Going backwards is what makes this a departure and not a
    // purchase: an animal he bought late and still has stops at once.
    let days = 0, lost = 0
    for (let t = ms(qEnd); t >= ms(c.from); t -= DAY) {
      const short = c.share - held(ownerId, c.id, iso(t))
      if (short <= 0.0001) break
      days++; lost += short
    }
    if (days === 0) continue

    const owed = Math.round((lost / quarterDays) * 3 * c.rate * 100) / 100
    const amount = Math.round((owed - (credited.get(`${c.id}|${c.quarter}`) ?? 0)) * 100) / 100
    if (amount < 0.01) continue

    const from   = iso(ms(qEnd) - (days - 1) * DAY)
    const last   = lastDay(c.id)
    const months = Math.round((days / quarterDays) * 3 * 100) / 100
    out.push({
      description:
        `${last && last < qEnd ? `${cap(LEFT_AS[a.status ?? ''] ?? 'left')} ${fmtDate(last)}` : 'Changed hands'}, ` +
        `grazing credited from ${fmtDate(from)} to ${fmtDate(qEnd)}. ${c.label} — ` +
        `${months} months at ${usd(c.rate)}/head/month` +
        (c.share < 1 ? `, ${Math.round(c.share * 1000) / 10}% share` : ''),
      quantity:       months,
      unit_price:     -c.rate,
      amount:         -amount,
      grazing_for:    c.quarter,
      grazing_credit: c.id,
    })
  }
  return out
}

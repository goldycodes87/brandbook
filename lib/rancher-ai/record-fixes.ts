// Two corrections the assistant could see were needed and could not make.
//
// Goliath, Dec 2026: bought October 5th, on the books as May 12th, and grazing
// from October 1st. Nothing the connector had could change a purchase date or
// the first day of a stay, so both went in a file for somebody else to fix.
//
// Both touch money, which is why each is its own action with its own checks
// rather than more fields on update_animal: a purchase price is cost basis, and
// a grazing date is somebody's share of the hay.

import { createAdminClient } from '@/lib/supabase/admin'
import type { Update } from '@/lib/supabase/admin'
import { hasLeft } from '@/lib/grazing-end'
import { fmtDate } from '@/lib/format'
import type { ActionContext, WriteAction } from '@/lib/rancher-ai/write-actions'

type Found = { animal: { id: string; tag_number: string; name: string | null; status: string | null; ear_tag_color: string | null } } | { error: string }
export interface FixHelpers {
  resolveAnimal: (tag: string, color?: string | null) => Promise<Found>
  label: (a: { tag_number: string; name: string | null; ear_tag_color?: string | null }) => string
}

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
const real = (v: unknown): v is string => {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const d = new Date(`${v}T00:00:00Z`)
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v
}
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v)
const S = (description: string) => ({ type: 'string', description })
const D = (description: string) => ({ type: 'string', description: `${description} YYYY-MM-DD.` })
const usd = (n: number) => `$${n.toFixed(2)}`
const db = (ctx: ActionContext) => createAdminClient(ctx.actorName)
const step = (d: string, by: number) => {
  const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + by); return t.toISOString().slice(0, 10)
}

export function recordPurchaseAction({ resolveAnimal, label }: FixHelpers): WriteAction {
  return {
    name: 'record_purchase',
    tier: 'operations',
    description:
      'Fill in or correct how an animal was bought: the date, the price, who from. ' +
      "Use for 'we gave 2500 for #43, from Gnoll Ranch', 'Goliath was bought October 5th, not May'. " +
      'Pass only what is known or changing. A trade is a price of 0. It does not record an expense, ' +
      'and it is not for a sale between two owners here.',
    input: {
      tag: S('Ear tag number, with or without the #.'),
      ear_tag_color: S('Ear tag colour. Give it when two animals share a tag number.'),
      purchase_date: D('The day it was bought.'),
      price: { type: 'number', description: 'What was paid, in dollars. 0 for a trade or a gift.' },
      seller: S('Who it was bought from.'),
    },
    required: ['tag'],

    async prepare(input, ctx) {
      const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
      if ('error' in found) return { error: found.error }
      const a = found.animal
      const supabase = createAdminClient()

      const [cur, moved, grazed] = await Promise.all([
        supabase.from('animals').select('purchase_date, purchase_price, vendor, origin, dob').eq('id', a.id).single(),
        supabase.from('calf_transfers').select('transfer_date').eq('animal_id', a.id).order('transfer_date', { ascending: false }).limit(1),
        supabase.from('grazing_assignments').select('start_date').eq('animal_id', a.id).order('start_date').limit(1),
      ])
      if (cur.error || !cur.data) return { error: cur.error?.message ?? 'Could not read that animal.' }
      const now = cur.data

      if (now.origin === 'home_raised') {
        return { error: `${label(a)} is on the books as raised here. If it was bought, change that on the animal's page first.` }
      }

      const changes: Record<string, unknown> = {}
      const said: string[] = []
      if (input.purchase_date != null) {
        const on = input.purchase_date
        if (!real(on)) return { error: `"${on}" is not a date I can use.` }
        if (now.dob && on < now.dob) return { error: `${label(a)} was born ${now.dob}, after ${on}. One of those is wrong.` }
        if (on !== now.purchase_date) {
          changes.purchase_date = on
          said.push(`bought ${on}${now.purchase_date ? ` (was ${now.purchase_date})` : ''}`)
        }
      }
      if (input.price != null) {
        const p = Number(input.price)
        if (!Number.isFinite(p) || p < 0) return { error: `"${input.price}" is not a price I can use.` }
        if (now.purchase_price == null || Number(now.purchase_price) !== p) {
          changes.purchase_price = Math.round(p * 100) / 100
          said.push(`for ${usd(p)}${now.purchase_price != null ? ` (was ${usd(Number(now.purchase_price))})` : ''}`)
        }
      }
      const seller = str(input.seller)
      if (seller && seller !== now.vendor) {
        changes.vendor = seller
        said.push(`from ${seller}${now.vendor ? ` (was ${now.vendor})` : ''}`)
      }
      if (said.length === 0) return { error: `Nothing to change on ${label(a)}. Give a date, a price or a seller that is not already on file.` }
      if (!now.origin) changes.origin = 'purchased'

      // Things worth hearing before saying yes, not reasons to refuse.
      const notes: string[] = []
      const t = (moved.data ?? [])[0] as { transfer_date: string } | undefined
      if (t) notes.push(`This is what the first owner here paid. The change of hands on ${t.transfer_date} is separate and stays as it is.`)
      const g = (grazed.data ?? [])[0] as { start_date: string } | undefined
      const on = (changes.purchase_date ?? now.purchase_date) as string | null
      if (on && g && g.start_date < on) notes.push(`Its grazing starts ${g.start_date}, before it was bought. correct_grazing fixes that.`)
      if (on && on > ctx.today) notes.push('That date has not happened yet.')

      return {
        summary: `${label(a)}: ${said.join(', ')}.${notes.length ? ` ${notes.join(' ')}` : ''}`,
        payload: { animal_id: a.id, label: label(a), changes },
      }
    },

    async execute(payload, ctx) {
      if (!isUuid(payload.animal_id)) return { error: 'That animal reference is not valid' }
      const c = (payload.changes ?? {}) as Record<string, unknown>
      // Rebuilt field by field, so nothing else can ride in on the payload.
      const update: Update<'animals'> = {}
      if (c.purchase_date != null) {
        if (!real(c.purchase_date)) return { error: 'That purchase date is not valid' }
        update.purchase_date = c.purchase_date
      }
      if (c.purchase_price != null) {
        const p = Number(c.purchase_price)
        if (!Number.isFinite(p) || p < 0) return { error: 'That price is not valid' }
        update.purchase_price = p
      }
      if (str(c.vendor)) update.vendor = str(c.vendor)
      if (Object.keys(update).length === 0) return { error: 'Nothing to change' }
      if (c.origin === 'purchased') update.origin = 'purchased'

      const { error } = await db(ctx).from('animals').update(update).eq('id', payload.animal_id)
      if (error) return { error: error.message }
      return { confirmation: `Purchase details saved on ${str(payload.label)}.`, table: 'animals', rowId: payload.animal_id }
    },
  }
}

type Stay = {
  id: string; lease_id: string | null; start_date: string; end_date: string | null; removal_reason: string | null
  leases: { property_name: string | null } | null
}
const where = (s: Stay) => s.leases?.property_name ?? 'a lease with no name'
const span  = (s: Stay) => `${where(s)}, ${s.start_date} to ${s.end_date ?? 'now'}`
const FAR = '9999-12-31'

/** Why these dates cannot go on this stay, or null when they can. */
async function stayProblem(animalId: string, stayId: string, start: string, end: string | null): Promise<string | null> {
  const supabase = createAdminClient()
  const [stayRes, animalRes, invRes] = await Promise.all([
    supabase.from('grazing_assignments')
      .select('id, lease_id, start_date, end_date, removal_reason, leases!grazing_assignments_lease_id_fkey(property_name)')
      .eq('animal_id', animalId).order('start_date'),
    supabase.from('animals').select('status, disposition_date, dob').eq('id', animalId).single(),
    supabase.from('invoices').select('invoice_number, expense_quarter, expense_year')
      .neq('status', 'void').not('expense_quarter', 'is', null),
  ])
  const failed = stayRes.error ?? animalRes.error ?? invRes.error
  if (failed) return failed.message
  const stays = (stayRes.data ?? []) as unknown as Stay[]
  const stay = stays.find(s => s.id === stayId)
  if (!stay) return 'That stay is no longer on file.'

  if (end && end < start) return `It cannot come off on ${end}, before it went on.`
  const animal = animalRes.data!
  if (animal.dob && start < animal.dob) return `It was born ${animal.dob}, so it was not grazing on ${start}.`
  if (hasLeft(animal.status) && animal.disposition_date && (!end || end > animal.disposition_date)) {
    return `It left on ${animal.disposition_date}, so its grazing cannot run past that. If that date is wrong, correct the animal first.`
  }

  // The day an animal changed hands is the line between two men's bills.
  if (end !== stay.end_date && stay.removal_reason === 'ownership transfer') {
    return 'That stay ended because the animal changed hands. The date belongs to the transfer, not the grazing.'
  }
  if (start !== stay.start_date &&
      stays.some(s => s.removal_reason === 'ownership transfer' && s.end_date === step(stay.start_date, -1))) {
    return 'That stay began because the animal changed hands. The date belongs to the transfer, not the grazing.'
  }

  // On two places at once counts the same day twice. Sharing the one day is
  // how every move here is written: last day at one, first day at the other.
  for (const s of stays) {
    if (s.id === stayId) continue
    if (start < (s.end_date ?? FAR) && s.start_date < (end ?? FAR)) {
      return `That overlaps its stay on ${span(s)}. If that one is wrong too, correct it first.`
    }
  }

  // Days in a quarter already billed. The invoice is frozen, so moving them
  // would leave paid paper disagreeing with the records behind it.
  const moved: Array<[string, string]> = []
  if (start !== stay.start_date) {
    const [a, b] = [start, stay.start_date].sort()
    moved.push([a, step(b, -1)])
  }
  if (end !== stay.end_date) {
    const [a, b] = [end ?? FAR, stay.end_date ?? FAR].sort()
    moved.push([step(a, 1), b])
  }
  for (const inv of (invRes.data ?? []) as Array<{ invoice_number: string | null; expense_quarter: number; expense_year: number }>) {
    const y = 2000 + (inv.expense_year % 100)
    const qs = `${y}-${String(inv.expense_quarter * 3 - 2).padStart(2, '0')}-01`
    const qe = new Date(Date.UTC(y, inv.expense_quarter * 3, 0)).toISOString().slice(0, 10)
    if (moved.some(([a, b]) => a <= qe && b >= qs)) {
      return `That changes days in Q${inv.expense_quarter} ${y}, which has been billed (${inv.invoice_number}). Billed quarters are left alone unless the invoice is voided.`
    }
  }
  return null
}

export function correctGrazingAction({ resolveAnimal, label }: FixHelpers): WriteAction {
  return {
    name: 'correct_grazing',
    tier: 'operations',
    description:
      'Fix a wrong date on a grazing stay already on file: the day an animal went on a lease, or the day it ' +
      "came off. Use for 'Goliath did not get here till October 5th', 'they came off Marissa the 18th, not the 19th'. " +
      'One animal at a time. For cattle actually moving use move_grazing, and for cattle coming off use end_grazing. ' +
      'Refuses anything that would change a quarter already billed.',
    input: {
      tag: S('Ear tag number, with or without the #.'),
      ear_tag_color: S('Ear tag colour. Give it when two animals share a tag number.'),
      lease: S('Which lease the stay is on. Needed when the animal has more than one stay.'),
      recorded_start: D('The start date the stay has NOW, as grazing_history shows it. Needed when it was on that lease more than once.'),
      new_start: D('The right first day. Leave out if the start is right.'),
      new_end: D('The right last day. Leave out if the end is right. Only for a stay that has already ended.'),
    },
    required: ['tag'],

    async prepare(input) {
      const found = await resolveAnimal(str(input.tag) ?? '', str(input.ear_tag_color))
      if ('error' in found) return { error: found.error }
      const a = found.animal
      for (const k of ['recorded_start', 'new_start', 'new_end'] as const) {
        if (input[k] != null && !real(input[k])) return { error: `"${input[k]}" is not a date I can use.` }
      }
      if (input.new_start == null && input.new_end == null) return { error: 'What should the date be?' }

      const { data, error } = await createAdminClient().from('grazing_assignments')
        .select('id, lease_id, start_date, end_date, removal_reason, leases!grazing_assignments_lease_id_fkey(property_name)')
        .eq('animal_id', a.id).order('start_date')
      if (error) return { error: error.message }

      const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '')
      const all  = (data ?? []) as unknown as Stay[]
      const term = str(input.lease)
      const hits = all.filter(s =>
        (!term || norm(where(s)).includes(norm(term))) &&
        (input.recorded_start == null || s.start_date === input.recorded_start))
      if (hits.length === 0) {
        return { error: `No stay like that for ${label(a)}. On file: ${all.map(span).join('; ') || 'none'}.` }
      }
      if (hits.length > 1) return { error: `${label(a)} has more than one: ${hits.map(span).join('; ')}. Which? Give recorded_start.` }
      const s = hits[0]

      if (input.new_end != null && !s.end_date) {
        return { error: `${label(a)} is still on ${where(s)}. To take it off use end_grazing, or move_grazing if it went somewhere else.` }
      }
      const start = (input.new_start as string | undefined) ?? s.start_date
      const end   = (input.new_end   as string | undefined) ?? s.end_date
      if (start === s.start_date && end === s.end_date) return { error: 'Those are the dates already on file.' }

      const problem = await stayProblem(a.id, s.id, start, end)
      if (problem) return { error: problem }

      const said = [
        start !== s.start_date ? `went on ${start}, not ${s.start_date}` : null,
        end !== s.end_date ? `came off ${end}, not ${s.end_date}` : null,
      ].filter(Boolean).join('; ')
      return {
        summary: `${label(a)} on ${where(s)}: ${said}. Changes how that quarter's hay and feed are split.`,
        payload: {
          animal_id: a.id, stay_id: s.id, label: label(a), lease: where(s),
          start, end, was_start: s.start_date, was_end: s.end_date,
        },
      }
    },

    async execute(payload, ctx) {
      const { animal_id, stay_id, start, end, was_start, was_end } = payload
      if (!isUuid(animal_id) || !isUuid(stay_id)) return { error: 'That stay reference is not valid' }
      if (!real(start) || (end != null && !real(end)) || !real(was_start)) return { error: 'Those dates are not valid' }

      // Checked again: an invoice may have gone out since this was proposed.
      const problem = await stayProblem(animal_id, stay_id, start, (end as string | null) ?? null)
      if (problem) return { error: problem }

      const q = db(ctx).from('grazing_assignments')
        .update({ start_date: start, end_date: (end as string | null) ?? null })
        .eq('id', stay_id).eq('start_date', was_start)
      const { data, error } = await (was_end ? q.eq('end_date', was_end as string) : q.is('end_date', null)).select('id')
      if (error) return { error: error.message }
      if (!data?.length) return { error: 'That stay changed since this was proposed. Nothing was saved. Look it up again.' }
      return {
        confirmation: `${str(payload.label)} on ${str(payload.lease)}: ${fmtDate(start)} to ${end ? fmtDate(end as string) : 'now'}.`,
        table: 'grazing_assignments', rowId: stay_id,
      }
    },
  }
}

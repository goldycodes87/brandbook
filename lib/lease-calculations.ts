// Shared billing calculations for leases. Used in API routes and client components.

export type RateType = 'per_head_day' | 'per_head' | 'per_head_month' | 'per_acre' | 'per_aum' | 'flat'

export const AUM_FACTORS: Record<string, number> = {
  bull: 1.5, cow: 1.0, heifer: 0.75, steer: 0.75, calf: 0.5,
}

export function getAumFactor(sex: string | null | undefined, weaningDate?: string | null): number {
  const s = sex?.toLowerCase()
  if (s === 'calf') return weaningDate ? 1.0 : 0
  if (!s) return 1.0
  return AUM_FACTORS[s] ?? 1.0
}

/** Calendar days that an assignment overlaps with a window. Same-day window = 1 day. */
export function calcOverlapDays(
  assignStart: string,
  assignEnd: string | null,   // null = still active
  windowStart: string,
  windowEnd: string,
): number {
  const aStart = new Date(assignStart + 'T00:00:00')
  const aEnd   = assignEnd ? new Date(assignEnd + 'T00:00:00') : new Date(windowEnd + 'T00:00:00')
  const wStart = new Date(windowStart + 'T00:00:00')
  const wEnd   = new Date(windowEnd + 'T00:00:00')

  const overlapStart = aStart > wStart ? aStart : wStart
  const overlapEnd   = aEnd   < wEnd   ? aEnd   : wEnd

  if (overlapStart <= overlapEnd) {
    const days = Math.ceil((overlapEnd.getTime() - overlapStart.getTime()) / (1000 * 60 * 60 * 24))
    return days === 0 ? 1 : days
  }
  return 0
}

/**
 * Cost contribution for a single animal over its overlap days.
 * Returns 0 for per_acre / flat — those are period-level (not per-animal).
 */
export function calcAnimalCost(
  overlapDays: number,
  sex: string | null | undefined,
  rateType: string | null,
  rate: number,
  weaningDate?: string | null,
): number {
  // Unweaned calf bills with dam — no individual cost
  if (sex?.toLowerCase() === 'calf' && !weaningDate) return 0
  if (rateType === 'per_head_day')                              return overlapDays * rate
  if (rateType === 'per_head' || rateType === 'per_head_month') return overlapDays * (rate / 30)
  if (rateType === 'per_aum')                                   return overlapDays * getAumFactor(sex, weaningDate) * (rate / 30)
  return 0
}

/** Period-level cost for rate types that don't vary by individual animal. */
export function calcPeriodLevelCost(
  periodDays: number,
  rateType: string | null,
  rate: number,
  acreage?: number | null,
): number {
  if (rateType === 'per_acre') return ((rate * (acreage ?? 0)) / 12) * (periodDays / 30)
  if (rateType === 'flat')     return rate * (periodDays / 30)
  return 0
}

/** Animal-days for a specific owner (includes pair calves in count). */
export function calcOwnerDaysWithCalves(
  assignments: Array<{ animal_id: string; start_date: string; end_date: string | null; animals?: { owner_id?: string | null } | null }>,
  ownerId: string | null,
  qStart: string,
  qEnd: string,
): number {
  return assignments
    .filter(a => {
      const ao = a.animals?.owner_id ?? null
      return ownerId === null ? ao === null : ao === ownerId
    })
    .reduce((sum, a) => sum + calcOverlapDays(a.start_date, a.end_date, qStart, qEnd), 0)
}

/** Total animal-days across all assignments (includes pair calves). */
export function calcTotalDaysWithCalves(
  assignments: Array<{ start_date: string; end_date: string | null }>,
  qStart: string,
  qEnd: string,
): number {
  return assignments.reduce(
    (sum, a) => sum + calcOverlapDays(a.start_date, a.end_date, qStart, qEnd),
    0,
  )
}

/**
 * Billable units for an owner's grazing fee: head, less calves still on a dam
 * the same owner holds.
 *
 * A pair bills as one unit. This lived inline in the quarterly invoice
 * generator, which made it impossible for anything else — the AI tools, a
 * preview — to state what the fee WOULD be without re-deriving the rule and
 * getting it slightly different. One owner's grazing read two ways is exactly
 * the bug that had Doug looking unbilled.
 */
export function countBillableUnits(
  animals: Array<{ id: string; sex: string | null; weaning_date: string | null; dam_id: string | null }>,
): { units: number; pairCalves: number; head: number } {
  const ids = new Set(animals.map(a => a.id))
  const pairCalves = animals.filter(a =>
    a.sex?.toLowerCase() === 'calf' &&
    !a.weaning_date &&
    a.dam_id &&
    ids.has(a.dam_id)
  ).length
  return { units: animals.length - pairCalves, pairCalves, head: animals.length }
}

export interface BillableAnimal {
  id: string
  sex: string | null
  weaning_date: string | null
  dam_id: string | null
  /** For the invoice line, so a part charge names the animal it is for. */
  label?: string
  /**
   * The fraction of this animal the owner being billed holds, 0–1. Absent or 1
   * for an animal they own outright, which is nearly all of them. A show heifer
   * owned half costs half the per-head rate.
   */
  share?: number
  /**
   * The first day this animal was in this owner's herd, when it arrived after
   * the quarter began. A heifer bought on 28 December owes four days of that
   * quarter, not three months of it.
   */
  joinedOn?: string | null
}

/**
 * The grazing fee for one quarter, with a calf weaned part-way through charged
 * only from the day it was weaned.
 *
 * countBillableUnits answers "how many units are there today", which is the
 * right question on the day an invoice is raised and the wrong one for a
 * quarter a calf was weaned inside. Doug's Q4 2026 was billed six units on
 * 1 October; three of his calves came off their dams on the 19th and nothing
 * charged for the remaining ten weeks of the quarter, because a pair calf is
 * either free for the whole quarter or billed for the whole quarter and there
 * was nothing in between.
 *
 * A calf weaned mid-quarter is returned as its own part charge rather than
 * folded into the head count, because quantity × unit price has to equal the
 * amount on a line somebody is going to check. Months are the billing unit, so
 * the part is expressed in months of the quarter, rounded to the cent at the
 * end.
 */
export function grazingForQuarter(
  animals: BillableAnimal[],
  rate: number,
  quarterStart: string,
  quarterEnd: string,
  /**
   * `assumeOnDam` prices a list of calves on their own, without their dams in
   * it. Normally a calf only counts as a pair calf when its dam is in the same
   * list — that is how a calf whose dam belongs to somebody else avoids pairing
   * with her. The weaning catch-up passes just the calves it is settling, and
   * without this they would each read as a full head for the whole quarter.
   */
  opts?: { assumeOnDam?: boolean },
): {
  fullUnits: number
  pairCalves: number
  head: number
  /** The animals behind fullUnits, one each. */
  fullHead: Array<{ id: string; label: string }>
  partCharges: Array<{
    id: string
    share: number
    label: string
    /** The day it became billable. */
    from: string
    /** Why it started partway through: weaned off its dam, or arrived. */
    reason: 'weaned' | 'joined'
    months: number
    amount: number
  }>
  /** Animals billed at less than a whole head, because they are owned in part. */
  partShares: Array<{ id: string; label: string; share: number; amount: number }>
  total: number
} {
  const ids = new Set(animals.map(a => a.id))
  const dayMs = 86_400_000
  const qStart = new Date(`${quarterStart}T00:00:00Z`).getTime()
  const qEnd   = new Date(`${quarterEnd}T00:00:00Z`).getTime()
  // Inclusive of both ends, so a 92-day quarter reads as 92 days and three
  // months of fee spread across exactly those days.
  const quarterDays = Math.round((qEnd - qStart) / dayMs) + 1

  let fullUnits = 0
  let pairCalves = 0
  const fullHead: Array<{ id: string; label: string }> = []
  const partCharges: Array<{
    id: string; share: number; label: string; from: string; reason: 'weaned' | 'joined'; months: number; amount: number
  }> = []
  const partShares: Array<{ id: string; label: string; share: number; amount: number }> = []

  for (const a of animals) {
    const isCalf = a.sex?.toLowerCase() === 'calf'
    const onDam  = opts?.assumeOnDam ? true : Boolean(a.dam_id && ids.has(a.dam_id))
    const weaned = a.weaning_date
    const held   = a.share ?? 1

    // Not here yet at all during this quarter.
    if (a.joinedOn && a.joinedOn > quarterEnd) continue

    // Still on a dam this owner holds for the whole quarter: bills with her.
    if (isCalf && onDam && (!weaned || weaned > quarterEnd)) { pairCalves++; continue }

    // The day it STARTED being billable to this owner, whichever came later:
    // the day it came off its dam, or the day it arrived. Both are the same
    // fact — it was not chargeable at the start of the quarter and became so
    // partway through — so they are priced the same way and differ only in
    // what the invoice line says.
    const weanStart = isCalf && onDam && weaned && weaned > quarterStart && weaned <= quarterEnd
      ? weaned : null
    const joinStart = a.joinedOn && a.joinedOn > quarterStart && a.joinedOn <= quarterEnd
      ? a.joinedOn : null

    const startedOn = weanStart && joinStart
      ? (weanStart > joinStart ? weanStart : joinStart)
      : (weanStart ?? joinStart)

    if (startedOn) {
      const from   = new Date(`${startedOn}T00:00:00Z`).getTime()
      const days   = Math.round((qEnd - from) / dayMs) + 1
      const months = (days / quarterDays) * 3
      partCharges.push({
        id:     a.id,
        share:  held,
        label:  a.label ?? a.id,
        from:   startedOn,
        reason: startedOn === weanStart ? 'weaned' : 'joined',
        months: Math.round(months * 100) / 100,
        amount: Math.round(months * rate * held * 100) / 100,
      })
      continue
    }

    // Owned in part for the whole quarter: billed in part. A half-interest in
    // a heifer is half the per-head rate, and it gets its own line rather than
    // being rounded into the head count, where half a head reads as an error.
    if (held < 1) {
      partShares.push({
        id: a.id,
        label: a.label ?? a.id,
        share: held,
        amount: Math.round(held * rate * 3 * 100) / 100,
      })
      continue
    }

    fullUnits++
    fullHead.push({ id: a.id, label: a.label ?? a.id })
  }

  const total = Math.round((
    fullUnits * rate * 3
    + partCharges.reduce((s, p) => s + p.amount, 0)
    + partShares.reduce((s, p) => s + p.amount, 0)
  ) * 100) / 100

  return { fullUnits, fullHead, pairCalves, head: animals.length, partCharges, partShares, total }
}

export function getRateLabel(
  rateType: string | null,
  lease: {
    rate_per_head?: number | null
    rate_per_acre?: number | null
    rate_per_aum?: number | null
    flat_rate?: number | null
    acreage?: number | null
  },
): string {
  if (rateType === 'per_head_day')    return `$${Number(lease.rate_per_head || 0).toFixed(2)}/head/day`
  if (rateType === 'per_head' || rateType === 'per_head_month')
                                      return `$${Number(lease.rate_per_head || 0).toFixed(2)}/head/month`
  if (rateType === 'per_acre')        return `$${Number(lease.rate_per_acre || 0).toFixed(2)}/acre/year · ${lease.acreage ?? 0} acres`
  if (rateType === 'flat')            return `Flat rate: $${Number(lease.flat_rate || 0).toFixed(2)}/month`
  if (rateType === 'per_aum')         return `$${Number(lease.rate_per_aum || 0).toFixed(2)}/AUM/month`
  return 'No rate set'
}

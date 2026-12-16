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

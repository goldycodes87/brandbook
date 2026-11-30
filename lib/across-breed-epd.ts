/**
 * Across-breed EPD adjustment — USMARC factors, January 2026 table.
 *
 * EPDs are computed by each breed association against its own base population,
 * so a Hereford +50 weaning and an Angus +50 weaning are not the same pounds
 * and ranking them directly is meaningless. Since 1993 the U.S. Meat Animal
 * Research Center has published a table of factors that put every breed on one
 * scale, and that table is the only honest way to compare bulls across breeds.
 *
 * AB-EPD = the bull's EPD + his breed's factor for that trait. The factors
 * carry both the current breed difference and the difference in base point,
 * and they put everything on an ANGUS base — chosen arbitrarily by USMARC, not
 * because Angus is a reference breed in any deeper sense.
 *
 * WHAT THESE NUMBERS ARE FOR
 *
 * Comparing bulls of different breeds for a commercial crossbreeding decision.
 * The resulting figure predicts the difference between their calves when both
 * are mated to cows of a third, unrelated breed. It is not a breed ranking and
 * it is not a within-breed tool — inside one breed the published EPDs already
 * compare directly and these factors add nothing.
 *
 * UPDATING
 *
 * USMARC republishes every year, and the numbers move: Hereford carcass weight
 * was -66.4 lb in the 2024 table and is -68.2 lb here. Replace FACTORS and
 * TABLE_EDITION together, from the primary source below, and nothing else in
 * this file needs to change. Factors are data, deliberately — a yearly update
 * should be a transcription, not a code change.
 *
 * SOURCE
 *   "2026 Across-Breed EPD Table and Improvements", Larry Kuehn, Bailey Engle
 *   and Warren Snelling, U.S. Meat Animal Research Center, published through
 *   the Beef Improvement Federation, 18 March 2026. Table 1, current as of the
 *   January 2026 national cattle evaluations of the eighteen breeds listed.
 *   https://beefimprovement.org/2026-across-breed-epd-table-and-improvements/
 *
 * A NOTE ON THAT PAGE: its worked example uses -0.15 as Simmental's marbling
 * factor. Table 1 says -0.08 (-0.15 is Salers). The prose example was carried
 * over from an earlier edition and not updated. The table is authoritative and
 * is what is transcribed here.
 */

export const TABLE_EDITION = 'January 2026'
export const TABLE_SOURCE =
  'USMARC across-breed EPD adjustment factors, January 2026, published via the Beef Improvement Federation'
export const TABLE_URL =
  'https://beefimprovement.org/2026-across-breed-epd-table-and-improvements/'

/** The traits USMARC publishes factors for. Nothing else can be adjusted. */
export const AB_TRAITS = [
  'birth_weight', 'weaning_weight', 'yearling_weight', 'milk',
  'marbling', 'ribeye_area', 'fat', 'carcass_weight',
] as const
export type AbTrait = typeof AB_TRAITS[number]

export const TRAIT_LABEL: Record<AbTrait, string> = {
  birth_weight:   'Birth weight (lb)',
  weaning_weight: 'Weaning weight (lb)',
  yearling_weight:'Yearling weight (lb)',
  milk:           'Maternal milk (lb)',
  marbling:       'Marbling score',
  ribeye_area:    'Ribeye area (sq in)',
  fat:            'Fat thickness (in)',
  carcass_weight: 'Carcass weight (lb)',
}

/** Which EPD column on sire_library each trait comes from. */
export const TRAIT_COLUMN: Record<AbTrait, string> = {
  birth_weight:   'epd_bw',
  weaning_weight: 'epd_ww',
  yearling_weight:'epd_yw',
  milk:           'epd_milk',
  marbling:       'epd_marbling',
  ribeye_area:    'epd_rea',
  fat:            'epd_fat',
  carcass_weight: 'epd_cw',
}

type FactorRow = Partial<Record<AbTrait, number>>

/**
 * Table 1, transcribed. A trait missing from a row means USMARC publishes no
 * factor for that breed — Beefmaster, Brangus and Tarentaise report no carcass
 * data on the basis USMARC requires, so their carcass traits are absent rather
 * than zero. Zero would mean "same as Angus", which is a different claim.
 */
const FACTORS: Record<string, FactorRow> = {
  'Angus':           { birth_weight: 0.0, weaning_weight:   0.0, yearling_weight:   0.0, milk:   0.0, marbling:  0.00, ribeye_area: 0.00, fat:  0.000, carcass_weight:   0.0 },
  'Hereford':        { birth_weight: 0.8, weaning_weight: -14.3, yearling_weight: -24.0, milk: -12.8, marbling: -0.25, ribeye_area: 0.01, fat: -0.068, carcass_weight: -68.2 },
  'Red Angus':       { birth_weight: 2.3, weaning_weight: -19.4, yearling_weight: -21.2, milk:   0.8, marbling: -0.04, ribeye_area: 0.32, fat: -0.029, carcass_weight:  -3.8 },
  'Shorthorn':       { birth_weight: 4.0, weaning_weight: -21.9, yearling_weight: -20.1, milk:   0.2, marbling: -0.03, ribeye_area: 0.29, fat: -0.027, carcass_weight:  -7.3 },
  'South Devon':     { birth_weight: 2.9, weaning_weight: -27.9, yearling_weight: -44.2, milk:   4.5, marbling: -0.09, ribeye_area: 0.27, fat: -0.036, carcass_weight: -20.7 },
  'Beefmaster':      { birth_weight: 3.1, weaning_weight:  25.7, yearling_weight:  20.2, milk:   6.8 },
  'Brahman':         { birth_weight: 8.6, weaning_weight:  54.9, yearling_weight:  19.7, milk:  13.2, marbling: -0.67, ribeye_area: 0.08, fat: -0.141, carcass_weight: -37.4 },
  'Brangus':         { birth_weight: 3.1, weaning_weight:  28.9, yearling_weight:  24.3, milk:  12.6 },
  'Santa Gertrudis': { birth_weight: 4.5, weaning_weight:  39.8, yearling_weight:  45.2, milk:  20.8, marbling: -0.38, ribeye_area: 0.20, fat: -0.077, carcass_weight:   1.1 },
  'Braunvieh':       { birth_weight: 1.6, weaning_weight: -16.0, yearling_weight: -30.6, milk:  18.2, marbling: -0.03, ribeye_area: 0.49, fat: -0.041, carcass_weight: -16.9 },
  'Charolais':       { birth_weight: 7.3, weaning_weight:   6.0, yearling_weight: -13.0, milk:  -1.8, marbling: -0.27, ribeye_area: 0.76, fat: -0.179, carcass_weight:  10.2 },
  'Chiangus':        { birth_weight: 3.0, weaning_weight: -14.6, yearling_weight: -22.3, milk:  -1.8, marbling: -0.48, ribeye_area: 0.48, fat: -0.116, carcass_weight: -27.7 },
  'Gelbvieh':        { birth_weight: 2.9, weaning_weight:  -8.6, yearling_weight: -15.9, milk:   6.0, marbling: -0.44, ribeye_area: 0.62, fat: -0.088, carcass_weight: -17.5 },
  'Limousin':        { birth_weight: 1.7, weaning_weight:  -3.9, yearling_weight: -14.6, milk:  -8.9, marbling: -0.22, ribeye_area: 0.62, fat: -0.062, carcass_weight: -11.5 },
  'Maine-Anjou':     { birth_weight: 1.6, weaning_weight: -27.2, yearling_weight: -34.5, milk:  -6.4, marbling: -0.45, ribeye_area: 0.85, fat: -0.146, carcass_weight: -35.8 },
  'Salers':          { birth_weight: 2.3, weaning_weight:  -9.4, yearling_weight: -14.7, milk:   3.8, marbling: -0.15, ribeye_area: 0.45, fat: -0.064, carcass_weight: -21.2 },
  'Simmental':       { birth_weight: 2.2, weaning_weight: -10.9, yearling_weight: -16.8, milk:   0.0, marbling: -0.08, ribeye_area: 0.43, fat: -0.051, carcass_weight:  -4.0 },
  'Tarentaise':      { birth_weight: 1.9, weaning_weight:  26.6, yearling_weight:  13.8, milk:  15.1 },
}

export const AB_BREEDS = Object.keys(FACTORS)

/**
 * How a rancher writes a breed versus how the table spells it.
 *
 * "Black Angus" is Angus; "Maine Anjou" loses its hyphen as often as not. A
 * crossbred or composite is deliberately absent: USMARC publishes factors for
 * purebred evaluations, and there is no honest factor for "Crossbred" — the
 * ranch's own sire library has one such bull, and he has to be refused rather
 * than quietly treated as Angus.
 */
const ALIASES: Record<string, string> = {
  'angus': 'Angus', 'black angus': 'Angus', 'aberdeen angus': 'Angus',
  'red angus': 'Red Angus', 'redangus': 'Red Angus',
  'hereford': 'Hereford', 'polled hereford': 'Hereford', 'horned hereford': 'Hereford',
  'shorthorn': 'Shorthorn', 'beef shorthorn': 'Shorthorn',
  'south devon': 'South Devon',
  'beefmaster': 'Beefmaster',
  'brahman': 'Brahman', 'brahma': 'Brahman',
  'brangus': 'Brangus', 'red brangus': 'Brangus',
  'santa gertrudis': 'Santa Gertrudis', 'santa gertrudus': 'Santa Gertrudis',
  'braunvieh': 'Braunvieh',
  'charolais': 'Charolais', 'charolaise': 'Charolais',
  'chiangus': 'Chiangus', 'chi angus': 'Chiangus',
  'gelbvieh': 'Gelbvieh',
  'limousin': 'Limousin', 'limousine': 'Limousin', 'lim flex': 'Limousin', 'limflex': 'Limousin',
  'maine-anjou': 'Maine-Anjou', 'maine anjou': 'Maine-Anjou', 'maineanjou': 'Maine-Anjou',
  'salers': 'Salers',
  'simmental': 'Simmental', 'simangus': 'Simmental', 'sim angus': 'Simmental',
  'tarentaise': 'Tarentaise',
}

/** The table's name for a breed as somebody wrote it, or null. */
export function normaliseBreed(breed: string | null | undefined): string | null {
  const key = (breed ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
  if (!key) return null
  if (ALIASES[key]) return ALIASES[key]
  const direct = AB_BREEDS.find(b => b.toLowerCase() === key)
  return direct ?? null
}

export type AdjustResult =
  | { ok: true; breed: string; trait: AbTrait; epd: number; factor: number; ab_epd: number; note?: string }
  | { ok: false; reason: string }

/**
 * One EPD, put on the Angus base.
 *
 * Brahman marbling is the one special case in the whole table, and it is a
 * units problem rather than a genetics one: Brahman report marbling on a scale
 * a hundred times larger than everyone else (300 = Sl00 where others use 4.00),
 * so a Brahman marbling EPD is divided by 100 before the factor is added. Miss
 * that and a Brahman bull's marbling comes out roughly a hundredfold wrong,
 * which would look like the best marbling bull anybody ever saw.
 */
export function adjustEpd(breedRaw: string | null | undefined, trait: AbTrait, epd: number): AdjustResult {
  const breed = normaliseBreed(breedRaw)
  if (!breed) {
    return {
      ok: false,
      reason: `"${breedRaw ?? ''}" is not one of the eighteen breeds USMARC publishes factors for, so there is no honest way to put it on a common scale. Breeds covered: ${AB_BREEDS.join(', ')}.`,
    }
  }

  const factor = FACTORS[breed][trait]
  if (factor === undefined) {
    return {
      ok: false,
      reason: `USMARC publishes no ${TRAIT_LABEL[trait].toLowerCase()} factor for ${breed} — the breed does not report carcass data on the basis the table requires. Growth and milk can still be compared.`,
    }
  }

  if (!Number.isFinite(epd)) return { ok: false, reason: 'That EPD is not a number.' }

  const scaled = breed === 'Brahman' && trait === 'marbling' ? epd / 100 : epd
  const ab = scaled + factor

  return {
    ok: true,
    breed,
    trait,
    epd,
    factor,
    // Carried at the table's own precision rather than float noise.
    ab_epd: Math.round(ab * 1000) / 1000,
    note: breed === 'Brahman' && trait === 'marbling'
      ? 'Brahman marbling is reported on a scale 100x the others, so the EPD was divided by 100 before the factor was added.'
      : undefined,
  }
}

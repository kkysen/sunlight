/**
 * How much direct sun a tree's crown blocks on a given date in NYC.
 *
 * In full leaf a crown blocks about 95% of direct sun, and a bare deciduous crown about half:
 * Konarska et al. 2014 ("Transmissivity of solar radiation through crowns of single urban trees",
 * International Journal of Biometeorology 58, 783-794) measured direct-beam transmissivity
 * of 1.3% to 5.3% through foliated crowns and 40.2% to 51.9% through leafless ones.
 * Both are rounded toward less shade, since the modeled crown is a solid ellipse
 * that also covers its thinner edge.
 * Heisler 1986 ("Effects of individual trees on the solar radiation climate of small buildings",
 * Urban Ecology 9, 337-359) found a sugar maple cut sunlight by about 80% in leaf and 40% bare,
 * counting diffuse light too, which the app doesn't model.
 * Evergreens keep their full shade all year.
 *
 * Deciduous trees leaf out and drop their leaves along straight ramps,
 * from two independent records for NYC:
 * - MODIS land-surface phenology (MCD12Q2, 500 m pixels, from ORNL DAAC's web service),
 *   medians over 2014 to 2023 at five tree-lined neighborhoods
 *   (Park Slope, Flushing, Bay Ridge, Riverdale, and Staten Island, 36 valid years in all):
 *   green-up (15% of the seasonal rise in greenness) April 15, mid-green-up May 7,
 *   maturity (90%) June 4, mid-green-down October 11, and dormancy (15% left) November 20.
 * - USA National Phenology Network observations of NYC's common street-tree genera, 2012 to 2025,
 *   in a box around the city reaching into Westchester and New Jersey:
 *   first leaves by April 13 for the earliest tenth and by May 3 for half,
 *   leaves done growing by June 4 for half, first falling leaves by October 10 for half,
 *   and the last leaves gone by November 24 for nine in ten.
 * So the leaf cover rises from none on April 15 to full on June 4 (MODIS green-up to maturity),
 * and falls from full on October 15 to none on November 25 (half by November 4):
 * leaves start falling after mid-October and are gone by late November,
 * and colored leaves still block the sun after they stop looking green, so this lags MODIS's green-down.
 */

/** Share of direct sun a crown in full leaf blocks. */
export const LEAF_ON_OPACITY = 0.95;
/** Share of direct sun a bare deciduous crown (branches and twigs) blocks. */
export const BARE_OPACITY = 0.5;

/** Day-of-year (January 1 is 0) breakpoints of the leaf cover. */
const LEAF_OUT_START = 104; // April 15
const LEAF_OUT_END = 154; // June 4
const LEAF_FALL_START = 287; // October 15
const LEAF_FALL_END = 328; // November 25

const DAY_MS = 86_400_000;
/** NYC is 4 or 5 hours behind UTC; a day of error doesn't matter on these ramps, an hour less so. */
const NYC_OFFSET_MS = -5 * 60 * 60 * 1000;

/** Days since January 1 of the date's year in NYC, with the fraction of the day. */
function dayOfYear(date: Date): number {
  const local = new Date(date.getTime() + NYC_OFFSET_MS);
  return (local.getTime() - Date.UTC(local.getUTCFullYear(), 0, 1)) / DAY_MS;
}

/** A deciduous tree's leaf cover on a date, from 0 (bare) to 1 (full leaf). */
export function leafCover(date: Date): number {
  const day = dayOfYear(date);
  if (day <= LEAF_OUT_START || day >= LEAF_FALL_END) {
    return 0;
  }
  if (day < LEAF_OUT_END) {
    return (day - LEAF_OUT_START) / (LEAF_OUT_END - LEAF_OUT_START);
  }
  if (day > LEAF_FALL_START) {
    return (LEAF_FALL_END - day) / (LEAF_FALL_END - LEAF_FALL_START);
  }
  return 1;
}

/** Share of direct sun a crown blocks on a date, from {@link BARE_OPACITY} to {@link LEAF_ON_OPACITY}. */
export function crownOpacity(evergreen: boolean, date: Date): number {
  if (evergreen) {
    return LEAF_ON_OPACITY;
  }
  return BARE_OPACITY + (LEAF_ON_OPACITY - BARE_OPACITY) * leafCover(date);
}

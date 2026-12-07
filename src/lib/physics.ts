/**
 * Precipitation-phase, snow-ratio and freezing-level physics.
 *
 * Every model is run through the same functions, so differences between
 * models come from their forcing (precipitation, temperature, humidity),
 * not from each provider's own snowfall post-processing.
 */

/** Wet-bulb temperature (°C) from air temperature (°C) and RH (%) — Stull (2011). */
export function wetBulb(tC: number, rhPct: number): number {
  const rh = Math.min(99, Math.max(5, rhPct));
  return (
    tC * Math.atan(0.151977 * Math.sqrt(rh + 8.313659)) +
    Math.atan(tC + rh) -
    Math.atan(rh - 1.676331) +
    0.00391838 * Math.pow(rh, 1.5) * Math.atan(0.023101 * rh) -
    4.686035
  );
}

/** Wet-bulb temperature at which precipitation is 50 % snow / 50 % rain. */
export const PHASE_TW_MID = 1.0;
/** Half-width of the linear rain/snow transition, in °C of wet-bulb. */
export const PHASE_TW_HALF_WIDTH = 1.0;

/** Fraction of precipitation falling as snow (0..1) for a given wet-bulb temperature. */
export function snowFraction(twC: number): number {
  const lo = PHASE_TW_MID - PHASE_TW_HALF_WIDTH; // all snow at or below
  const hi = PHASE_TW_MID + PHASE_TW_HALF_WIDTH; // all rain at or above
  if (twC <= lo) return 1;
  if (twC >= hi) return 0;
  return (hi - twC) / (hi - lo);
}

/**
 * Fresh-snow density (kg/m³) from air temperature — Hedstrom & Pomeroy (1998)
 * for T ≤ 0 °C, linearly extended to wetter snow above freezing (capped).
 */
export function freshSnowDensity(tC: number): number {
  if (tC <= 0) return 67.92 + 51.25 * Math.exp(tC / 2.59);
  return Math.min(200, 119.17 + 30 * tC);
}

/**
 * Snow-to-liquid ratio implied by the fresh-snow density (≈8 at 0 °C, ≈14 at −10 °C), no higher than `cap`
 * where a region sets one (a floor on fresh-snow density).
 */
export function snowToLiquidRatio(tC: number, cap: number | null = null): number {
  const r = 1000 / freshSnowDensity(tC);
  return cap == null ? r : Math.min(r, cap);
}

/**
 * A region where the physics is corrected against measurements (docs/proposal.md, Phase 4). Forecast
 * temperatures are warmed by `warmPerKm` °C per km above `warmFromM`, up to `warmToM` (the highest station
 * the correction was checked at), and the snow-to-liquid ratio is capped at `slrCap`.
 */
export interface PhysicsRegion {
  id: string;
  name: string;
  /** Bounding box, degrees: [south, north] and [west, east]. */
  lat: [number, number];
  lon: [number, number];
  warmPerKm: number;
  warmFromM: number;
  warmToM: number;
  slrCap: number;
}

/**
 * Washington Cascades. On wet days the forecasts' daily mean ran 0.8–1.7 °C colder than SNOTEL's at 1,600–1,800 m,
 * where NOAA NBM, which is calibrated, matched SNOTEL; and the Paradise co-op board measured 9.1 cm of snow per
 * 10 mm of water against the physics' 11.2. Fitted on the 2024–25 and 2025–26 seasons.
 */
export const CASCADES: PhysicsRegion = {
  id: 'cascades', name: 'Washington Cascades', lat: [45.5, 49], lon: [-122.5, -120],
  warmPerKm: 2.5, warmFromM: 1200, warmToM: 1800, slrCap: 10,
};
export const PHYSICS_REGIONS: PhysicsRegion[] = [CASCADES];

/** How the physics applies at one point: the temperature added and the ratio cap. */
export interface PointPhysics {
  region: PhysicsRegion | null;
  /** °C added to every forecast temperature at the point, before anything else uses it. */
  tOffsetC: number;
  slrCap: number | null;
}

export const UNCORRECTED: PointPhysics = { region: null, tOffsetC: 0, slrCap: null };

export function regionAt(lat: number, lon: number): PhysicsRegion | null {
  return PHYSICS_REGIONS.find((r) => lat >= r.lat[0] && lat <= r.lat[1] && lon >= r.lon[0] && lon <= r.lon[1]) ?? null;
}

/** The temperature correction a region gives at `elevationM`, °C. */
export const regionWarming = (r: PhysicsRegion, elevationM: number) =>
  (r.warmPerKm * Math.max(0, Math.min(elevationM, r.warmToM) - r.warmFromM)) / 1000;

export function physicsAt(lat: number | undefined, lon: number | undefined, elevationM: number | undefined): PointPhysics {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || !Number.isFinite(elevationM)) return UNCORRECTED;
  const region = regionAt(lat!, lon!);
  return region ? { region, tOffsetC: regionWarming(region, elevationM!), slrCap: region.slrCap } : UNCORRECTED;
}

/** A temperature series with a point's correction added. */
export const correctTemps = (s: readonly (number | null)[], p: PointPhysics): (number | null)[] =>
  p.tOffsetC === 0 ? s.slice() : s.map((t) => (t == null ? null : t + p.tOffsetC));

export interface PhaseSplit {
  /** Snow water equivalent, mm. */
  snowWaterMm: number;
  /** Rain, mm. */
  rainMm: number;
  /** New snow depth, cm. */
  snowCm: number;
}

/**
 * Hourly precipitation as the physics counts it: below zero (an artefact of some models'
 * de-accumulated output) is none, as in splitPrecip, so no total, blend or day is ever lowered by it.
 */
export const nonNegativePrecip = (s: readonly (number | null)[]): (number | null)[] => s.map((v) => (v == null ? null : Math.max(0, v)));

/**
 * Split one hour of liquid-equivalent precipitation into snow and rain. `tC` already carries the point's
 * temperature correction; `slrCap` is its ratio cap (PointPhysics).
 */
export function splitPrecip(precipMm: number, tC: number, rhPct: number, slrCap: number | null = null): PhaseSplit {
  if (!(precipMm > 0)) return { snowWaterMm: 0, rainMm: 0, snowCm: 0 };
  const frac = snowFraction(wetBulb(tC, rhPct));
  const snowWaterMm = precipMm * frac;
  return {
    snowWaterMm,
    rainMm: precipMm - snowWaterMm,
    snowCm: (snowWaterMm * snowToLiquidRatio(tC, slrCap)) / 10,
  };
}

export interface ProfileLevel {
  /** Geopotential height, m. */
  z: number;
  /** Temperature, °C. */
  t: number;
  /** Relative humidity, % (optional). */
  rh?: number | null;
}

/**
 * Height (m) where `value(level)` crosses `threshold`, scanning from the top
 * of the profile downward — i.e. the top of any warm layer. Returns the lowest
 * level height when the whole profile is colder than the threshold, and null
 * when the profile is empty or entirely warmer.
 */
function crossingHeight(levels: ProfileLevel[], value: (l: ProfileLevel) => number | null, threshold: number): number | null {
  const pts = levels
    .map((l) => ({ z: l.z, v: value(l) }))
    .filter((p): p is { z: number; v: number } => Number.isFinite(p.z) && p.v != null && Number.isFinite(p.v))
    .sort((a, b) => b.z - a.z); // top → bottom
  if (pts.length === 0) return null;
  for (let i = 0; i + 1 < pts.length; i++) {
    const upper = pts[i];
    const lower = pts[i + 1];
    if (upper.v <= threshold && lower.v > threshold) {
      const f = (threshold - lower.v) / (upper.v - lower.v);
      return lower.z + f * (upper.z - lower.z);
    }
  }
  if (pts[pts.length - 1].v <= threshold) return pts[pts.length - 1].z; // frozen to the lowest level
  return null; // warmer than threshold everywhere (above the profile top)
}

/** Freezing level (0 °C height), m. */
export function freezingLevel(levels: ProfileLevel[]): number | null {
  return crossingHeight(levels, (l) => l.t, 0);
}

/** Typical depth of the melting layer when only a freezing level is known, m. */
export const SNOW_LEVEL_OFFSET_M = 300;

/**
 * Snow level (m): the height where precipitation becomes mostly snow, taken
 * as the wet-bulb = PHASE_TW_MID crossing so it agrees with `snowFraction`.
 * Falls back to freezing level − SNOW_LEVEL_OFFSET_M when humidity is missing.
 */
export function snowLevel(levels: ProfileLevel[]): number | null {
  const haveRh = levels.some((l) => l.rh != null);
  if (haveRh) {
    return crossingHeight(levels, (l) => (l.rh == null ? null : wetBulb(l.t, l.rh)), PHASE_TW_MID);
  }
  const fzl = freezingLevel(levels);
  return fzl == null ? null : fzl - SNOW_LEVEL_OFFSET_M;
}

/** Snow level from a freezing level alone (ensembles, models without RH aloft). */
export function snowLevelFromFreezingLevel(fzl: number | null | undefined): number | null {
  return fzl == null ? null : fzl - SNOW_LEVEL_OFFSET_M;
}

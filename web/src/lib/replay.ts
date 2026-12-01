/**
 * Replay model for Fire Sentinel Lite. Pure functions, no network, no libraries.
 *
 * WHAT IT DOES
 *  1. Picks the "ignition pass": the satellite pass that starts the replay (one or more fires).
 *  2. Grows a spread ellipse around each ignition, hour by hour, using the REAL hourly wind
 *     record (wind chosen by timestamp, not by row number).
 *  3. Works out an arrival window for each village (fast case first, slow case last).
 *  4. Reality check: compares the forecast with LATER satellite passes.
 *
 * WIND CONVENTION: direction_deg is where the wind blows FROM (weather convention).
 * Fire is pushed the opposite way (downwind), so spread bearing = direction + 180.
 *
 * MODEL ASSUMPTIONS (illustrative and NOT calibrated, say so in the video):
 *  - A fire keeps spreading even in calm air: a base rate of 100 m/h (slow) or 300 m/h (fast)
 *    in every direction. On top of that the wind pushes the head downwind by 1.4% (slow) or
 *    3.3% (fast) of the wind speed, added up hour by hour. These are the team's original
 *    numbers from spread.ts (0.1 / 0.3 km/h base, 0.05 / 0.12 km/h per m/s of wind).
 *  - Spread against the wind is the base rate plus 25% of the wind push.
 *  - With no wind the ellipse becomes a circle. The ignition is the ellipse focus.
 *  - Terrain, fuel, moisture, spotting and firefighting are ignored.
 *  - If the wind changes direction, the head distance is the larger of the net displacement and
 *    half of the total path length, so a back-and-forth wind does not shrink the fire to nothing.
 *  - A detection within one satellite pixel (about 375 m) of the ellipse edge counts as a hit.
 *
 * The slow/fast constants repeat the ones in spread.ts (buildSpreadEllipse). Keep them in sync.
 */
import type { FireDetection, HourlyWind, Village } from "../types";

export type LngLat = [longitude: number, latitude: number];
export type Ring = LngLat[];
export type Scenario = "slow" | "fast";

export const REPLAY_CONFIG = {
  /** The replay starts at the first detection at or after this moment (UTC). */
  preferredStartIso: "2025-09-11T11:00:00Z",
  /** Detections closer together in time than this belong to the same satellite pass. */
  passWindowMinutes: 90,
  /** Length of the replay slider, in hours after the first detection. */
  horizonHours: 36,
  /** Later passes are only used for the reality check if they are at least this many hours later. */
  validationMinHours: 6,
  /** One satellite pixel is about 375 m, so allow roughly that much slack when checking hits. */
  pixelToleranceM: 400,
  /** Only villages this close to an ignition are shown and scored. */
  villageRadiusKm: 15,
  /** Time step for arrival windows, in hours. */
  stepHours: 0.5,
  /** The box we downloaded satellite data for: west, south, east, north. Used as the yardstick for chance. */
  studyBox: [35.15, -15.55, 35.55, -15.15],
  /**
   * true  = every later satellite pass restarts the forecast from the fires it actually saw
   *         (a rolling forecast: each pass is also the test of the one before it).
   * false = one forecast from the first pass only, as in the first version.
   */
  reseedAtEachPass: true as boolean,
} as const;

export const SPREAD = {
  /** Wind push as a fraction of wind speed (0.05 / 3.6 = 0.05 km/h per m/s). */
  headFraction: { slow: 0.05 / 3.6, fast: 0.12 / 3.6 } as Record<Scenario, number>,
  /** Spread in every direction even without wind, in metres per hour. */
  baseRateMPerH: { slow: 100, fast: 300 } as Record<Scenario, number>,
  backingFraction: 0.25,
  integrationStepHours: 0.25,
  minPathFraction: 0.5,
  vertices: 64,
} as const;

/* ---------------------------------------------------------------- geometry helpers */

const EARTH_RADIUS_M = 6_371_008.8;
const toRad = (degrees: number) => (degrees * Math.PI) / 180;
const toDeg = (radians: number) => (radians * 180) / Math.PI;

/** Point reached from `origin` after `distanceM` metres on a compass `bearing` (0 = north, clockwise). */
export function destinationPoint(origin: LngLat, distanceM: number, bearing: number): LngLat {
  const lat1 = toRad(origin[1]);
  const lng1 = toRad(origin[0]);
  const theta = toRad(bearing);
  const delta = distanceM / EARTH_RADIUS_M;
  const lat2 = Math.asin(
    Math.sin(lat1) * Math.cos(delta) + Math.cos(lat1) * Math.sin(delta) * Math.cos(theta),
  );
  const lng2 =
    lng1 +
    Math.atan2(
      Math.sin(theta) * Math.sin(delta) * Math.cos(lat1),
      Math.cos(delta) - Math.sin(lat1) * Math.sin(lat2),
    );
  return [toDeg(lng2), toDeg(lat2)];
}

export function distanceKm(a: LngLat, b: LngLat): number {
  const dLat = toRad(b[1] - a[1]);
  const dLng = toRad(b[0] - a[0]);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a[1])) * Math.cos(toRad(b[1])) * Math.sin(dLng / 2) ** 2;
  return (2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)))) / 1000;
}

/** Compass bearing from `from` to `to`, 0 to 360, clockwise from north. */
export function bearingDeg(from: LngLat, to: LngLat): number {
  const lat1 = toRad(from[1]);
  const lat2 = toRad(to[1]);
  const dLng = toRad(to[0] - from[0]);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (toDeg(Math.atan2(y, x)) + 360) % 360;
}

const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
export function toCompass(degrees: number): string {
  return COMPASS[Math.round((((degrees % 360) + 360) % 360) / 45) % 8];
}

/** Area of a small polygon in km², flat-earth approximation (fine for a few tens of km). */
export function ringAreaKm2(ring: Ring): number {
  if (ring.length < 4) return 0;
  const lat0 = ring.reduce((sum, point) => sum + point[1], 0) / ring.length;
  const kmPerDegree = (Math.PI / 180) * (EARTH_RADIUS_M / 1000);
  const xs = ring.map((point) => point[0] * kmPerDegree * Math.cos(toRad(lat0)));
  const ys = ring.map((point) => point[1] * kmPerDegree);
  let twice = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    twice += xs[i] * ys[i + 1] - xs[i + 1] * ys[i];
  }
  return Math.abs(twice) / 2;
}

/** Area of the box we searched for fires, in km². A forecast is judged against how much of this it covers. */
export function studyAreaKm2(): number {
  const [west, south, east, north] = REPLAY_CONFIG.studyBox;
  return ringAreaKm2([
    [west, south],
    [east, south],
    [east, north],
    [west, north],
    [west, south],
  ]);
}

/** Ray casting point-in-polygon test for one ring. */
export function pointInRing(point: LngLat, ring: Ring): boolean {
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function insideAny(point: LngLat, rings: Ring[]): boolean {
  return rings.some((ring) => pointInRing(point, ring));
}

/* ---------------------------------------------------------------- wind */

const windTimeCache = new WeakMap<HourlyWind[], number[]>();

function windTimes(winds: HourlyWind[]): number[] {
  let times = windTimeCache.get(winds);
  if (!times) {
    times = winds.map((row) => new Date(row.ts).getTime());
    windTimeCache.set(winds, times);
  }
  return times;
}

/** The wind row in force at `timeMs`: the latest row at or before that moment (rows must be sorted). */
export function windAt(winds: HourlyWind[], timeMs: number): HourlyWind | undefined {
  if (winds.length === 0) return undefined;
  const times = windTimes(winds);
  let low = 0;
  let high = times.length - 1;
  let found = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (times[mid] <= timeMs) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return winds[found];
}

/* ---------------------------------------------------------------- spread ellipse */

export interface SpreadEllipse {
  ring: Ring;
  headM: number;
  /** Direction the fire is pushed toward (downwind), compass degrees. */
  bearingDeg: number;
  hours: number;
  scenario: Scenario;
}

/** Add up the downwind push of the real hourly wind between the start and `hours` later. */
export function headDisplacement(
  winds: HourlyWind[],
  startMs: number,
  hours: number,
  scenario: Scenario,
): { netM: number; pathM: number; bearingDeg: number | null } {
  const fraction = SPREAD.headFraction[scenario];
  let east = 0;
  let north = 0;
  let path = 0;
  let elapsed = 0;
  while (elapsed < hours - 1e-9) {
    const step = Math.min(SPREAD.integrationStepHours, hours - elapsed);
    const wind = windAt(winds, startMs + (elapsed + step / 2) * 3_600_000);
    if (!wind) break;
    const distance = wind.speed_ms * fraction * step * 3600;
    const heading = toRad((wind.direction_deg + 180) % 360);
    east += distance * Math.sin(heading);
    north += distance * Math.cos(heading);
    path += distance;
    elapsed += step;
  }
  const net = Math.hypot(east, north);
  return {
    netM: net,
    pathM: path,
    bearingDeg: net > 1 ? (toDeg(Math.atan2(east, north)) + 360) % 360 : null,
  };
}

/**
 * Spread ellipse for one ignition `hours` after the start. `padM` widens it, used for the
 * one-pixel tolerance in the reality check. Returns null when there is no wind or no time yet.
 */
export function spreadEllipse(
  start: LngLat,
  winds: HourlyWind[],
  startMs: number,
  hours: number,
  scenario: Scenario,
  padM = 0,
): SpreadEllipse | null {
  if (hours <= 0) return null;
  const move = headDisplacement(winds, startMs, hours, scenario);
  const baseM = SPREAD.baseRateMPerH[scenario] * hours;
  const windPushM = Math.max(move.netM, SPREAD.minPathFraction * move.pathM);
  const headM = baseM + windPushM;
  if (!(headM > 0)) return null;
  const fallbackWind = windAt(winds, startMs);
  const bearing = move.bearingDeg ?? ((fallbackWind?.direction_deg ?? 0) + 180) % 360;

  const backingM = baseM + SPREAD.backingFraction * windPushM;
  const semiMajor = (headM + backingM) / 2;
  const semiMinor = Math.sqrt(headM * backingM);
  const centerOffset = (headM - backingM) / 2; // ignition sits at the focus, not the center

  const ring: Ring = [];
  for (let k = 0; k <= SPREAD.vertices; k += 1) {
    const angle = (k / SPREAD.vertices) * 2 * Math.PI;
    const along = centerOffset + (semiMajor + padM) * Math.cos(angle);
    const across = (semiMinor + padM) * Math.sin(angle);
    ring.push(
      destinationPoint(start, Math.hypot(along, across), bearing + toDeg(Math.atan2(across, along))),
    );
  }
  ring[ring.length - 1] = ring[0]; // close exactly
  return { ring, headM, bearingDeg: bearing, hours, scenario };
}

export function ellipsesAt(
  ignitions: FireDetection[],
  winds: HourlyWind[],
  startMs: number,
  hours: number,
  scenario: Scenario,
  padM = 0,
): SpreadEllipse[] {
  const result: SpreadEllipse[] = [];
  for (const ignition of ignitions) {
    const shape = spreadEllipse([ignition.lng, ignition.lat], winds, startMs, hours, scenario, padM);
    if (shape) result.push(shape);
  }
  return result;
}

/* ---------------------------------------------------------------- rolling forecast */

/** One forecast run: these fires, starting at this moment. A later satellite pass starts a new one. */
export interface Segment {
  startMs: number;
  /** Hours after the replay start. Rounded to 0.01 h so it matches the hour stored for the pass. */
  startHours: number;
  seeds: FireDetection[];
}

const roundHours = (value: number) => Math.round(value * 100) / 100;
const detectionTime = (detection: FireDetection) => new Date(detection.detected_at).getTime();

/** Later satellite passes inside the replay window, each with its detections. */
function laterPasses(detections: FireDetection[], startMs: number) {
  const later = detections
    .map((detection) => ({ detection, hours: (detectionTime(detection) - startMs) / 3_600_000 }))
    .filter((item) => item.hours >= REPLAY_CONFIG.validationMinHours && item.hours <= REPLAY_CONFIG.horizonHours)
    .sort((a, b) => a.hours - b.hours);
  const groups: (typeof later)[] = [];
  for (const item of later) {
    const current = groups.at(-1);
    if (current && item.hours - current[0].hours <= REPLAY_CONFIG.passWindowMinutes / 60) {
      current.push(item);
    } else {
      groups.push([item]);
    }
  }
  return groups.map((items) => ({
    hours: roundHours(items.reduce((sum, item) => sum + item.hours, 0) / items.length),
    items,
  }));
}

/** The forecast runs: the first pass, then (if reseeding is on) one new run per later satellite pass. */
export function buildSegments(detections: FireDetection[], ignitions: FireDetection[], startMs: number): Segment[] {
  const segments: Segment[] = [{ startMs, startHours: 0, seeds: ignitions }];
  if (!REPLAY_CONFIG.reseedAtEachPass) return segments;
  for (const pass of laterPasses(detections, startMs)) {
    segments.push({
      startMs: startMs + pass.hours * 3_600_000,
      startHours: pass.hours,
      seeds: pass.items.map((item) => item.detection),
    });
  }
  return segments;
}

/**
 * The run in force at `hours`. At the exact hour of a pass the run BEFORE it is still in force,
 * so a pass is always checked against a forecast made without seeing it.
 */
export function activeSegment(segments: Segment[], hours: number): Segment {
  let active = segments[0];
  for (const segment of segments) {
    if (segment.startHours < hours - 1e-9) active = segment;
  }
  return active;
}

/** Forecast shapes at `hours` after the replay start, using the rolling runs. */
export function ellipsesRolling(
  segments: Segment[],
  winds: HourlyWind[],
  hours: number,
  scenario: Scenario,
  padM = 0,
): SpreadEllipse[] {
  const segment = activeSegment(segments, hours);
  return ellipsesAt(segment.seeds, winds, segment.startMs, hours - segment.startHours, scenario, padM);
}

/* ---------------------------------------------------------------- picking the replay window */

const timeOf = (detection: FireDetection) => new Date(detection.detected_at).getTime();

/** The satellite pass that starts the replay: all detections within 90 minutes of the first one. */
export function pickIgnitionPass(detections: FireDetection[]): FireDetection[] {
  if (detections.length === 0) return [];
  const sorted = [...detections].sort((a, b) => timeOf(a) - timeOf(b));
  const preferred = new Date(REPLAY_CONFIG.preferredStartIso).getTime();
  const first = sorted.find((detection) => timeOf(detection) >= preferred) ?? sorted[0];
  const limit = timeOf(first) + REPLAY_CONFIG.passWindowMinutes * 60_000;
  return sorted.filter((detection) => timeOf(detection) >= timeOf(first) && timeOf(detection) <= limit);
}

export function replayStartMs(ignitions: FireDetection[]): number {
  return ignitions.length ? Math.min(...ignitions.map(timeOf)) : 0;
}

export function villagesNear(
  villages: Village[],
  ignitions: FireDetection[],
  radiusKm: number = REPLAY_CONFIG.villageRadiusKm,
): Village[] {
  if (ignitions.length === 0) return [];
  return villages.filter((village) =>
    ignitions.some((ignition) => distanceKm([village.lng, village.lat], [ignition.lng, ignition.lat]) <= radiusKm),
  );
}

/* ---------------------------------------------------------------- arrival windows */

export interface ArrivalInfo {
  /** First hour the FAST case covers the village. */
  minH: number;
  /** First hour the SLOW case covers it, or null if the slow case never gets there in time. */
  maxH: number | null;
  distanceKm: number;
  /** Where the nearest fire is, seen from the village, e.g. "SE". */
  fireDirection: string;
}

export function computeArrivals(
  villages: Village[],
  ignitions: FireDetection[],
  winds: HourlyWind[],
  startMs: number,
  segments: Segment[] = [{ startMs, startHours: 0, seeds: ignitions }],
): Map<number, ArrivalInfo> {
  const arrivals = new Map<number, ArrivalInfo>();
  if (ignitions.length === 0 || winds.length === 0) return arrivals;

  const hoursList: number[] = [];
  for (let h = REPLAY_CONFIG.stepHours; h <= REPLAY_CONFIG.horizonHours + 1e-9; h += REPLAY_CONFIG.stepHours) {
    hoursList.push(h);
  }
  const ringsFor = (scenario: Scenario) =>
    hoursList.map((h) => ellipsesRolling(segments, winds, h, scenario).map((shape) => shape.ring));
  const fastRings = ringsFor("fast");
  const slowRings = ringsFor("slow");

  for (const village of villages) {
    const here: LngLat = [village.lng, village.lat];
    const fastIndex = fastRings.findIndex((rings) => insideAny(here, rings));
    if (fastIndex < 0) continue;
    const slowIndex = slowRings.findIndex((rings) => insideAny(here, rings));
    let nearest = ignitions[0];
    let nearestKm = Infinity;
    for (const ignition of ignitions) {
      const km = distanceKm(here, [ignition.lng, ignition.lat]);
      if (km < nearestKm) {
        nearestKm = km;
        nearest = ignition;
      }
    }
    arrivals.set(village.id, {
      minH: hoursList[fastIndex],
      maxH: slowIndex < 0 ? null : Math.max(hoursList[slowIndex], hoursList[fastIndex]),
      distanceKm: nearestKm,
      fireDirection: toCompass(bearingDeg(here, [nearest.lng, nearest.lat])),
    });
  }
  return arrivals;
}

/* ---------------------------------------------------------------- reality check */

export interface DetectionCheck {
  id: number;
  lat: number;
  lng: number;
  detectedAt: string;
  hours: number;
  hitFast: boolean;
  hitSlow: boolean;
  nearestIgnitionKm: number;
}

export interface PassResult {
  hours: number;
  detectedAt: string;
  total: number;
  hitsFast: number;
  hitsSlow: number;
  /** Total area of the fast / slow forecast at the time of the pass (all fires added up). */
  fastAreaKm2: number;
  slowAreaKm2: number;
  detections: DetectionCheck[];
}

/**
 * Control experiment: "does the wind shape help?"
 * Each forecast ellipse is swapped for a plain circle of exactly the same area around the same fire,
 * with no direction at all. If the wind-shaped forecast catches more later detections than its
 * equal-area circle, the wind is adding something. If not, the wind made no difference.
 * Runs in the browser, with the same one-pixel tolerance as the real check.
 */
export interface WindControl {
  hitsFast: number;
  hitsSlow: number;
}

export function evaluateWindControl(
  passes: PassResult[],
  ignitions: FireDetection[],
  winds: HourlyWind[],
  startMs: number,
  segments: Segment[] = [{ startMs, startHours: 0, seeds: ignitions }],
): WindControl[] {
  return passes.map((pass) => {
    const segment = activeSegment(segments, pass.hours);
    const seeds = segment.seeds;
    const count = (scenario: Scenario) => {
      const radiiKm = seeds.map((ignition) => {
        const shape = spreadEllipse([ignition.lng, ignition.lat], winds, segment.startMs, pass.hours - segment.startHours, scenario);
        return shape ? Math.sqrt(ringAreaKm2(shape.ring) / Math.PI) : 0;
      });
      return pass.detections.filter((detection) =>
        seeds.some(
          (ignition, index) =>
            distanceKm([detection.lng, detection.lat], [ignition.lng, ignition.lat]) <=
            radiiKm[index] + REPLAY_CONFIG.pixelToleranceM / 1000,
        ),
      ).length;
    };
    return { hitsFast: count("fast"), hitsSlow: count("slow") };
  });
}

export function evaluatePasses(
  detections: FireDetection[],
  ignitions: FireDetection[],
  winds: HourlyWind[],
  startMs: number,
): PassResult[] {
  if (ignitions.length === 0 || winds.length === 0) return [];
  const segments = buildSegments(detections, ignitions, startMs);

  return laterPasses(detections, startMs).map((pass) => {
    const hours = pass.hours;
    const group = pass.items;
    const seeds = activeSegment(segments, hours).seeds;
    const paddedFast = ellipsesRolling(segments, winds, hours, "fast", REPLAY_CONFIG.pixelToleranceM).map((s) => s.ring);
    const paddedSlow = ellipsesRolling(segments, winds, hours, "slow", REPLAY_CONFIG.pixelToleranceM).map((s) => s.ring);
    const area = (scenario: Scenario) =>
      ellipsesRolling(segments, winds, hours, scenario).reduce((sum, shape) => sum + ringAreaKm2(shape.ring), 0);

    const checks: DetectionCheck[] = group.map(({ detection, hours: h }) => {
      const here: LngLat = [detection.lng, detection.lat];
      return {
        id: detection.id,
        lat: detection.lat,
        lng: detection.lng,
        detectedAt: detection.detected_at,
        hours: h,
        hitFast: insideAny(here, paddedFast),
        hitSlow: insideAny(here, paddedSlow),
        nearestIgnitionKm: Math.min(...seeds.map((seed) => distanceKm(here, [seed.lng, seed.lat]))),
      };
    });
    return {
      hours,
      detectedAt: group[0].detection.detected_at,
      total: checks.length,
      hitsFast: checks.filter((check) => check.hitFast).length,
      hitsSlow: checks.filter((check) => check.hitSlow).length,
      fastAreaKm2: area("fast"),
      slowAreaKm2: area("slow"),
      detections: checks,
    };
  });
}

/**
 * Types and helpers shared by the analysis API route (server) and the page (browser).
 * No database code here: the SQL lives in app/api/analysis/route.ts.
 */
import { bearingDeg, distanceKm, toCompass, type ArrivalInfo, type PassResult } from "./replay";
import type { FireDetection } from "../types";

/** One village the fire could reach, as worked out by PostGIS. */
export interface SqlArrival {
  village_id: number;
  name: string | null;
  lat: number;
  lng: number;
  distance_km: number;
  /** First hour the fast forecast covers the village. */
  fast_h: number | null;
  /** First hour the slow forecast covers it, or null if it never does within the horizon. */
  slow_h: number | null;
}

/** Did one later satellite detection land inside (or within a pixel of) a saved forecast shape? */
export interface SqlDetectionScore {
  id: number;
  pass_hours: number;
  scenario: "fast" | "slow";
  hit: boolean;
  /** Area of the whole forecast shape at that hour, from ST_Area. */
  area_km2: number;
}

/** Area of the saved forecast shape at one stored hour, with overlapping fires merged (ST_Union, ST_Area). */
export interface SqlForecastArea {
  hours: number;
  scenario: "fast" | "slow";
  area_km2: number;
}

export interface AnalysisResult {
  /** Optional so an older server response still works. */
  forecast_areas?: SqlForecastArea[];
  event_id: number;
  start_utc: string;
  ignition_ids: number[];
  forecasts_stored: number;
  arrivals: SqlArrival[];
  detection_scores: SqlDetectionScore[];
  methods: string[];
}

export const round2 = (value: number) => Math.round(value * 100) / 100;

/** Replace the browser's hit/miss answers with the database's, matched by detection id and pass time. */
export function applySqlScores(passes: PassResult[], scores: SqlDetectionScore[]): PassResult[] {
  return passes.map((pass) => {
    const mine = scores.filter((score) => score.pass_hours === round2(pass.hours));
    if (mine.length === 0) return pass;
    const detections = pass.detections.map((detection) => {
      const fast = mine.find((s) => s.id === detection.id && s.scenario === "fast");
      const slow = mine.find((s) => s.id === detection.id && s.scenario === "slow");
      return {
        ...detection,
        hitFast: fast ? fast.hit : detection.hitFast,
        hitSlow: slow ? slow.hit : detection.hitSlow,
      };
    });
    const area = (scenario: "fast" | "slow", fallback: number) =>
      mine.find((s) => s.scenario === scenario)?.area_km2 ?? fallback;
    return {
      ...pass,
      detections,
      hitsFast: detections.filter((d) => d.hitFast).length,
      hitsSlow: detections.filter((d) => d.hitSlow).length,
      fastAreaKm2: area("fast", pass.fastAreaKm2),
      slowAreaKm2: area("slow", pass.slowAreaKm2),
    };
  });
}

/** Turn the database's village rows into the shape the page uses (adds the compass direction to the fire). */
export function arrivalsFromSql(rows: SqlArrival[], ignitions: FireDetection[]): Map<number, ArrivalInfo> {
  const result = new Map<number, ArrivalInfo>();
  for (const row of rows) {
    if (row.fast_h === null || ignitions.length === 0) continue;
    const here: [number, number] = [row.lng, row.lat];
    let nearest = ignitions[0];
    let nearestKm = Infinity;
    for (const ignition of ignitions) {
      const km = distanceKm(here, [ignition.lng, ignition.lat]);
      if (km < nearestKm) {
        nearestKm = km;
        nearest = ignition;
      }
    }
    result.set(row.village_id, {
      minH: row.fast_h,
      maxH: row.slow_h === null ? null : Math.max(row.slow_h, row.fast_h),
      distanceKm: row.distance_km,
      fireDirection: toCompass(bearingDeg(here, [nearest.lng, nearest.lat])),
    });
  }
  return result;
}

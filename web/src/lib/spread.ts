import {
  booleanPointInPolygon,
  destination,
  ellipse,
  point,
  polygon,
} from "@turf/turf";
import type {
  FireDetection,
  HourlyWind,
  SpreadForecast,
  Village,
} from "../types";

/**
 * Transparent starter assumptions for the course demonstration, not calibrated
 * fire-behavior parameters. Replace only after the team agrees on calibration.
 */
export const SPREAD_ASSUMPTIONS = {
  slow: { baseRateKmH: 0.1, windFactorKmHPerMs: 0.05, lengthWidthRatio: 2 },
  fast: { baseRateKmH: 0.3, windFactorKmHPerMs: 0.12, lengthWidthRatio: 3 },
  horizonHours: 12,
  polygonVertices: 48,
} as const;

export function buildSpreadForecasts(
  detection: FireDetection | undefined,
  hourlyWind: HourlyWind[],
): SpreadForecast[] {
  if (!detection || hourlyWind.length === 0) return [];

  const forecasts: SpreadForecast[] = [];
  for (let hour = 1; hour <= SPREAD_ASSUMPTIONS.horizonHours; hour += 1) {
    const wind = hourlyWind[Math.min(hour - 1, hourlyWind.length - 1)];
    // direction_deg is where the wind blows FROM. Fire spreads toward the opposite bearing.
    const downwindBearing = (wind.direction_deg + 180) % 360;

    for (const scenario of ["slow", "fast"] as const) {
      const assumptions = SPREAD_ASSUMPTIONS[scenario];
      const speedKmH =
        assumptions.baseRateKmH + assumptions.windFactorKmHPerMs * wind.speed_ms;
      const majorRadiusKm = speedKmH * hour;
      const minorRadiusKm = majorRadiusKm / assumptions.lengthWidthRatio;

      // Shift the ellipse downwind so the initial detection lies near its upwind focus.
      const center = destination(
        point([detection.lng, detection.lat]),
        majorRadiusKm * 0.45,
        downwindBearing,
        { units: "kilometers" },
      );
      const ring: number[][] = [];
      for (let vertex = 0; vertex <= SPREAD_ASSUMPTIONS.polygonVertices; vertex += 1) {
        const angle = (vertex / SPREAD_ASSUMPTIONS.polygonVertices) * Math.PI * 2;
        const along = majorRadiusKm * Math.cos(angle);
        const across = minorRadiusKm * Math.sin(angle);
        const radius = Math.hypot(along, across);
        const bearing = downwindBearing + (Math.atan2(across, along) * 180) / Math.PI;
        ring.push(
          destination(center, radius, bearing, { units: "kilometers" }).geometry.coordinates,
        );
      }

      forecasts.push({
        hours_since_detection: hour,
        scenario,
        geometry: { type: "Polygon", coordinates: [ring] },
      });
    }
  }
  return forecasts;
}

/** Database forecasts override the starter model at matching scenario/time pairs. */
export function mergeForecasts(
  saved: SpreadForecast[],
  generated: SpreadForecast[],
): SpreadForecast[] {
  const merged = new Map<string, SpreadForecast>();
  for (const forecast of generated) {
    merged.set(`${forecast.scenario}:${forecast.hours_since_detection}`, forecast);
  }
  for (const forecast of saved) {
    merged.set(`${forecast.scenario}:${forecast.hours_since_detection}`, forecast);
  }
  return [...merged.values()].sort(
    (a, b) =>
      a.hours_since_detection - b.hours_since_detection ||
      a.scenario.localeCompare(b.scenario),
  );
}

export function villagesInsideForecast(
  villages: Village[],
  forecast: SpreadForecast | undefined,
): number[] {
  if (!forecast) return [];
  const shape = polygon(forecast.geometry.coordinates as Parameters<typeof polygon>[0]);
  return villages
    .filter((village) =>
      booleanPointInPolygon(point([village.lng, village.lat]), shape),
    )
    .map((village) => village.id);
}

export function estimateArrivalWindow(
  village: Village,
  forecasts: SpreadForecast[],
): { window_min_h: number; window_max_h: number } | undefined {
  const firstArrival = (scenario: "slow" | "fast"): number | undefined => {
    for (const forecast of forecasts) {
      if (forecast.scenario !== scenario) continue;
      const shape = polygon(forecast.geometry.coordinates as Parameters<typeof polygon>[0]);
      if (booleanPointInPolygon(point([village.lng, village.lat]), shape)) {
        return forecast.hours_since_detection;
      }
    }
    return undefined;
  };

  const fastArrival = firstArrival("fast");
  const slowArrival = firstArrival("slow");
  if (fastArrival === undefined || slowArrival === undefined) return undefined;
  return {
    window_min_h: Math.min(fastArrival, slowArrival),
    window_max_h: Math.max(fastArrival, slowArrival),
  };
}

export type SpreadScenario = "slow" | "fast";
export type LngLat = [longitude: number, latitude: number];

// These are demo assumptions, not rates measured for Malawi or calibrated against a fire.
// They let the team show a slow/fast range until validation data is available.
const HEAD_RATE_AS_WIND_FRACTION: Record<SpreadScenario, number> = {
  slow: 0.01,
  fast: 0.02,
};
const BACKING_RATE_AS_HEAD_FRACTION = 0.25;
const ELLIPSE_STEPS = 64;

/**
 * Build a simple, illustrative fire-spread polygon around an ignition point.
 * Wind direction follows the weather convention: it is the direction wind blows FROM.
 *
 * Model assumptions: head-fire speed is 1% (slow) or 2% (fast) of wind speed;
 * backing spread is 25% of head spread. Terrain, fuel, moisture, and changing wind
 * are ignored. The ignition point is the ellipse focus, not its center.
 */
export function buildSpreadEllipse(
  start: LngLat,
  windSpeedMps: number,
  windDirectionFromDeg: number,
  hoursElapsed: number,
  scenario: SpreadScenario,
): ReturnType<typeof ellipse> {
  if (
    !Array.isArray(start) ||
    start.length !== 2 ||
    !Number.isFinite(start[0]) ||
    !Number.isFinite(start[1]) ||
    start[0] < -180 ||
    start[0] > 180 ||
    start[1] < -90 ||
    start[1] > 90
  ) {
    throw new RangeError("start must be a valid [longitude, latitude] coordinate");
  }
  if (!Number.isFinite(windSpeedMps) || windSpeedMps <= 0) {
    throw new RangeError("windSpeedMps must be greater than zero for this model");
  }
  if (
    !Number.isFinite(windDirectionFromDeg) ||
    windDirectionFromDeg < 0 ||
    windDirectionFromDeg >= 360
  ) {
    throw new RangeError("windDirectionFromDeg must be in the range 0 to less than 360");
  }
  if (!Number.isFinite(hoursElapsed) || hoursElapsed <= 0) {
    throw new RangeError("hoursElapsed must be greater than zero");
  }
  if (scenario !== "slow" && scenario !== "fast") {
    throw new RangeError('scenario must be "slow" or "fast"');
  }

  const headRateMps = windSpeedMps * HEAD_RATE_AS_WIND_FRACTION[scenario];
  const headDistanceM = headRateMps * hoursElapsed * 60 * 60;
  const backingDistanceM = headDistanceM * BACKING_RATE_AS_HEAD_FRACTION;

  // For an ellipse with the ignition at one focus, these give its axes and center offset.
  const semiMajorAxisM = (headDistanceM + backingDistanceM) / 2;
  const semiMinorAxisM = Math.sqrt(headDistanceM * backingDistanceM);
  const centerOffsetM = (headDistanceM - backingDistanceM) / 2;

  // Wind blows FROM this bearing, so the fire spreads in the opposite (downwind) direction.
  const downwindBearingDeg = (windDirectionFromDeg + 180) % 360;
  const center = destination(start, centerOffsetM, downwindBearingDeg, {
    units: "meters",
  });

  // Turf's ellipse starts with its major axis east-west; this rotates it to the downwind line.
  const turfRotationDeg = 90 + downwindBearingDeg;

  return ellipse(center, semiMajorAxisM, semiMinorAxisM, {
    units: "meters",
    angle: turfRotationDeg,
    steps: ELLIPSE_STEPS,
    properties: {
      scenario,
      hoursElapsed,
      windSpeedMps,
      windDirectionFromDeg,
      downwindBearingDeg,
      model: "illustrative-unvalidated",
    },
  });
}

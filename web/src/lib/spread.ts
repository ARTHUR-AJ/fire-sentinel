import {
  booleanPointInPolygon,
  destination,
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

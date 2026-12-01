import { db } from "../../../src/lib/db";
import {
  REPLAY_CONFIG,
  buildSegments,
  ellipsesRolling,
  evaluatePasses,
  pickIgnitionPass,
  replayStartMs,
  type Scenario,
} from "../../../src/lib/replay";
import { round2, type AnalysisResult, type SqlArrival, type SqlDetectionScore } from "../../../src/lib/analysis";
import type { FireDetection, HourlyWind } from "../../../src/types";

/**
 * POST /api/analysis?event_id=1
 *
 * 1. Builds the spread forecast shapes (see src/lib/replay.ts) and saves them in spread_forecasts.
 * 2. PostGIS does the spatial analysis on those saved shapes:
 *      ST_DWithin  - which villages are within 15 km of a starting fire, and which satellite detections
 *                    land within one pixel (400 m) of a forecast
 *      ST_Distance - how far each village is from the nearest fire
 *      ST_Covers   - spatial join of villages and forecast shapes, giving the first hour of arrival
 *      ST_Area     - how big each forecast is
 * 3. Saves the score per satellite pass in validation_results and returns everything as JSON.
 *
 * Safe to call again: it rebuilds this event's forecasts and scores each time.
 */
export async function POST(request: Request) {
  const eventId = Number(new URL(request.url).searchParams.get("event_id") ?? "1");
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    return Response.json({ error: "event_id must be a positive integer." }, { status: 400 });
  }

  const client = await db.connect();
  try {
    await client.query("begin");
    // Two calls at once (React dev mode does this) would otherwise fight over the same rows.
    await client.query("select pg_advisory_xact_lock($1)", [900_000 + eventId]);

    const detectionRows = await client.query(
      `select id, detected_at, st_y(geom)::float8 as lat, st_x(geom)::float8 as lng,
              confidence, frp::float8 as frp, satellite
         from fire_detections
        where event_id = $1 and geom is not null
        order by detected_at asc, id asc`,
      [eventId],
    );
    const windRows = await client.query(
      `select ts, speed_ms::float8 as speed_ms, direction_deg::float8 as direction_deg
         from wind_hourly where event_id = $1 order by ts asc`,
      [eventId],
    );

    // Postgres sends bigint ids as strings, so turn them into numbers.
    const detections: FireDetection[] = detectionRows.rows.map((row) => ({
      ...row,
      id: Number(row.id),
      detected_at: new Date(row.detected_at).toISOString(),
    }));
    const winds: HourlyWind[] = windRows.rows.map((row) => ({ ...row, ts: new Date(row.ts).toISOString() }));

    const ignitions = pickIgnitionPass(detections);
    if (ignitions.length === 0) {
      await client.query("rollback");
      return Response.json({ error: "This event has no detections to analyse." }, { status: 422 });
    }
    const startMs = replayStartMs(ignitions);
    const segments = buildSegments(detections, ignitions, startMs);
    const browserPasses = evaluatePasses(detections, ignitions, winds, startMs);

    // Hours to store: every half hour, plus the exact time of each later satellite pass.
    const hours = new Set<number>();
    for (let h = REPLAY_CONFIG.stepHours; h <= REPLAY_CONFIG.horizonHours + 1e-9; h += REPLAY_CONFIG.stepHours) {
      hours.add(round2(h));
    }
    for (const pass of browserPasses) hours.add(round2(pass.hours));

    const forecastRows: { hours: number; scenario: Scenario; polys: string[] }[] = [];
    for (const h of [...hours].sort((a, b) => a - b)) {
      for (const scenario of ["fast", "slow"] as const) {
        const shapes = ellipsesRolling(segments, winds, h, scenario);
        if (shapes.length === 0) continue;
        forecastRows.push({
          hours: h,
          scenario,
          polys: shapes.map((shape) => JSON.stringify({ type: "Polygon", coordinates: [shape.ring] })),
        });
      }
    }

    await client.query("delete from spread_forecasts where event_id = $1", [eventId]);
    // Fires that overlap are dissolved into one shape with ST_Union, then stored as a MultiPolygon.
    await client.query(
      `insert into spread_forecasts (event_id, hours_since_detection, scenario, geom)
       select $1, r.hours, r.scenario,
              (select st_multi(st_union(st_setsrid(st_geomfromgeojson(p), 4326)))
                 from jsonb_array_elements_text(r.polys) as p)
         from jsonb_to_recordset($2::jsonb) as r(hours float8, scenario text, polys jsonb)`,
      [eventId, JSON.stringify(forecastRows)],
    );

    const ignitionIds = ignitions.map((d) => d.id);

    // Villages near a starting fire, and the first hour each is covered by the fast and slow forecast.
    const arrivalRows = await client.query<SqlArrival>(
      `with ign as (
         select id, geom from fire_detections where event_id = $1 and id = any($2::bigint[])
       ),
       near as (
         select v.id, v.name, st_y(v.geom)::float8 as lat, st_x(v.geom)::float8 as lng, v.geom, x.d as dist_m
           from villages v
          cross join lateral (
                select min(st_distance(v.geom::geography, i.geom::geography)) as d
                  from ign i
                 where st_dwithin(v.geom::geography, i.geom::geography, $3)
          ) x
          where v.geom is not null and x.d is not null
       )
       select n.id::int as village_id, n.name, n.lat, n.lng, (n.dist_m / 1000.0)::float8 as distance_km,
              (min(f.hours_since_detection) filter (where f.scenario = 'fast'))::float8 as fast_h,
              (min(f.hours_since_detection) filter (where f.scenario = 'slow'))::float8 as slow_h
         from near n
         join spread_forecasts f on f.event_id = $1 and st_covers(f.geom, n.geom)
        group by n.id, n.name, n.lat, n.lng, n.dist_m
       having bool_or(f.scenario = 'fast')
        order by fast_h asc, n.id asc`,
      [eventId, ignitionIds, REPLAY_CONFIG.villageRadiusKm * 1000],
    );

    // Score every later detection against the forecast saved for its satellite pass.
    const toScore = browserPasses.flatMap((pass) =>
      pass.detections.map((detection) => ({ id: detection.id, hours: round2(pass.hours) })),
    );
    const scoreRows = await client.query<SqlDetectionScore>(
      `select p.id::int as id, f.scenario, p.hours::float8 as pass_hours,
              st_dwithin(d.geom::geography, f.geom::geography, $3) as hit,
              (st_area(f.geom::geography) / 1000000.0)::float8 as area_km2
         from jsonb_to_recordset($2::jsonb) as p(id bigint, hours float8)
         join fire_detections d on d.id = p.id and d.event_id = $1
         join spread_forecasts f on f.event_id = $1 and f.hours_since_detection = p.hours`,
      [eventId, JSON.stringify(toScore), REPLAY_CONFIG.pixelToleranceM],
    );

    // Area of every saved forecast shape (overlapping fires are already merged by ST_Union).
    const areaRows = await client.query<{ hours: number; scenario: "fast" | "slow"; area_km2: number }>(
      `select hours_since_detection::float8 as hours, scenario,
              (st_area(geom::geography) / 1000000.0)::float8 as area_km2
         from spread_forecasts where event_id = $1
        order by hours_since_detection asc`,
      [eventId],
    );

    // Save one row per pass and scenario.
    await client.query("delete from validation_results where event_id = $1", [eventId]);
    const groups = new Map<string, { pass_hours: number; scenario: string; hits: number; total: number; area: number }>();
    for (const row of scoreRows.rows) {
      const key = `${row.pass_hours}:${row.scenario}`;
      const group = groups.get(key) ?? { pass_hours: row.pass_hours, scenario: row.scenario, hits: 0, total: 0, area: row.area_km2 };
      group.total += 1;
      if (row.hit) group.hits += 1;
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      await client.query(
        `insert into validation_results (event_id, hits, total, notes, pass_hours, scenario, area_km2)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [
          eventId,
          group.hits,
          group.total,
          `${group.scenario} forecast at +${group.pass_hours} h; hit = within ${REPLAY_CONFIG.pixelToleranceM} m (ST_DWithin)`,
          group.pass_hours,
          group.scenario,
          group.area,
        ],
      );
    }

    await client.query("commit");

    const result: AnalysisResult = {
      event_id: eventId,
      start_utc: new Date(startMs).toISOString(),
      ignition_ids: ignitionIds,
      forecasts_stored: forecastRows.length,
      arrivals: arrivalRows.rows,
      detection_scores: scoreRows.rows,
      forecast_areas: areaRows.rows,
      methods: ["ST_DWithin", "ST_Distance", "ST_Covers", "ST_Area", "ST_Union"],
    };
    return Response.json(result);
  } catch (err) {
    await client.query("rollback").catch(() => undefined);
    console.error("POST /api/analysis failed:", err);
    const detail = err instanceof Error ? err.message : "unknown error";
    return Response.json(
      { error: `Analysis failed: ${detail}. Did you run db/003_analysis.sql in the Supabase SQL Editor?` },
      { status: 500 },
    );
  } finally {
    client.release();
  }
}

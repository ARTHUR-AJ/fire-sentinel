import { db } from "../../../src/lib/db";
import { replayExample } from "../../../src/data/replay-example";
import type { ReplayData } from "../../../src/types";

interface EventReserveRow {
  id: number;
  name: string;
  reserve_id: number | null;
  started_at: string;
  res_id: number | null;
  res_name: string | null;
  res_geojson: string | null;
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const eventId = Number(url.searchParams.get("event_id") ?? "1");

  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    return Response.json(
      { error: "event_id must be a positive integer." },
      { status: 400 }
    );
  }

  if (!process.env.DATABASE_URL) {
    if (eventId !== replayExample.event.id) {
      return Response.json(
        { error: "No example replay exists for this event." },
        { status: 404 }
      );
    }
    return Response.json(replayExample, {
      headers: { "X-Data-Source": "example" },
    });
  }

  try {
    const eventRes = await db.query<EventReserveRow>(
      `
        select
          fe.id,
          fe.name,
          fe.reserve_id,
          fe.started_at,
          r.id as res_id,
          r.name as res_name,
          st_asgeojson(r.geom) as res_geojson
        from fire_events fe
        left join reserves r on r.id = fe.reserve_id
        where fe.id = $1
      `,
      [eventId]
    );

    if (eventRes.rows.length === 0) {
      return Response.json({ error: "Event not found." }, { status: 404 });
    }

    const row = eventRes.rows[0];

    const [detectionsRes, villagesRes, windRes, forecastsRes, alertsRes] =
      await Promise.all([
        db.query(
          `
            select
              id,
              detected_at,
              st_y(geom)::float8 as lat,
              st_x(geom)::float8 as lng,
              confidence,
              frp::float8 as frp,
              satellite
            from fire_detections
            where event_id = $1 and geom is not null
            order by detected_at asc, id asc
          `,
          [eventId]
        ),
        db.query(
          `
            select
              id,
              name,
              st_y(geom)::float8 as lat,
              st_x(geom)::float8 as lng
            from villages
            where geom is not null
            order by id asc
          `
        ),
        db.query(
          `
            select
              ts,
              speed_ms::float8 as speed_ms,
              direction_deg::float8 as direction_deg
            from wind_hourly
            where event_id = $1
            order by ts asc
          `,
          [eventId]
        ),
        db.query(
          `
            select
              hours_since_detection,
              scenario,
              st_asgeojson(geom)::jsonb as geometry
            from spread_forecasts
            where event_id = $1 and geom is not null
            order by scenario asc, hours_since_detection asc, id asc
          `,
          [eventId]
        ),
        db.query(
          `
            select
              village_id,
              window_min_h::float8 as window_min_h,
              window_max_h::float8 as window_max_h,
              message
            from village_alerts
            where event_id = $1
            order by window_min_h asc, id asc
          `,
          [eventId]
        ),
      ]);

    const payload: ReplayData = {
      reserve:
        row.res_id !== null && row.res_name && row.res_geojson
          ? {
              id: row.res_id,
              name: row.res_name,
              geom: JSON.parse(row.res_geojson),
            }
          : null,
      event: {
        id: row.id,
        name: row.name,
        reserve_id: row.reserve_id ?? 0,
        started_at: row.started_at,
      },
      detections: detectionsRes.rows,
      villages: villagesRes.rows,
      wind_hourly: windRes.rows,
      spread_forecasts: forecastsRes.rows,
      village_alerts: alertsRes.rows,
      validation_results: [],
    };

    return Response.json(payload, {
      headers: { "X-Data-Source": "database" },
    });
  } catch (err) {
    console.error("GET /api/replay failed:", err);
    return Response.json(
      { error: "Could not load the replay from database." },
      { status: 502 }
    );
  }
}
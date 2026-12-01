import { db } from "../../../src/lib/db";
import { replayExample } from "../../../src/data/replay-example";
import type { FireEvent } from "../../../src/types";

export async function GET() {
  if (!process.env.DATABASE_URL) {
    return Response.json([replayExample.event], {
      headers: { "X-Data-Source": "example" },
    });
  }

  try {
    const result = await db.query<FireEvent>(
      `
        select
          id,
          name,
          reserve_id,
          started_at
        from fire_events
        order by started_at desc, id desc
      `
    );

    return Response.json(result.rows, {
      headers: { "X-Data-Source": "database" },
    });
  } catch (err) {
    console.error("GET /api/events failed:", err);
    return Response.json(
      { error: "Could not load events from database." },
      { status: 502 }
    );
  }
}
import { replayExample } from "../../../src/data/replay-example";
import type { FireEvent } from "../../../src/types";

export const dynamic = "force-dynamic";

export async function GET() {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url && !key) {
    return Response.json([replayExample.event], { headers: { "X-Data-Source": "example" } });
  }
  if (!url || !key) {
    return Response.json(
      { error: "Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server." },
      { status: 503 },
    );
  }

  try {
    const response = await fetch(
      `${url}/rest/v1/fire_events?select=id,name,reserve_id,started_at&order=started_at.desc`,
      {
        headers: { apikey: key, Authorization: `Bearer ${key}` },
        cache: "no-store",
      },
    );
    if (!response.ok) {
      return Response.json({ error: "Could not load events from Supabase." }, { status: 502 });
    }
    const events = (await response.json()) as FireEvent[];
    return Response.json(events, { headers: { "X-Data-Source": "database" } });
  } catch {
    return Response.json({ error: "Could not reach Supabase." }, { status: 502 });
  }
}

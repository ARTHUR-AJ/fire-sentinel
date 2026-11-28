import { replayExample } from "../../../src/data/replay-example";
import type { ReplayData } from "../../../src/types";

export const dynamic = "force-dynamic";

function supabaseConfig() {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return { url, key };
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const eventId = Number(url.searchParams.get("event_id") ?? "1");
  if (!Number.isSafeInteger(eventId) || eventId < 1) {
    return Response.json({ error: "event_id must be a positive integer." }, { status: 400 });
  }

  const { url: supabaseUrl, key } = supabaseConfig();
  if (!supabaseUrl && !key) {
    if (eventId !== replayExample.event.id) {
      return Response.json({ error: "No example replay exists for this event." }, { status: 404 });
    }
    return Response.json(replayExample, { headers: { "X-Data-Source": "example" } });
  }
  if (!supabaseUrl || !key) {
    return Response.json(
      { error: "Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY on the server." },
      { status: 503 },
    );
  }

  try {
    const response = await fetch(`${supabaseUrl}/rest/v1/rpc/get_event_replay`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_event_id: eventId }),
      cache: "no-store",
    });
    if (response.status === 404) {
      return Response.json({ error: "Event not found." }, { status: 404 });
    }
    if (!response.ok) {
      return Response.json({ error: "Could not load the replay from Supabase." }, { status: 502 });
    }

    const data = (await response.json()) as ReplayData | null;
    if (!data) {
      return Response.json({ error: "Event not found." }, { status: 404 });
    }
    if (!data.event || !Array.isArray(data.detections)) {
      return Response.json({ error: "The replay response did not match the shared data shape." }, { status: 502 });
    }
    return Response.json(data, { headers: { "X-Data-Source": "database" } });
  } catch {
    return Response.json({ error: "Could not reach Supabase." }, { status: 502 });
  }
}

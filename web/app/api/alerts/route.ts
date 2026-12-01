import { db } from "../../../src/lib/db";

/**
 * POST /api/alerts
 * Saves one SIMULATED alert. Nothing is ever sent: the row only records what the message would have said.
 * Body: { event_id, village_id, window_min_h, window_max_h, message }
 * Window hours may be decimals (for example 4.5).
 */
export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 });
  }

  const eventId = Number(body.event_id);
  const villageId = Number(body.village_id);
  const minH = Number(body.window_min_h);
  const maxH = Number(body.window_max_h);
  const message = typeof body.message === "string" ? body.message.trim() : "";

  const problems: string[] = [];
  if (!Number.isSafeInteger(eventId) || eventId < 1) problems.push("event_id");
  if (!Number.isSafeInteger(villageId) || villageId < 1) problems.push("village_id");
  if (!Number.isFinite(minH) || minH < 0) problems.push("window_min_h");
  if (!Number.isFinite(maxH) || maxH < minH) problems.push("window_max_h");
  if (message.length === 0 || message.length > 1000) problems.push("message");
  if (problems.length > 0) {
    return Response.json({ error: `Alert fields are missing or invalid: ${problems.join(", ")}.` }, { status: 400 });
  }

  try {
    const result = await db.query(
      `insert into village_alerts (event_id, village_id, window_min_h, window_max_h, message)
       values ($1, $2, $3, $4, $5)
       returning id, event_id, village_id::int as village_id, window_min_h::float8 as window_min_h,
                 window_max_h::float8 as window_max_h, message, created_at`,
      [eventId, villageId, minH, maxH, message],
    );
    return Response.json(result.rows[0], { status: 201 });
  } catch (err) {
    console.error("POST /api/alerts failed:", err);
    const detail = err instanceof Error ? err.message : "unknown error";
    return Response.json(
      { error: `Could not save the alert: ${detail}. Did you run db/004_alert_windows.sql?` },
      { status: 500 },
    );
  }
}

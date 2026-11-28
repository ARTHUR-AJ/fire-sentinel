import { NextRequest, NextResponse } from "next/server";
import { db } from "../../../src/lib/db";

interface AlertRow {
  id: number;
  event_id: number;
  village_id: number;
  village_name: string | null;
  window_min_h: number;
  window_max_h: number;
  message: string;
}

export const dynamic = "force-dynamic";

const isPositiveId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
const isNonNegativeNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

export async function GET(req: NextRequest) {
  const eventIdParam = req.nextUrl.searchParams.get("eventId");
  let eventId: number | null = null;
  if (eventIdParam !== null) {
    eventId = Number(eventIdParam);
    if (!Number.isSafeInteger(eventId) || eventId <= 0) {
      return NextResponse.json(
        { error: "Invalid eventId query parameter" },
        { status: 400 },
      );
    }
  }

  try {
    const sql = `
      select
        va.id,
        va.event_id,
        va.village_id,
        v.name as village_name,
        va.window_min_h::float8 as window_min_h,
        va.window_max_h::float8 as window_max_h,
        va.message
      from village_alerts va
      left join villages v on v.id = va.village_id
      ${eventId === null ? "" : "where va.event_id = $1"}
      order by va.window_min_h asc, va.id asc
    `;
    const result =
      eventId === null
        ? await db.query<AlertRow>(sql)
        : await db.query<AlertRow>(sql, [eventId]);
    return NextResponse.json(result.rows);
  } catch (err) {
    console.error("GET /api/alerts failed:", err);
    return NextResponse.json(
      { error: "Failed to load village alerts" },
      { status: 500 },
    );
  }
}

export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "Request body must be valid JSON." },
      { status: 400 },
    );
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: "Alert fields are missing or invalid." }, { status: 400 });
  }
  const payload = body as Record<string, unknown>;
  const eventId = payload.event_id;
  const villageId = payload.village_id;
  const windowMinH = payload.window_min_h;
  const windowMaxH = payload.window_max_h;
  const message = typeof payload.message === "string" ? payload.message.trim() : "";
  if (
    !isPositiveId(eventId) ||
    !isPositiveId(villageId) ||
    !isNonNegativeNumber(windowMinH) ||
    !isNonNegativeNumber(windowMaxH) ||
    windowMaxH < windowMinH ||
    message.length === 0 ||
    message.length > 500
  ) {
    return NextResponse.json({ error: "Alert fields are missing or invalid." }, { status: 400 });
  }

  try {
    const result = await db.query<AlertRow>(
      `
        insert into village_alerts (
          event_id,
          village_id,
          window_min_h,
          window_max_h,
          message
        )
        values ($1, $2, $3, $4, $5)
        returning
          id,
          event_id,
          village_id,
          null::text as village_name,
          window_min_h::float8 as window_min_h,
          window_max_h::float8 as window_max_h,
          message
      `,
      [eventId, villageId, windowMinH, windowMaxH, message]
    );
    return NextResponse.json(result.rows[0], { status: 201 });
  } catch (err) {
    console.error("POST /api/alerts failed:", err);
    return NextResponse.json(
      { error: "Failed to create village alert" },
      { status: 500 },
    );
  }
}

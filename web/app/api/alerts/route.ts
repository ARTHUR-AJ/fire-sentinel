interface AlertRequest {
  event_id: number;
  village_id: number;
  window_min_h: number;
  window_max_h: number;
  message: string;
}

export async function POST(request: Request) {
  const url = process.env.SUPABASE_URL?.replace(/\/$/, "");
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    return Response.json(
      { error: "Supabase is not configured, so this alert cannot be saved." },
      { status: 503 },
    );
  }

  let body: Partial<AlertRequest>;
  try {
    body = (await request.json()) as Partial<AlertRequest>;
  } catch {
    return Response.json({ error: "Request body must be valid JSON." }, { status: 400 });
  }

  const validId = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;
  const validHours = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
  if (
    !validId(body.event_id) ||
    !validId(body.village_id) ||
    !validHours(body.window_min_h) ||
    !validHours(body.window_max_h) ||
    body.window_max_h! < body.window_min_h! ||
    typeof body.message !== "string" ||
    body.message.trim().length === 0 ||
    body.message.length > 500
  ) {
    return Response.json({ error: "Alert fields are missing or invalid." }, { status: 400 });
  }

  try {
    const response = await fetch(`${url}/rest/v1/rpc/create_simulated_village_alert`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        p_event_id: body.event_id,
        p_village_id: body.village_id,
        p_window_min_h: body.window_min_h,
        p_window_max_h: body.window_max_h,
        p_message: body.message.trim(),
      }),
      cache: "no-store",
    });
    if (!response.ok) {
      return Response.json({ error: "Could not save the simulated alert." }, { status: 502 });
    }
    return Response.json(await response.json(), { status: 201 });
  } catch {
    return Response.json({ error: "Could not reach Supabase." }, { status: 502 });
  }
}

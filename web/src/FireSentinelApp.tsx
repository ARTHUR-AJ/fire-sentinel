"use client";

import dynamic from "next/dynamic";
import { booleanPointInPolygon, point, polygon } from "@turf/turf";
import { useEffect, useMemo, useState } from "react";
import {
  buildSpreadForecasts,
  estimateArrivalWindow,
  mergeForecasts,
  SPREAD_ASSUMPTIONS,
  villagesInsideForecast,
} from "./lib/spread";
import type {
  FireEvent,
  ReplayData,
  VillageAlert,
} from "./types";

const ReplayMap = dynamic(() => import("./components/ReplayMap"), {
  ssr: false,
  loading: () => (
    <div className="flex h-full min-h-[420px] items-center justify-center rounded-xl bg-surface-container text-on-surface-variant">
      Loading map…
    </div>
  ),
});

const SCENARIOS = ["slow", "fast"] as const;

type DataSource = "database" | "example";

export default function FireSentinelApp() {
  const [events, setEvents] = useState<FireEvent[]>([]);
  const [eventId, setEventId] = useState<number | null>(null);
  const [data, setData] = useState<ReplayData | null>(null);
  const [dataSource, setDataSource] = useState<DataSource>("example");
  const [error, setError] = useState<string | null>(null);
  const [hoursSinceDetection, setHoursSinceDetection] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [scenario, setScenario] = useState<"slow" | "fast">("fast");
  const [savingVillage, setSavingVillage] = useState<number | null>(null);
  const [alertStatus, setAlertStatus] = useState<Record<number, string>>({});

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/events", { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Could not load events.");
        if (!Array.isArray(payload)) throw new Error("The events response has an invalid shape.");
        setEvents(payload as FireEvent[]);
        if (payload.length === 0) {
          setError("No fire events are in the database yet.");
          return;
        }
        setEventId((current) => current ?? (payload[0]?.id as number | undefined) ?? null);
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setError(reason instanceof Error ? reason.message : "Could not load events.");
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (eventId === null) return;
    const controller = new AbortController();
    setData(null);
    setError(null);
    setHoursSinceDetection(0);
    setIsPlaying(false);
    fetch(`/api/replay?event_id=${eventId}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Could not load the replay.");
        setData(payload as ReplayData);
        setDataSource(response.headers.get("X-Data-Source") === "database" ? "database" : "example");
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setError(reason instanceof Error ? reason.message : "Could not load the replay.");
      });
    return () => controller.abort();
  }, [eventId]);

  const generatedForecasts = useMemo(
    () => buildSpreadForecasts(data?.detections[0], data?.wind_hourly ?? []),
    [data],
  );
  const forecasts = useMemo(
    () => mergeForecasts(data?.spread_forecasts ?? [], generatedForecasts),
    [data?.spread_forecasts, generatedForecasts],
  );
  const maxHours = forecasts.reduce(
    (latest, forecast) => Math.max(latest, forecast.hours_since_detection),
    0,
  );
  const activeForecast = forecasts
    .filter(
      (forecast) =>
        forecast.scenario === scenario &&
        forecast.hours_since_detection <= hoursSinceDetection,
    )
    .at(-1);

  const villagesInForecast = useMemo(
    () => villagesInsideForecast(data?.villages ?? [], activeForecast),
    [data?.villages, activeForecast],
  );
  const arrivalWindows = useMemo(() => {
    const windows = new Map<number, { window_min_h: number; window_max_h: number }>();
    for (const village of data?.villages ?? []) {
      const window = estimateArrivalWindow(village, forecasts);
      if (window) windows.set(village.id, window);
    }
    return windows;
  }, [data?.villages, forecasts]);

  const validation = useMemo(() => {
    if (!data) return null;
    const recorded = data.validation_results.at(-1);
    if (recorded) return { hits: recorded.hits, total: recorded.total, notes: recorded.notes };

    const detections = data.detections;
    if (detections.length < 2) return null;
    const firstTime = new Date(detections[0].detected_at).getTime();
    let hits = 0;
    let total = 0;
    for (const detection of detections.slice(1)) {
      const hours = (new Date(detection.detected_at).getTime() - firstTime) / 3_600_000;
      if (!Number.isFinite(hours) || hours < 0) continue;
      total += 1;
      const forecast = forecasts
        .filter(
          (item) =>
            item.scenario === "fast" && item.hours_since_detection <= hours,
        )
        .at(-1);
      if (!forecast) continue;
      const shape = polygon(forecast.geometry.coordinates as Parameters<typeof polygon>[0]);
      if (booleanPointInPolygon(point([detection.lng, detection.lat]), shape)) hits += 1;
    }
    return total > 0 ? { hits, total, notes: "Calculated from later detections and the fast forecast." } : null;
  }, [data, forecasts]);

  useEffect(() => {
    if (!isPlaying) return;
    const timer = window.setInterval(() => {
      setHoursSinceDetection((current) =>
        Math.min(maxHours, Number((current + 0.25).toFixed(2))),
      );
    }, 500);
    return () => window.clearInterval(timer);
  }, [isPlaying, maxHours]);

  useEffect(() => {
    if (isPlaying && hoursSinceDetection >= maxHours) setIsPlaying(false);
  }, [hoursSinceDetection, isPlaying, maxHours]);

  const currentTimeMs = data?.detections[0]
    ? new Date(data.detections[0].detected_at).getTime() + hoursSinceDetection * 3_600_000
    : 0;
  const wind = data?.wind_hourly
    .filter((entry) => new Date(entry.ts).getTime() <= currentTimeMs)
    .at(-1) ?? data?.wind_hourly[0];
  // direction_deg is the direction wind blows FROM; the fire's spread direction is opposite.
  const downwindDirection = wind ? (wind.direction_deg + 180) % 360 : null;
  const visibleDetections = data?.detections.filter(
    (detection) =>
      new Date(detection.detected_at).getTime() <= currentTimeMs,
  ) ?? [];
  const dataForMap = data
    ? { ...data, detections: visibleDetections, spread_forecasts: forecasts }
    : null;
  const timeLabel = `${Math.floor(hoursSinceDetection)}h ${Math.round((hoursSinceDetection % 1) * 60)}m`;
  const eventName = events.find((event) => event.id === eventId)?.name ?? data?.event.name;

  async function saveSimulatedAlert(
    villageId: number,
    alert: VillageAlert,
  ) {
    if (!data) return;
    setSavingVillage(villageId);
    setAlertStatus((current) => ({ ...current, [villageId]: "Saving simulated alert…" }));
    try {
      const response = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event_id: data.event.id, ...alert }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Could not save alert.");
      setData((current) =>
        current
          ? {
              ...current,
              village_alerts: [payload as VillageAlert, ...current.village_alerts],
            }
          : current,
      );
      setAlertStatus((current) => ({ ...current, [villageId]: "Saved as a simulated alert." }));
    } catch (reason) {
      setAlertStatus((current) => ({
        ...current,
        [villageId]: reason instanceof Error ? reason.message : "Could not save alert.",
      }));
    } finally {
      setSavingVillage(null);
    }
  }

  return (
    <div className="min-h-screen bg-surface text-on-surface">
      <header className="border-b border-surface-container-high bg-surface-container-lowest px-4 py-4 sm:px-6">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3">
          <div>
            <p className="font-mono text-xs uppercase tracking-[0.2em] text-secondary">
              Fire Sentinel Lite
            </p>
            <h1 className="mt-1 text-xl font-bold sm:text-2xl">Historical fire replay</h1>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {events.length > 1 && (
              <label className="flex items-center gap-2 text-sm">
                <span className="sr-only">Select historical event</span>
                <select
                  value={eventId ?? ""}
                  onChange={(event) => setEventId(Number(event.target.value))}
                  className="max-w-64 rounded-lg border border-surface-container-high bg-surface-container px-3 py-2 text-on-surface"
                >
                  {events.map((item) => (
                    <option key={item.id} value={item.id}>{item.name}</option>
                  ))}
                </select>
              </label>
            )}
            <span className="rounded-full border border-primary/40 bg-primary/10 px-3 py-1 font-mono text-xs uppercase tracking-wider text-primary">
              {dataSource === "database" ? "Database replay" : "Example data · not live"}
            </span>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-[1600px] space-y-4 px-4 py-4 sm:px-6 sm:py-6">
        <section className="rounded-xl border border-secondary/30 bg-surface-container-low px-4 py-3 text-sm text-on-surface-variant">
          Historical replay only. Satellite detections are approximate pixels of roughly 375 m and passes are about 12 hours apart. Wind is coarse; forecasts and arrival windows are estimates. Alert messages are simulated and are never sent.
        </section>

        {error && (
          <section role="alert" className="rounded-xl border border-primary/40 bg-primary/10 px-4 py-3 text-sm text-primary">
            {error}
          </section>
        )}

        {!data ? (
          <div className="flex min-h-72 items-center justify-center rounded-2xl border border-surface-container-high bg-surface-container-low text-on-surface-variant">
            {error ? "Replay could not be loaded. Check the API settings and reload." : "Loading replay data…"}
          </div>
        ) : (
          <section className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_360px]">
            <div className="min-w-0 overflow-hidden rounded-2xl border border-surface-container-high bg-surface-container-lowest">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-surface-container-high px-4 py-3">
                <div>
                  <h2 className="font-semibold">{eventName}</h2>
                  <p className="font-mono text-xs text-on-surface-variant">
                    First detection {data.detections[0]?.detected_at ?? "unavailable"}
                  </p>
                </div>
                <div className="flex items-center gap-2" aria-label="Forecast scenario">
                  {SCENARIOS.map((option) => {
                    const available = forecasts.some((forecast) => forecast.scenario === option);
                    return (
                      <button
                        key={option}
                        type="button"
                        disabled={!available}
                        onClick={() => setScenario(option)}
                        className={`rounded-lg border px-3 py-2 text-xs font-semibold uppercase tracking-wider disabled:cursor-not-allowed disabled:opacity-40 ${
                          scenario === option
                            ? "border-primary bg-primary/15 text-primary"
                            : "border-surface-container-high text-on-surface-variant"
                        }`}
                      >
                        {option}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="h-[min(62vh,720px)] min-h-[420px] p-2 sm:p-3">
                {dataForMap && (
                  <ReplayMap
                    data={dataForMap}
                    hoursSinceDetection={hoursSinceDetection}
                    scenario={scenario}
                    villagesInForecast={villagesInForecast}
                  />
                )}
              </div>

              <div className="border-t border-surface-container-high bg-surface-container-low px-4 py-4">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={maxHours === 0}
                      onClick={() => {
                        if (hoursSinceDetection >= maxHours) setHoursSinceDetection(0);
                        setIsPlaying((playing) => !playing);
                      }}
                      className="min-w-24 rounded-lg bg-primary-container px-4 py-2 text-sm font-bold text-white hover:brightness-110 disabled:opacity-40"
                    >
                      {isPlaying ? "Pause" : hoursSinceDetection >= maxHours ? "Replay" : "Play"}
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setIsPlaying(false);
                        setHoursSinceDetection(0);
                      }}
                      className="rounded-lg border border-surface-container-high px-3 py-2 text-sm text-on-surface-variant hover:text-on-surface"
                    >
                      Reset
                    </button>
                  </div>
                  <span className="font-mono text-sm text-secondary">T+{timeLabel}</span>
                </div>
                <label className="mt-4 block">
                  <span className="sr-only">Hours since first detection</span>
                  <input
                    type="range"
                    min={0}
                    max={maxHours || 1}
                    step={0.25}
                    value={hoursSinceDetection}
                    onChange={(event) => {
                      setIsPlaying(false);
                      setHoursSinceDetection(Number(event.target.value));
                    }}
                    className="w-full accent-orange-500"
                  />
                  <span className="flex justify-between font-mono text-[11px] text-on-surface-variant">
                    <span>First detection · 0h</span>
                    <span>Forecast horizon · {maxHours}h</span>
                  </span>
                </label>
              </div>
            </div>

            <aside className="space-y-4">
              <section className="rounded-2xl border border-surface-container-high bg-surface-container-low p-4">
                <h2 className="font-semibold">Map layers</h2>
                <ul className="mt-3 space-y-3 text-sm">
                  <li className="flex items-center justify-between gap-3">
                    <span>Visible detections</span>
                    <span className="text-primary">{visibleDetections.length} / {data.detections.length}</span>
                  </li>
                  <li className="flex items-center justify-between gap-3">
                    <span>Reserve outline</span>
                    <span className="text-on-surface-variant">{data.reserve ? "Loaded" : "Not supplied"}</span>
                  </li>
                  <li className="flex items-center justify-between gap-3">
                    <span>Current forecast</span>
                    <span className="text-secondary">
                      {activeForecast ? `${scenario} · T+${activeForecast.hours_since_detection}h` : "Waiting for forecast time"}
                    </span>
                  </li>
                </ul>
              </section>

              <section className="rounded-2xl border border-surface-container-high bg-surface-container-low p-4">
                <h2 className="font-semibold">Hourly wind</h2>
                {wind ? (
                  <div className="mt-3 grid grid-cols-2 gap-3">
                    <Metric label="Speed" value={`${wind.speed_ms} m/s`} />
                    <Metric label="Recorded" value={`${wind.ts.slice(11, 16)} UTC`} />
                    <Metric label="Blows from" value={`${wind.direction_deg}°`} />
                    <Metric label="Downwind" value={`${downwindDirection}°`} />
                  </div>
                ) : (
                  <p className="mt-3 text-sm text-on-surface-variant">No wind rows supplied.</p>
                )}
                <p className="mt-3 text-xs text-on-surface-variant">
                  Wind direction is reported as where it blows from. Fire spreads in the opposite direction.
                </p>
              </section>

              <section className="rounded-2xl border border-surface-container-high bg-surface-container-low p-4">
                <h2 className="font-semibold">Nearby villages</h2>
                <ul className="mt-3 space-y-3">
                  {data.villages.map((village) => {
                    const saved = data.village_alerts.find((alert) => alert.village_id === village.id);
                    const exampleAlert = dataSource === "example" ? saved : undefined;
                    const window = saved ?? arrivalWindows.get(village.id);
                    const inForecast = villagesInForecast.includes(village.id);
                    const message = saved?.message ?? (window
                      ? `Model estimate: likely arrival in ${window.window_min_h} to ${window.window_max_h} hours. This message is simulated.`
                      : undefined);
                    const alertForSave: VillageAlert | undefined = window && message
                      ? {
                          village_id: village.id,
                          window_min_h: window.window_min_h,
                          window_max_h: window.window_max_h,
                          message,
                        }
                      : undefined;
                    return (
                      <li key={village.id} className="rounded-lg bg-surface-container p-3">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-medium">{village.name}</span>
                          <span className={`text-xs ${inForecast ? "text-primary" : "text-secondary"}`}>
                            {inForecast ? "Inside current forecast" : "Outside current forecast"}
                          </span>
                        </div>
                        {window && (
                          <p className="mt-2 text-xs text-on-surface-variant">
                            Arrival window: {window.window_min_h}–{window.window_max_h} hours
                          </p>
                        )}
                        {message && (
                          <p className="mt-2 border-l-2 border-primary pl-2 text-xs leading-relaxed text-on-surface-variant">
                            {exampleAlert ? "Example SMS" : "Simulated SMS"}: “{message}”
                          </p>
                        )}
                        {alertForSave && !saved && (
                          <button
                            type="button"
                            disabled={savingVillage === village.id}
                            onClick={() => saveSimulatedAlert(village.id, alertForSave)}
                            className="mt-3 rounded-md border border-primary/40 px-3 py-1.5 text-xs text-primary hover:bg-primary/10 disabled:opacity-50"
                          >
                            {savingVillage === village.id ? "Saving…" : "Save simulated alert"}
                          </button>
                        )}
                        {alertStatus[village.id] && (
                          <p role="status" className="mt-2 text-xs text-on-surface-variant">{alertStatus[village.id]}</p>
                        )}
                      </li>
                    );
                  })}
                  {data.villages.length === 0 && (
                    <li className="text-sm text-on-surface-variant">No village points supplied for this event.</li>
                  )}
                </ul>
              </section>

              <section className="rounded-2xl border border-surface-container-high bg-surface-container-low p-4">
                <h2 className="font-semibold">Reality check</h2>
                {validation ? (
                  <>
                    <p className="mt-2 text-sm">{validation.hits} of {validation.total} later detections inside the fast forecast.</p>
                    {validation.notes && <p className="mt-1 text-xs text-on-surface-variant">{validation.notes}</p>}
                  </>
                ) : (
                  <p className="mt-2 text-sm text-on-surface-variant">
                    No later satellite detections supplied. Validation is unavailable.
                  </p>
                )}
              </section>

              <section className="rounded-2xl border border-primary/30 bg-surface-container-low p-4">
                <h2 className="font-semibold">Model assumptions</h2>
                <p className="mt-2 text-xs leading-relaxed text-on-surface-variant">
                  Uncalibrated demonstration coefficients. Rate = base + wind factor × wind speed (m/s); ellipse length-to-width ratios are explicit assumptions.
                </p>
                <p className="mt-2 font-mono text-[10px] leading-relaxed text-on-surface-variant">
                  Slow: {SPREAD_ASSUMPTIONS.slow.baseRateKmH} + {SPREAD_ASSUMPTIONS.slow.windFactorKmHPerMs}×wind m/s → km/h; ratio {SPREAD_ASSUMPTIONS.slow.lengthWidthRatio}:1<br />
                  Fast: {SPREAD_ASSUMPTIONS.fast.baseRateKmH} + {SPREAD_ASSUMPTIONS.fast.windFactorKmHPerMs}×wind m/s → km/h; ratio {SPREAD_ASSUMPTIONS.fast.lengthWidthRatio}:1
                </p>
              </section>
            </aside>
          </section>
        )}

        <p className="text-center font-mono text-[11px] text-on-surface-variant">
          Coordinates use longitude, latitude (SRID 4326). Data source: {dataSource}.
        </p>
      </main>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-surface-container p-3">
      <p className="font-mono text-[10px] uppercase tracking-wider text-on-surface-variant">{label}</p>
      <p className="mt-1 text-sm font-semibold">{value}</p>
    </div>
  );
}

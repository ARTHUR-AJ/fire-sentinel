"use client";

import dynamic from "next/dynamic";
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import {
  REPLAY_CONFIG,
  buildSegments,
  computeArrivals,
  ellipsesRolling,
  evaluatePasses,
  evaluateWindControl,
  insideAny,
  pickIgnitionPass,
  replayStartMs,
  ringAreaKm2,
  studyAreaKm2,
  toCompass,
  villagesNear,
  windAt,
  type ArrivalInfo,
  type PassResult,
  type WindControl,
} from "./lib/replay";
import type { MapDetection, MapVillage, VillageStatus } from "./components/ReplayMap";
import { applySqlScores, arrivalsFromSql, type AnalysisResult } from "./lib/analysis";
import type { FireEvent, ReplayData, Village, VillageAlert } from "./types";
import "./fire-ui.css";

const ReplayMap = dynamic(() => import("./components/ReplayMap"), {
  ssr: false,
  loading: () => <div className="fs-center">Loading the map…</div>,
});

type DataSource = "database" | "example";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const HORIZON = REPLAY_CONFIG.horizonHours;
const EMPTY_WINDS: ReplayData["wind_hourly"] = [];

/** Postgres sends bigint ids as strings. Turn them into numbers so === comparisons work everywhere. */
function normalizeReplay(payload: ReplayData): ReplayData {
  return {
    ...payload,
    detections: payload.detections.map((d) => ({ ...d, id: Number(d.id) })),
    villages: payload.villages.map((v) => ({ ...v, id: Number(v.id) })),
    village_alerts: payload.village_alerts.map((a) => ({ ...a, village_id: Number(a.village_id) })),
  };
}

/** Malawi time (CAT, UTC+2) from a UTC millisecond value. */
function clockParts(ms: number): { day: string; time: string } {
  const d = new Date(ms + 2 * 3_600_000);
  return {
    day: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`,
    time: `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`,
  };
}
function clock(ms: number): string {
  const { day, time } = clockParts(ms);
  return `${day}, ${time} CAT`;
}

const fmtH = (hours: number) => (Number.isInteger(hours) ? String(hours) : hours.toFixed(1));
const quarter = (hours: number) => Math.min(HORIZON, Math.ceil(hours * 4) / 4);
const pct = (hours: number) => `${(Math.min(HORIZON, Math.max(0, hours)) / HORIZON) * 100}%`;

function exampleSms(name: string, info: ArrivalInfo): string {
  const when =
    info.maxH === null
      ? `as early as ${fmtH(info.minH)} hours after the first detection`
      : `between ${fmtH(info.minH)} and ${fmtH(info.maxH)} hours after the first detection`;
  return `FIRE ALERT (example): A fire was detected ${info.distanceKm.toFixed(1)} km ${info.fireDirection} of ${name}. Model estimate: it could reach your area ${when}. Stay alert and follow local authorities.`;
}

interface QueueItem {
  village: Village;
  info: ArrivalInfo;
  status: VillageStatus;
}

interface StoryStep {
  t: number;
  hold: number;
  text: string;
}

export default function FireSentinelApp() {
  const [events, setEvents] = useState<FireEvent[]>([]);
  const [eventId, setEventId] = useState<number | null>(null);
  const [data, setData] = useState<ReplayData | null>(null);
  const [dataSource, setDataSource] = useState<DataSource>("example");
  const [error, setError] = useState<string | null>(null);
  const [t, setT] = useState(0); // hours since the first detection
  const [isPlaying, setIsPlaying] = useState(false);
  const [story, setStory] = useState<{ index: number } | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [savingVillage, setSavingVillage] = useState<number | null>(null);
  const [alertStatus, setAlertStatus] = useState<Record<number, string>>({});
  const [analysis, setAnalysis] = useState<AnalysisResult | null>(null);
  const [analysisStatus, setAnalysisStatus] = useState<"idle" | "running" | "done" | "failed">("idle");
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  const [fitSignal, setFitSignal] = useState(0);
  // Panels slide away when the mouse leaves them, unless locked. Locked is the safe default for presenting.
  const [pinned, setPinned] = useState({ left: true, right: true, dock: true });
  const togglePin = (key: "left" | "right" | "dock") => setPinned((current) => ({ ...current, [key]: !current[key] }));
  // Detections from later satellite passes stay off the map until the person asks for them (by pass number).
  const [shownPasses, setShownPasses] = useState<Record<number, boolean>>({});

  /* ------------------------------------------------------------ loading */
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
    setT(0);
    setIsPlaying(false);
    setStory(null);
    setSelectedId(null);
    fetch(`/api/replay?event_id=${eventId}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "Could not load the replay.");
        setData(normalizeReplay(payload as ReplayData));
        setDataSource(response.headers.get("X-Data-Source") === "database" ? "database" : "example");
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setError(reason instanceof Error ? reason.message : "Could not load the replay.");
      });
    return () => controller.abort();
  }, [eventId]);

  /* ------------------------------------------------------------ database analysis (PostGIS) */
  const loadedEventId = data?.event.id ?? null;
  useEffect(() => {
    if (loadedEventId === null) return;
    const controller = new AbortController();
    setAnalysis(null);
    setAnalysisError(null);
    setAnalysisStatus("running");
    fetch(`/api/analysis?event_id=${loadedEventId}`, { method: "POST", signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) throw new Error(payload.error ?? "The analysis failed.");
        setAnalysis(payload as AnalysisResult);
        setAnalysisStatus("done");
      })
      .catch((reason: unknown) => {
        if (reason instanceof DOMException && reason.name === "AbortError") return;
        setAnalysisError(reason instanceof Error ? reason.message : "The analysis failed.");
        setAnalysisStatus("failed");
      });
    return () => controller.abort();
  }, [loadedEventId]);

  /* ------------------------------------------------------------ model (computed in the browser from real data) */
  const winds = useMemo(() => data?.wind_hourly ?? EMPTY_WINDS, [data]);
  const ignitions = useMemo(() => (data ? pickIgnitionPass(data.detections) : []), [data]);
  const startMs = useMemo(() => replayStartMs(ignitions), [ignitions]);
  // One forecast run per satellite pass: each pass restarts the forecast from the fires it saw.
  const segments = useMemo(() => buildSegments(data?.detections ?? [], ignitions, startMs), [data, ignitions, startMs]);
  const nowMs = startMs + t * 3_600_000;

  const nearVillages = useMemo(() => (data ? villagesNear(data.villages, ignitions) : []), [data, ignitions]);
  // The browser works the numbers out first, so the page works even if the database step fails.
  // When PostGIS has scored the saved forecasts, its numbers replace these.
  const browserArrivals = useMemo(
    () => computeArrivals(nearVillages, ignitions, winds, startMs, segments),
    [nearVillages, ignitions, winds, startMs, segments],
  );
  const browserPasses = useMemo(
    () => evaluatePasses(data?.detections ?? [], ignitions, winds, startMs),
    [data, ignitions, winds, startMs],
  );
  const arrivals = useMemo(
    () => (analysis ? arrivalsFromSql(analysis.arrivals, ignitions) : browserArrivals),
    [analysis, ignitions, browserArrivals],
  );
  const passes = useMemo(
    () => (analysis ? applySqlScores(browserPasses, analysis.detection_scores) : browserPasses),
    [analysis, browserPasses],
  );

  const controls = useMemo(
    () => evaluateWindControl(passes, ignitions, winds, startMs, segments),
    [passes, ignitions, winds, startMs, segments],
  );

  const fastShapes = useMemo(() => ellipsesRolling(segments, winds, t, "fast"), [segments, winds, t]);
  const slowShapes = useMemo(() => ellipsesRolling(segments, winds, t, "slow"), [segments, winds, t]);
  const fastRings = useMemo(() => fastShapes.map((shape) => shape.ring), [fastShapes]);
  const slowRings = useMemo(() => slowShapes.map((shape) => shape.ring), [slowShapes]);
  // Adding up the rings counts overlaps twice. When the database has measured the merged shapes, use those.
  const ringSumKm2 = fastRings.reduce((sum, ring) => sum + ringAreaKm2(ring), 0);
  const fastAreaKm2 = useMemo(() => {
    const rows = analysis?.forecast_areas?.filter((row) => row.scenario === "fast") ?? [];
    if (rows.length === 0 || t === 0) return ringSumKm2;
    const nearest = rows.reduce((best, row) => (Math.abs(row.hours - t) < Math.abs(best.hours - t) ? row : best));
    return nearest.area_km2;
  }, [analysis, t, ringSumKm2]);

  const queue: QueueItem[] = useMemo(() => {
    const items: QueueItem[] = [];
    for (const village of nearVillages) {
      const info = arrivals.get(village.id);
      if (!info) continue;
      const here: [number, number] = [village.lng, village.lat];
      const status: VillageStatus = insideAny(here, slowRings) ? "warning" : insideAny(here, fastRings) ? "watch" : "safe";
      items.push({ village, info, status });
    }
    return items.sort((a, b) => a.info.minH - b.info.minH);
  }, [nearVillages, arrivals, fastRings, slowRings]);

  const chosenId = selectedId ?? queue[0]?.village.id ?? null;

  const mapVillages: MapVillage[] = useMemo(() => {
    const queued = new Map(queue.map((item) => [item.village.id, item.status]));
    return nearVillages.map((village) => ({
      id: village.id,
      name: village.name,
      lat: village.lat,
      lng: village.lng,
      status: queued.get(village.id) ?? "safe",
      selected: village.id === chosenId,
    }));
  }, [nearVillages, queue, chosenId]);

  const mapDetections: MapDetection[] = useMemo(() => {
    const items: MapDetection[] = ignitions.map((d) => ({
      id: d.id,
      lat: d.lat,
      lng: d.lng,
      kind: "ignition",
      label: `Starting fire, seen by satellite at ${clock(new Date(d.detected_at).getTime())}`,
    }));
    for (const [passIndex, pass] of passes.entries()) {
      if (!shownPasses[passIndex]) continue;
      for (const check of pass.detections) {
        if (new Date(check.detectedAt).getTime() > nowMs) continue;
        items.push({
          id: check.id,
          lat: check.lat,
          lng: check.lng,
          kind: check.hitFast ? "hit" : "miss",
          label: `${check.hitFast ? "Inside" : "Outside"} the fast forecast, ${check.nearestIgnitionKm.toFixed(1)} km from the nearest starting fire`,
        });
      }
    }
    return items;
  }, [ignitions, passes, nowMs, shownPasses]);

  const bounds = useMemo((): [[number, number], [number, number]] | null => {
    const points = [
      ...ignitions.map((d) => [d.lat, d.lng] as [number, number]),
      ...passes.flatMap((pass) => pass.detections.map((c) => [c.lat, c.lng] as [number, number])),
    ];
    if (points.length === 0) return null;
    const lats = points.map((p) => p[0]);
    const lngs = points.map((p) => p[1]);
    return [
      [Math.min(...lats) - 0.04, Math.min(...lngs) - 0.04],
      [Math.max(...lats) + 0.04, Math.max(...lngs) + 0.04],
    ];
  }, [ignitions, passes]);

  // A 5-point outline is just a bounding box, not a real reserve boundary, so don't draw it.
  const reserveRing = data?.reserve?.geom.coordinates?.[0];
  const showReserve = Array.isArray(reserveRing) && reserveRing.length > 8;

  const wind = windAt(winds, nowMs);
  const windToward = wind ? (wind.direction_deg + 180) % 360 : null;
  const selected = queue.find((item) => item.village.id === chosenId);
  // The message is always built from the current analysis, never from old rows in the database.
  // A saved alert only counts as "already saved" if it says exactly the same thing.
  const smsMessage = selected ? exampleSms(selected.village.name ?? "your area", selected.info) : null;
  const savedAlert =
    selected && smsMessage
      ? data?.village_alerts.find((a) => a.village_id === selected.village.id && a.message === smsMessage)
      : undefined;

  /* ------------------------------------------------------------ story mode (auto-plays the demo) */
  const storySteps: StoryStep[] = useMemo(() => {
    if (ignitions.length === 0) return [];
    const steps: StoryStep[] = [
      {
        t: 0,
        hold: 5000,
        text: `${clock(startMs)}: NASA's satellite sees ${ignitions.length} fire${ignitions.length > 1 ? "s" : ""}. Each dot is a pixel of about 375 m.`,
      },
    ];
    const w0 = windAt(winds, startMs);
    if (w0) {
      steps.push({
        t: 6,
        hold: 5000,
        text: `The wind blows from the ${toCompass(w0.direction_deg)}, so fire is pushed toward the ${toCompass(w0.direction_deg + 180)}. Orange is the fast case, dashed blue the slow case.`,
      });
    }
    const first = [...arrivals.entries()].sort((a, b) => a[1].minH - b[1].minH)[0];
    const firstVillage = first ? nearVillages.find((v) => v.id === first[0]) : undefined;
    if (first && firstVillage) {
      steps.push({
        t: quarter(first[1].minH),
        hold: 6000,
        text: `${firstVillage.name ?? "A settlement"} is the first village inside the fast zone, ${first[1].distanceKm.toFixed(1)} km ${first[1].fireDirection} of a fire. A simulated SMS would go out now.`,
      });
    }
    const pass = passes[0];
    if (pass) {
      steps.push({
        t: quarter(pass.hours),
        hold: 9000,
        text: `The next satellite pass: the fast forecast catches ${pass.hitsFast} of ${pass.total} new detections, but it covers ${pass.fastAreaKm2.toFixed(0)} km², ${((pass.fastAreaKm2 / studyAreaKm2()) * 100).toFixed(0)}% of the area we searched. The slow forecast catches ${pass.hitsSlow} in only ${((pass.slowAreaKm2 / studyAreaKm2()) * 100).toFixed(0)}%.`,
      });
    }
    return steps.sort((a, b) => a.t - b.t);
  }, [ignitions, startMs, winds, arrivals, nearVillages, passes]);

  const currentStep = story ? storySteps[story.index] : undefined;

  useEffect(() => {
    if (!story) return;
    if (!currentStep) {
      setStory(null);
      return;
    }
    const mover = window.setInterval(() => {
      setT((current) => (current < currentStep.t ? Math.min(currentStep.t, current + 0.25) : current));
    }, 100);
    return () => window.clearInterval(mover);
  }, [story, currentStep]);

  useEffect(() => {
    if (!story || !currentStep || t < currentStep.t) return;
    const wait = window.setTimeout(() => setStory({ index: story.index + 1 }), currentStep.hold);
    return () => window.clearTimeout(wait);
  }, [t, story, currentStep]);

  /* ------------------------------------------------------------ normal playback */
  useEffect(() => {
    if (!isPlaying) return;
    const timer = window.setInterval(() => {
      setT((current) => Math.min(HORIZON, current + 0.25));
    }, 120);
    return () => window.clearInterval(timer);
  }, [isPlaying]);

  useEffect(() => {
    if (isPlaying && t >= HORIZON) setIsPlaying(false);
  }, [t, isPlaying]);

  function jumpTo(hours: number) {
    setStory(null);
    setIsPlaying(false);
    setT(hours);
  }

  function startStory() {
    setIsPlaying(false);
    setT(0);
    setStory({ index: 0 });
  }

  async function saveSimulatedAlert(item: QueueItem, message: string) {
    if (!data) return;
    const villageId = item.village.id;
    const alert: VillageAlert = {
      village_id: villageId,
      window_min_h: item.info.minH,
      window_max_h: item.info.maxH ?? HORIZON,
      message,
    };
    setSavingVillage(villageId);
    setAlertStatus((current) => ({ ...current, [villageId]: "Saving…" }));
    try {
      const response = await fetch("/api/alerts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ event_id: data.event.id, ...alert }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "Could not save the alert.");
      setData((current) =>
        current ? { ...current, village_alerts: [payload as VillageAlert, ...current.village_alerts] } : current,
      );
      setAlertStatus((current) => ({ ...current, [villageId]: "Saved to the database as a simulated alert." }));
    } catch (reason) {
      setAlertStatus((current) => ({
        ...current,
        [villageId]: reason instanceof Error ? reason.message : "Could not save the alert.",
      }));
    } finally {
      setSavingVillage(null);
    }
  }

  const eventName = events.find((event) => event.id === eventId)?.name ?? data?.event.name ?? "Fire replay";
  const villagesInZone = queue.filter((item) => item.status !== "safe").length;
  const now = clockParts(nowMs);

  /* ------------------------------------------------------------ states without data */
  if (!data || ignitions.length === 0) {
    return (
      <div className="fs">
        <div className="fs-center">
          <div>
            <h1>Fire Sentinel Lite</h1>
            <p>
              {error
                ? `${error} Check that the database connection works, then reload.`
                : !data
                  ? "Loading the replay…"
                  : "This event has no satellite detections, so there is nothing to replay."}
            </p>
          </div>
        </div>
      </div>
    );
  }

  const passTicks = passes.map((pass, index) => ({
    hours: quarter(pass.hours),
    title: index === 0 ? "Next satellite pass" : "Later pass",
    detail: `+${pass.hours.toFixed(1)} h`,
  }));

  return (
    <div className={`fs${pinned.dock ? "" : " fs-dock-free"}`}>
      <div className="fs-map">
        <ReplayMap
          reserve={showReserve ? data.reserve : null}
          fastRings={fastRings}
          slowRings={slowRings}
          detections={mapDetections}
          villages={mapVillages}
          bounds={bounds}
          fitSignal={fitSignal}
          onSelectVillage={setSelectedId}
        />
      </div>

      <p className="fs-pill fs-panel">
        {dataSource === "database" ? "A replay of a past fire, not live monitoring." : "Example data, not live."}
      </p>

      {/* ---------------- left: the villages ---------------- */}
      <aside className={`fs-left fs-panel fs-auto${pinned.left ? " is-pinned" : ""}`}>
        <PinButton pinned={pinned.left} label="left" onToggle={() => togglePin("left")} />
        <div className="fs-brand">
          <h1>Fire Sentinel Lite</h1>
          <p>{eventName}</p>
          {events.length > 1 && (
            <select
              aria-label="Choose a fire event"
              value={eventId ?? ""}
              onChange={(event) => setEventId(Number(event.target.value))}
            >
              {events.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          )}
          <div className="fs-actions">
            <button type="button" className="fs-story" onClick={startStory}>
              <span aria-hidden>▶</span> Play the story
            </button>
            <button type="button" className="fs-ghost" onClick={() => setFitSignal((n) => n + 1)}>
              Show all fires
            </button>
          </div>
        </div>

        <div className="fs-stats">
          <div className="fs-stat">
            <strong>{ignitions.length}</strong>
            <span>fires at the start</span>
          </div>
          <div className="fs-stat">
            <strong>{t === 0 ? "0" : fastAreaKm2.toFixed(0)}</strong>
            <span>km² in the fast forecast</span>
          </div>
          <div className="fs-stat">
            <strong>
              {villagesInZone}
              <small style={{ fontSize: 14, color: "var(--muted)", fontWeight: 500 }}> of {queue.length}</small>
            </strong>
            <span>villages inside it</span>
          </div>
        </div>

        <div className="fs-list-head">
          <h2>Villages the fire could reach</h2>
          <span>soonest first</span>
        </div>
        <ul className="fs-list">
          {queue.slice(0, 20).map((item) => {
            const remaining = item.info.minH - t;
            const open = item.info.maxH === null;
            const barStyle = {
              "--a": pct(item.info.minH),
              "--w": `${(((item.info.maxH ?? HORIZON) - item.info.minH) / HORIZON) * 100}%`,
              "--n": pct(t),
            } as CSSProperties;
            return (
              <li key={item.village.id}>
                <button
                  type="button"
                  className="fs-row"
                  aria-pressed={item.village.id === chosenId}
                  onClick={() => setSelectedId(item.village.id)}
                >
                  <span className="fs-row-top">
                    <span className="fs-row-name">{item.village.name ?? "Unnamed settlement"}</span>
                    <span className={`fs-chip ${item.status}`}>
                      {item.status === "warning" ? "Warning" : item.status === "watch" ? "Watch" : "Not yet"}
                    </span>
                  </span>
                  <span className="fs-row-sub" style={{ display: "block" }}>
                    {item.info.distanceKm.toFixed(1)} km {item.info.fireDirection} of the nearest fire
                  </span>
                  <span className="fs-bar" style={barStyle} aria-hidden>
                    <span className={`fs-bar-win${open ? " open" : ""}`} />
                    <span className="fs-bar-now" />
                  </span>
                  <span className="fs-row-time" style={{ display: "block" }}>
                    {remaining > 0
                      ? `Fast case arrives in ${remaining.toFixed(1)} h`
                      : item.status === "warning"
                        ? "Inside even the slow zone"
                        : "Inside the fast zone now"}
                    {open ? ", slow case not within 36 h" : `, slow case at ${fmtH(item.info.maxH ?? 0)} h`}
                  </span>
                </button>
              </li>
            );
          })}
          {queue.length === 0 && (
            <li className="fs-empty">No village is reached within {HORIZON} hours in this replay.</li>
          )}
          {queue.length > 20 && <li className="fs-muted">And {queue.length - 20} more further down the list.</li>}
        </ul>

        <p className="fs-foot">
          Satellite pixels are about 375 m and passes come about every 12 hours. The spread model is an uncalibrated
          estimate, and every alert message is simulated and never sent.
          {analysisStatus === "failed" && analysisError && (
            <span className="fs-error"> {analysisError}</span>
          )}
        </p>
      </aside>

      {/* ---------------- right: reality check and SMS ---------------- */}
      <div className={`fs-right fs-auto${pinned.right ? " is-pinned" : ""}`}>
        <PinButton pinned={pinned.right} label="right" onToggle={() => togglePin("right")} />
        <section className="fs-card fs-panel">
          <h2>Forecast against the next satellite pass</h2>
          <p className="fs-source">
            {analysisStatus === "done"
              ? "Scored in the database with PostGIS: ST_DWithin on the saved forecast shapes."
              : analysisStatus === "running"
                ? "Scoring in the database…"
                : "Scored in the browser. The database scoring is not available."}
          </p>
          {REPLAY_CONFIG.reseedAtEachPass && passes.length > 0 && (
            <p className="fs-muted">
              Rolling forecast: at each satellite pass the forecast restarts from the fires that pass saw, and the next pass is its test.
            </p>
          )}
          {passes.length === 0 ? (
            <p className="fs-muted">
              No satellite pass between +{REPLAY_CONFIG.validationMinHours} h and +{HORIZON} h, so this forecast cannot be checked.
            </p>
          ) : (
            passes.map((pass, index) => (
              <PassBlock
                key={pass.detectedAt}
                pass={pass}
                control={controls[index]}
                revealed={t >= pass.hours}
                onReveal={() => {
                  jumpTo(quarter(pass.hours));
                  setShownPasses((current) => ({ ...current, [index]: true }));
                }}
                showOnMap={Boolean(shownPasses[index])}
                onToggleMap={() => setShownPasses((current) => ({ ...current, [index]: !current[index] }))}
              />
            ))
          )}
          <p className="fs-muted" style={{ marginTop: 12 }}>
            A detection within {REPLAY_CONFIG.pixelToleranceM} m (one satellite pixel) of the forecast counts as inside. New fires far from every starting fire cannot be predicted.
          </p>
          <div className="fs-legend" aria-label="Map key">
            <span><i style={{ background: "#ff7a2f" }} />Starting fire</span>
            <span><i style={{ background: "#5fd38d" }} />In forecast</span>
            <span><i style={{ background: "#e879f9" }} />Not in forecast</span>
            <span><i style={{ background: "#ff5a4d" }} />Warning</span>
            <span><i style={{ background: "#fcc34a" }} />Watch</span>
            <span><i style={{ background: "transparent", border: "2px dashed #7fd8ee" }} />Slow case</span>
          </div>
        </section>

        {selected && smsMessage && (
          <section className="fs-card fs-panel">
            <h2>Message to {selected.village.name ?? "the village"}</h2>
            <div className="fs-phone">
              <div className="fs-phone-to">Text message</div>
              <p className="fs-bubble">{smsMessage}</p>
              <p className="fs-sim">Simulated. Never sent.</p>
            </div>
            {!savedAlert && (
              <button
                type="button"
                className="fs-link"
                disabled={savingVillage === selected.village.id}
                onClick={() => saveSimulatedAlert(selected, smsMessage)}
              >
                {savingVillage === selected.village.id ? "Saving…" : "Save this simulated alert"}
              </button>
            )}
            {alertStatus[selected.village.id] && (
              <p role="status" className="fs-muted" style={{ marginTop: 8 }}>
                {alertStatus[selected.village.id]}
              </p>
            )}
          </section>
        )}
      </div>

      {currentStep && (
        <div className="fs-caption" role="status">
          {currentStep.text}
          <div className="fs-dots" aria-hidden>
            {storySteps.map((step, index) => (
              <i key={`${step.t}-${index}`} className={index === story?.index ? "on" : ""} />
            ))}
          </div>
        </div>
      )}

      {/* ---------------- bottom: the timeline ---------------- */}
      <footer className={`fs-dock fs-panel fs-auto${pinned.dock ? " is-pinned" : ""}`}>
        <PinButton pinned={pinned.dock} label="bottom" onToggle={() => togglePin("dock")} />
        <div className="fs-dock-left">
          <button
            type="button"
            className="fs-play"
            aria-label={isPlaying ? "Pause" : t >= HORIZON ? "Replay from the start" : "Play"}
            onClick={() => {
              setStory(null);
              if (t >= HORIZON) setT(0);
              setIsPlaying((playing) => !playing);
            }}
          >
            {isPlaying ? "❚❚" : "▶"}
          </button>
          <div className="fs-time">
            <strong>
              {now.day}, {now.time}
            </strong>
            <span>
              {t === 0 ? "First satellite detection" : `${t.toFixed(1)} hours after the first detection`} (Malawi time)
            </span>
          </div>
        </div>

        <div className="fs-track">
          <input
            className="fs-scrub"
            type="range"
            min={0}
            max={HORIZON}
            step={0.25}
            value={t}
            aria-label="Hours since the first detection"
            style={{ "--p": pct(t) } as CSSProperties}
            onChange={(event) => jumpTo(Number(event.target.value))}
          />
          <div className="fs-ticks">
            <button type="button" className="fs-tick" style={{ "--f": 0 } as CSSProperties} onClick={() => jumpTo(0)}>
              <b>Start</b>
              <span>first detection</span>
            </button>
            {passTicks.map((tick) => (
              <button
                key={tick.hours}
                type="button"
                className="fs-tick"
                style={{ "--f": tick.hours / HORIZON } as CSSProperties}
                onClick={() => jumpTo(tick.hours)}
              >
                <b>{tick.title}</b>
                <span>{tick.detail}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="fs-wind">
          {wind && windToward !== null ? (
            <>
              <svg width="44" height="44" viewBox="0 0 44 44" aria-hidden>
                <circle cx="22" cy="22" r="20" fill="none" stroke="rgba(255,255,255,0.18)" />
                <g style={{ transform: `rotate(${windToward}deg)`, transformOrigin: "22px 22px" }}>
                  <path d="M22 6 L30 32 L22 26 L14 32 Z" fill="#ff7a2f" />
                </g>
              </svg>
              <div>
                <strong>Fire pushed toward {toCompass(windToward)}</strong>
                <span>
                  Wind from {toCompass(wind.direction_deg)}, {wind.speed_ms.toFixed(1)} m/s
                </span>
              </div>
            </>
          ) : (
            <span>No wind data.</span>
          )}
        </div>
      </footer>
    </div>
  );
}

/** One honest sentence per scenario: wind-shaped forecast against its equal-area circle. */
function compareWithCircle(name: string, wind: number, circle: number): string {
  if (wind > circle) return `${name}: wind shape ${wind}, circle ${circle}. The wind shape caught more.`;
  if (wind === circle) return `${name}: both caught ${wind}. No difference.`;
  return `${name}: wind shape ${wind}, circle ${circle}. The circle caught more.`;
}

function PinButton({ pinned, label, onToggle }: { pinned: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="fs-pin"
      aria-pressed={pinned}
      aria-label={pinned ? `Unlock the ${label} panel so it hides when the mouse leaves` : `Lock the ${label} panel open`}
      title={pinned ? "Locked open. Click to let it hide." : "Hides when the mouse leaves. Click to lock it open."}
      onClick={onToggle}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        {pinned ? <path d="M8 11V8a4 4 0 0 1 8 0v3" /> : <path d="M8 11V8a4 4 0 0 1 7.5-2" />}
      </svg>
    </button>
  );
}

function PassBlock({
  pass,
  control,
  revealed,
  onReveal,
  showOnMap,
  onToggleMap,
}: {
  pass: PassResult;
  control: WindControl | undefined;
  revealed: boolean;
  onReveal: () => void;
  showOnMap: boolean;
  onToggleMap: () => void;
}) {
  const when = `${clock(new Date(pass.detectedAt).getTime())}, +${pass.hours.toFixed(1)} h`;
  const box = studyAreaKm2();
  const fastShare = ((pass.fastAreaKm2 / box) * 100).toFixed(0);
  const slowShare = ((pass.slowAreaKm2 / box) * 100).toFixed(0);
  if (!revealed) {
    return (
      <div className="fs-pass">
        <p className="fs-pass-when">Satellite passes again at {when}</p>
        <p className="fs-muted">The result stays hidden until the replay reaches that time.</p>
        <button type="button" className="fs-link" onClick={onReveal}>
          Skip to the pass
        </button>
      </div>
    );
  }
  return (
    <div className="fs-pass in">
      <p className="fs-pass-when">Satellite pass at {when}</p>
      <p className="fs-big">
        {pass.hitsFast}
        <small> of {pass.total}</small>
      </p>
      <p>new detections landed inside the fast forecast. Inside the slow forecast: {pass.hitsSlow} of {pass.total}.</p>
      <button type="button" className="fs-link" aria-pressed={showOnMap} onClick={onToggleMap}>
        {showOnMap ? "Hide these detections on the map" : "Show these detections on the map"}
      </button>
      <p className="fs-muted" style={{ marginTop: 8 }}>
        Fast forecast: {pass.fastAreaKm2.toFixed(0)} km², {fastShare}% of the {box.toFixed(0)} km² we searched. Slow forecast:{" "}
        {pass.slowAreaKm2.toFixed(0)} km², {slowShare}%. Placed at random, they would catch about {(pass.total * (pass.fastAreaKm2 / box)).toFixed(1)} and{" "}
        {(pass.total * (pass.slowAreaKm2 / box)).toFixed(1)} of {pass.total}. A wide forecast catches a lot by chance, so judge the score against that.
      </p>
      {control && (
        <p className="fs-muted" style={{ marginTop: 8 }}>
          Wind test, against plain circles of the same areas with no wind.{" "}
          {compareWithCircle("Fast", pass.hitsFast, control.hitsFast)} {compareWithCircle("Slow", pass.hitsSlow, control.hitsSlow)}
        </p>
      )}
    </div>
  );
}

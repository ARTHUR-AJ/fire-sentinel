"""Load source CSVs and a reserve GeoJSON outline into PostGIS.

The loader does not invent reserve geometry or event observations. Provide the
boundary and fetched CSVs explicitly. FIRMS timestamps are stored as UTC.
"""

from __future__ import annotations

import argparse
import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pandas as pd
import psycopg
from dotenv import load_dotenv


SCHEMA_PATH = Path(__file__).resolve().parent.parent / "db" / "schema.sql"
FIRMS_COLUMNS = {
    "latitude",
    "longitude",
    "acq_date",
    "acq_time",
    "confidence",
    "frp",
    "satellite",
}


def read_polygon_geojson(path: Path) -> str:
    document = json.loads(path.read_text(encoding="utf-8"))
    geometry: dict[str, Any] = document.get("geometry", document)
    if document.get("type") == "FeatureCollection":
        raise ValueError("Provide one Polygon feature, not a FeatureCollection.")
    if geometry.get("type") != "Polygon":
        raise ValueError("Reserve outline must be a GeoJSON Polygon in longitude, latitude order.")
    return json.dumps(geometry)


def parse_firms_time(acq_date: Any, acq_time: Any) -> datetime:
    date_part = str(acq_date).strip()
    time_part = str(acq_time).strip()
    if time_part.endswith(".0"):
        time_part = time_part[:-2]
    time_part = time_part.zfill(4)
    if len(time_part) != 4 or not time_part.isdigit():
        raise ValueError(f"Invalid FIRMS acq_time value: {acq_time!r}")
    parsed = datetime.strptime(f"{date_part} {time_part}", "%Y-%m-%d %H%M")
    return parsed.replace(tzinfo=timezone.utc)


def require_columns(frame: pd.DataFrame, required: set[str], label: str) -> None:
    missing = required - set(frame.columns)
    if missing:
        raise ValueError(f"{label} is missing required columns: {', '.join(sorted(missing))}")


def ensure_schema(conn: psycopg.Connection[Any]) -> None:
    conn.execute(SCHEMA_PATH.read_text(encoding="utf-8"), prepare=False)


def upsert_reserve(conn: psycopg.Connection[Any], name: str, geometry_json: str) -> int:
    row = conn.execute(
        """
        INSERT INTO reserves (name, geom)
        VALUES (%s, ST_SetSRID(ST_GeomFromGeoJSON(%s), 4326))
        ON CONFLICT (name) DO UPDATE SET geom = EXCLUDED.geom
        RETURNING id
        """,
        (name, geometry_json),
    ).fetchone()
    return int(row[0])


def upsert_event(
    conn: psycopg.Connection[Any], reserve_id: int, name: str, started_at: datetime
) -> int:
    row = conn.execute(
        """
        INSERT INTO fire_events (name, reserve_id, started_at)
        VALUES (%s, %s, %s)
        ON CONFLICT (reserve_id, name, started_at) DO UPDATE SET name = EXCLUDED.name
        RETURNING id
        """,
        (name, reserve_id, started_at),
    ).fetchone()
    return int(row[0])


def replace_detections(conn: psycopg.Connection[Any], event_id: int, csv_path: Path) -> int:
    frame = pd.read_csv(csv_path, dtype={"acq_time": "string"})
    require_columns(frame, FIRMS_COLUMNS, "FIRMS CSV")
    conn.execute("DELETE FROM fire_detections WHERE event_id = %s", (event_id,))

    inserted = 0
    for row in frame.to_dict(orient="records"):
        values = (
            event_id,
            parse_firms_time(row["acq_date"], row["acq_time"]),
            float(row["longitude"]),
            float(row["latitude"]),
            str(row["confidence"]).strip(),
            float(row["frp"]),
            str(row["satellite"]).strip(),
        )
        conn.execute(
            """
            INSERT INTO fire_detections
              (event_id, detected_at, geom, confidence, frp, satellite)
            VALUES (%s, %s, ST_SetSRID(ST_MakePoint(%s, %s), 4326), %s, %s, %s)
            """,
            values,
        )
        inserted += 1
    return inserted


def upsert_villages(conn: psycopg.Connection[Any], csv_path: Path) -> int:
    frame = pd.read_csv(csv_path)
    require_columns(frame, {"osm_id", "name", "lat", "lon"}, "OSM village CSV")
    inserted = 0
    for row in frame.to_dict(orient="records"):
        if pd.isna(row["osm_id"]) or pd.isna(row["name"]):
            continue
        conn.execute(
            """
            INSERT INTO villages (name, geom, osm_id)
            VALUES (%s, ST_SetSRID(ST_MakePoint(%s, %s), 4326), %s)
            ON CONFLICT (osm_id) DO UPDATE
              SET name = EXCLUDED.name, geom = EXCLUDED.geom
            """,
            (str(row["name"]), float(row["lon"]), float(row["lat"]), int(row["osm_id"])),
        )
        inserted += 1
    return inserted


def replace_wind(conn: psycopg.Connection[Any], event_id: int, csv_path: Path) -> int:
    frame = pd.read_csv(csv_path)
    require_columns(frame, {"ts", "speed_ms", "direction_deg"}, "Open-Meteo wind CSV")
    conn.execute("DELETE FROM wind_hourly WHERE event_id = %s", (event_id,))
    inserted = 0
    for row in frame.to_dict(orient="records"):
        direction_from = float(row["direction_deg"]) % 360.0
        conn.execute(
            """
            INSERT INTO wind_hourly (event_id, ts, speed_ms, direction_deg)
            VALUES (%s, %s, %s, %s)
            """,
            (event_id, row["ts"], float(row["speed_ms"]), direction_from),
        )
        inserted += 1
    return inserted


def main() -> None:
    load_dotenv()
    parser = argparse.ArgumentParser(description="Load a historical fire event into PostGIS.")
    parser.add_argument("--init-schema", action="store_true", help="Apply db/schema.sql first")
    parser.add_argument("--reserve-name", required=True)
    parser.add_argument("--reserve-geojson", required=True, type=Path)
    parser.add_argument("--event-name", required=True)
    parser.add_argument("--started-at", required=True, help="ISO 8601 timestamp with timezone")
    parser.add_argument("--firms", required=True, type=Path, help="Fetched FIRMS CSV")
    parser.add_argument("--villages", required=True, type=Path, help="Fetched OSM CSV")
    parser.add_argument("--wind", required=True, type=Path, help="Fetched Open-Meteo CSV")
    args = parser.parse_args()

    database_url = os.getenv("DATABASE_URL", "").strip()
    if not database_url:
        raise RuntimeError("Set DATABASE_URL in your local .env before loading data.")
    started_at = datetime.fromisoformat(args.started_at.replace("Z", "+00:00"))
    if started_at.tzinfo is None:
        raise ValueError("--started-at must include a timezone, for example +00:00.")
    geometry_json = read_polygon_geojson(args.reserve_geojson)

    with psycopg.connect(database_url) as conn:
        with conn.transaction():
            if args.init_schema:
                ensure_schema(conn)
            reserve_id = upsert_reserve(conn, args.reserve_name, geometry_json)
            event_id = upsert_event(conn, reserve_id, args.event_name, started_at)
            detection_count = replace_detections(conn, event_id, args.firms)
            village_count = upsert_villages(conn, args.villages)
            wind_count = replace_wind(conn, event_id, args.wind)

    print(f"Loaded event {event_id}: {detection_count} detections, {village_count} villages, {wind_count} wind rows.")
    print("Reserve geometry was supplied by the caller; confirm its source before presenting it as authoritative.")


if __name__ == "__main__":
    main()

# Python data tools

These scripts fetch raw source data and load it into the PostGIS schema in `db/schema.sql`. They do not make up observations.

## Requirements and secrets

From the repository root, create a virtual environment and install the pinned packages:

```bash
python -m venv .venv
. .venv/bin/activate
pip install -r scripts/requirements.txt
cp .env.example .env
```

Set `FIRMS_MAP_KEY` to your NASA FIRMS key and `DATABASE_URL` to the Supabase Postgres connection string in your local, ignored `.env` file. Never commit that file.

## Direct database loaders

- `fetch_firms.py` fetches FIRMS data and inserts detections into a named event; it can also preview a saved CSV with `--dry-run`.
- `fetch_villages.py` fetches OSM village and hamlet nodes and inserts them into PostGIS.
- `fetch_wind.py` fetches hourly Open-Meteo wind and inserts it for an existing event.

Use the scripts' `--dry-run` options before loading data. The FIRMS API loader accepts 1 to 5 days per request.

## CSV workflow

- `fetch_villages_osm.py` and `fetch_wind_openmeteo.py` export CSV source files.
- `load_postgis.py` checks source headers, requires a real Polygon GeoJSON boundary, creates or reuses the event, and loads detections, villages, and wind from prepared files.

The default Zomba bounding box is a placeholder copied from the project example. Confirm it against the chosen reserve before fetching data for a presentation. FIRMS CSVs must contain `latitude`, `longitude`, `acq_date`, `acq_time`, `confidence`, `frp`, and `satellite`.

Wind direction is the direction the wind blows **from**; fire spread is downwind in the opposite direction. Wind CSV columns use the shared contract names `ts`, `speed_ms`, and `direction_deg`.

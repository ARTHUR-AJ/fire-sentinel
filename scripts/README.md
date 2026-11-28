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

## Tools

- `fetch_firms.py` retrieves the requested FIRMS archive CSV and keeps the source header intact.
- `fetch_villages_osm.py` retrieves named OSM village and hamlet nodes in the configured box.
- `fetch_wind_openmeteo.py` saves hourly timestamps, wind speed in m/s, and direction from north.
- `load_postgis.py` checks source headers, requires a real Polygon GeoJSON boundary, creates or reuses the event, and loads detections, villages, and wind.

The default Zomba bounding box is a placeholder copied from the project example. Confirm it against the chosen reserve before fetching data for a presentation. FIRMS CSVs must contain `latitude`, `longitude`, `acq_date`, `acq_time`, `confidence`, `frp`, and `satellite`.

Wind direction is the direction the wind blows **from**; fire spread is downwind in the opposite direction. Wind CSV columns use the shared contract names `ts`, `speed_ms`, and `direction_deg`.

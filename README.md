# Fire Sentinel Lite

Fire Sentinel Lite is a historical fire replay prototype for a GIS course project. It demonstrates a map, wind-driven slow/fast spread estimates, village arrival windows, saved simulated alerts, and a comparison with later satellite detections.

It is not live monitoring or an official warning system. FIRMS detections are approximate satellite pixels, wind is coarse, and model outputs are estimates. Do not present placeholder examples as measured data.

## Project folders

- `web/` — Next.js App Router, TypeScript, Tailwind, Leaflet/react-leaflet UI and replay API routes.
- `scripts/` — Python source-data fetchers and the PostGIS loader.
- `db/` — PostGIS schema and API SQL functions.
- `docs/` — project brief and shared response/data contract.

## Run the example interface

The interface uses the brief’s illustrative record when Supabase is not configured:

```bash
cd web
cp .env.example .env.local
npm ci
npm run dev
```

Open `http://localhost:3000`. Example data is clearly marked in the page. It is not saved to a database.

## Connect Supabase

1. Create a Supabase project with PostGIS enabled.
2. Apply `db/schema.sql` using the Supabase SQL editor or `psql`.
3. Copy `web/.env.example` to `web/.env.local` and set `SUPABASE_URL` and the server-only `SUPABASE_SERVICE_ROLE_KEY`. Never expose that key with a `NEXT_PUBLIC_` prefix or commit `.env.local`.
4. Insert a reserve boundary, event, and source records using the Python pipeline below.
5. Restart the Next.js dev server. The page will read from the database and identify the source as database data.

The SQL function returns the record groups defined in `docs/DATA_MODEL.md`. The web API only stores simulated alert rows; it does not contact an SMS gateway.

## Fetch and load source data

Use a historical date and a verified reserve boundary. The default Zomba bounding box in the fetch scripts is a project placeholder and must be confirmed before presenting results as observations.

```bash
cp .env.example .env
# Set DATABASE_URL and FIRMS_MAP_KEY in .env
python -m venv .venv
. .venv/bin/activate
pip install -r scripts/requirements.txt
```

Fetch records (FIRMS allows at most 10 days per request):

```bash
python scripts/fetch_firms.py --date YYYY-MM-DD --days 3 --out data/raw/firms.csv
python scripts/fetch_villages_osm.py --out data/raw/villages.csv
python scripts/fetch_wind_openmeteo.py --start YYYY-MM-DD --end YYYY-MM-DD --out data/raw/wind.csv
```

Provide a GeoJSON `Polygon` file for the reserve boundary, then load the event and CSV files:

```bash
python scripts/load_postgis.py \
  --init-schema \
  --reserve-name "Reserve name" \
  --reserve-geojson data/reserve-boundary.geojson \
  --event-name "Historical event name" \
  --started-at "YYYY-MM-DDT00:00:00Z" \
  --firms data/raw/firms.csv \
  --villages data/raw/villages.csv \
  --wind data/raw/wind.csv
```

All geometry is longitude/latitude in EPSG:4326. Wind direction is reported as the direction it blows **from**; spread is downwind in the opposite direction.

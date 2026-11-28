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
3. Copy `web/.env.example` to `web/.env.local` and set `DATABASE_URL`, `SUPABASE_URL`, and the server-only `SUPABASE_SERVICE_ROLE_KEY`. Never expose the service role key with a `NEXT_PUBLIC_` prefix or commit `.env.local`.
4. Insert a reserve boundary, event, and source records using the Python pipeline below.
5. Restart the Next.js dev server. The page will read from the database and identify the source as database data.

The SQL function returns the record groups defined in `docs/DATA_MODEL.md`. The web API only stores simulated alert rows; it does not contact an SMS gateway.

## Fetch and load source data

Use a historical date and a verified reserve boundary. The default Zomba bounding box in the fetch scripts is a project placeholder and must be confirmed before presenting results as observations. The database loaders read `DATABASE_URL` and `FIRMS_MAP_KEY` from the root `.env` or `scripts/.env`.

```bash
cp .env.example .env
# Set DATABASE_URL and FIRMS_MAP_KEY in .env
python -m venv .venv
. .venv/bin/activate
pip install -r scripts/requirements.txt
```

The direct database loaders can preview before writing. Load the fire event first, then use its returned ID for wind:

```bash
python scripts/fetch_firms.py --bbox "west,south,east,north" --start YYYY-MM-DD --days 5 --name "Historical event" --dry-run
python scripts/fetch_firms.py --bbox "west,south,east,north" --start YYYY-MM-DD --days 5 --name "Historical event"
python scripts/fetch_villages.py --bbox "west,south,east,north" --dry-run
python scripts/fetch_wind.py --start YYYY-MM-DD --end YYYY-MM-DD --event-id EVENT_ID --dry-run
```

For a prepared CSV workflow, `fetch_villages_osm.py` and `fetch_wind_openmeteo.py` can export CSV files, which `load_postgis.py` can load along with a FIRMS CSV and GeoJSON `Polygon` reserve boundary. See [scripts/README.md](./scripts/README.md) for details.

Run the app with `DATABASE_URL` set in `web/.env.local`; the Supabase REST API routes also require the two Supabase variables above.

All geometry is longitude/latitude in EPSG:4326. Wind direction is reported as the direction it blows **from**; spread is downwind in the opposite direction.

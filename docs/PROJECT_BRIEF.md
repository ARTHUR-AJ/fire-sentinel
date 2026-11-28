# Fire Sentinel Lite

## Purpose

Fire Sentinel Lite is a university GIS demonstration for replaying one past fire near a Malawi forest reserve. It combines NASA FIRMS satellite detections, coarse hourly wind, villages mapped from OpenStreetMap, and a simple slow/fast spread estimate to show how village arrival windows could be communicated.

This is a historical replay prototype. It is not live monitoring and is not an official warning system.

## Demo flow

1. Show a forest reserve outline and nearby villages.
2. Play a past fire event and reveal satellite detections over time.
3. Read the wind direction and display slow and fast forecast polygons downwind.
4. Identify villages that intersect the fast forecast and show an estimated arrival window.
5. Preview and save a simulated SMS alert. No SMS is sent.
6. Compare forecast polygons with later satellite detections and report the measured hit count.

## Technology

- Web app: Next.js App Router, TypeScript, and Tailwind CSS in `web/`.
- Map: Leaflet and react-leaflet, loaded only in the browser; Turf.js handles spatial checks and model geometry.
- Database: Supabase Postgres with PostGIS.
- Data tools: local Python scripts in `scripts/`; they are not deployed.

## Data sources

- NASA FIRMS archive detections, using a user-provided `FIRMS_MAP_KEY`.
- OpenStreetMap village and hamlet points from Overpass.
- Open-Meteo historical hourly wind.
- A reserve boundary from Protected Planet or OpenStreetMap. If no source is available, provide and label a traced boundary before claiming it is real.

## Method summary

- Use point-in-polygon checks to find villages in a forecast and later detections in a predicted polygon.
- Make a range of wind-aligned elliptical spread forecasts. The rate and shape factors are assumptions and must be shown in code and in the interface.
- Estimate arrival windows from distances along the downwind direction.
- Report validation as observed hits over observed later detections. Do not display an example score as a measured result.

## Honesty requirements

- Satellite detections are approximate pixels of roughly 375 m, not fire perimeters. Satellite passes are roughly 12 hours apart.
- Wind is coarse. The spread model is an estimate and must show a slow/fast range.
- Alerts are simulated and stored for the demonstration; do not connect them to a live messaging gateway.
- Use supplied or fetched data only. Mark assumptions and missing data clearly.

## Project ownership

The front-end owner works in `web/`. Python data scripts and database setup belong to the backend/data owner. Changes to the shared model in `docs/DATA_MODEL.md` must be discussed with the team first.

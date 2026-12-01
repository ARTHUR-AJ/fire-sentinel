# Fire Sentinel Lite data model

**Status:** shared draft contract. Geometry uses SRID 4326 (longitude, latitude). Coordinate values and examples below are placeholders, not observations.

## Tables

| Table | Purpose | Contract columns |
| --- | --- | --- |
| `reserves` | Forest reserve outlines | `id`, `name`, `geom` (Polygon) |
| `fire_events` | The past fire being replayed | `id`, `name`, `reserve_id`, `started_at` |
| `fire_detections` | Satellite detections for an event | `id`, `event_id`, `detected_at`, `geom` (Point), `confidence`, `frp`, `satellite` |
| `villages` | Village points near the reserve | `id`, `name`, `geom` (Point), `osm_id` |
| `wind_hourly` | Wind during the event | `id`, `event_id`, `ts`, `speed_ms`, `direction_deg` |
| `spread_forecasts` | Predicted forecast polygons | `id`, `event_id`, `hours_since_detection`, `scenario` (`slow` or `fast`), `geom` (Polygon) |
| `village_alerts` | Arrival windows and simulated messages | `id`, `event_id`, `village_id`, `window_min_h`, `window_max_h`, `message`, `created_at` |
| `validation_results` | Comparison with later detections | `id`, `event_id`, `hits`, `total`, `notes` |

FIRMS CSV fields are `latitude`, `longitude`, `acq_date`, `acq_time`, `confidence`, `frp`, and `satellite`. The loader must inspect and validate the CSV header before inserting rows.

## API record shapes

The API presents point geometries as `lat`/`lng` and polygons as GeoJSON `geometry`; these are response shapes, not database column names.

## Mock examples (GeoJSON-style)

Fire detection:
```json
{ "id": 1, "detected_at": "2025-09-14T10:42:00Z", "lat": -15.35, "lng": 35.30,
  "confidence": "nominal", "frp": 4.2, "satellite": "VIIRS" }
```

Village:
```json
{ "id": 7, "name": "Example Village", "lat": -15.40, "lng": 35.36 }
```

Wind (one hour):
```json
{ "ts": "2025-09-14T11:00:00Z", "speed_ms": 4.5, "direction_deg": 120 }
```

Forecast ellipse (one hour, one scenario):
```json
{ "hours_since_detection": 3, "scenario": "fast",
  "geometry": { "type": "Polygon", "coordinates": [[[35.30,-15.35],[35.34,-15.37],[35.38,-15.36],[35.30,-15.35]]] } }
```

Village alert:
```json
{ "village_id": 7, "window_min_h": 2, "window_max_h": 5,
  "message": "Fire detected 8 km upwind. Likely to reach you in 2 to 5 hours. Move livestock and clear around homes." }
```

The replay response groups these records under `reserve`, `event`, `detections`, `villages`, `wind_hourly`, `spread_forecasts`, `village_alerts`, and `validation_results`. Every group is returned as an array except `reserve` and `event`.

## Wind convention

`direction_deg` is the direction the wind blows **from**, clockwise from north. Fire spreads downwind in the opposite direction. Keep this convention visible in code comments and the UI.
All numbers above are placeholders to show the shape. They are not real data.

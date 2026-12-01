-- Load the single API payload used by GET /api/replay?event_id=...
SELECT get_event_replay(1);

-- Count imported records for an event without manufacturing a validation score.
SELECT
  (SELECT COUNT(*) FROM fire_detections WHERE event_id = 1) AS detections,
  (SELECT COUNT(*) FROM villages) AS villages,
  (SELECT COUNT(*) FROM wind_hourly WHERE event_id = 1) AS wind_hours,
  (SELECT COUNT(*) FROM spread_forecasts WHERE event_id = 1) AS forecast_polygons,
  (SELECT COUNT(*) FROM validation_results WHERE event_id = 1) AS validation_rows;

-- Save a simulated alert row through the same stored function used by the API.
-- Replace the IDs and message with values from an actual replay.
SELECT create_simulated_village_alert(1, 1, 2, 5, 'Example only: simulated arrival window 2 to 5 hours.');

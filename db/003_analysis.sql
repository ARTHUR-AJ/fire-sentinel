-- Migration 003: let PostGIS do the forecast scoring.
-- Run once in the Supabase SQL Editor. Save a copy as db/003_analysis.sql in the repo.

-- 1. One forecast shape per scenario and hour can now hold several fires, so it is a MultiPolygon,
--    and hours can be fractional (for example 23.68 h, the time of a satellite pass).
alter table spread_forecasts alter column hours_since_detection type double precision;
alter table spread_forecasts
  alter column geom type extensions.geometry(MultiPolygon, 4326)
  using extensions.st_multi(geom);

-- 2. The six old rows (+1 h, +3 h, +6 h) came from an earlier model. The analysis route rebuilds them.
delete from spread_forecasts;

-- 3. validation_results gets one row per satellite pass and scenario.
alter table validation_results add column if not exists pass_hours double precision;
alter table validation_results add column if not exists scenario text;
alter table validation_results add column if not exists area_km2 double precision;

-- Check: both should return rows.
-- select column_name, data_type from information_schema.columns where table_name = 'spread_forecasts';
-- select column_name from information_schema.columns where table_name = 'validation_results';

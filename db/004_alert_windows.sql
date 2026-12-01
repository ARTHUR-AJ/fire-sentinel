-- Arrival windows are now fractional hours (for example 4.5 to 15), so the columns must allow decimals.
alter table village_alerts
  alter column window_min_h type double precision using window_min_h::double precision,
  alter column window_max_h type double precision using window_max_h::double precision;

-- Historical orders have no saved speed. Use the original real-time default.
ALTER TABLE orders ADD COLUMN simulation_speed double precision NOT NULL DEFAULT 1
  CHECK (simulation_speed > 0 AND simulation_speed < 'Infinity'::double precision);

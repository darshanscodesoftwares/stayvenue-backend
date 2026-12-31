-- When Setup and staff accounts last changed, so that saving an older copy of
-- them can be noticed, as it already is for every other record.
ALTER TABLE business_settings ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE users ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();

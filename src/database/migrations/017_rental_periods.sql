-- Rent is billed from each rental's own start date: a rental that starts on the
-- 15th is billed from the 15th to the 14th. Draft bills are created on that day.

-- The day the bill of a month starts. The 31st becomes the last day of shorter months.
CREATE FUNCTION rental_period_start(starts date, bill_month date) RETURNS date
LANGUAGE sql IMMUTABLE AS $$
  SELECT (starts + make_interval(months => ((extract(year FROM bill_month) - extract(year FROM starts)) * 12
    + extract(month FROM bill_month) - extract(month FROM starts))::int))::date
$$;
-- The month before the first one to bill automatically. Only the period running
-- now is billed for a rental that began long ago, not all of its past.
CREATE FUNCTION rental_billed_before(starts date, today date) RETURNS date
LANGUAGE sql IMMUTABLE AS $$
  SELECT (date_trunc('month', greatest(starts, today)) - CASE
    WHEN starts <= today AND rental_period_start(starts, today) > today THEN interval '2 months'
    ELSE interval '1 month' END)::date
$$;

-- The last month handled automatically, so a deleted draft does not come back.
ALTER TABLE shop_leases ADD COLUMN billed_through date;
UPDATE shop_leases SET billed_through = rental_billed_before(starts_on,
  (SELECT (now() AT TIME ZONE timezone)::date FROM business_settings WHERE id));
ALTER TABLE shop_leases ALTER COLUMN billed_through SET NOT NULL;

-- Empty for bills made before this, which are for the calendar month.
ALTER TABLE rental_invoices ADD COLUMN period_start date, ADD COLUMN period_end date, ADD COLUMN rental_ends date;

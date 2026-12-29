-- Shops rented out by the month, their tenants, and the monthly bills.
ALTER TABLE customers ADD COLUMN gstin text NOT NULL DEFAULT '';

CREATE TABLE shops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE, business_type text NOT NULL DEFAULT '', area text NOT NULL DEFAULT '',
  default_price numeric(14,2) NOT NULL CHECK (default_price >= 0),
  notes text NOT NULL DEFAULT '', active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE shop_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shop_id uuid NOT NULL REFERENCES shops(id), customer_id uuid NOT NULL REFERENCES customers(id),
  monthly_rent numeric(14,2) NOT NULL CHECK (monthly_rent > 0),
  monthly_maintenance numeric(14,2) NOT NULL DEFAULT 0 CHECK (monthly_maintenance >= 0),
  security_deposit numeric(14,2) NOT NULL DEFAULT 0 CHECK (security_deposit >= 0),
  starts_on date NOT NULL, ends_on date CHECK (ends_on >= starts_on),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shop_lease_dates ON shop_leases(shop_id, starts_on);
-- The shop's name is copied so an old bill keeps it.
CREATE TABLE rental_invoices (
  invoice_id uuid PRIMARY KEY REFERENCES invoices(id) ON DELETE CASCADE,
  lease_id uuid NOT NULL REFERENCES shop_leases(id),
  month date NOT NULL CHECK (extract(day FROM month) = 1),
  shop text NOT NULL
);
CREATE INDEX rental_invoice_month ON rental_invoices(lease_id, month);

ALTER TABLE invoice_items ADD COLUMN hsn text NOT NULL DEFAULT '';
ALTER TABLE invoice_items DROP CONSTRAINT invoice_items_kind_check;
ALTER TABLE invoice_items ADD CONSTRAINT invoice_items_kind_check
  CHECK (kind IN ('lodging','venue','service','rent'));

-- Rental bills are rounded to the whole rupee, as on SRC's own tax invoices.
CREATE OR REPLACE VIEW invoice_summary AS
SELECT i.*, c.name AS customer_name, b.reference AS booking_reference, totals.*,
  coalesce(p.paid,0) AS paid, coalesce(p.refunded,0) AS refunded,
  greatest(totals.total-coalesce(p.paid,0),0) AS balance,
  CASE WHEN totals.total <= coalesce(p.paid,0) THEN 'paid'
       WHEN p.paid > 0 THEN 'partially_paid' WHEN p.refunded > 0 THEN 'refunded' ELSE 'unpaid' END AS payment_status
FROM invoices i JOIN customers c ON c.id=i.customer_id LEFT JOIN bookings b ON b.id=i.booking_id
LEFT JOIN LATERAL (SELECT sum(round(quantity*unit_price,2)) AS subtotal FROM invoice_items WHERE invoice_id=i.id) lines ON true
CROSS JOIN LATERAL (
 SELECT subtotal,priced_subtotal,discount,taxable,tax,
  CASE WHEN EXISTS(SELECT 1 FROM rental_invoices WHERE invoice_id=i.id) THEN round(total) ELSE total END AS total FROM (
 SELECT * FROM charge_totals(lines.subtotal,i.package_price,i.discount_type,i.discount_value,i.tax_rate)
 WHERE NOT EXISTS(SELECT 1 FROM gst_profiles WHERE record_id=i.id)
 UNION ALL
 SELECT gst.* FROM gst_profiles profile CROSS JOIN LATERAL src_gst_totals(
 (SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'quantity',quantity,'unit_price',unit_price) ORDER BY position),'[]') FROM invoice_items WHERE invoice_id=i.id),
 i.package_price,i.discount_type,i.discount_value,profile.gst_rate) gst
 WHERE profile.record_id=i.id
 ) charged
) totals
LEFT JOIN LATERAL (
  SELECT sum(net) AS paid,sum(refunded) AS refunded FROM payment_balances
  WHERE kind='payment' AND (invoice_id=i.id OR (i.booking_id IS NOT NULL AND booking_id=i.booking_id))
) p ON true;

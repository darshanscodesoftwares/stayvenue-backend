CREATE TABLE gst_profiles (
  record_id uuid PRIMARY KEY,
  record_kind text NOT NULL CHECK (record_kind IN ('booking','invoice'))
);

CREATE FUNCTION register_gst_profile() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO gst_profiles VALUES (NEW.id, CASE WHEN TG_TABLE_NAME='bookings' THEN 'booking' ELSE 'invoice' END);
  RETURN NEW;
END $$;
CREATE TRIGGER booking_gst_profile AFTER INSERT ON bookings FOR EACH ROW EXECUTE FUNCTION register_gst_profile();
CREATE TRIGGER invoice_gst_profile AFTER INSERT ON invoices FOR EACH ROW EXECUTE FUNCTION register_gst_profile();

CREATE FUNCTION src_gst_breakdown(lines jsonb, package numeric, discount_kind text, discount_amount numeric)
RETURNS jsonb LANGUAGE SQL IMMUTABLE AS $$
WITH raw AS (
  SELECT ord, value->>'kind' AS kind, (value->>'quantity')::numeric AS quantity,
    round((value->>'quantity')::numeric*(value->>'unit_price')::numeric,2) AS amount
  FROM jsonb_array_elements(lines) WITH ORDINALITY AS entry(value,ord)
), basis AS (
  SELECT *,sum(amount) OVER() AS subtotal, sum(amount) OVER(ORDER BY ord) AS running FROM raw
), pricing AS (
  SELECT *,coalesce(package,subtotal) AS priced FROM basis
), discounted AS (
  SELECT *,greatest(0,priced-CASE WHEN discount_kind='percent' THEN round(priced*discount_amount/100,2) ELSE discount_amount END) AS taxable FROM pricing
), allocated AS (
  SELECT kind,quantity,CASE WHEN subtotal>0 THEN round(taxable*running/subtotal,2)-round(taxable*(running-amount)/subtotal,2)
    WHEN ord=1 THEN taxable ELSE 0 END AS taxable FROM discounted
), rated AS (
  SELECT *,CASE WHEN kind='lodging' AND taxable/nullif(quantity,0)<=7500 THEN 5 ELSE 18 END AS rate FROM allocated
), grouped AS (
  SELECT rate,sum(taxable) AS taxable FROM rated GROUP BY rate
)
SELECT coalesce(jsonb_agg(jsonb_build_object('rate',rate,'taxable',taxable,
 'cgst',round(taxable*rate/200,2),'sgst',round(taxable*rate/200,2)) ORDER BY rate),'[]'::jsonb) FROM grouped
$$;

CREATE FUNCTION src_gst_totals(lines jsonb, package numeric, discount_kind text, discount_amount numeric)
RETURNS TABLE(subtotal numeric,priced_subtotal numeric,discount numeric,taxable numeric,tax numeric,total numeric)
LANGUAGE SQL IMMUTABLE AS $$
WITH basic AS (
 SELECT * FROM charge_totals((SELECT coalesce(sum(round((value->>'quantity')::numeric*(value->>'unit_price')::numeric,2)),0)
 FROM jsonb_array_elements(lines)),package,discount_kind,discount_amount,0)
), gst AS (
 SELECT coalesce(sum((value->>'cgst')::numeric+(value->>'sgst')::numeric),0) AS amount
 FROM jsonb_array_elements(src_gst_breakdown(lines,package,discount_kind,discount_amount))
)
SELECT basic.subtotal,basic.priced_subtotal,basic.discount,basic.taxable,gst.amount,basic.taxable+gst.amount FROM basic,gst
$$;

CREATE OR REPLACE VIEW booking_summary AS
SELECT b.id,b.reference,b.customer_id,b.status,b.guests,b.event_name,b.event_type,b.notes,b.cancelled_reason,b.package_price,b.discount_type,b.discount_value,b.tax_rate,b.currency,b.created_at,b.updated_at, c.name AS customer_name, c.mobile AS customer_mobile,
  coalesce(lines.kind,'lodging') AS kind, lines.starts_at, lines.ends_at, totals.*,
  coalesce(p.paid,0) AS paid, coalesce(p.deposit,0) AS deposit, coalesce(p.refunded,0) AS refunded,
  greatest(totals.total-coalesce(p.paid,0),0) AS balance,
  CASE WHEN totals.total <= coalesce(p.paid,0) THEN 'paid'
       WHEN p.paid > 0 THEN 'partially_paid' WHEN p.refunded > 0 THEN 'refunded' ELSE 'unpaid' END AS payment_status
FROM bookings b JOIN customers c ON c.id=b.customer_id
LEFT JOIN LATERAL (
  SELECT sum(round(quantity*unit_price,2)) AS subtotal, min(starts_at) AS starts_at, max(ends_at) AS ends_at,
    CASE WHEN bool_or(kind='lodging') AND bool_or(kind='venue') THEN 'combined'
         WHEN bool_or(kind='venue') THEN 'venue' ELSE 'lodging' END AS kind
  FROM booking_items WHERE booking_id=b.id
) lines ON true
LEFT JOIN booking_cancellations cancellation ON cancellation.booking_id=b.id
CROSS JOIN LATERAL (
 SELECT * FROM charge_totals(
  CASE WHEN cancellation.booking_id IS NULL THEN lines.subtotal ELSE (cancellation.details->>'total')::numeric END,
  CASE WHEN cancellation.booking_id IS NULL THEN b.package_price ELSE NULL END,
  b.discount_type,
  CASE WHEN cancellation.booking_id IS NULL THEN b.discount_value ELSE 0 END,
  CASE WHEN cancellation.booking_id IS NULL THEN b.tax_rate ELSE 0 END
)  legacy
 WHERE cancellation.booking_id IS NOT NULL OR NOT EXISTS(SELECT 1 FROM gst_profiles WHERE record_id=b.id)
 UNION ALL
 SELECT * FROM src_gst_totals(
   (SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'quantity',quantity,'unit_price',unit_price) ORDER BY position),'[]') FROM booking_items WHERE booking_id=b.id),
   b.package_price,b.discount_type,b.discount_value)
 WHERE cancellation.booking_id IS NULL AND EXISTS(SELECT 1 FROM gst_profiles WHERE record_id=b.id)
) totals
LEFT JOIN LATERAL (
  SELECT sum(net) FILTER (WHERE kind='payment') AS paid, sum(refunded) FILTER (WHERE kind='payment') AS refunded,
    sum(net) FILTER (WHERE kind='deposit') AS deposit
  FROM payment_balances WHERE booking_id=b.id
) p ON true;


CREATE OR REPLACE VIEW invoice_summary AS
SELECT i.*, c.name AS customer_name, b.reference AS booking_reference, totals.*,
  coalesce(p.paid,0) AS paid, coalesce(p.refunded,0) AS refunded,
  greatest(totals.total-coalesce(p.paid,0),0) AS balance,
  CASE WHEN totals.total <= coalesce(p.paid,0) THEN 'paid'
       WHEN p.paid > 0 THEN 'partially_paid' WHEN p.refunded > 0 THEN 'refunded' ELSE 'unpaid' END AS payment_status
FROM invoices i JOIN customers c ON c.id=i.customer_id LEFT JOIN bookings b ON b.id=i.booking_id
LEFT JOIN LATERAL (SELECT sum(round(quantity*unit_price,2)) AS subtotal FROM invoice_items WHERE invoice_id=i.id) lines ON true
CROSS JOIN LATERAL (
 SELECT * FROM charge_totals(lines.subtotal,i.package_price,i.discount_type,i.discount_value,i.tax_rate)
 WHERE NOT EXISTS(SELECT 1 FROM gst_profiles WHERE record_id=i.id)
 UNION ALL
 SELECT * FROM src_gst_totals(
 (SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'quantity',quantity,'unit_price',unit_price) ORDER BY position),'[]') FROM invoice_items WHERE invoice_id=i.id),
 i.package_price,i.discount_type,i.discount_value)
 WHERE EXISTS(SELECT 1 FROM gst_profiles WHERE record_id=i.id)
) totals
LEFT JOIN LATERAL (
  SELECT sum(net) AS paid,sum(refunded) AS refunded FROM payment_balances
  WHERE kind='payment' AND (invoice_id=i.id OR (i.booking_id IS NOT NULL AND booking_id=i.booking_id))
) p ON true;

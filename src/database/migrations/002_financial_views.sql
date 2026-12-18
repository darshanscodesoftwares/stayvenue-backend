CREATE FUNCTION charge_totals(raw_subtotal numeric, package_price numeric, discount_type text, discount_value numeric, tax_rate numeric)
RETURNS TABLE(subtotal numeric, priced_subtotal numeric, discount numeric, taxable numeric, tax numeric, total numeric)
LANGUAGE SQL IMMUTABLE AS $$
  WITH pricing AS (SELECT coalesce(package_price, raw_subtotal, 0) AS priced),
  discounts AS (
    SELECT priced, CASE WHEN discount_type = 'percent' THEN round(priced * discount_value / 100, 2)
      ELSE least(discount_value, priced) END AS discount FROM pricing
  ),
  charges AS (SELECT priced, discount, priced-discount AS taxable, round((priced-discount)*tax_rate/100,2) AS tax FROM discounts)
  SELECT coalesce(raw_subtotal,0), priced, discount, taxable, tax, taxable+tax FROM charges
$$;

CREATE VIEW payment_balances AS
SELECT p.*, coalesce(r.refunded,0) AS refunded, p.amount-coalesce(r.refunded,0) AS net
FROM payments p LEFT JOIN LATERAL (SELECT sum(amount) AS refunded FROM refunds WHERE payment_id=p.id) r ON true;

CREATE VIEW booking_summary AS
SELECT b.*, c.name AS customer_name, c.mobile AS customer_mobile,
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
CROSS JOIN LATERAL charge_totals(lines.subtotal,b.package_price,b.discount_type,b.discount_value,b.tax_rate) totals
LEFT JOIN LATERAL (
  SELECT sum(net) FILTER (WHERE kind='payment') AS paid, sum(refunded) FILTER (WHERE kind='payment') AS refunded,
    sum(net) FILTER (WHERE kind='deposit') AS deposit
  FROM payment_balances WHERE booking_id=b.id
) p ON true;

CREATE VIEW invoice_summary AS
SELECT i.*, c.name AS customer_name, b.reference AS booking_reference, totals.*,
  coalesce(p.paid,0) AS paid, coalesce(p.refunded,0) AS refunded,
  greatest(totals.total-coalesce(p.paid,0),0) AS balance,
  CASE WHEN totals.total <= coalesce(p.paid,0) THEN 'paid'
       WHEN p.paid > 0 THEN 'partially_paid' WHEN p.refunded > 0 THEN 'refunded' ELSE 'unpaid' END AS payment_status
FROM invoices i JOIN customers c ON c.id=i.customer_id LEFT JOIN bookings b ON b.id=i.booking_id
LEFT JOIN LATERAL (SELECT sum(round(quantity*unit_price,2)) AS subtotal FROM invoice_items WHERE invoice_id=i.id) lines ON true
CROSS JOIN LATERAL charge_totals(lines.subtotal,i.package_price,i.discount_type,i.discount_value,i.tax_rate) totals
LEFT JOIN LATERAL (
  SELECT sum(net) AS paid,sum(refunded) AS refunded FROM payment_balances
  WHERE kind='payment' AND (invoice_id=i.id OR (i.booking_id IS NOT NULL AND booking_id=i.booking_id))
) p ON true;

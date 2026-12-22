CREATE TABLE booking_policies (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id),
  policy text NOT NULL
);
CREATE TABLE booking_cancellations (
  booking_id uuid PRIMARY KEY REFERENCES bookings(id),
  details jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION save_booking_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO booking_policies(booking_id,policy)
  SELECT NEW.id,cancellation_policy FROM business_settings WHERE id;
  RETURN NEW;
END $$;
CREATE TRIGGER booking_policy_snapshot AFTER INSERT ON bookings
FOR EACH ROW EXECUTE FUNCTION save_booking_policy();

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
CROSS JOIN LATERAL charge_totals(
  CASE WHEN cancellation.booking_id IS NULL THEN lines.subtotal ELSE (cancellation.details->>'total')::numeric END,
  CASE WHEN cancellation.booking_id IS NULL THEN b.package_price ELSE NULL END,
  b.discount_type,
  CASE WHEN cancellation.booking_id IS NULL THEN b.discount_value ELSE 0 END,
  CASE WHEN cancellation.booking_id IS NULL THEN b.tax_rate ELSE 0 END
) totals
LEFT JOIN LATERAL (
  SELECT sum(net) FILTER (WHERE kind='payment') AS paid, sum(refunded) FILTER (WHERE kind='payment') AS refunded,
    sum(net) FILTER (WHERE kind='deposit') AS deposit
  FROM payment_balances WHERE booking_id=b.id
) p ON true;


CREATE FUNCTION refundable_payment(payment uuid) RETURNS numeric LANGUAGE SQL STABLE AS $$
  SELECT CASE WHEN p.kind='deposit' OR c.booking_id IS NULL THEN p.net
    ELSE least(p.net, greatest(0,
      (SELECT coalesce(sum(other.net),0) FROM payment_balances other
       WHERE other.kind='payment' AND other.booking_id=c.booking_id)
      -(c.details->>'total')::numeric)) END
  FROM payment_balances p
  LEFT JOIN booking_cancellations c ON c.booking_id=p.booking_id
  WHERE p.id=payment
$$;

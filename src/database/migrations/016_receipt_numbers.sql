-- Receipts count 1, 2, 3 within their own booking or invoice, such as RENT-4/1.
-- Receipts recorded before this keep the RCT number they were given.
-- The count is stored, so deleting a payment never frees its number for reuse.
ALTER TABLE bookings ADD COLUMN receipt_count integer NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN receipt_count integer NOT NULL DEFAULT 0;
UPDATE bookings b SET receipt_count = p.n
  FROM (SELECT booking_id, count(*) AS n FROM payments GROUP BY 1) p WHERE p.booking_id = b.id;
UPDATE invoices i SET receipt_count = p.n
  FROM (SELECT invoice_id, count(*) AS n FROM payments GROUP BY 1) p WHERE p.invoice_id = i.id;

CREATE FUNCTION number_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE parent text; position integer;
BEGIN
  LOOP
    IF NEW.booking_id IS NOT NULL THEN
      UPDATE bookings SET receipt_count = receipt_count + 1 WHERE id = NEW.booking_id
        RETURNING reference, receipt_count INTO parent, position;
    ELSE
      UPDATE invoices SET receipt_count = receipt_count + 1 WHERE id = NEW.invoice_id
        RETURNING number, receipt_count INTO parent, position;
    END IF;
    NEW.receipt_number := parent || '/' || position;
    -- Only taken if bookings and invoices were given the same prefix in Setup.
    EXIT WHEN parent IS NULL OR NOT EXISTS (SELECT 1 FROM payments WHERE receipt_number = NEW.receipt_number);
  END LOOP;
  RETURN NEW;
END $$;
CREATE TRIGGER payment_receipt_number BEFORE INSERT ON payments
FOR EACH ROW EXECUTE FUNCTION number_receipt();
ALTER TABLE payments ALTER COLUMN receipt_number DROP DEFAULT;
DROP SEQUENCE receipt_number;

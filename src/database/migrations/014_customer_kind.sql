-- Shop tenants are listed and chosen separately from booking customers.
ALTER TABLE customers ADD COLUMN kind text NOT NULL DEFAULT 'customer'
  CHECK (kind IN ('customer','tenant'));
UPDATE customers SET kind='tenant' WHERE id IN (SELECT customer_id FROM shop_leases);
CREATE INDEX customer_kind ON customers(kind, name);

-- Shop rental invoices are numbered in a series of their own.
-- Invoices issued before this keep the number they were given.
ALTER TABLE business_settings ADD COLUMN rental_invoice_prefix text NOT NULL DEFAULT 'RENT';
CREATE SEQUENCE rental_invoice_number;

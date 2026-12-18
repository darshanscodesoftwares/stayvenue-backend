CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, email text NOT NULL UNIQUE, password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','staff')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_expiry ON sessions(expires_at);

CREATE TABLE business_settings (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  name text NOT NULL DEFAULT 'StayVenue', logo text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '',
  gstin text NOT NULL DEFAULT '', bank_details text NOT NULL DEFAULT '',
  currency char(3) NOT NULL DEFAULT 'INR', timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  invoice_prefix text NOT NULL DEFAULT 'INV', booking_prefix text NOT NULL DEFAULT 'SV',
  tax_rate numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate BETWEEN 0 AND 100),
  check_in time NOT NULL DEFAULT '14:00', check_out time NOT NULL DEFAULT '11:00',
  payment_methods text[] NOT NULL DEFAULT ARRAY['cash','upi','card','bank_transfer'],
  invoice_footer text NOT NULL DEFAULT '', cancellation_policy text NOT NULL DEFAULT ''
);
INSERT INTO business_settings DEFAULT VALUES;
CREATE SEQUENCE booking_number;
CREATE SEQUENCE invoice_number;
CREATE SEQUENCE receipt_number;

CREATE TABLE customers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL, mobile text NOT NULL DEFAULT '', email text NOT NULL DEFAULT '',
  address text NOT NULL DEFAULT '', identity_reference text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE room_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE, description text NOT NULL DEFAULT '',
  default_price numeric(14,2) NOT NULL CHECK (default_price >= 0),
  capacity integer NOT NULL CHECK (capacity > 0), active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number text NOT NULL UNIQUE, category_id uuid NOT NULL REFERENCES room_categories(id),
  default_price numeric(14,2) NOT NULL CHECK (default_price >= 0),
  capacity integer NOT NULL CHECK (capacity > 0),
  floor text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','cleaning','maintenance','inactive')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE event_halls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE, description text NOT NULL DEFAULT '',
  default_price numeric(14,2) NOT NULL CHECK (default_price >= 0),
  capacity integer NOT NULL CHECK (capacity > 0),
  pricing_type text NOT NULL CHECK (pricing_type IN ('hourly','session','full_day','custom')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE, description text NOT NULL DEFAULT '',
  default_price numeric(14,2) NOT NULL CHECK (default_price >= 0),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), reference text NOT NULL UNIQUE,
  customer_id uuid NOT NULL REFERENCES customers(id),
  status text NOT NULL CHECK (status IN ('pending','confirmed','in_progress','completed','cancelled')),
  guests integer NOT NULL CHECK (guests > 0),
  event_name text NOT NULL DEFAULT '', event_type text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  cancelled_reason text NOT NULL DEFAULT '',
  package_price numeric(14,2) CHECK (package_price >= 0),
  discount_type text NOT NULL CHECK (discount_type IN ('fixed','percent')),
  discount_value numeric(14,2) NOT NULL CHECK (discount_value >= 0),
  tax_rate numeric(5,2) NOT NULL CHECK (tax_rate BETWEEN 0 AND 100),
  currency char(3) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX booking_customer ON bookings(customer_id);
CREATE TABLE booking_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), booking_id uuid NOT NULL REFERENCES bookings(id),
  kind text NOT NULL CHECK (kind IN ('lodging','venue','service')),
  room_id uuid REFERENCES rooms(id), hall_id uuid REFERENCES event_halls(id), service_id uuid REFERENCES services(id),
  description text NOT NULL,
  quantity numeric(10,3) NOT NULL CHECK (quantity > 0), unit text NOT NULL,
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  starts_at timestamptz, ends_at timestamptz, reserved boolean NOT NULL DEFAULT true,
  position integer NOT NULL,
  CHECK (
    (kind = 'lodging' AND room_id IS NOT NULL AND hall_id IS NULL AND service_id IS NULL) OR
    (kind = 'venue' AND hall_id IS NOT NULL AND room_id IS NULL AND service_id IS NULL) OR
    (kind = 'service' AND room_id IS NULL AND hall_id IS NULL)
  ),
  CHECK ((kind = 'service' AND starts_at IS NULL AND ends_at IS NULL) OR
    (kind <> 'service' AND starts_at IS NOT NULL AND ends_at IS NOT NULL AND starts_at < ends_at)),
  CONSTRAINT room_reservation EXCLUDE USING gist
    (room_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&) WHERE (reserved AND room_id IS NOT NULL),
  CONSTRAINT hall_reservation EXCLUDE USING gist
    (hall_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&) WHERE (reserved AND hall_id IS NOT NULL)
);
CREATE INDEX booking_item_parent ON booking_items(booking_id, position);
CREATE INDEX booking_item_dates ON booking_items(starts_at, ends_at) WHERE starts_at IS NOT NULL;

CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), number text UNIQUE,
  booking_id uuid REFERENCES bookings(id), customer_id uuid NOT NULL REFERENCES customers(id),
  invoice_date date NOT NULL, status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','issued','cancelled')),
  package_price numeric(14,2) CHECK (package_price >= 0),
  discount_type text NOT NULL CHECK (discount_type IN ('fixed','percent')),
  discount_value numeric(14,2) NOT NULL CHECK (discount_value >= 0),
  tax_rate numeric(5,2) NOT NULL CHECK (tax_rate BETWEEN 0 AND 100),
  currency char(3) NOT NULL,
  customer_snapshot jsonb, business_snapshot jsonb,
  cancelled_reason text NOT NULL DEFAULT '', issued_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX current_booking_invoice ON invoices(booking_id) WHERE booking_id IS NOT NULL AND status <> 'cancelled';
CREATE INDEX invoice_customer ON invoices(customer_id);
CREATE INDEX invoice_reporting ON invoices(invoice_date) WHERE status = 'issued';
CREATE TABLE invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), invoice_id uuid NOT NULL REFERENCES invoices(id),
  kind text NOT NULL CHECK (kind IN ('lodging','venue','service')),
  description text NOT NULL,
  quantity numeric(10,3) NOT NULL CHECK (quantity > 0), unit text NOT NULL,
  unit_price numeric(14,2) NOT NULL CHECK (unit_price >= 0),
  position integer NOT NULL
);
CREATE INDEX invoice_item_parent ON invoice_items(invoice_id, position);

CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL UNIQUE,
  booking_id uuid REFERENCES bookings(id), invoice_id uuid REFERENCES invoices(id),
  receipt_number text NOT NULL UNIQUE DEFAULT ('RCT-' || nextval('receipt_number')),
  kind text NOT NULL CHECK (kind IN ('payment','deposit')),
  method text NOT NULL CHECK (method IN ('cash','upi','card','bank_transfer')),
  amount numeric(14,2) NOT NULL CHECK (amount > 0), currency char(3) NOT NULL,
  reference text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  received_at timestamptz NOT NULL DEFAULT now(), created_by uuid NOT NULL REFERENCES users(id),
  CHECK (num_nonnulls(booking_id, invoice_id) = 1),
  CHECK (kind <> 'deposit' OR booking_id IS NOT NULL)
);
CREATE INDEX payment_booking ON payments(booking_id);
CREATE INDEX payment_invoice ON payments(invoice_id);
CREATE INDEX payment_reporting ON payments(received_at);
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL UNIQUE,
  payment_id uuid NOT NULL REFERENCES payments(id), amount numeric(14,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL, reference text NOT NULL DEFAULT '',
  refunded_at timestamptz NOT NULL DEFAULT now(), created_by uuid NOT NULL REFERENCES users(id)
);
CREATE INDEX refund_payment ON refunds(payment_id);
CREATE INDEX refund_reporting ON refunds(refunded_at);

CREATE TABLE expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), category text NOT NULL, description text NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount > 0), currency char(3) NOT NULL,
  expense_date date NOT NULL,
  method text NOT NULL CHECK (method IN ('cash','upi','card','bank_transfer')),
  reference text NOT NULL DEFAULT '', notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expense_date ON expenses(expense_date);
CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid REFERENCES users(id), action text NOT NULL, entity text NOT NULL,
  entity_id uuid, details jsonb NOT NULL DEFAULT '{}', created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_entity ON audit_logs(entity, entity_id, created_at DESC);

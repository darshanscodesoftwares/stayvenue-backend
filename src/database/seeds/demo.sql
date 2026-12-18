INSERT INTO room_categories(name,description,default_price,capacity) VALUES
  ('Garden Rooms','Ground-floor rooms facing the garden',2600,2),
  ('Courtyard Suites','Larger rooms with a sitting area',3900,3)
ON CONFLICT(name) DO NOTHING;

INSERT INTO rooms(number,category_id,default_price,capacity,floor)
SELECT v.number,c.id,c.default_price,c.capacity,v.floor
FROM (VALUES ('101','Garden Rooms','Ground'),('102','Garden Rooms','Ground'),
  ('103','Garden Rooms','Ground'),('201','Courtyard Suites','First'),('202','Courtyard Suites','First')) v(number,category,floor)
JOIN room_categories c ON c.name=v.category ON CONFLICT(number) DO NOTHING;

INSERT INTO event_halls(name,description,default_price,capacity,pricing_type) VALUES
  ('The Pavilion','Open-sided party venue overlooking the courtyard',18000,120,'session'),
  ('The Veranda','Covered venue for smaller gatherings',3800,45,'hourly')
ON CONFLICT(name) DO NOTHING;

INSERT INTO services(name,description,default_price) VALUES
  ('Catering','Meal service per guest',650),('Decoration','Stage and table setup',4500),
  ('Extra bed','Additional bed for a room',750),('Sound system','Speakers and microphones',3200)
ON CONFLICT(name) DO NOTHING;

DO $$
DECLARE
  customer uuid;
  booking uuid;
  venue uuid;
  room uuid;
  zone text;
  cur char(3);
  today date;
BEGIN
  IF EXISTS(SELECT 1 FROM bookings WHERE reference='DEMO-PAVILION') THEN RETURN; END IF;
  SELECT timezone,currency,(now() AT TIME ZONE timezone)::date INTO zone,cur,today FROM business_settings WHERE id;
  INSERT INTO customers(name,mobile,email)
    SELECT 'Mira Shah','0000000101','mira@example.test'
    WHERE NOT EXISTS(SELECT 1 FROM customers WHERE email='mira@example.test');
  INSERT INTO customers(name,mobile,email)
    SELECT 'Arjun Rao','0000000102','arjun@example.test'
    WHERE NOT EXISTS(SELECT 1 FROM customers WHERE email='arjun@example.test');
  SELECT id INTO customer FROM customers WHERE email='mira@example.test' ORDER BY created_at LIMIT 1;
  SELECT id INTO venue FROM event_halls WHERE name='The Pavilion';
  SELECT id INTO room FROM rooms WHERE number='101';
  IF NOT EXISTS(SELECT 1 FROM booking_items WHERE reserved AND (
    (hall_id=venue AND starts_at<((today+3)+time '22:00') AT TIME ZONE zone AND ends_at>((today+3)+time '17:00') AT TIME ZONE zone)
    OR (room_id=room AND starts_at<((today+4)+time '11:00') AT TIME ZONE zone AND ends_at>((today+3)+time '14:00') AT TIME ZONE zone)
  )) THEN
    INSERT INTO bookings(reference,customer_id,status,guests,event_name,event_type,discount_type,discount_value,tax_rate,currency)
      VALUES('DEMO-PAVILION',customer,'confirmed',35,'Shah family reception','Reception','fixed',0,0,cur) RETURNING id INTO booking;
    INSERT INTO booking_items(booking_id,kind,room_id,hall_id,description,quantity,unit,unit_price,starts_at,ends_at,position)
    VALUES(booking,'venue',NULL,venue,'The Pavilion',1,'session',16500,
      ((today+3)+time '17:00') AT TIME ZONE zone,((today+3)+time '22:00') AT TIME ZONE zone,0),
      (booking,'lodging',room,NULL,'Room 101',1,'night',2400,
      ((today+3)+time '14:00') AT TIME ZONE zone,((today+4)+time '11:00') AT TIME ZONE zone,1);
  END IF;
END $$;


DO $$
DECLARE
  admin_id uuid;
  customer uuid;
  invoice uuid;
  details jsonb;
  settings business_settings%ROWTYPE;
  sample record;
  business_day date;
  issued_day date;
BEGIN
  SELECT id INTO admin_id FROM users WHERE role='admin' AND active ORDER BY created_at LIMIT 1;
  SELECT id,jsonb_build_object('name',name,'email',email,'mobile',mobile,'address',address)
    INTO customer,details FROM customers WHERE email='arjun@example.test' ORDER BY created_at LIMIT 1;
  SELECT * INTO settings FROM business_settings WHERE id;
  business_day := (now() AT TIME ZONE settings.timezone)::date;
  FOR sample IN SELECT * FROM (VALUES
      (1,6,'lodging','Courtyard suite stay',7800::numeric),
      (2,3,'venue','Veranda event reservation',15200::numeric),
      (3,0,'lodging','Garden room stay',5200::numeric)
    ) items(number, days_ago, kind, description, amount)
  LOOP
    issued_day := greatest(date_trunc('month',business_day)::date,business_day-sample.days_ago);
    INSERT INTO invoices(number,customer_id,invoice_date,status,discount_type,discount_value,tax_rate,currency,customer_snapshot,business_snapshot,issued_at)
    VALUES('DEMO-INV-'||sample.number,customer,issued_day,'issued','fixed',0,0,settings.currency,details,to_jsonb(settings),now())
    ON CONFLICT(number) DO NOTHING RETURNING id INTO invoice;
    IF invoice IS NULL THEN CONTINUE; END IF;
    INSERT INTO invoice_items(invoice_id,kind,description,quantity,unit,unit_price,position)
      VALUES(invoice,sample.kind,sample.description,1,'booking',sample.amount,0);
    IF admin_id IS NOT NULL THEN
      INSERT INTO payments(request_id,invoice_id,kind,method,amount,currency,received_at,created_by)
        VALUES(gen_random_uuid(),invoice,'payment','cash',sample.amount,settings.currency,
          (issued_day+time '11:30') AT TIME ZONE settings.timezone,admin_id);
    END IF;
  END LOOP;
  INSERT INTO expenses(category,description,amount,currency,expense_date,method,reference)
    SELECT 'Maintenance','Courtyard lighting maintenance',850,settings.currency,business_day,'cash','DEMO-E1'
    WHERE NOT EXISTS(SELECT 1 FROM expenses WHERE reference='DEMO-E1');
END $$;

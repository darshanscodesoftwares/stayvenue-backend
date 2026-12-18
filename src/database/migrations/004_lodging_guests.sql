ALTER TABLE bookings ADD COLUMN lodging_guests integer CHECK (lodging_guests BETWEEN 1 AND 100000);

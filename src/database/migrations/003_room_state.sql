CREATE VIEW room_state AS
SELECT r.id,
  CASE
    WHEN exists(SELECT 1 FROM booking_items i JOIN bookings b ON b.id=i.booking_id
      WHERE i.room_id=r.id AND b.status='in_progress' AND i.starts_at<=now()) THEN 'occupied'
    WHEN NOT c.active OR r.status<>'ready' THEN 'unavailable'
    WHEN exists(SELECT 1 FROM booking_items i WHERE i.room_id=r.id AND i.reserved
      AND i.starts_at<=now() AND i.ends_at>now()) THEN 'reserved'
    ELSE 'available'
  END AS availability
FROM rooms r JOIN room_categories c ON c.id=r.category_id;

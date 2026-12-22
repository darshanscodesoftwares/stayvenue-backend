UPDATE users
SET name = 'SRC Admin'
WHERE role = 'admin'
  AND email = 'owner@stayvenue.test'
  AND name IN ('StayVenue Owner', 'SRC Owner');

ALTER TABLE business_settings ALTER COLUMN name SET DEFAULT 'SRI RANGA COMPLEX';

UPDATE business_settings
SET name = 'SRI RANGA COMPLEX',
    address = CASE WHEN address IN ('', '100 Example Road') THEN $address$No. 140, Cuddalore to Chidambaram Road
Opposite to Kotthattai Toll Plaza Admin Block
Velankipattu Village, Bhuvanagiri
Cuddalore District - 608501$address$ ELSE address END,
    phone = CASE WHEN phone IN ('', '0000000100') THEN '9344258379 / 9342854969' ELSE phone END,
    email = CASE WHEN email = 'frontdesk@example.test' THEN '' ELSE email END,
    gstin = COALESCE(NULLIF(gstin, ''), '33AFUFS4685Q1ZR'),
    bank_details = COALESCE(NULLIF(bank_details, ''), $bank$Account name: Sri Ranga Complex
Account number: 99999443258379
HDFC Bank Ltd, Cuddalore
IFSC: HDFC0001060
Account type: Current$bank$)
WHERE name IN ('StayVenue', 'Sample Stay & Events', 'SRI RANGA COMPLEX');

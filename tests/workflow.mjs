import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const origin = (
  process.env.STAYVENUE_TEST_API ?? 'http://localhost:5011/api/v1'
).replace(/\/$/, '');
const frontend = process.env.STAYVENUE_TEST_ORIGIN ?? 'http://localhost:5188';
const adminEmail = process.env.STAYVENUE_TEST_EMAIL;
const adminPassword = process.env.STAYVENUE_TEST_PASSWORD;
if (
  !adminEmail ||
  !adminPassword ||
  !['localhost', '127.0.0.1'].includes(new URL(origin).hostname)
) {
  throw new Error(
    'Use a disposable local database and set STAYVENUE_TEST_EMAIL and STAYVENUE_TEST_PASSWORD.',
  );
}
let cookie = '';
async function call(path, body, options = {}) {
  const response = await fetch(origin + path, {
    method: options.method ?? (body ? 'POST' : 'GET'),
    headers: {
      'Content-Type': 'application/json',
      Cookie: options.cookie ?? cookie,
      Origin: options.origin ?? frontend,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (
    response.headers.get('set-cookie') &&
    path === '/auth/login' &&
    options.save !== false
  )
    cookie = response.headers.get('set-cookie').split(';')[0];
  if (options.pdf) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /pdf/);
    return Buffer.from(await response.arrayBuffer());
  }
  if (options.csv) {
    assert.equal(response.status, 200);
    return response.text();
  }
  const data = await response.json();
  assert.equal(
    response.status,
    options.status ?? 200,
    `${path} ${JSON.stringify(data)}`,
  );
  return data.data ?? data.error;
}
const check = (x) => assert.ok(x);
const mark = randomUUID().slice(0, 6);
const health = await call('/health');
assert.equal(health.status, 'ok');
await call('/dashboard', undefined, { status: 401 });
await call(
  '/auth/login',
  { email: adminEmail, password: 'bad password' },
  { status: 401 },
);
const admin = await call('/auth/login', {
  email: adminEmail,
  password: adminPassword,
});
assert.equal(admin.role, 'admin');
const adminCookie = cookie;
const settings = await call('/settings', undefined);
assert.equal(
  settings.currency,
  'INR',
  'Run against an isolated default configuration.',
);
assert.equal(
  (await call('/settings', settings, { method: 'PUT' })).timezone,
  settings.timezone,
);
const dashboard = await call('/dashboard');
assert.ok(dashboard.daily.length);
assert.ok(Array.isArray(dashboard.upcoming));
await call(
  '/customers',
  { name: 'Origin denied' },
  { origin: 'https://example.test', status: 403 },
);
const customer = await call(
  '/customers',
  { name: 'Workflow Guest ' + mark, mobile: '234567890' },
  { status: 201 },
);
const category = await call(
  '/room-categories',
  { name: 'Workflow Rooms ' + mark, capacity: 3, default_price: '1000' },
  { status: 201 },
);
const room = await call(
  '/rooms',
  {
    number: 'T' + mark,
    category_id: category.id,
    default_price: '1000',
    capacity: 3,
  },
  { status: 201 },
);
const room2 = await call(
  '/rooms',
  {
    number: 'U' + mark,
    category_id: category.id,
    default_price: '1000',
    capacity: 3,
  },
  { status: 201 },
);
const hall = await call(
  '/event-halls',
  {
    name: 'Workflow Hall ' + mark,
    default_price: '2400',
    capacity: 60,
    pricing_type: 'hourly',
  },
  { status: 201 },
);
const service = await call(
  '/services',
  { name: 'Workflow Audio ' + mark, default_price: '75' },
  { status: 201 },
);
const start = '2030-05-01T12:00',
  end = '2030-05-02T11:00';
const rooms = await call('/availability?start=' + start + '&end=' + end);
assert.equal(rooms.find((row) => row.id === room.id).available, true);
const lodging = await call(
  '/bookings',
  {
    customer_id: customer.id,
    guests: 2,
    status: 'confirmed',
    tax_rate: '0',
    items: [
      { kind: 'lodging', resource_id: room.id, start, end, unit_price: '900' },
    ],
  },
  { status: 201 },
);
assert.equal(Number(lodging.total), 900);
assert.equal(
  (await call('/availability?start=' + start + '&end=' + end)).find(
    (row) => row.id === room.id,
  ).available,
  false,
);
await call(
  '/bookings',
  {
    customer_id: customer.id,
    guests: 2,
    items: [{ kind: 'lodging', resource_id: room.id, start, end }],
  },
  { status: 409 },
);

const pay = {
  parent_type: 'booking',
  parent_id: lodging.id,
  method: 'cash',
  amount: '300',
  request_id: randomUUID(),
};
const advance = await call('/payments', pay, { status: 201 });
assert.equal((await call('/payments', pay)).id, advance.id);
await call('/payments', { ...pay, amount: '301' }, { status: 409 });
await call(
  '/payments',
  { ...pay, amount: '901', request_id: randomUUID() },
  { status: 409 },
);
const deposit = await call(
  '/payments',
  { ...pay, kind: 'deposit', amount: '500', request_id: randomUUID() },
  { status: 201 },
);
await call('/bookings/' + lodging.id + '/status', { status: 'in_progress' });
await call('/bookings/' + lodging.id + '/status', { status: 'completed' });
const lodgingInvoice = await call(
  '/invoices/from-booking',
  { booking_id: lodging.id },
  { status: 201 },
);
assert.equal(Number(lodgingInvoice.paid), 300);
assert.equal(Number(lodgingInvoice.balance), 600);
const issued = await call('/invoices/' + lodgingInvoice.id + '/issue', {});
check(issued.number);
await call(
  '/invoices/' + issued.id,
  {
    customer_id: customer.id,
    items: [{ description: 'change', unit_price: '10' }],
  },
  { method: 'PUT', status: 409 },
);
await call(
  '/payments',
  {
    parent_type: 'invoice',
    parent_id: issued.id,
    method: 'upi',
    amount: '600.00',
    request_id: randomUUID(),
  },
  { status: 201 },
);
assert.equal((await call('/invoices/' + issued.id)).payment_status, 'paid');
assert.equal(Number((await call('/bookings/' + lodging.id)).deposit), 500);
const pdf = await call('/invoices/' + issued.id + '/pdf', undefined, {
  pdf: true,
});
assert.equal(pdf.subarray(0, 4).toString(), '%PDF');
assert.match(pdf.toString('latin1'), /MediaBox \[0 0 595\.28 841\.89\]/);
check(
  (await call('/payments/' + deposit.id + '/receipt', undefined, { pdf: true }))
    .length > 800,
);

const venuePayload = {
  customer_id: customer.id,
  guests: 30,
  event_name: 'Demo Event ' + mark,
  event_type: 'Reception',
  tax_rate: '5',
  items: [
    {
      kind: 'venue',
      resource_id: hall.id,
      start: '2030-05-03T17:00',
      end: '2030-05-03T19:00',
      unit_price: '1500',
    },
    { kind: 'service', service_id: service.id, quantity: '2' },
  ],
};
const venue = await call('/bookings', venuePayload, { status: 201 });
assert.equal(Number(venue.total), 3307.5);
await call('/bookings', venuePayload, { status: 409 });
const partial = await call(
  '/payments',
  {
    parent_type: 'booking',
    parent_id: venue.id,
    method: 'upi',
    amount: '100',
    request_id: randomUUID(),
  },
  { status: 201 },
);
await call('/bookings/' + venue.id + '/status', {
  status: 'cancelled',
  reason: 'Customer requested',
});
const refund = {
  request_id: randomUUID(),
  amount: '100',
  reason: 'Cancelled by customer',
};
const refunded = await call('/payments/' + partial.id + '/refunds', refund, {
  status: 201,
});
assert.equal(
  (await call('/payments/' + partial.id + '/refunds', refund)).id,
  refunded.id,
);
assert.equal((await call('/bookings/' + venue.id)).payment_status, 'refunded');
const competitors = await Promise.all(
  [1, 2].map(() =>
    fetch(origin + '/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: adminCookie },
      body: JSON.stringify(venuePayload),
    }),
  ),
);
assert.deepEqual(
  competitors.map((response) => response.status).sort(),
  [201, 409],
);
const { data: reservedVenue } = await competitors
  .find((response) => response.status === 201)
  .json();
await call(
  '/payments',
  {
    parent_type: 'booking',
    parent_id: reservedVenue.id,
    method: 'cash',
    amount: '1100.00',
    request_id: randomUUID(),
  },
  { status: 201 },
);
const venueDraft = await call(
  '/invoices/from-booking',
  { booking_id: reservedVenue.id },
  { status: 201 },
);
assert.equal(Number(venueDraft.balance), 2207.5);
const venueInvoice = await call('/invoices/' + venueDraft.id + '/issue', {});
assert.notEqual(venueInvoice.number, issued.number);
await call(
  '/payments',
  {
    parent_type: 'invoice',
    parent_id: venueInvoice.id,
    method: 'bank_transfer',
    amount: '2207.50',
    request_id: randomUUID(),
  },
  { status: 201 },
);
assert.equal(
  (await call('/invoices/' + venueInvoice.id)).payment_status,
  'paid',
);

const combined = await call(
  '/bookings',
  {
    customer_id: customer.id,
    guests: 10,
    lodging_guests: 4,
    package_price: '2500',
    discount_type: 'percent',
    discount_value: '10',
    tax_rate: '5',
    items: [
      {
        kind: 'lodging',
        resource_id: room.id,
        start: '2030-05-08T12:00',
        end: '2030-05-09T11:00',
      },
      {
        kind: 'lodging',
        resource_id: room2.id,
        start: '2030-05-08T12:00',
        end: '2030-05-09T11:00',
      },
      {
        kind: 'venue',
        resource_id: hall.id,
        start: '2030-05-08T17:00',
        end: '2030-05-08T19:00',
      },
    ],
  },
  { status: 201 },
);
assert.equal(combined.kind, 'combined');
assert.equal(combined.lodging_guests, 4);
assert.equal(Number(combined.total), 2362.5);
const combinedDraft = await call(
  '/invoices/from-booking',
  { booking_id: combined.id },
  { status: 201 },
);
const combinedInvoice = await call(
  '/invoices/' + combinedDraft.id + '/issue',
  {},
);
assert.equal(Number(combinedInvoice.total), 2362.5);
assert.deepEqual(
  [...new Set(combinedInvoice.items.map((item) => item.kind))],
  ['lodging', 'venue'],
);
const direct = await call(
  '/invoices',
  {
    customer_id: customer.id,
    items: [
      {
        kind: 'service',
        description: 'Laundry',
        quantity: '3',
        unit_price: '12.99',
      },
    ],
  },
  { status: 201 },
);
assert.equal(Number(direct.total), 38.97);
const revised = await call(
  '/invoices/' + direct.id,
  {
    customer_id: customer.id,
    items: [
      {
        kind: 'service',
        description: 'Laundry',
        quantity: '2',
        unit_price: '12.99',
      },
    ],
  },
  { method: 'PUT' },
);
assert.equal(Number(revised.total), 25.98);
await call('/invoices/' + direct.id + '/issue', {});
await call(
  '/payments',
  {
    parent_type: 'invoice',
    parent_id: direct.id,
    method: 'card',
    amount: '10',
    request_id: randomUUID(),
  },
  { status: 201 },
);
await call(
  '/invoices/' + direct.id + '/cancel',
  { reason: 'Test' },
  { status: 409 },
);
await call(
  '/expenses',
  {
    category: 'Maintenance',
    description: 'Replacement key',
    amount: '12.35',
    expense_date: dashboard.today,
    method: 'cash',
  },
  { status: 201 },
);
for (const report of [
  'daily',
  'monthly',
  'collections',
  'pending',
  'occupancy',
  'bookings',
  'expenses',
  'income',
]) {
  const records = await call('/reports?report=' + report);
  assert.ok(Array.isArray(records.items), report);
}
const csv = await call('/reports?report=expenses&export=csv', undefined, {
  csv: true,
});
assert.match(csv, /Replacement key/);
check((await call('/customers/' + customer.id + '/history')).payments.length);
check(
  (
    await call('/bookings?kind=combined&from=2030-05-01&to=2030-05-31')
  ).items.some((record) => record.id === combined.id),
);
const arrivals = await call(
  '/bookings?from=2030-05-08&to=2030-05-08&flow=arrivals',
);
assert.ok(arrivals.items.some((entry) => entry.id === combined.id));
const departures = await call(
  '/bookings?from=2030-05-08&to=2030-05-08&flow=departures',
);
assert.ok(!departures.items.some((entry) => entry.id === combined.id));
const calendar = await call(
  '/bookings/calendar?from=2030-05-01&to=2030-05-31&kind=combined',
);
assert.equal(
  calendar.filter((entry) => entry.booking_id === combined.id).length,
  3,
);
const roomsPage = await call('/rooms?q=' + room.number);
assert.ok(
  roomsPage.items.some(
    (item) =>
      item.id === room.id &&
      ['available', 'reserved', 'occupied', 'unavailable'].includes(
        item.availability,
      ),
  ),
);
const staff = await call(
  '/staff',
  {
    name: 'Front Desk',
    email: `${mark}@example.test`,
    password: 'IsolatedStaffPassword',
    role: 'staff',
  },
  { status: 201 },
);
await call('/auth/login', {
  email: staff.email,
  password: 'IsolatedStaffPassword',
});
await call('/staff', undefined, { status: 403 });
await call('/settings', {}, { method: 'PUT', status: 403 });
await call(
  '/rooms',
  {
    number: 'Forbidden',
    category_id: category.id,
    default_price: '10',
    capacity: 1,
  },
  { status: 403 },
);
await call('/rooms/' + room.id, { status: 'cleaning' }, { method: 'PUT' });
await call(
  '/invoices/' + issued.id + '/cancel',
  { reason: 'Forbidden' },
  { status: 403 },
);
await call('/dashboard');
await call('/auth/logout', {});
await call('/dashboard', undefined, { status: 401 });
console.log(
  'StayVenue API workflows passed (lodging, venue, combined pricing, overlap race, advances, deposits, refunds, direct and booking invoices, PDF, reports, exports, and role permissions).',
);

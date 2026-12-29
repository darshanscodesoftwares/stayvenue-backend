export const cancellationDefaults = {
  graceHours: 2,
  graceFee: 0,
  beforeArrival: 10,
  lateHours: 24,
  lateFee: 20,
  afterArrival: 25,
  noShowHours: 6,
  noShowFee: 25,
  propertyFee: 0,
};

export type CancellationPolicy = typeof cancellationDefaults;
export type CancellationCause = 'guest' | 'property' | 'no-show';
export type CancellationPreview = {
  cause: CancellationCause;
  earlyCheckout: boolean;
  used: number;
  rate: number;
  fee: number;
  total: number;
};

export function cancellationPolicy(saved?: string): CancellationPolicy {
  try {
    const raw = JSON.parse(saved || '{}') ?? {};
    return Object.fromEntries(
      Object.entries(cancellationDefaults).map(([key, fallback]) => {
        const value = raw[key];
        return [
          key,
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 0 &&
          value <= 100
            ? value
            : fallback,
        ];
      }),
    ) as CancellationPolicy;
  } catch {
    return cancellationDefaults;
  }
}

type CancellationBooking = {
  status: string;
  total: string | number;
  created_at?: string;
  starts_local: string;
  items: {
    kind: string;
    quantity: string | number;
    amount: string | number;
    start?: string;
    end?: string;
  }[];
};

const hours = 3600000;
const round = (value: number) => Math.round(value * 100) / 100;

export function cancellationPreview(
  booking: CancellationBooking,
  policy: CancellationPolicy,
  cause: CancellationCause,
  localNow: string,
  now = Date.now(),
): CancellationPreview {
  const earlyCheckout = booking.status === 'in_progress';
  const arrival = Date.parse(booking.starts_local + 'Z');
  const timestamp = Date.parse(localNow + 'Z');
  const untilArrival = (arrival - timestamp) / hours;
  if (
    cause === 'no-show' &&
    (earlyCheckout ||
      !Number.isFinite(untilArrival) ||
      untilArrival > -policy.noShowHours)
  )
    throw new Error('Mark a no-show only after the configured arrival cutoff.');
  const sinceBooking = (now - Date.parse(booking.created_at ?? '')) / hours;
  const inGrace =
    sinceBooking >= 0 && sinceBooking <= policy.graceHours && untilArrival > 0;
  const rate =
    cause === 'property'
      ? policy.propertyFee
      : earlyCheckout
        ? policy.afterArrival
        : cause === 'no-show'
          ? policy.noShowFee
          : inGrace
            ? policy.graceFee
            : untilArrival <= policy.lateHours
              ? policy.lateFee
              : policy.beforeArrival;
  const original = Number(booking.total);
  const subtotal = booking.items.reduce(
    (sum, item) => sum + Number(item.amount),
    0,
  );
  const consumed = earlyCheckout
    ? booking.items.reduce((sum, item) => {
        if (!item.start || item.start > localNow) return sum;
        if (item.kind !== 'lodging') return sum + Number(item.amount);
        const nights = Math.max(
          1,
          Math.ceil((timestamp - Date.parse(item.start + 'Z')) / (24 * hours)),
        );
        return (
          sum +
          Number(item.amount) *
            Math.min(1, nights / Math.max(1, Number(item.quantity)))
        );
      }, 0)
    : 0;
  const used = subtotal > 0 ? round((original * consumed) / subtotal) : 0;
  const fee = round(((original - used) * rate) / 100);
  return { cause, earlyCheckout, used, rate, fee, total: round(used + fee) };
}

// Date inputs and booking schedules use the business's local calendar and clock.
export function cancellationLocalTime(timeZone: string, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (type: string) =>
    parts.find((item) => item.type === type)?.value;
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}`;
}

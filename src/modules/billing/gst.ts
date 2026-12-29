import type { Db } from '../../database/query.js';

export type GstRow = {
  rate: number;
  taxable: number;
  cgst: number;
  sgst: number;
};

export async function gstBreakdown(
  client: Db,
  recordId: string,
  kind: 'booking' | 'invoice',
): Promise<GstRow[] | undefined> {
  const table = kind === 'booking' ? 'bookings' : 'invoices';
  const items = kind === 'booking' ? 'booking_items' : 'invoice_items';
  const foreignKey = kind === 'booking' ? 'booking_id' : 'invoice_id';
  const result = await client.query<{ breakdown: GstRow[] }>(
    `SELECT src_gst_breakdown(
      (SELECT coalesce(jsonb_agg(jsonb_build_object('kind',kind,'quantity',quantity,'unit_price',unit_price) ORDER BY position),'[]') FROM ${items} WHERE ${foreignKey}=head.id),
      head.package_price,head.discount_type,head.discount_value,profile.gst_rate) AS breakdown
      FROM ${table} head JOIN gst_profiles profile ON profile.record_id=head.id WHERE head.id=$1`,
    [recordId],
  );
  return result.rows[0]?.breakdown;
}

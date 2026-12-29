-- SRC's client asked for 18% GST on every booking: rooms, party hall, or both.
CREATE OR REPLACE FUNCTION src_gst_breakdown(lines jsonb, package numeric, discount_kind text, discount_amount numeric)
RETURNS jsonb LANGUAGE SQL IMMUTABLE AS $$
SELECT CASE WHEN jsonb_array_length(lines)=0 THEN '[]'::jsonb ELSE jsonb_build_array(jsonb_build_object(
 'rate',18,'taxable',taxable,'cgst',round(taxable*0.09,2),'sgst',round(taxable*0.09,2))) END
FROM charge_totals((SELECT coalesce(sum(round((value->>'quantity')::numeric*(value->>'unit_price')::numeric,2)),0)
 FROM jsonb_array_elements(lines)),package,discount_kind,discount_amount,0)
$$;

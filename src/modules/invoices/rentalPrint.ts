import type { Response } from 'express';
import type { PrintableInvoice } from './invoices.js';
import {
  amount,
  documentName,
  makePdf,
  margin,
  moneyWords,
  proformaNote,
} from './print.js';

const line = '#4b4b4b';
const shade = '#c9c9c9';
const ink = '#1c1c1c';
const pad = 8;
type Align = 'left' | 'right' | 'center';

/** The monthly shop bill, in the layout the client chose for rentals. */
export function printRentalInvoice(
  res: Response,
  invoice: PrintableInvoice,
  inline: boolean,
) {
  const { business, customer, rental } = invoice;
  const pdf = makePdf(res, documentName(invoice), inline);
  const width = pdf.page.width - margin * 2;
  const bottom = pdf.page.height - margin;
  const right = margin + width;
  let y = margin;

  const frame = () =>
    pdf
      .lineWidth(0.9)
      .strokeColor(line)
      .rect(margin, margin, width, bottom - margin)
      .stroke();
  const font = (strong: boolean, size: number) =>
    pdf.font(strong ? 'Helvetica-Bold' : 'Helvetica').fontSize(size);
  const write = (
    value: string,
    x: number,
    top: number,
    w: number,
    { strong = false, size = 9.5, align = 'left' as Align } = {},
  ) => {
    font(strong, size)
      .fillColor(ink)
      .text(value, x, top, { width: w, align, lineGap: 2 });
    return pdf.y;
  };
  const height = (value: string, w: number, strong = false, size = 9.5) =>
    font(strong, size).heightOfString(value, { width: w, lineGap: 2 });
  const rule = (top: number) =>
    pdf
      .lineWidth(0.6)
      .strokeColor(line)
      .moveTo(margin, top)
      .lineTo(right, top)
      .stroke();
  const band = (value: string, h: number) => {
    pdf.rect(margin, y, width, h).fillAndStroke(shade, line);
    write(value, margin + pad, y + (h - 10) / 2, width - pad * 2, {
      strong: true,
      size: 10,
      align: 'center',
    });
    y += h;
  };
  const room = (needed: number) => {
    if (y + needed <= bottom) return false;
    pdf.addPage();
    y = margin;
    frame();
    return true;
  };
  frame();

  // Logo and name, centred
  y += 10;
  if (business.logo) {
    try {
      const data = business.logo.split(',')[1];
      if (data) {
        pdf.image(Buffer.from(data, 'base64'), margin + width / 2 - 60, y, {
          fit: [120, 46],
          align: 'center',
          valign: 'center',
        });
        y += 52;
      }
    } catch {
      // The name below still says who the bill is from.
    }
  }
  y =
    write(business.name, margin + pad, y, width - pad * 2, {
      strong: true,
      size: 15,
      align: 'center',
    }) + 6;
  const proforma = invoice.proforma === true;
  band(
    proforma
      ? 'PROFORMA INVOICE'
      : invoice.status === 'cancelled'
        ? 'CANCELLED INVOICE'
        : invoice.status === 'draft'
          ? 'DRAFT INVOICE'
          : Number(invoice.tax) > 0
            ? 'TAX INVOICE'
            : 'INVOICE',
    19,
  );

  // Who it is from and for
  const [year, month, day] = invoice.invoice_day.split('-');
  if (proforma) write(proformaNote, margin + pad, y + 6, width - 130);
  y =
    write(`Date: ${day}.${month}.${year}`, margin + pad, y + 6, width - 16, {
      strong: true,
      align: 'right',
    }) + 2;
  const half = width / 2;
  const party = (heading: string, name: string, details: string[], x: number) =>
    write(
      details.filter(Boolean).join('\n'),
      x,
      write(
        name,
        x,
        write(heading, x, y, half - pad * 2, { strong: true }) + 1,
        half - pad * 2,
        { strong: true, size: 10.5 },
      ) + 1,
      half - pad * 2,
    );
  const from = party(
    'From:',
    business.name,
    [
      business.address,
      business.phone && 'Ph.: ' + business.phone,
      business.email && 'Email: ' + business.email,
      business.gstin && 'GST No. ' + business.gstin,
    ],
    margin + pad,
  );
  const client = party(
    'Client:',
    customer.name ?? '',
    [
      customer.address ?? '',
      customer.mobile ? 'Ph.: ' + customer.mobile : '',
      customer.email ? 'Email: ' + customer.email : '',
      customer.gstin ? 'GST No. ' + customer.gstin : '',
      // A GSTIN holds the PAN in its 3rd to 12th characters.
      customer.gstin ? 'PAN No. ' + customer.gstin.slice(2, 12) : '',
    ],
    margin + half + pad,
  );
  y = Math.max(from, client) + 10;
  write(
    proforma
      ? 'PERIOD: ' + (rental?.month_label ?? '')
      : 'INVOICE NO: ' + (invoice.number ?? 'given when issued'),
    margin + pad,
    y,
    half - pad * 2,
    { strong: true, size: 10.5 },
  );
  const shop = 'SHOP: ' + (rental?.shop ?? '');
  write(shop, margin + half + pad, y, half - pad * 2, {
    strong: true,
    size: 10.5,
  });
  const top = height(shop, half - pad * 2, true, 10.5);
  if (rental?.rental_ends) {
    const [endYear, endMonth, endDay] = rental.rental_ends.split('-');
    write(
      `Rental ends: ${endDay}.${endMonth}.${endYear}`,
      margin + half + pad,
      y + top + 1,
      half - pad * 2,
    );
    y += 13;
  }
  y += Math.max(20, top + 6);
  rule(y);
  y =
    write(
      `${proforma ? 'PROFORMA' : 'INVOICE'} FOR SHOP RENT AND MAINTENANCE - ${rental?.month_label ?? ''}`.toUpperCase(),
      margin + pad,
      y + 6,
      width - pad * 2,
      { strong: true, size: 10.5, align: 'center' },
    ) + 5;

  // Charges
  const columns = [width - 90 - 130, 90, 130] as const;
  const row = (
    values: [string, string, string],
    { strong = false, filled = false } = {},
  ) => {
    const h = Math.max(
      18,
      ...values.map(
        (value, index) =>
          height(value, columns[index]! - pad * 2, strong || filled) + 6,
      ),
    );
    let x = margin;
    values.forEach((value, index) => {
      const w = columns[index]!;
      pdf.lineWidth(0.6).rect(x, y, w, h);
      if (filled) pdf.fillAndStroke(shade, line);
      else pdf.strokeColor(line).stroke();
      write(value, x + pad, y + 4.5, w - pad * 2, {
        strong: strong || filled,
        align: filled || index === 1 ? 'center' : index ? 'right' : 'left',
      });
      x += w;
    });
    y += h;
  };
  const header = () =>
    row(['Description', 'HSN/SAC', `Amount (${invoice.currency})`], {
      filled: true,
    });
  header();
  for (const item of invoice.items) {
    if (room(height(item.description, columns[0] - pad * 2) + 12)) header();
    row([item.description, item.hsn, amount(item.amount)]);
  }
  /** Each payment, when it was made and what was left after it. */
  function paymentHistory() {
    const payments = [...invoice.payments].reverse();
    if (!payments.length) return;
    const widths = [80, 80, width - 80 - 80 - 90 - 130, 90, 130] as const;
    const cells = (values: string[], strong = false, filled = false) => {
      const h =
        Math.max(
          ...values.map((value, index) =>
            height(value, widths[index]! - pad * 2, strong),
          ),
        ) + 6;
      let x = margin;
      values.forEach((value, index) => {
        const w = widths[index]!;
        pdf.lineWidth(0.6).rect(x, y, w, h);
        if (filled) pdf.fillAndStroke(shade, line);
        else pdf.strokeColor(line).stroke();
        write(value, x + pad, y + 4.5, w - pad * 2, {
          strong,
          align: index > 2 ? 'right' : 'left',
        });
        x += w;
      });
      y += h;
    };
    const heading = () =>
      cells(
        ['Paid on', 'Receipt', 'Method', 'Paid', 'Balance left'],
        true,
        true,
      );
    const date = new Intl.DateTimeFormat('en-GB', {
      timeZone: business.timezone,
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
    let left = Math.round(Number(invoice.total) * 100);
    let refunded = 0;
    const balance = () => amount(String(Math.max(left, 0) / 100));
    room(54);
    heading();
    for (const payment of payments) {
      left -= Math.round(Number(payment.amount) * 100);
      refunded += Math.round(Number(payment.refunded) * 100);
      if (room(20)) heading();
      cells([
        date.format(payment.received_at).replaceAll('/', '.'),
        payment.receipt_number,
        payment.method === 'upi'
          ? 'UPI'
          : payment.method
              .replaceAll('_', ' ')
              .replace(/^./, (first) => first.toUpperCase()),
        amount(payment.amount),
        balance(),
      ]);
    }
    if (refunded) {
      left += refunded;
      if (room(20)) heading();
      cells([
        'Refunded',
        '',
        '',
        '- ' + amount(String(refunded / 100)),
        balance(),
      ]);
    }
    if (room(20)) heading();
    row(['Balance due', '', amount(invoice.balance)], { strong: true });
  }
  const discount = Number(invoice.discount);
  const roundOff =
    Math.round(
      (Number(invoice.total) - Number(invoice.taxable) - Number(invoice.tax)) *
        100,
    ) / 100;
  const totals: [string, string, string, boolean?][] = [
    ...(discount
      ? [['Discount', '', '- ' + amount(invoice.discount)] as const]
      : []),
    ['Sub Total', '', amount(invoice.taxable), true],
    ...(invoice.gst_breakdown?.flatMap((tax) => [
      ['CGST', `@ ${tax.rate / 2}%`, amount(String(tax.cgst))] as const,
      ['SGST', `@ ${tax.rate / 2}%`, amount(String(tax.sgst))] as const,
    ]) ?? [
      ['GST', `@ ${Number(invoice.tax_rate)}%`, amount(invoice.tax)] as const,
    ]),
    ...(roundOff ? [['Round off', '', amount(String(roundOff))] as const] : []),
    ...(proforma
      ? [
          [
            'Expected total including GST',
            '',
            amount(invoice.total),
            true,
          ] as const,
        ]
      : ([
          [
            'Value of this Invoice including GST',
            '',
            amount(invoice.total),
            true,
          ],
          // Left empty to fill in by hand; the app does not record TDS.
          ['Less TDS deduction', '@', ''],
          ['Net Amount receivable', '', amount(invoice.total), true],
        ] as const)),
  ].map((entry) => [...entry] as [string, string, string, boolean?]);
  room(totals.length * 18.5);
  for (const [caption, note, value, strong] of totals)
    row([caption, note, value], { strong });
  paymentHistory();
  const words = `(In words: ${moneyWords(invoice.total, invoice.currency)})`;
  room(height(words, width - pad * 2, true) + 14);
  y = write(words, margin + pad, y + 7, width - pad * 2, { strong: true }) + 6;
  rule(y);
  y += 12;

  // Bank details are free text: "Name: value" lines become two columns
  const captionWidth = 130;
  const bank = business.bank_details
    .split('\n')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const colon = entry.indexOf(':');
      return colon > 0
        ? [entry.slice(0, colon).trim(), entry.slice(colon + 1).trim()]
        : ['Bank', entry];
    });
  if (business.gstin) bank.push(['GST No.', business.gstin]);
  const valueWidth = width - 60 - captionWidth - 15 - pad;
  for (const [caption = '', value = ''] of bank) {
    const h = Math.max(
      height(caption, captionWidth, true),
      height(value, valueWidth, true),
    );
    room(h + 4);
    const x = margin + 60;
    write(caption, x, y, captionWidth);
    write(':', x + captionWidth, y, 10);
    write(value, x + captionWidth + 15, y, valueWidth, { strong: true });
    y += h + 2;
  }

  if (business.invoice_footer) {
    room(height(business.invoice_footer, width - pad * 2, false, 8.5) + 14);
    y =
      write(business.invoice_footer, margin + pad, y + 10, width - pad * 2, {
        size: 8.5,
      }) + 4;
  }
  // Space above "Authorised Signatory" for the signature and stamp
  room(66);
  y = Math.max(y + 8, Math.min(bottom - 95, y + 40));
  const signature = Math.min(66, bottom - y - 16);
  write('For ' + business.name, margin + pad, y, half, { strong: true });
  write('Authorised Signatory', margin + pad, y + signature, half, {
    strong: true,
  });
  pdf.end();
}

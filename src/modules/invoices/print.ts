import PDFDocument from 'pdfkit';
import type { Response } from 'express';
import type { PrintableInvoice } from './invoices.js';

const smallNumbers = [
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];
const tens = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
];
function smallWords(value: number): string {
  if (value < 20) return smallNumbers[value] ?? '';
  if (value < 100)
    return [
      tens[Math.floor(value / 10)],
      value % 10 ? smallNumbers[value % 10] : '',
    ]
      .filter(Boolean)
      .join(' ');
  return [
    smallNumbers[Math.floor(value / 100)],
    'hundred',
    value % 100 ? smallWords(value % 100) : '',
  ]
    .filter(Boolean)
    .join(' ');
}
function numberWords(value: bigint, indian: boolean): string {
  const groups = indian
    ? [1000n, 100n, 100n, 100n, 100n, 100n]
    : [1000n, 1000n, 1000n, 1000n, 1000n, 1000n];
  const labels = indian
    ? ['', 'thousand', 'lakh', 'crore', 'arab', 'kharab']
    : ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion'];
  const parts: string[] = [];
  for (const [index, divisor] of groups.entries()) {
    const part = value % divisor;
    if (part)
      parts.unshift(
        [smallWords(Number(part)), labels[index]].filter(Boolean).join(' '),
      );
    value /= divisor;
    if (!value) break;
  }
  return parts.join(' ') || 'zero';
}
function moneyWords(amount: string, currency: string) {
  const [whole = '0', sub = '00'] = amount.split('.');
  const subunit = Number((sub + '00').slice(0, 2));
  const major = numberWords(BigInt(whole), currency === 'INR');
  return currency === 'INR'
    ? `Rupees ${major}${subunit ? ' and ' + smallWords(subunit) + ' paise' : ''} only`
    : `${currency} ${major}${subunit ? ' and ' + smallWords(subunit) + ' hundredths' : ''} only`;
}
const amount = (value: string) =>
  Number(value).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
const margin = 34;
const border = '#52605b';

function makePdf(res: Response, identifier: string, inline: boolean) {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${identifier}.pdf"`,
    'Cache-Control': 'private, no-store',
  });
  const pdf = new PDFDocument({
    size: 'A4',
    margin,
    info: { Title: identifier },
  });
  pdf.on('error', (error) => res.destroy(error));
  pdf.pipe(res);
  return pdf;
}

export const paymentPdf = (res: Response, identifier: string) =>
  makePdf(res, identifier, false);

export function printInvoice(
  res: Response,
  invoice: PrintableInvoice,
  inline: boolean,
) {
  const identifier = invoice.number ?? 'draft-invoice';
  const pdf = makePdf(res, identifier, inline);
  const width = pdf.page.width - margin * 2;
  const bottom = pdf.page.height - margin;
  const business = invoice.business;
  const customer = invoice.customer;
  const title =
    invoice.status === 'cancelled'
      ? 'Cancelled invoice'
      : invoice.status === 'draft'
        ? 'Draft invoice'
        : Number(invoice.tax_rate) > 0
          ? 'Tax invoice'
          : 'Invoice';

  const box = (x: number, y: number, w: number, h: number) =>
    pdf.lineWidth(0.6).strokeColor(border).rect(x, y, w, h).stroke();
  const label = (
    value: string,
    x: number,
    y: number,
    w: number,
    strong = false,
    align: 'left' | 'right' | 'center' = 'left',
  ) =>
    pdf
      .fillColor('#1c2520')
      .font(strong ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(9)
      .text(value, x, y, { width: w, align });
  const heightFor = (value: string, w: number) =>
    pdf.font('Helvetica').fontSize(9).heightOfString(value, { width: w });
  const bodyWidth = width / 2;
  pdf
    .font('Helvetica-Bold')
    .fontSize(17)
    .text(title, margin, margin, { width, align: 'center' });
  let y = margin + 29;
  const supplier = [
    business.name,
    business.address,
    business.phone && 'Contact: ' + business.phone,
    business.email && 'E-mail: ' + business.email,
    business.gstin && 'GSTIN: ' + business.gstin,
  ]
    .filter(Boolean)
    .join('\n');
  const buyer = [
    'Buyer (Bill to)',
    customer.name,
    customer.address,
    customer.mobile,
    customer.email,
  ]
    .filter(Boolean)
    .join('\n');
  const reference = invoice.booking_reference || '—';
  const logoOffset = business.logo ? 72 : 0;
  const supplierHeight = Math.max(
    105,
    heightFor(supplier, bodyWidth - 18 - logoOffset) + 18,
  );
  const buyerHeight = Math.max(62, heightFor(buyer, bodyWidth - 18) + 18);
  const headerHeight = supplierHeight + buyerHeight;
  box(margin, y, bodyWidth, supplierHeight);
  box(margin, y + supplierHeight, bodyWidth, buyerHeight);
  box(margin + bodyWidth, y, bodyWidth, headerHeight);
  if (business.logo) {
    try {
      const data = business.logo.split(',')[1];
      if (data)
        pdf.image(Buffer.from(data, 'base64'), margin + 8, y + 9, {
          fit: [60, 60],
        });
    } catch {
      // Continue with the business details if the logo cannot be decoded.
    }
  }
  label(
    supplier,
    margin + 9 + logoOffset,
    y + 9,
    bodyWidth - 18 - logoOffset,
    true,
  );
  label(buyer, margin + 9, y + supplierHeight + 8, bodyWidth - 18);
  const right = margin + bodyWidth;
  const half = bodyWidth / 2;
  box(right, y, half, 42);
  box(right + half, y, half, 42);
  label('Invoice No.', right + 8, y + 6, half - 16);
  label(
    invoice.number ?? 'Assigned when issued',
    right + 8,
    y + 21,
    half - 16,
    true,
  );
  label('Dated', right + half + 8, y + 6, half - 16);
  label(invoice.invoice_day, right + half + 8, y + 21, half - 16, true);
  box(right, y + 42, bodyWidth, 42);
  label('Booking reference', right + 8, y + 48, bodyWidth - 16);
  label(reference, right + 8, y + 63, bodyWidth - 16, true);
  y += headerHeight;
  const columns = [31, width - 31 - 100 - 90 - 96, 100, 90, 96];
  const cells = (values: string[], h: number, header = false) => {
    let x = margin;
    columns.forEach((w, index) => {
      if (header) pdf.rect(x, y, w, h).fill('#eef3ef');
      box(x, y, w, h);
      label(
        values[index] ?? '',
        x + 6,
        y + 6,
        w - 12,
        header,
        index > 1 ? 'right' : 'left',
      );
      x += w;
    });
    y += h;
  };
  const tableHeader = () =>
    cells(
      ['#', 'Room / venue / service', 'Duration / count', 'Rate', 'Amount'],
      24,
      true,
    );
  const turnPage = () => {
    pdf.addPage();
    y = margin;
  };
  tableHeader();
  for (const [index, item] of invoice.items.entries()) {
    const description = `${item.kind === 'lodging' ? 'Lodging' : item.kind === 'venue' ? 'Venue' : 'Service'} · ${item.description}`;
    const h = Math.max(
      25,
      heightFor(description, (columns[1] ?? 0) - 12) + 13,
      heightFor(
        String(Number(item.quantity)) + ' ' + item.unit,
        (columns[2] ?? 0) - 12,
      ) + 13,
    );
    if (y + h > bottom) {
      turnPage();
      tableHeader();
    }
    cells(
      [
        String(index + 1),
        description,
        String(Number(item.quantity)) + ' ' + item.unit,
        amount(item.unit_price),
        amount(item.amount),
      ],
      h,
    );
  }
  // Keep a generous writing area on short invoices, like the printed reference.
  const remainingSummary = 245;
  const blankHeight = Math.max(0, bottom - remainingSummary - y);
  if (blankHeight > 0) {
    let x = margin;
    for (const columnWidth of columns) {
      box(x, y, columnWidth, blankHeight);
      x += columnWidth;
    }
    y += blankHeight;
  }
  if (y + 190 > bottom) turnPage();
  const totals = [
    ['Line subtotal', amount(invoice.subtotal)],
    ...(invoice.package_price === null
      ? []
      : [['Agreed package price', amount(invoice.priced_subtotal)]]),
    ...(Number(invoice.discount)
      ? [['Discount', '- ' + amount(invoice.discount)]]
      : []),
    ...(Number(invoice.tax_rate)
      ? [
          ['Taxable amount', amount(invoice.taxable)],
          ['Tax (' + Number(invoice.tax_rate) + '%)', amount(invoice.tax)],
        ]
      : []),
    ['Total', `${invoice.currency} ${amount(invoice.total)}`],
    ['Payments received (net)', amount(invoice.paid)],
    ['Balance due', `${invoice.currency} ${amount(invoice.balance)}`],
  ];
  for (const [caption, value] of totals) {
    const strong = caption === 'Total' || caption === 'Balance due';
    box(margin, y, width, 20);
    label(caption ?? '', margin + 8, y + 5, width - 110, strong);
    label(value ?? '', margin + width - 116, y + 5, 108, strong, 'right');
    y += 20;
  }
  const words =
    'Amount chargeable (in words): ' +
    moneyWords(invoice.total, invoice.currency);
  const wordsHeight = heightFor(words, width - 16) + 16;
  box(margin, y, width, wordsHeight);
  label(words, margin + 8, y + 7, width - 16, true);
  y += wordsHeight;
  const footer = business.invoice_footer || 'Generated by StayVenue.';
  const bank = business.bank_details
    ? 'Payment details\n' + business.bank_details
    : 'Authorised signature';
  const footerHeight = Math.max(
    77,
    heightFor(footer, bodyWidth - 16) + 25,
    heightFor(bank, bodyWidth - 16) + 25,
  );
  if (y + footerHeight > bottom) turnPage();
  box(margin, y, bodyWidth, footerHeight);
  box(margin + bodyWidth, y, bodyWidth, footerHeight);
  label(footer, margin + 8, y + 8, bodyWidth - 16);
  label(bank, margin + bodyWidth + 8, y + 8, bodyWidth - 16);
  label(
    'Customer signature',
    margin + 8,
    y + footerHeight - 15,
    bodyWidth - 16,
  );
  if (business.bank_details)
    label(
      'Authorised signature',
      margin + bodyWidth + 8,
      y + footerHeight - 15,
      bodyWidth - 16,
    );
  pdf.end();
}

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
export function moneyWords(amount: string, currency: string) {
  const [whole = '0', sub = '00'] = amount.split('.');
  const subunit = Number((sub + '00').slice(0, 2));
  const major = numberWords(BigInt(whole), currency === 'INR');
  return currency === 'INR'
    ? `Rupees ${major}${subunit ? ' and ' + smallWords(subunit) + ' paise' : ''} only`
    : `${currency} ${major}${subunit ? ' and ' + smallWords(subunit) + ' hundredths' : ''} only`;
}
export const amount = (value: string) =>
  Number(value).toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
export const margin = 34;
const border = '#52605b';
export const proformaNote =
  'This is not a tax invoice. It shows the expected charges and is not a receipt.';
/** The number given on issue, or a file name for what is not issued yet. */
export const documentName = (invoice: PrintableInvoice) =>
  invoice.number ??
  (invoice.proforma
    ? 'proforma-' + (invoice.booking_reference ?? invoice.invoice_day)
    : 'draft-invoice');

export function makePdf(res: Response, identifier: string, inline: boolean) {
  res.set({
    'Content-Type': 'application/pdf',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${identifier.replaceAll('/', '-')}.pdf"`,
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
  const proforma = invoice.proforma === true;
  const pdf = makePdf(res, documentName(invoice), inline);
  const width = pdf.page.width - margin * 2;
  const bottom = pdf.page.height - margin;
  const business = invoice.business;
  const customer = invoice.customer;
  const rental = invoice.rental;
  const title = proforma
    ? 'Proforma invoice'
    : invoice.status === 'cancelled'
      ? 'Cancelled invoice'
      : invoice.status === 'draft'
        ? 'Draft invoice'
        : Number(invoice.tax) > 0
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

  pdf
    .font('Helvetica-Bold')
    .fontSize(17)
    .text(title.toUpperCase(), margin, margin, { width, align: 'center' });
  let y = margin + 29;
  if (proforma) {
    label(proformaNote, margin, y - 5, width, false, 'center');
    y += 12;
  }
  const band = '#303437';
  const supplier = [
    business.address,
    business.phone && 'Contact: ' + business.phone,
    business.email && 'Email: ' + business.email,
  ]
    .filter(Boolean)
    .join('\n');
  const buyer = [
    'Name: ' + customer.name,
    customer.gstin && 'GSTIN: ' + customer.gstin,
    customer.address && 'Address: ' + customer.address,
    customer.mobile && 'Phone: ' + customer.mobile,
    customer.email && 'Email: ' + customer.email,
  ]
    .filter(Boolean)
    .join('\n');
  const reverseLabel = (
    value: string,
    x: number,
    top: number,
    w: number,
    align: 'left' | 'right' = 'left',
    size = 9,
  ) =>
    pdf
      .fillColor('#ffffff')
      .font('Helvetica-Bold')
      .fontSize(size)
      .text(value, x, top, { width: w, align });
  const gstin = business.gstin ? 'GSTIN ' + business.gstin : '';
  const nameWidth = width - (gstin ? 162 : 16);
  const bandHeight = Math.max(
    25,
    pdf
      .font('Helvetica-Bold')
      .fontSize(13)
      .heightOfString(business.name, { width: nameWidth }) + 12,
  );
  pdf.rect(margin, y, width, bandHeight).fill(band);
  reverseLabel(business.name, margin + 8, y + 6, nameWidth, 'left', 13);
  if (gstin) reverseLabel(gstin, margin + width - 145, y + 7, 137, 'right');
  y += bandHeight;

  const metaWidth = 164;
  const supplierWidth = width - metaWidth;
  const logoOffset = business.logo ? 88 : 0;
  const metadata = [
    ...(proforma
      ? []
      : [['Invoice No.', invoice.number ?? 'Assigned when issued']]),
    [proforma ? 'Date' : 'Invoice Date', invoice.invoice_day],
    ...(invoice.booking_reference
      ? [['Booking', invoice.booking_reference]]
      : []),
    ...(rental
      ? [
          ['Bill Month', rental.month_label],
          ['Shop', rental.shop],
        ]
      : []),
  ].map(([caption, value]) => ({
    caption: caption ?? '',
    value: value ?? '',
    height: Math.max(22, heightFor(value ?? '', metaWidth - 78) + 12),
  }));
  const metadataHeight = metadata.reduce((total, row) => total + row.height, 0);
  const supplierHeight = Math.max(
    metadataHeight,
    business.logo ? 71 : 0,
    heightFor(supplier, supplierWidth - 16 - logoOffset) + 16,
  );
  box(margin, y, supplierWidth, supplierHeight);
  box(margin + supplierWidth, y, metaWidth, supplierHeight);
  if (business.logo) {
    try {
      const data = business.logo.split(',')[1];
      if (data)
        // Centred in its own space beside the address
        pdf.image(Buffer.from(data, 'base64'), margin + 8, y + 8, {
          fit: [80, supplierHeight - 16],
          align: 'center',
          valign: 'center',
        });
    } catch {
      // Keep the supplier details visible if the saved logo cannot be decoded.
    }
  }
  label(
    supplier,
    margin + 8 + logoOffset,
    y + 8,
    supplierWidth - 16 - logoOffset,
  );
  let metaY = y;
  const metaX = margin + supplierWidth;
  for (const [index, row] of metadata.entries()) {
    const height =
      index === metadata.length - 1 ? y + supplierHeight - metaY : row.height;
    box(metaX, metaY, 66, height);
    box(metaX + 66, metaY, metaWidth - 66, height);
    label(row.caption, metaX + 6, metaY + 6, 54, true);
    label(row.value, metaX + 72, metaY + 6, metaWidth - 78);
    metaY += height;
  }
  y += supplierHeight;
  const buyerHeight = heightFor(buyer, width - 16) + 34;
  box(margin, y, width, buyerHeight);
  label('Customer Details', margin + 8, y + 7, width - 16, true);
  label(buyer, margin + 8, y + 22, width - 16);
  y += buyerHeight + 12;
  if (rental) {
    label(
      ('Shop rent and maintenance - ' + rental.month_label).toUpperCase(),
      margin,
      y - 2,
      width,
      true,
      'center',
    );
    y += 16;
  }
  // Rental bills follow SRC's own tax invoice: HSN/SAC code and amount.
  const columns = rental
    ? [31, width - 31 - 90 - 110, 90, 110]
    : [31, width - 31 - 100 - 90 - 96, 100, 90, 96];
  const cells = (values: string[], h: number, header = false) => {
    let x = margin;
    columns.forEach((w, index) => {
      const align = index > 1 ? 'right' : 'left';
      if (header) {
        pdf.rect(x, y, w, h).fill(band);
        reverseLabel(values[index] ?? '', x + 6, y + 6, w - 12, align);
      } else {
        box(x, y, w, h);
        label(values[index] ?? '', x + 6, y + 6, w - 12, false, align);
      }
      x += w;
    });
    y += h;
  };
  const tableHeader = () =>
    cells(
      rental
        ? ['No.', 'Description of Services', 'HSN/SAC', 'Taxable Amount']
        : [
            'No.',
            'Description of Services',
            'Duration / Count',
            'Rate',
            'Amount',
          ],
      24,
      true,
    );
  const turnPage = () => {
    pdf.addPage();
    y = margin;
  };
  tableHeader();
  for (const [index, item] of invoice.items.entries()) {
    const kind = {
      lodging: 'Lodging',
      venue: 'Venue',
      service: 'Service',
      rent: 'Rent',
    }[item.kind];
    const description = rental
      ? item.description
      : `${kind} · ${item.description}`;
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
      rental
        ? [String(index + 1), description, item.hsn, amount(item.amount)]
        : [
            String(index + 1),
            description,
            String(Number(item.quantity)) + ' ' + item.unit,
            amount(item.unit_price),
            amount(item.amount),
          ],
      h,
    );
  }
  const roundOff = rental
    ? Math.round(
        (Number(invoice.total) -
          Number(invoice.taxable) -
          Number(invoice.tax)) *
          100,
      ) / 100
    : 0;
  const totalCaption = proforma ? 'Expected total' : 'Total Invoice Value';
  const totals = [
    ['Line subtotal', amount(invoice.subtotal)],
    ...(invoice.package_price === null
      ? []
      : [['Agreed package price', amount(invoice.priced_subtotal)]]),
    ...(Number(invoice.discount)
      ? [['Discount', '- ' + amount(invoice.discount)]]
      : []),
    ...(invoice.gst_breakdown
      ? invoice.gst_breakdown.flatMap((row) => [
          [
            'Taxable value (GST ' + row.rate + '%)',
            amount(String(row.taxable)),
          ],
          ['CGST (' + row.rate / 2 + '%)', amount(String(row.cgst))],
          ['SGST (' + row.rate / 2 + '%)', amount(String(row.sgst))],
        ])
      : Number(invoice.tax_rate)
        ? [
            ['Taxable amount', amount(invoice.taxable)],
            ['Tax (' + Number(invoice.tax_rate) + '%)', amount(invoice.tax)],
          ]
        : []),
    ...(roundOff ? [['Round off', amount(String(roundOff))]] : []),
    [totalCaption, `${invoice.currency} ${amount(invoice.total)}`],
    ...(proforma && !Number(invoice.paid)
      ? []
      : [
          ['Payments received (net)', amount(invoice.paid)],
          ['Balance due', `${invoice.currency} ${amount(invoice.balance)}`],
        ]),
  ];
  const words =
    'Amount in words: ' + moneyWords(invoice.total, invoice.currency);
  const wordsHeight = heightFor(words, width - 16) + 16;
  const bank = business.bank_details
    ? 'Bank Details\n' + business.bank_details
    : '';
  const footer = business.invoice_footer;
  const bankWidth = width * 0.56;
  const signatory = 'For ' + business.name;
  const footerHeight = Math.max(
    68,
    heightFor(bank, bankWidth - 16) + 16,
    heightFor(signatory, width - bankWidth - 16) + 54,
  );
  const declarationHeight = footer ? heightFor(footer, width - 16) + 29 : 0;
  const summaryHeight =
    totals.length * 19 + wordsHeight + footerHeight + declarationHeight;
  const blankHeight = Math.max(
    0,
    Math.min(155, bottom - y - summaryHeight - 6),
  );
  if (blankHeight) cells([], blankHeight);
  if (y + summaryHeight > bottom) turnPage();
  for (const [caption, value] of totals) {
    if (caption === totalCaption) {
      pdf.rect(margin, y, width, 19).fill(band);
      reverseLabel(caption, margin + 8, y + 5, width - 124);
      reverseLabel(value ?? '', margin + width - 116, y + 5, 108, 'right');
    } else {
      box(margin, y, width, 19);
      label(
        caption ?? '',
        margin + 8,
        y + 5,
        width - 124,
        caption === 'Balance due',
      );
      label(
        value ?? '',
        margin + width - 116,
        y + 5,
        108,
        caption === 'Balance due',
        'right',
      );
    }
    y += 19;
  }
  box(margin, y, width, wordsHeight);
  label(words, margin + 8, y + 7, width - 16, true);
  y += wordsHeight;
  if (footer) {
    box(margin, y, width, declarationHeight);
    label(
      'Declaration / Terms and Conditions',
      margin + 8,
      y + 6,
      width - 16,
      true,
    );
    label(footer, margin + 8, y + 18, width - 16);
    y += declarationHeight;
  }
  box(margin, y, bankWidth, footerHeight);
  box(margin + bankWidth, y, width - bankWidth, footerHeight);
  label(bank, margin + 8, y + 8, bankWidth - 16);
  label(
    signatory,
    margin + bankWidth + 8,
    y + 8,
    width - bankWidth - 16,
    true,
    'right',
  );
  label(
    'Authorised Signatory',
    margin + bankWidth + 8,
    y + footerHeight - 16,
    width - bankWidth - 16,
    true,
    'right',
  );
  pdf.end();
}

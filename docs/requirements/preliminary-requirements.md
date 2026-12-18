# StayVenue preliminary requirements

## Project vision

StayVenue aims to centralize day-to-day operations for a lodging and event hall business. The proposed workflows cover reservations, event bookings, customer records, billing, payments, staff, and reporting. Client interviews and a requirements questionnaire will establish the operational rules before feature development begins.

## Confirmed project scope

Phase 1 establishes independent frontend and backend applications, environment configuration, a placeholder landing page, a health endpoint, and documentation. The project brief identifies lodging and event hall operations as the business context. Detailed client rules and workflows remain open.

## Confirmed business requirements

### Bookings and custom pricing

- A customer can book lodging, a party venue, or both. A combined booking links the relevant rooms, stay dates, and venue reservation to the same customer.
- Staff can customize prices for individual room stays, venue reservations, packages, and add-on services. A booking-specific price leaves the standard rate available for future bookings.
- A combined booking supports custom prices for its individual charges and a negotiated package price for lodging and venue together. The agreed prices carry through to the quote, booking, and invoice.

### Printed invoice

Use the sample in the local `invoiceTemplate/` directory as the layout reference for the printed invoice and downloadable PDF. Use the lodging and venue business’s configured branding, details, and billing data.

- Use a bordered layout with the business logo and contact details, bill-to information, and the invoice number, date, and booking reference in the header.
- Use a ruled table for lodging, venue, and add-on charge lines. Include the service description, quantity and unit, rate, amount, and applicable tax fields. Keep lodging and venue charges identifiable on a combined invoice.
- Show the grand total in rupees and in words. Where applicable, show the taxable amount, tax breakdown, and rounding. Show advances received and the remaining balance when the booking has a payment history.
- Reserve footer space for the declaration, configured bank or payment details, and signature areas shown in the reference.

## Proposed business modules

| Module                           | Preliminary scope                                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication and staff         | Owner, administrator, manager, and staff accounts, permission levels, and activity tracking.                                                                    |
| Lodging                          | Room categories, rates, availability, reservations, check-in and check-out, extensions, incidental charges, occupancy, and housekeeping status.                 |
| Event halls                      | Hourly, session, or full-day bookings, availability, quotations, packages, add-on services, confirmations, cancellations, and rescheduling.                     |
| Customers                        | Contact details, identity verification where required, booking and payment history, and linked lodging and event hall reservations.                             |
| Billing and invoices             | GST and non-GST billing as applicable, separate or combined invoices, incidental charges, discounts, advance receipts, balances, corrections, and PDF invoices. |
| Payments                         | Cash, UPI, card, and bank transfer, with support for partial payments, advances, installments, refunds, and security deposits.                                  |
| Dashboard, expenses, and reports | Daily and monthly revenue by business line, occupancy, upcoming events, unpaid balances, expenses, profit analysis, and PDF and Excel exports.                  |
| Business settings                | Branding and business information, invoice and tax configuration, rates, booking terms, and cancellation policies.                                              |

Potential later enhancements include multi-branch support, WhatsApp and SMS notifications, reminders, online payments, public booking, accounting integrations, and multilingual support.

## Working assumptions

- The initial application is intended for internal staff use at an existing lodging and event hall operation.
- Customer identity documents and invoice files require private storage. Collection, access, and retention policies need client confirmation.

## Decisions for the client meeting

- Confirm property and hall inventory, booking calendar units, overlap rules, standard pricing, seasonal rates, and housekeeping workflows.
- Confirm who can enter or approve custom prices, how a negotiated package amount is split across lodging, venue, and add-ons for invoicing and reporting, and how changes after a quote or invoice are handled.
- Walk through booking, check-in, check-out, rescheduling, cancellation, and refund scenarios, including approval steps and exceptions.
- Confirm staff roles, permission boundaries, ownership of adjustments, and the activities requiring an audit trail.
- Confirm customer data fields, identity verification, and retention rules.
- Confirm print paper size, required invoice fields and footer wording, separate versus combined invoice rules, tax treatment, numbering, discounts, and corrections with the client’s accounting contact. Obtain example quotations, advance receipts, and reports.
- Confirm payment reconciliation, deposits, outstanding balances, refunds, expense categories, and reporting periods and exports.
- Prioritize initial business features and identify data migration and integration needs.

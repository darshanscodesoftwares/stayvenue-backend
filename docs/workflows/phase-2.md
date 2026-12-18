# StayVenue Phase 2 workflow notes

## Client proof of concept

The first client demo should answer one question. Can reception book rooms, a party venue, or both for one customer, agree a price, and print an invoice showing the advance and balance? Use sample data and a preconfigured business profile. Keep the existing implementation available for later development while reducing the screens and decisions shown in the POC.

### 1. Keep in the POC

| Screen   | Scope                                                                                                                                                                                                                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Today    | Show today's figures, arrivals and departures, upcoming events, bookings with a balance due, and one month-to-date revenue chart. Include a New booking action.                                                                                                       |
| Bookings | Use one form for rooms, a party venue, or both. Find or add a customer, select available dates and resources, override rates or enter a combined price, add a manual service charge, and record an advance. Keep confirmation, check-in, check-out, and cancellation. |
| Invoices | Start from the booking, review the charges and advance, issue the invoice, and download or print the A4 PDF based on the supplied sample. Record the remaining payment from the invoice.                                                                              |
| Setup    | Give admins one place to set up rooms, room categories, venues, default rates, and basic invoice branding and business details. Preconfigure it for the demo.                                                                                                         |

POC sidebar order is **Today**, **Bookings**, **Invoices**, then **Setup** for admins. Keep secure sign-in, admin and staff access, overlap protection, backend totals, payment history, and the issued invoice record.

### 2. Remove from the demo navigation or simplify

| Current area                              | POC treatment                                                                                                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dashboard                                 | Keep the designed front desk overview under Today. Show one revenue chart and hide detailed breakdowns and secondary metrics.                                                     |
| Lodging, Room Categories, and Event Halls | Move inventory configuration into Setup. Show availability from Bookings.                                                                                                         |
| Customers                                 | Hide the standalone directory. Keep customer search and creation inside the booking form and open customer details from a booking. Collect name and contact details for the demo. |
| Billing & Invoices                        | Rename it to Invoices. Lead with invoices from bookings. Keep direct invoices out of the demo flow until the client confirms they need them.                                      |
| Payments                                  | Hide the standalone register. Show payments and receipts on the booking or invoice, with refunds handled from the payment record if needed.                                       |
| Expenses and Reports                      | Hide both. Show balances due in Today and on the relevant booking or invoice.                                                                                                     |
| Services, Staff, and Settings             | Hide the standalone Services and Staff screens. Use a manual add-on charge and prepared demo accounts. Move essential business and invoice settings into Setup.                   |

Use a standard rate with a manual override for each resource. Offer a single combined price when lodging and venue are booked together. Leave detailed hourly, session, and seasonal rules, separate security deposits, and advanced discounts out of the demo.

### 3. Revisit after client feedback

1. **Collections and reconciliation.** Confirm who closes the day, which payment totals they need, and what they do with refunds or deposits.
2. **Invoice and pricing rules.** Review the client's printed invoice, tax fields, numbering, discounts, direct invoices, and how they quote combined bookings.
3. **Booking policies.** Confirm enquiry holds, cancellations, rescheduling, and whether rooms and events need separate check-in or completion within one booking.
4. **Expenses and reporting.** Confirm what the client currently tracks, which reports they use, and whether they need CSV exports.
5. **Staff and administrative workflows.** Expand permissions, saved services, and pricing automation when the client identifies who owns those tasks and how often they occur.

### Demo walkthrough

Create a sample customer, book two rooms and a party venue together, enter a negotiated rate and a manual add-on, record an advance, then issue and print the invoice. Verify the advance appears once, record the balance, and show the invoice as paid. Ask the client to walk through a recent booking and compare it with this flow. Use the differences to set the next development priorities.

## Full Phase 2 workflow reference

1. Sign in as an administrator. Configure the business identity, branding, timezone, payment methods, and invoice defaults in Settings.
2. Create room categories, rooms, event halls, and reusable services, or run the optional demonstration seed.
3. Create or select a customer and make a lodging, venue, or combined booking. The booking form checks resource availability for each time range and lets staff negotiate line rates or the combined price.
4. Record an advance and any separate security deposit. Use the booking status actions to confirm, check in or start, and check out or complete.
5. Create an invoice draft from the booking and review the charges. The invoice already includes the net booking advances. Issue the invoice, record the remaining payment, and download or print the PDF.
6. Record operating expenses and use Reports to compare invoices, collections, refunds, and expenses.

## Booking and billing behavior

- Pending and confirmed bookings reserve their resources. PostgreSQL prevents overlapping reservations for the same room or venue in concurrent requests. The next reservation can begin when the prior reservation ends.
- Booking times are entered in the configured business timezone. Nightly room charges use the difference between local calendar dates with a minimum of one night. Venue pricing supports hourly, session, full-day, and custom rates. The form supports quantity and price overrides. Combined bookings capture separate lodging and event guest counts.
- The negotiated package price replaces the line subtotal before discount and tax. The API calculates all totals with PostgreSQL `NUMERIC`. Reports allocate combined invoiced revenue across lodging, venue, and services in proportion to their pre-adjustment line amounts, with rounding reconciled to the invoice total.
- A linked invoice draws from the booking payment ledger. New payments against a linked invoice go to the same ledger. Security deposits have a separate purpose and stay out of settlement and revenue calculations.
- Issuing assigns an invoice number and saves the customer and business details as they appeared at issuance. Subsequent refunds and settlements update the payment summary. Cancelled financial records remain in history.
- The A4 invoice follows the supplied reference's bordered header, itemized lines, totals, amount in words, and payment and signature footer. The Print action opens the A4 PDF in the browser's PDF viewer. Reports offer a print view for the current page and CSV export for the complete filtered result.
- Reports show invoiced revenue and actual collections separately. Refunds reduce net cash on the refund date. Historical amounts keep their original currency. Each financial report filters to one currency.
- The audit log records administrative actions, booking status changes, invoice lifecycle events, payments, and refunds. Customer records store an optional identity reference only.

## Client decisions to confirm

- Confirm how long pending reservations should hold inventory and whether different resources need independent check-in or check-out within a combined booking. Phase 2 transitions the booking as a whole.
- Confirm cancellation charges, deposit treatment, adjusted invoice approvals, and allocation of negotiated package prices.
- Confirm invoice taxes, tax components, service classification fields, numbering rules, and declaration wording with the accounting contact. Phase 2 uses one configurable invoice-level rate and two decimal places. The template uses tax labels rather than assuming a particular tax regime or compliance.
- Confirm whether final invoices need a distinct credit-note workflow, additional payment receipt conventions, or longer customer history views. The current customer detail returns the 100 most recent entries of each record type.

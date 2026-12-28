# ADR-005: Annual contracts and invoice billing (C.2)

- **Status:** Proposed (design only; nothing implemented yet).
- **Workstream:** C.2, procurement path: annual contracts, invoicing / NET-30
- **Owner:** Paul. **Approver:** Kurt. Commercial terms go to Charles.
- **Builds on:** [organization-licenses.md](organization-licenses.md) (ADR-004, C.1, PR #21). This work can only merge after C.1.

Prices, discounts and contract amounts are deliberately left out of this document because the repository is public. They live in Stripe and in the team's private notes; the code only reads them from Stripe.

## Context

Larger customers usually can't pay by card. Their procurement team wants a yearly contract and an invoice they pay by bank transfer within 30 days (NET-30). Today Prometheus can only sell a monthly plan through Stripe Checkout with a card:

- `plans` holds one Stripe Price per plan, and every Price is monthly.
- Checkout (`createCheckoutSession`) always collects a card up front. Stripe Checkout cannot create a subscription that is paid by invoice.
- Access to a paid plan requires `organization_subscriptions.status = 'active'` (`packages/billing/src/access.ts`). Any other status drops the organization to Free immediately.
- Paid usage is counted from the subscription's `current_period_start` (`getCurrentPlanInfo`). On a yearly subscription that period is twelve months long, so an annual customer would get one month's requests for the whole year. **This has to change before any annual plan is sold**, whether it's paid by card or by invoice.
- The webhook already keeps `status`, the period and the license count in sync from `customer.subscription.*` events, and C.1 already refuses a second checkout while a subscription is open.

## Decision

### 1. Two separate features

| Feature | Who uses it | How it's set up |
|---|---|---|
| **Annual billing** (pay once a year) | Any organization | Self-serve: Checkout offers monthly or annual. Card payment, same as today. |
| **Invoice billing** (pay by bank transfer, NET-30) | Approved customers only | Sales-led: Prometheus staff create it from the internal admin console (C.4). Never self-serve. |

Invoice billing is normally annual, but nothing in the design forces that.

### 2. Data model

- `plans.annual_provider_plan_id text null`: the Stripe Price id of the yearly Price. A plan without one isn't offered yearly.
- `organization_subscriptions.billing_interval text not null default 'month'` (`'month' | 'year'`): read from the subscription item's Price by the webhook.
- `organization_subscriptions.collection_method text not null default 'charge_automatically'` (`'charge_automatically' | 'send_invoice'`): read from the Stripe subscription by the webhook.
- No new table. Stripe stays the source of truth for invoices, due dates and payments; the Billing page already lists Stripe invoices (C.3).

### 3. Usage limits stay monthly

Limits are per month for every plan. For a subscription billed yearly, usage is counted from the start of the **current month of the contract** (the latest monthly anniversary of `current_period_start`), not from the start of the year. Monthly subscriptions behave exactly as today. C.5's 80% / 100% alerts follow the same monthly window, so annual customers keep getting them every month.

### 4. Creating an invoice-billed subscription (staff only)

From the organization's page in the internal admin console, a super_admin (or admin; see open questions) fills in:

- plan, interval (normally annual) and number of licenses;
- billing contact email and company billing details (address, tax id if any);
- payment terms in days (default 30);
- optional purchase-order number, printed on the invoice.

The server then:

1. Creates or reuses the organization's Stripe Customer, with the billing email and address.
2. Creates the subscription with `collection_method: 'send_invoice'` and `days_until_due` set to the terms. Stripe emails the invoice with its payment instructions (bank transfer must be enabled as a payment method in Stripe).
3. Records an audit-log entry (`create_invoice_subscription`) with who did it and the terms.

Refused if the organization already has an open subscription (the C.1 rule). Moving an existing card customer to invoice billing is done in Stripe by staff and picked up by the webhook.

### 5. Access while an invoice is unpaid

- **Before the due date:** Stripe keeps the subscription `active`, so access works as normal.
- **After the due date:** Stripe marks the subscription `past_due` (with Stripe's default setting for unpaid invoices; the setting must not be "cancel the subscription"). Today that drops the organization to Free at once. For invoice billing that's too harsh, because bank transfers are often a few days late. Proposed:
  - a **grace period** after the due date (proposed 14 days) during which access continues;
  - a banner for owners and billing managers from the due date ("Invoice INV-… is overdue. Pay it to keep access."), reusing C.5's banner;
  - an email to the billing contact when the invoice becomes overdue (`invoice.overdue` webhook), sent through the same Make.com hook as C.5;
  - after the grace period, the organization falls back to Free like any other unpaid subscription. Nothing is deleted.
- Card-paid subscriptions keep today's behavior.

### 6. Renewals and license changes

- Stripe renews automatically and sends the next year's invoice. Its renewal reminder emails are switched on in the Stripe Dashboard (no code).
- **Adding licenses mid-year:** the existing change-licenses flow works. For invoice billing Stripe sends a prorated invoice with the same payment terms instead of charging a card. The licenses are added right away, without waiting for payment, because waiting 30 days would block the customer. This means `changeSubscriptionQuantity` can't use `pending_if_incomplete` for these subscriptions (that only works when Stripe charges a card); it needs its own path.
- **Removing licenses mid-year:** not offered for annual contracts; the lower count applies at renewal (same as ADR-004, open question 6).

### 7. Webhook changes

- `customer.subscription.created/updated`: also store `billing_interval` and `collection_method`.
- `invoice.overdue`: start the grace period and send the overdue email.
- `invoice.paid`: clear the overdue banner.
- `invoice.payment_failed` needs a change: today it sets the subscription to `past_due` straight away. Stripe never charges an invoice-billed customer automatically, but it still sends this event if the customer tries to pay the invoice online and the payment fails. For `send_invoice` subscriptions the handler must ignore it and leave the status to Stripe, so a failed attempt before the due date doesn't cut off access.

## Out of scope

- Signed contracts and order forms: handled outside the app (for example a document the customer signs). The app only stores the purchase-order number.
- Tax calculation (Stripe Tax) and multi-currency.
- Payment by cheque or other offline methods. Staff can mark an invoice paid in Stripe, and the webhook handles the rest.
- Self-serve invoice billing.

## Implementation plan

1. Monthly usage window for yearly subscriptions (section 3), with tests. Needed even for card-paid annual plans.
2. Migration: `plans.annual_provider_plan_id`, `organization_subscriptions.billing_interval`, `organization_subscriptions.collection_method`.
3. Checkout: monthly / annual choice on the Billing page when the plan has a yearly Price.
4. Webhook: store interval and collection method; handle `invoice.overdue` and `invoice.paid`.
5. Grace period in `getCurrentPlanInfo` for `send_invoice` subscriptions, plus banner and overdue email.
6. Internal admin form to create an invoice-billed subscription, with audit log.
7. Tests for each step, and one end-to-end run in Stripe test mode.

## Open questions

| # | Question | Who decides |
|---|---|---|
| 1 | Is there a discount for paying yearly? (Configured in Stripe; not stored here.) | Charles |
| 2 | Who can get invoice billing: any organization staff approve, or only above a minimum number of licenses or contract value? | Charles |
| 3 | Payment terms: always NET-30, or also NET-45 / NET-60 for some customers? | Charles |
| 4 | Grace period after an invoice is due before access stops (proposed 14 days)? | Kurt / Charles |
| 5 | Who may create an invoice-billed subscription: super_admin only, or admin too? | Kurt |
| 6 | Should licenses added mid-year be usable before their invoice is paid? (Proposed: yes.) | Kurt / Charles |
| 7 | Do we need Stripe Tax or a VAT/tax id on invoices for the first customers? | Kurt |

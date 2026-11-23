import { NextResponse, type NextRequest } from 'next/server';
import { desc, eq } from 'drizzle-orm';
import { getActiveOrganization, getCurrentProfile, requireOrganizationBillingManager } from '@prometheus/auth';
import { organizationSubscriptions, plans, subscriptions } from '@prometheus/database';
import { createCheckoutSession, createStripeClient, getOpenOrganizationSubscription, parseLicenseQuantity } from '@prometheus/billing';
import { auth } from '@/lib/auth';
import { db } from '@/lib/db';
import { env } from '@/lib/env';

export async function POST(request: NextRequest) {
  const session = await auth();
  const profile = session?.user?.id ? await getCurrentProfile(db, session.user.id) : null;

  if (!profile || profile.status !== 'active') {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }

  let body: { planCode?: string; quantity?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Malformed JSON body.' }, { status: 400 });
  }

  if (!body.planCode) {
    return NextResponse.json({ error: '"planCode" is required.' }, { status: 400 });
  }

  const [plan] = await db.select().from(plans).where(eq(plans.code, body.planCode)).limit(1);

  if (!plan || !plan.providerPlanId) {
    return NextResponse.json({ error: 'Plan is not available for checkout.' }, { status: 400 });
  }

  const activeOrganization = await getActiveOrganization(db, profile.id);
  if (activeOrganization) {
    try {
      await requireOrganizationBillingManager(db, profile.id, activeOrganization.id);
    } catch {
      return NextResponse.json({ error: 'Only the organization owner or billing manager can change this plan.' }, { status: 403 });
    }

    // A second checkout would start a second subscription with its own
    // licenses, billing the organization twice -- including while a failed
    // payment on the first one is still being retried.
    const existing = await getOpenOrganizationSubscription(db, activeOrganization.id);
    if (existing) {
      return NextResponse.json(
        {
          error:
            existing.status === 'active' || existing.status === 'trialing'
              ? 'This organization already has a plan. Change its license count on the Billing page, or switch plans from Manage billing.'
              : "This organization's last payment didn't go through. Update the payment method in Manage billing instead of starting a new plan.",
        },
        { status: 409 }
      );
    }
  }

  const licenses = parseLicenseQuantity(body.quantity, activeOrganization ? 'organization' : 'individual');
  if (!licenses.ok) {
    return NextResponse.json({ error: licenses.error }, { status: 400 });
  }

  // Reuse the same Stripe Customer across purchases/upgrades instead of
  // letting Stripe create a new one every time.
  const [priorSubscription] = activeOrganization
    ? await db
        .select({ providerCustomerId: organizationSubscriptions.providerCustomerId })
        .from(organizationSubscriptions)
        .where(eq(organizationSubscriptions.organizationId, activeOrganization.id))
        .orderBy(desc(organizationSubscriptions.createdAt))
        .limit(1)
    : await db
        .select({ providerCustomerId: subscriptions.providerCustomerId })
        .from(subscriptions)
        .where(eq(subscriptions.userId, profile.id))
        .orderBy(desc(subscriptions.createdAt))
        .limit(1);

  const stripe = createStripeClient(env.stripeSecretKey);

  try {
    const checkoutSession = await createCheckoutSession(stripe, {
      customerId: priorSubscription?.providerCustomerId ?? null,
      customerEmail: profile.email,
      userId: profile.id,
      organizationId: activeOrganization?.id ?? null,
      priceId: plan.providerPlanId,
      quantity: licenses.quantity,
      successUrl: `${env.appUrl}/dashboard/billing/success`,
      cancelUrl: `${env.appUrl}/dashboard/billing`,
    });

    if (!checkoutSession.url) {
      return NextResponse.json({ error: 'Stripe did not return a checkout URL.' }, { status: 502 });
    }

    return NextResponse.json({ checkout_url: checkoutSession.url });
  } catch (err) {
    return NextResponse.json({ error: 'Failed to create checkout session.', detail: String(err) }, { status: 502 });
  }
}

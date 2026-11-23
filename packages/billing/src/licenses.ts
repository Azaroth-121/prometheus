import { and, desc, eq, gt, inArray, isNotNull, or, sql } from 'drizzle-orm';
import type { Database } from '@prometheus/database';
import { adminAuditLogs, organizationMembers, organizationSubscriptions } from '@prometheus/database';
import type { Queryable, Transaction } from './access';

/**
 * Bounds for how many organization licenses one checkout can buy (ADR-004,
 * documentation/architecture/organization-licenses.md). Placeholders: the
 * real minimum and the "contact sales" ceiling are an open pricing question.
 */
export const ORGANIZATION_LICENSE_MIN = 1;
export const ORGANIZATION_LICENSE_MAX = 1000;

export type LicenseQuantityResult = { ok: true; quantity: number } | { ok: false; error: string };

/**
 * Validates the license count a checkout request asks for. Individual plans
 * are always a single license; an organization checkout that omits it buys
 * the minimum, which keeps callers that predate licenses working unchanged.
 */
export function parseLicenseQuantity(value: unknown, scope: 'individual' | 'organization'): LicenseQuantityResult {
  if (value === undefined || value === null) {
    return { ok: true, quantity: scope === 'organization' ? ORGANIZATION_LICENSE_MIN : 1 };
  }

  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, error: 'Enter a whole number of licenses.' };
  }

  if (scope === 'individual') {
    return value === 1 ? { ok: true, quantity: 1 } : { ok: false, error: 'Individual plans include a single license.' };
  }

  if (value < ORGANIZATION_LICENSE_MIN || value > ORGANIZATION_LICENSE_MAX) {
    return {
      ok: false,
      error: `Choose between ${ORGANIZATION_LICENSE_MIN} and ${ORGANIZATION_LICENSE_MAX.toLocaleString('en-US')} licenses.`,
    };
  }

  return { ok: true, quantity: value };
}

/**
 * What the organization page says when a license change from it is refused.
 * The page receives only the key (in its URL) and looks the text up here, so
 * a crafted link can't put words of its own on the page.
 */
export const LICENSE_ERROR_MESSAGES = {
  notMember: 'That person is not a member of this organization.',
  noLicensesPurchased: 'Buy licenses before assigning them.',
  allInUse: 'All licenses are in use. Buy more or remove one first.',
  nothingToMove: 'That member has no license to move.',
  alreadyLicensed: 'That member already has a license.',
  failed: "That license change didn't go through. Reload the page and try again.",
} as const;

export type LicenseErrorCode = keyof typeof LICENSE_ERROR_MESSAGES;

/** The message for a key from LICENSE_ERROR_MESSAGES, or null for anything else. */
export function licenseErrorMessage(code: unknown): string | null {
  return typeof code === 'string' && Object.hasOwn(LICENSE_ERROR_MESSAGES, code)
    ? LICENSE_ERROR_MESSAGES[code as LicenseErrorCode]
    : null;
}

/** A rule a license change broke; the message is safe to show the admin. */
export class LicenseError extends Error {
  readonly code: LicenseErrorCode | null;

  constructor(message: string, code: LicenseErrorCode | null = null) {
    super(message);
    this.name = 'LicenseError';
    this.code = code;
  }
}

function licenseError(code: LicenseErrorCode): LicenseError {
  return new LicenseError(LICENSE_ERROR_MESSAGES[code], code);
}

export interface LicenseSummary {
  /** From the active paid subscription; 0 for an organization on Free. */
  purchased: number;
  assigned: number;
  available: number;
  /** Members holding a license beyond what was purchased (e.g. after a reduction made in Stripe). */
  overBy: number;
  /** The active Stripe subscription, if any. */
  providerSubscriptionId: string | null;
}

export async function getLicenseSummary(db: Queryable, organizationId: string): Promise<LicenseSummary> {
  const [subscription] = await db
    .select({
      seatQuantity: organizationSubscriptions.seatQuantity,
      providerSubscriptionId: organizationSubscriptions.providerSubscriptionId,
    })
    .from(organizationSubscriptions)
    .where(
      and(
        eq(organizationSubscriptions.organizationId, organizationId),
        eq(organizationSubscriptions.status, 'active'),
        gt(organizationSubscriptions.currentPeriodEnd, new Date())
      )
    )
    .orderBy(desc(organizationSubscriptions.currentPeriodEnd))
    .limit(1);

  const [row] = await db
    .select({ assigned: sql<number>`count(*)::int` })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), isNotNull(organizationMembers.licenseAssignedAt)));

  const purchased = subscription?.seatQuantity ?? 0;
  const assigned = row?.assigned ?? 0;

  return {
    purchased,
    assigned,
    available: Math.max(purchased - assigned, 0),
    overBy: Math.max(assigned - purchased, 0),
    providerSubscriptionId: subscription?.providerSubscriptionId ?? null,
  };
}

/**
 * The organization's subscription that Stripe is still billing, if any: a
 * current active or trialing one, or one whose payment failed and that
 * Stripe is still retrying (past_due, unpaid). Checkout refuses to start a
 * second subscription while one exists, or the organization could end up
 * paying for both once the failed payment goes through.
 */
export async function getOpenOrganizationSubscription(
  db: Queryable,
  organizationId: string
): Promise<{ status: 'active' | 'trialing' | 'past_due' | 'unpaid'; providerSubscriptionId: string } | null> {
  const [subscription] = await db
    .select({
      status: organizationSubscriptions.status,
      providerSubscriptionId: organizationSubscriptions.providerSubscriptionId,
    })
    .from(organizationSubscriptions)
    .where(
      and(
        eq(organizationSubscriptions.organizationId, organizationId),
        or(
          and(
            inArray(organizationSubscriptions.status, ['active', 'trialing']),
            gt(organizationSubscriptions.currentPeriodEnd, new Date())
          ),
          inArray(organizationSubscriptions.status, ['past_due', 'unpaid'])
        )
      )
    )
    .orderBy(desc(organizationSubscriptions.currentPeriodEnd))
    .limit(1);

  return subscription
    ? {
        status: subscription.status as 'active' | 'trialing' | 'past_due' | 'unpaid',
        providerSubscriptionId: subscription.providerSubscriptionId,
      }
    : null;
}

export async function hasOrganizationLicense(db: Queryable, organizationId: string, userId: string): Promise<boolean> {
  const [member] = await db
    .select({ licenseAssignedAt: organizationMembers.licenseAssignedAt })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.organizationId, organizationId), eq(organizationMembers.userId, userId)))
    .limit(1);
  return Boolean(member?.licenseAssignedAt);
}

/**
 * Serializes every change to an organization's licenses -- assignments and
 * purchased-count changes -- so two admins can never both take the last
 * available license. Keyed separately from withBillingScopeLock so license
 * administration never queues behind the organization's optimize traffic.
 */
export async function withLicenseLock<T>(
  db: Database,
  organizationId: string,
  fn: (tx: Transaction) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`licenses:${organizationId}`})::bigint)`);
    return fn(tx);
  });
}

export interface LicenseChangeInput {
  organizationId: string;
  memberId: string;
  actorId: string;
  ipAddress: string | null;
}

async function findMember(tx: Transaction, organizationId: string, memberId: string) {
  const [member] = await tx
    .select({
      id: organizationMembers.id,
      userId: organizationMembers.userId,
      licenseAssignedAt: organizationMembers.licenseAssignedAt,
    })
    .from(organizationMembers)
    .where(and(eq(organizationMembers.id, memberId), eq(organizationMembers.organizationId, organizationId)))
    .limit(1);
  if (!member) throw licenseError('notMember');
  return member;
}

/** Gives a member one of the organization's available licenses. A no-op if they already hold one. */
export async function assignLicense(db: Database, input: LicenseChangeInput): Promise<void> {
  await withLicenseLock(db, input.organizationId, async (tx) => {
    const member = await findMember(tx, input.organizationId, input.memberId);
    if (member.licenseAssignedAt) return;

    const summary = await getLicenseSummary(tx, input.organizationId);
    if (summary.available < 1) {
      throw licenseError(summary.purchased === 0 ? 'noLicensesPurchased' : 'allInUse');
    }

    await tx
      .update(organizationMembers)
      .set({ licenseAssignedAt: new Date(), updatedAt: new Date() })
      .where(eq(organizationMembers.id, member.id));
    await tx.insert(adminAuditLogs).values({
      adminUserId: input.actorId,
      organizationId: input.organizationId,
      action: 'assign_organization_license',
      targetType: 'organization_member',
      targetId: member.id,
      afterState: { userId: member.userId },
      ipAddress: input.ipAddress,
    });
  });
}

/** Returns a member's license to the pool. They stay in the organization. A no-op if they hold none. */
export async function removeLicense(db: Database, input: LicenseChangeInput): Promise<void> {
  await withLicenseLock(db, input.organizationId, async (tx) => {
    const member = await findMember(tx, input.organizationId, input.memberId);
    if (!member.licenseAssignedAt) return;

    await tx
      .update(organizationMembers)
      .set({ licenseAssignedAt: null, updatedAt: new Date() })
      .where(eq(organizationMembers.id, member.id));
    await tx.insert(adminAuditLogs).values({
      adminUserId: input.actorId,
      organizationId: input.organizationId,
      action: 'remove_organization_license',
      targetType: 'organization_member',
      targetId: member.id,
      beforeState: { userId: member.userId },
      ipAddress: input.ipAddress,
    });
  });
}

/**
 * Moves a license from one member to another in one step. The assigned count
 * doesn't change, so this works even when every license is in use.
 */
export async function reassignLicense(
  db: Database,
  input: Omit<LicenseChangeInput, 'memberId'> & { fromMemberId: string; toMemberId: string }
): Promise<void> {
  await withLicenseLock(db, input.organizationId, async (tx) => {
    const from = await findMember(tx, input.organizationId, input.fromMemberId);
    const to = await findMember(tx, input.organizationId, input.toMemberId);
    if (!from.licenseAssignedAt) throw licenseError('nothingToMove');
    if (to.licenseAssignedAt) throw licenseError('alreadyLicensed');

    const now = new Date();
    await tx.update(organizationMembers).set({ licenseAssignedAt: null, updatedAt: now }).where(eq(organizationMembers.id, from.id));
    await tx.update(organizationMembers).set({ licenseAssignedAt: now, updatedAt: now }).where(eq(organizationMembers.id, to.id));
    await tx.insert(adminAuditLogs).values({
      adminUserId: input.actorId,
      organizationId: input.organizationId,
      action: 'reassign_organization_license',
      targetType: 'organization_member',
      targetId: to.id,
      beforeState: { userId: from.userId },
      afterState: { userId: to.userId },
      ipAddress: input.ipAddress,
    });
  });
}

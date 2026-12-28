import { describe, expect, it } from 'vitest';
import {
  LICENSE_ERROR_MESSAGES,
  licenseErrorMessage,
  ORGANIZATION_LICENSE_MAX,
  ORGANIZATION_LICENSE_MIN,
  parseLicenseQuantity,
} from './licenses';

describe('parseLicenseQuantity', () => {
  it('defaults to one license for individuals and the minimum for organizations', () => {
    expect(parseLicenseQuantity(undefined, 'individual')).toEqual({ ok: true, quantity: 1 });
    expect(parseLicenseQuantity(null, 'organization')).toEqual({ ok: true, quantity: ORGANIZATION_LICENSE_MIN });
  });

  it('accepts an organization quantity within bounds', () => {
    expect(parseLicenseQuantity(25, 'organization')).toEqual({ ok: true, quantity: 25 });
    expect(parseLicenseQuantity(ORGANIZATION_LICENSE_MAX, 'organization')).toEqual({ ok: true, quantity: ORGANIZATION_LICENSE_MAX });
  });

  it('rejects organization quantities outside bounds', () => {
    expect(parseLicenseQuantity(ORGANIZATION_LICENSE_MIN - 1, 'organization').ok).toBe(false);
    expect(parseLicenseQuantity(ORGANIZATION_LICENSE_MAX + 1, 'organization').ok).toBe(false);
  });

  it('rejects anything that is not a whole number', () => {
    expect(parseLicenseQuantity(2.5, 'organization').ok).toBe(false);
    expect(parseLicenseQuantity('10', 'organization').ok).toBe(false);
    expect(parseLicenseQuantity(Number.NaN, 'organization').ok).toBe(false);
  });

  it('only allows a single license on individual plans', () => {
    expect(parseLicenseQuantity(1, 'individual')).toEqual({ ok: true, quantity: 1 });
    expect(parseLicenseQuantity(5, 'individual').ok).toBe(false);
  });
});

describe('licenseErrorMessage', () => {
  it('returns the fixed message for a known key', () => {
    expect(licenseErrorMessage('allInUse')).toBe(LICENSE_ERROR_MESSAGES.allInUse);
  });

  it('shows nothing for text a crafted link could carry', () => {
    expect(licenseErrorMessage('Your account is locked. Call 555-0100.')).toBeNull();
    expect(licenseErrorMessage('toString')).toBeNull();
    expect(licenseErrorMessage(undefined)).toBeNull();
  });
});

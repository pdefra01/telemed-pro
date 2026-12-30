import { describe, it, expect } from 'vitest';
import { getQuotaBadgeContent } from '../PatientDashboard';

describe('getQuotaBadgeContent', () => {
  it('shows an explicit "no plan" label without any fabricated number', () => {
    const badge = getQuotaBadgeContent({
      quotaUsed: 1,
      totalBonified: 0,
      remaining: 0,
      isUnlimited: false,
      hasPlan: false,
      isOverQuota: false,
      planName: 'Sin plan asignado',
    });

    expect(badge.label).toBe('Sin plan asignado');
    expect(badge.label).not.toMatch(/\d\/\d/);
  });

  it('shows an infinity symbol instead of a numeric cap for unlimited plans', () => {
    const badge = getQuotaBadgeContent({
      quotaUsed: 12,
      totalBonified: null,
      remaining: null,
      isUnlimited: true,
      hasPlan: true,
      isOverQuota: false,
      planName: 'Plan Ilimitado',
    });

    expect(badge.label).toBe('Consultas Bonificadas: 12/∞');
  });

  it('shows the amber over-quota warning for a finite plan at its cap', () => {
    const badge = getQuotaBadgeContent({
      quotaUsed: 6,
      totalBonified: 6,
      remaining: 0,
      isUnlimited: false,
      hasPlan: true,
      isOverQuota: true,
      planName: 'Plan Familiar Medinex',
    });

    expect(badge.label).toBe('⚠️ Cupo Mensual Cubierto (6/6)');
    expect(badge.className).toContain('amber');
  });

  it('never prints "null" for a finite plan whose coverage was not opened yet', () => {
    const badge = getQuotaBadgeContent({
      quotaUsed: 0,
      totalBonified: null,
      remaining: null,
      isUnlimited: false,
      hasPlan: true,
      isOverQuota: false,
      planName: 'Plan Individual',
    });

    expect(badge.label).toBe('Primer débito/pago pendiente');
    expect(badge.label).not.toMatch(/null/);
    expect(badge.className).toContain('slate');
  });

  it('shows the normal teal usage label for a finite plan under its cap', () => {
    const badge = getQuotaBadgeContent({
      quotaUsed: 2,
      totalBonified: 6,
      remaining: 4,
      isUnlimited: false,
      hasPlan: true,
      isOverQuota: false,
      planName: 'Plan Familiar Medinex',
    });

    expect(badge.label).toBe('Consultas Bonificadas: 2/6');
    expect(badge.className).toContain('teal');
  });

  describe('registered payment (transfer) without a coverage window', () => {
    const noWindow = {
      quotaUsed: 0,
      totalBonified: null,
      remaining: null,
      isUnlimited: false,
      hasPlan: true,
      isOverQuota: false,
      planName: 'Plan Individual',
    };

    it('shows "Pago registrado" in the positive teal class when a payment exists', () => {
      const badge = getQuotaBadgeContent(noWindow, true);
      expect(badge.label).toBe('Pago registrado');
      expect(badge.className).toContain('teal');
    });

    it('keeps "Primer débito/pago pendiente" with no payment (explicit false and default)', () => {
      expect(getQuotaBadgeContent(noWindow, false).label).toBe('Primer débito/pago pendiente');
      expect(getQuotaBadgeContent(noWindow).label).toBe('Primer débito/pago pendiente');
    });

    it('does not alter a badge that has a coverage window', () => {
      const withWindow = { ...noWindow, totalBonified: 6, remaining: 4, quotaUsed: 2 };
      expect(getQuotaBadgeContent(withWindow, true)).toEqual(getQuotaBadgeContent(withWindow, false));
      expect(getQuotaBadgeContent(withWindow, true).label).toBe('Consultas Bonificadas: 2/6');
      const over = { ...withWindow, quotaUsed: 6, remaining: 0, isOverQuota: true };
      expect(getQuotaBadgeContent(over, true).label).toBe('⚠️ Cupo Mensual Cubierto (6/6)');
    });

    it('does not turn "no plan" into a paid state', () => {
      expect(getQuotaBadgeContent({ ...noWindow, hasPlan: false }, true).label).toBe('Sin plan asignado');
    });
  });
});

import { describe, it, expect, vi } from 'vitest';
import {
  paymentOptionFor,
  resolveSellablePlan,
  subscriptionAmount,
  preapprovalTerms,
  requiresCheckoutPayment,
} from '../pricing.js';

/**
 * Minimal chainable Supabase stub. `tables[name]` is a function receiving the
 * recorded filters ({ eq: {col: val}, in: {col: [..]} }) and returning rows.
 */
function createStub(tables) {
  const calls = [];
  function from(table) {
    const filters = { eq: {}, in: {} };
    const rowsFor = () => {
      calls.push({ table, filters });
      return tables[table]?.(filters) ?? [];
    };
    const builder = {
      select: () => builder,
      eq: (c, v) => { filters.eq[c] = v; return builder; },
      in: (c, v) => { filters.in[c] = v; return builder; },
      limit: () => builder,
      maybeSingle: async () => ({ data: rowsFor()[0] ?? null, error: null }),
      then: (resolve, reject) => Promise.resolve({ data: rowsFor(), error: null }).then(resolve, reject),
    };
    return builder;
  }
  return { from, calls };
}

const PLANS = [
  { id: 'p-ind', name: 'Individual', plan_kind: 'individual', payment_option: 'standard', is_offered: true, is_default: true, monthly_cost: 14999, advisor_commission_amount: 7500 },
  { id: 'p-fam', name: 'Familiar', plan_kind: 'familiar', payment_option: 'standard', is_offered: true, monthly_cost: 49999, advisor_commission_amount: 25000 },
  { id: 'p-card', name: 'Familiar Tarjeta', plan_kind: 'familiar', payment_option: 'card_debit', is_offered: true, monthly_cost: 39999, advisor_commission_amount: 25000 },
  { id: 'p-s6', name: 'Familiar Semestral', plan_kind: 'familiar', payment_option: 'prepaid_6', is_offered: true, monthly_cost: 39999, advisor_commission_amount: 30000 },
  { id: 'p-plus', name: 'Individual Plus', plan_kind: 'individual', payment_option: 'standard', plan_tier: 'plus', is_offered: true, discounted_plan_id: 'p-plus-disc', monthly_cost: 20000, advisor_commission_amount: 7500 },
  { id: 'p-plus-disc', name: 'Individual Plus (descuento)', plan_kind: 'individual', payment_option: 'standard', plan_tier: 'plus', is_offered: false, monthly_cost: 15000, advisor_commission_amount: 7500 },
  { id: 'p-old', name: 'Plan Viejo', plan_kind: null, payment_option: null, is_offered: false, monthly_cost: 1, advisor_commission_amount: 0 },
];

function plansTable(f) {
  return PLANS.filter((p) =>
    Object.entries(f.eq).every(([c, v]) => p[c] === v) &&
    Object.entries(f.in).every(([c, v]) => v.includes(p[c]))
  );
}

describe('paymentOptionFor', () => {
  it('always returns standard for individual', () => {
    expect(paymentOptionFor('individual', 'card_debit')).toBe('standard');
    expect(paymentOptionFor('individual', 'prepaid_12')).toBe('standard');
  });
  it('maps familiar special options to themselves', () => {
    expect(paymentOptionFor('familiar', 'card_debit')).toBe('card_debit');
    expect(paymentOptionFor('familiar', 'prepaid_6')).toBe('prepaid_6');
    expect(paymentOptionFor('familiar', 'prepaid_12')).toBe('prepaid_12');
  });
  it('maps every other familiar method to standard', () => {
    for (const m of ['monthly', 'debit', 'cash', 'transfer', undefined, null, '']) {
      expect(paymentOptionFor('familiar', m)).toBe('standard');
    }
  });
});

describe('resolveSellablePlan', () => {
  it('selects an offered plan by its id when one is given (two Individual plans coexist)', async () => {
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: 'individual', paymentMethod: 'mercadopago', planId: 'p-plus' });
    expect(plan.id).toBe('p-plus');
    expect(plan.monthly_cost).toBe(20000);
  });
  it('honors a non-offered planId that is the discounted plan of an offered plan', async () => {
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: 'individual', paymentMethod: 'mercadopago', planId: 'p-plus-disc' });
    expect(plan.id).toBe('p-plus-disc');
    expect(plan.monthly_cost).toBe(15000);
  });
  it('keeps honoring a discount already granted when the parent plan is later withdrawn from sale', async () => {
    const parentGone = createStub({
      plans: (f) => PLANS.map((p) => (p.id === 'p-plus' ? { ...p, is_offered: false } : p)).filter((p) =>
        Object.entries(f.eq).every(([c, v]) => p[c] === v)),
    });
    const plan = await resolveSellablePlan(parentGone, { planType: 'individual', paymentMethod: 'mercadopago', planId: 'p-plus-disc' });
    expect(plan.id).toBe('p-plus-disc');
    expect(plan.monthly_cost).toBe(15000);
  });
  it('ignores a planId that is not offered and falls back to the kind lookup', async () => {
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: 'individual', paymentMethod: 'mercadopago', planId: 'p-old' });
    expect(plan.id).toBe('p-ind');
  });
  it('selects the offered plan by kind (trimmed, case-insensitive) and option', async () => {
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: '  FAMILIAR ', paymentMethod: 'prepaid_6' });
    expect(plan.id).toBe('p-s6');
  });
  it('uses standard for individual regardless of the payment method', async () => {
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: 'individual', paymentMethod: 'card_debit' });
    expect(plan.id).toBe('p-ind');
  });
  it('treats an unknown planType as a legacy name and uses that plan kind', async () => {
    const stub = createStub({
      plans: (f) => (f.eq.name === 'Mi Plan Legado'
        ? [{ id: 'legacy', name: 'Mi Plan Legado', plan_kind: 'familiar' }]
        : plansTable(f)),
    });
    const plan = await resolveSellablePlan(stub, { planType: 'Mi Plan Legado', paymentMethod: 'card_debit' });
    expect(plan.id).toBe('p-card');
  });
  it('falls back to the default plan and warns when the name is unknown', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: 'nope', paymentMethod: 'monthly' });
    expect(plan.id).toBe('p-ind');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
  it('falls back to the default plan when a legacy plan has no kind', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stub = createStub({ plans: plansTable });
    const plan = await resolveSellablePlan(stub, { planType: 'Plan Viejo', paymentMethod: 'monthly' });
    expect(plan.id).toBe('p-ind');
    warn.mockRestore();
  });
  it('returns null (and logs an error) when nothing resolves', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stub = createStub({ plans: () => [] });
    expect(await resolveSellablePlan(stub, { planType: 'familiar', paymentMethod: 'monthly' })).toBeNull();
    expect(err).toHaveBeenCalled();
    err.mockRestore();
  });
});

describe('subscriptionAmount', () => {
  it('returns the plan price rounded to 2 decimals, with no discount', () => {
    expect(subscriptionAmount({ monthly_cost: '49999' })).toBe(49999);
    expect(subscriptionAmount({ monthly_cost: 39999.456 })).toBe(39999.46);
  });
});

describe('preapprovalTerms', () => {
  it('monthly plans recur every month at the monthly cost (Individual included)', () => {
    expect(preapprovalTerms({ monthly_cost: 14999, paid_months: 1, plan_kind: 'individual' }))
      .toEqual({ frequency: 1, frequencyType: 'months', amount: 14999 });
    expect(preapprovalTerms({ monthly_cost: '39999' }))
      .toEqual({ frequency: 1, frequencyType: 'months', amount: 39999 });
  });
  it('semester recurs every 6 months at monthly_cost x 6', () => {
    expect(preapprovalTerms({ monthly_cost: 39999, paid_months: 6 }))
      .toEqual({ frequency: 6, frequencyType: 'months', amount: 239994 });
  });
  it('annual recurs every 12 months at monthly_cost x 12', () => {
    expect(preapprovalTerms({ monthly_cost: 39999, paid_months: 12 }))
      .toEqual({ frequency: 12, frequencyType: 'months', amount: 479988 });
  });
  it('rounds to 2 decimals', () => {
    expect(preapprovalTerms({ monthly_cost: 100.333, paid_months: 6 }).amount).toBe(602);
  });
});

describe('requiresCheckoutPayment', () => {
  it('is true for Familiar with manual methods', () => {
    for (const m of ['cash', 'transfer', 'rapipago', 'link']) {
      expect(requiresCheckoutPayment(m, 'familiar')).toBe(true);
    }
  });
  it('is false for subscription options', () => {
    for (const m of ['card_debit', 'debit', 'qr_debit', 'prepaid_6', 'prepaid_12']) {
      expect(requiresCheckoutPayment(m, 'familiar')).toBe(false);
    }
  });
  it('is false for Individual whatever the method (monthly subscription)', () => {
    for (const m of ['monthly', 'cash', 'transfer', 'card_debit']) {
      expect(requiresCheckoutPayment(m, 'individual')).toBe(false);
    }
  });
});

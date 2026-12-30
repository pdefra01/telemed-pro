import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import Affiliates from '../Affiliates';
import { affiliateRepository } from '../../../repositories/AffiliateRepository';
import { Patient } from '../../../types';

vi.mock('../../../repositories/AffiliateRepository', () => ({
  affiliateRepository: {
    getAllAffiliates: vi.fn(),
    getConsultationQuotaStatus: vi.fn(),
    getDebitRejections: vi.fn(),
    getAffiliateCancellations: vi.fn(),
  },
  PlanAssignmentFailedError: class extends Error {},
  ProfileFieldsUpdateFailedError: class extends Error {},
}));
vi.mock('../../../repositories/AdhesionRepository', () => ({
  adhesionRepository: { getPendingApplications: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../../repositories/PlanRepository', () => ({
  planRepository: { getAll: vi.fn().mockResolvedValue([]) },
}));
vi.mock('../../../repositories/PaymentSubscriptionRepository', () => ({
  paymentSubscriptionRepository: { getByProfileId: vi.fn().mockResolvedValue(null) },
}));
vi.mock('../../../services/BillingService', () => ({
  billingService: { registerManualPayment: vi.fn() },
}));
vi.mock('../../../context/ToastContext', () => ({
  useToast: () => ({ toast: vi.fn() }),
}));

const patient = (over: Partial<Patient>): Patient => ({
  id: 'p1', name: 'Hebe Trillo', email: 'hebe@test.com', role: 'patient', isActive: true,
  planStatus: 'active', paymentStatus: 'current', currentPeriodQuotaUsed: 0, ...over,
});
const row = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;

describe('Padrón de Afiliados: alta, antigüedad y primer cobro (manual-transfer-payment S9)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-30T15:00:00Z'));
    vi.mocked(affiliateRepository.getDebitRejections).mockResolvedValue({});
    vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([
      patient({ createdAt: '2026-11-04T01:30:00Z', firstPaidAt: '2026-11-03T12:00:00Z' }),
      patient({ id: 'p2', name: 'Sin Cobro', email: 'sc@test.com', createdAt: '2026-12-20T15:00:00Z', firstPaidAt: null }),
      patient({ id: 'a1', name: 'Ana Asesora', email: 'ana@test.com', isAdvisor: true, createdAt: '2026-01-01T15:00:00Z' }),
    ]);
  });
  afterEach(() => vi.useRealTimers());

  it('shows Alta, Antigüedad and Primer cobro for an affiliate with a first payment', async () => {
    render(<Affiliates />);
    await screen.findByText('Hebe Trillo');
    const r = within(row('Hebe Trillo'));
    expect(r.getByText('Alta: 3/11/2026')).toBeInTheDocument();
    expect(r.getByText('Antigüedad: 1 mes')).toBeInTheDocument();
    expect(r.getByText('Primer cobro: 3/11/2026')).toBeInTheDocument();
  });

  it('shows "Sin cobros registrados" when first_paid_at is NULL', async () => {
    render(<Affiliates />);
    await screen.findByText('Sin Cobro');
    const r = within(row('Sin Cobro'));
    expect(r.getByText('Alta: 20/12/2026')).toBeInTheDocument();
    expect(r.getByText('Antigüedad: 10 días')).toBeInTheDocument();
    expect(r.getByText('Primer cobro: Sin cobros registrados')).toBeInTheDocument();
  });

  it('does not show the block for advisors', async () => {
    render(<Affiliates />);
    await screen.findByText('Ana Asesora');
    const r = within(row('Ana Asesora'));
    expect(r.queryByText(/^Alta:/)).not.toBeInTheDocument();
    expect(r.queryByText(/Primer cobro/)).not.toBeInTheDocument();
  });
});

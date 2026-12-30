import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within, fireEvent } from '@testing-library/react';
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

describe('Padrón de Afiliados: Registrar transferencia (manual-transfer-payment S1)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(affiliateRepository.getDebitRejections).mockResolvedValue({});
    vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([
      patient({}),
      patient({ id: 'a1', name: 'Ana Asesora', email: 'ana@test.com', isAdvisor: true }),
      patient({ id: 'c1', name: 'Carla Convenio', email: 'carla@test.com', agreementId: 'agr-1' }),
    ]);
  });

  it('opens the transfer form for a direct affiliate and closes it without submitting', async () => {
    render(<Affiliates />);
    await screen.findByText('Hebe Trillo');

    fireEvent.click(within(row('Hebe Trillo')).getByTitle('Registrar transferencia'));
    expect(screen.getByRole('dialog', { name: 'Registrar transferencia: Hebe Trillo' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByRole('dialog', { name: /Registrar transferencia/ })).not.toBeInTheDocument();
  });

  it('is not offered for advisors or agreement members (they are not billed directly)', async () => {
    render(<Affiliates />);
    await screen.findByText('Hebe Trillo');

    expect(within(row('Ana Asesora')).queryByTitle('Registrar transferencia')).not.toBeInTheDocument();
    expect(within(row('Carla Convenio')).queryByTitle('Registrar transferencia')).not.toBeInTheDocument();
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import Affiliates from '../Affiliates';
import { affiliateRepository } from '../../../repositories/AffiliateRepository';
import { adhesionRepository } from '../../../repositories/AdhesionRepository';
import { Patient } from '../../../types';

const toastMock = vi.fn();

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
  adhesionRepository: {
    getPendingApplications: vi.fn().mockResolvedValue([]),
    sendAffiliatePaymentLink: vi.fn(),
    sendAffiliateCashLink: vi.fn(),
  },
}));

vi.mock('../../../repositories/PlanRepository', () => ({
  planRepository: { getAll: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../../../context/ToastContext', () => ({
  useToast: () => ({ toast: toastMock }),
}));

const patient = (over: Partial<Patient>): Patient => ({
  id: 'p1',
  name: 'Hebe Trillo',
  email: 'hebe@test.com',
  role: 'patient',
  isActive: true,
  planStatus: 'active',
  paymentStatus: 'current',
  currentPeriodQuotaUsed: 0,
  ...over,
});

const openModal = async () => {
  render(<Affiliates />);
  await screen.findByText('Hebe Trillo');
  const row = screen.getByText('Hebe Trillo').closest('tr') as HTMLElement;
  fireEvent.click(within(row).getByTitle('Reenviar link de pago'));
  return screen.getByRole('group', { name: 'Enviar link de suscripción' });
};

const checkbox = () => screen.getByRole('checkbox', { name: 'Aplicar descuento de $5.000 (Plan Individual Plus)' });

describe('Padrón de Afiliados: descuento Plan Individual Plus (plan-individual-plus S4)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(affiliateRepository.getDebitRejections).mockResolvedValue({});
    vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([patient({})]);
    vi.mocked(adhesionRepository.sendAffiliateCashLink).mockResolvedValue({});
    vi.mocked(adhesionRepository.sendAffiliatePaymentLink).mockResolvedValue(undefined);
  });

  it('shows the checkbox unchecked with its helper text', async () => {
    await openModal();
    expect(checkbox()).not.toBeChecked();
    expect(screen.getByText('Solo para el Plan Individual Plus. Se aplica antes de enviar el link.')).toBeInTheDocument();
  });

  it('untouched: sends no applyDiscount', async () => {
    const sub = await openModal();
    fireEvent.click(within(sub).getByRole('button', { name: 'WhatsApp' }));
    await waitFor(() => expect(adhesionRepository.sendAffiliatePaymentLink).toHaveBeenCalledWith('p1', 'whatsapp'));
  });

  it('checked: sends applyDiscount=true', async () => {
    const sub = await openModal();
    fireEvent.click(checkbox());
    fireEvent.click(within(sub).getByRole('button', { name: 'Email' }));
    await waitFor(() => expect(adhesionRepository.sendAffiliatePaymentLink).toHaveBeenCalledWith('p1', 'email', { applyDiscount: true }));
  });

  it('checked then unchecked: sends applyDiscount=false', async () => {
    const sub = await openModal();
    fireEvent.click(checkbox());
    fireEvent.click(checkbox());
    fireEvent.click(within(sub).getByRole('button', { name: 'WhatsApp' }));
    await waitFor(() => expect(adhesionRepository.sendAffiliatePaymentLink).toHaveBeenCalledWith('p1', 'whatsapp', { applyDiscount: false }));
  });

  it('shows the server rejection message and keeps the modal open', async () => {
    vi.mocked(adhesionRepository.sendAffiliatePaymentLink).mockRejectedValue(new Error('Este plan no admite descuento.'));
    const sub = await openModal();
    fireEvent.click(checkbox());
    fireEvent.click(within(sub).getByRole('button', { name: 'WhatsApp' }));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('Este plan no admite descuento.', 'error'));
    expect(screen.getByRole('group', { name: 'Enviar link de suscripción' })).toBeInTheDocument();
  });

  it('cash buttons never send it, even when checked', async () => {
    await openModal();
    fireEvent.click(checkbox());
    const cash = screen.getByRole('group', { name: /enviar link de efectivo/i });
    fireEvent.click(within(cash).getByRole('button', { name: 'WhatsApp' }));
    await waitFor(() => expect(adhesionRepository.sendAffiliateCashLink).toHaveBeenCalledWith('p1', 'whatsapp'));
    expect(adhesionRepository.sendAffiliatePaymentLink).not.toHaveBeenCalled();
  });

  it('starts untouched again when the modal is reopened', async () => {
    const sub = await openModal();
    fireEvent.click(checkbox());
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    const row = screen.getByText('Hebe Trillo').closest('tr') as HTMLElement;
    fireEvent.click(within(row).getByTitle('Reenviar link de pago'));
    expect(checkbox()).not.toBeChecked();
    fireEvent.click(within(screen.getByRole('group', { name: 'Enviar link de suscripción' })).getByRole('button', { name: 'Email' }));
    await waitFor(() => expect(adhesionRepository.sendAffiliatePaymentLink).toHaveBeenCalledWith('p1', 'email'));
    void sub;
  });
});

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

const row = (name: string) => screen.getByText(name).closest('tr') as HTMLElement;

const openModal = async () => {
  render(<Affiliates />);
  await screen.findByText('Hebe Trillo');
  fireEvent.click(within(row('Hebe Trillo')).getByTitle('Reenviar link de pago'));
  return screen.getByRole('group', { name: /enviar link de efectivo/i });
};

describe('Padrón de Afiliados: link de efectivo (cash-payment-link-send S1, S3, S6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(affiliateRepository.getDebitRejections).mockResolvedValue({});
    vi.mocked(affiliateRepository.getAffiliateCancellations).mockResolvedValue(new Map());
    vi.mocked(affiliateRepository.getAllAffiliates).mockResolvedValue([patient({})]);
    vi.mocked(adhesionRepository.sendAffiliateCashLink).mockResolvedValue({});
    vi.mocked(adhesionRepository.sendAffiliatePaymentLink).mockResolvedValue(undefined);
  });

  it('shows the cash option with its helper text in the modal', async () => {
    const cash = await openModal();
    expect(within(cash).getByText('Enviar link de efectivo (Rapipago / Pago Fácil)')).toBeInTheDocument();
    expect(within(cash).getByText('El afiliado elige Rapipago o Pago Fácil al abrir el link.')).toBeInTheDocument();
    expect(within(cash).queryByRole('button', { name: /copiar/i })).not.toBeInTheDocument();
  });

  it.each([
    ['WhatsApp', 'whatsapp', 'Link de efectivo enviado por WhatsApp'],
    ['Email', 'email', 'Link de efectivo enviado por mail'],
  ])('sends the cash link by %s through the admin endpoint and closes the modal', async (label, channel, toastText) => {
    const cash = await openModal();
    fireEvent.click(within(cash).getByRole('button', { name: label }));

    await waitFor(() => expect(adhesionRepository.sendAffiliateCashLink).toHaveBeenCalledWith('p1', channel));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith(toastText, 'success'));
    expect(adhesionRepository.sendAffiliatePaymentLink).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole('group', { name: /enviar link de efectivo/i })).not.toBeInTheDocument());
  });

  it('shows the server message and keeps the modal open when the send fails', async () => {
    vi.mocked(adhesionRepository.sendAffiliateCashLink).mockRejectedValue(new Error('El afiliado ya tiene el débito automático activo.'));
    const cash = await openModal();
    fireEvent.click(within(cash).getByRole('button', { name: 'Email' }));

    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('El afiliado ya tiene el débito automático activo.', 'error'));
    expect(screen.getByRole('group', { name: /enviar link de efectivo/i })).toBeInTheDocument();
  });

  it('keeps the Checkout Pro buttons calling the previous endpoint as before', async () => {
    await openModal();
    const subscription = screen.getByRole('group', { name: 'Enviar link de suscripción' });
    fireEvent.click(within(subscription).getByRole('button', { name: 'WhatsApp' }));

    await waitFor(() => expect(adhesionRepository.sendAffiliatePaymentLink).toHaveBeenCalledWith('p1', 'whatsapp'));
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('Link de pago enviado por WhatsApp', 'success'));
    expect(adhesionRepository.sendAffiliateCashLink).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { RegisterTransferModal } from '../RegisterTransferModal';
import { billingService } from '../../../services/BillingService';
import { paymentSubscriptionRepository } from '../../../repositories/PaymentSubscriptionRepository';

vi.mock('../../../services/BillingService', () => ({
  billingService: { registerManualPayment: vi.fn() },
}));
vi.mock('../../../repositories/PaymentSubscriptionRepository', () => ({
  paymentSubscriptionRepository: { getByProfileId: vi.fn() },
}));

const ok = {
  posted: true, movementId: 'm1', invoiceId: 'i1', invoiceStatus: 'paid',
  coverageExtended: false, deferredReason: null,
};

const renderModal = () => {
  const onClose = vi.fn();
  const onRegistered = vi.fn();
  render(<RegisterTransferModal patient={{ id: 'aff-1', name: 'Hebe Trillo' }} onClose={onClose} onRegistered={onRegistered} />);
  return { onClose, onRegistered };
};

const fill = (amount: string, date = '2026-12-03', reference = 'REF-9') => {
  fireEvent.change(screen.getByLabelText('Monto'), { target: { value: amount } });
  fireEvent.change(screen.getByLabelText('Fecha de la transferencia'), { target: { value: date } });
  fireEvent.change(screen.getByLabelText('Referencia bancaria'), { target: { value: reference } });
};
const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Registrar transferencia' }));

describe('RegisterTransferModal (manual-transfer-payment S1, S4, S6, S7)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    // UTC is already January, Argentina (UTC-3) is still 2026-12-31 22:00.
    vi.setSystemTime(new Date('2027-01-01T01:00:00Z'));
    vi.mocked(paymentSubscriptionRepository.getByProfileId).mockResolvedValue(null);
    vi.mocked(billingService.registerManualPayment).mockResolvedValue(ok as any);
  });
  afterEach(() => vi.useRealTimers());

  it('renders the form with the period defaulting to the current Argentina month and the toggle off', async () => {
    renderModal();
    expect(screen.getByRole('dialog', { name: 'Registrar transferencia: Hebe Trillo' })).toBeInTheDocument();
    expect(screen.getByLabelText('Período')).toHaveValue('2026-12');
    expect(screen.getByLabelText('Extender cobertura')).not.toBeChecked();
    expect(screen.getByText(/Un pago del primer mes con la ventana ya abierta no debe extenderla/)).toBeInTheDocument();
    await waitFor(() => expect(paymentSubscriptionRepository.getByProfileId).toHaveBeenCalledWith('aff-1'));
  });

  it('submits the typed input (Argentina noon for the date) and reports the success', async () => {
    const { onRegistered } = renderModal();
    fill('14999,50');
    fireEvent.click(screen.getByLabelText('Extender cobertura'));
    submit();

    await waitFor(() => expect(billingService.registerManualPayment).toHaveBeenCalledTimes(1));
    expect(billingService.registerManualPayment).toHaveBeenCalledWith({
      entityId: 'aff-1', period: '2026-12', amount: 14999.5,
      paidAt: '2026-12-03T12:00:00-03:00', method: 'transferencia', reference: 'REF-9', extendCoverage: true,
    });
    expect(await screen.findByText('Transferencia registrada: la factura quedó paga.')).toBeInTheDocument();
    expect(onRegistered).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['0', '2026-12-03', 'El monto debe ser mayor a cero.'],
    ['', '2026-12-03', 'El monto debe ser mayor a cero.'],
    ['abc', '2026-12-03', 'El monto debe ser mayor a cero.'],
    ['100', '', 'Ingresá la fecha de la transferencia.'],
  ])('invalid input (amount %j, date %j) shows %j and submits nothing', async (amount, date, message) => {
    renderModal();
    fill(amount, date);
    submit();
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(billingService.registerManualPayment).not.toHaveBeenCalled();
  });

  it('empty period submits nothing', async () => {
    renderModal();
    fill('100');
    fireEvent.change(screen.getByLabelText('Período'), { target: { value: '' } });
    submit();
    expect(await screen.findByText('Ingresá el período (mes y año).')).toBeInTheDocument();
    expect(billingService.registerManualPayment).not.toHaveBeenCalled();
  });

  it.each([
    ['already_posted', { posted: false, deferredReason: 'already_posted' }, 'Ya estaba registrado: no se modificó nada'],
    ['partial_payment', { invoiceStatus: 'issued', deferredReason: 'partial_payment' }, 'Pago parcial registrado: la factura sigue pendiente por la diferencia y la cobertura no se extendió.'],
    ['no_window', { deferredReason: 'no_window' }, 'Transferencia registrada. La cobertura no se extendió: el afiliado no tiene ventana de cobertura.'],
    ['window_reset', { deferredReason: 'window_reset' }, 'Transferencia registrada. La cobertura no se extendió: la ventana de cobertura se reinició.'],
    ['period_already_extended', { deferredReason: 'period_already_extended' }, 'Transferencia registrada. La cobertura no se extendió: ese período ya la había extendido.'],
  ])('shows the %s outcome', async (_n, patch, message) => {
    vi.mocked(billingService.registerManualPayment).mockResolvedValue({ ...ok, ...patch } as any);
    const { onRegistered } = renderModal();
    fill('100');
    submit();
    expect(await screen.findByText(message)).toBeInTheDocument();
    // already_posted changed nothing, so the list must not be refreshed
    expect(onRegistered).toHaveBeenCalledTimes((patch as any).posted === false ? 0 : 1);
  });

  it('shows the extension success message', async () => {
    vi.mocked(billingService.registerManualPayment).mockResolvedValue({ ...ok, coverageExtended: true } as any);
    renderModal();
    fill('100');
    submit();
    expect(await screen.findByText('Transferencia registrada: la factura quedó paga y la cobertura se extendió un mes.')).toBeInTheDocument();
  });

  it('shows the service error and keeps the form open', async () => {
    vi.mocked(billingService.registerManualPayment).mockRejectedValue(new Error('El afiliado tiene una baja pendiente; no se puede registrar el pago.'));
    const { onClose, onRegistered } = renderModal();
    fill('100');
    submit();
    expect(await screen.findByText('El afiliado tiene una baja pendiente; no se puede registrar el pago.')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(onRegistered).not.toHaveBeenCalled();
  });

  it('warns when the affiliate has a pending (unauthorized) MercadoPago debit', async () => {
    vi.mocked(paymentSubscriptionRepository.getByProfileId).mockResolvedValue({ id: 's1', status: 'pending' } as any);
    renderModal();
    expect(await screen.findByText(/débito automático de MercadoPago pendiente de autorización/)).toBeInTheDocument();
  });

  it.each(['authorized', 'cancelled', 'payment_failed'])('no warning when the debit is %s', async (status) => {
    vi.mocked(paymentSubscriptionRepository.getByProfileId).mockResolvedValue({ id: 's1', status } as any);
    renderModal();
    await waitFor(() => expect(paymentSubscriptionRepository.getByProfileId).toHaveBeenCalled());
    expect(screen.queryByText(/pendiente de autorización/)).not.toBeInTheDocument();
  });

  it('closes with Cancelar without submitting', () => {
    const { onClose } = renderModal();
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(billingService.registerManualPayment).not.toHaveBeenCalled();
  });
});

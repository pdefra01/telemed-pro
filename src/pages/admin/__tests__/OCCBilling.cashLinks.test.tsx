import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import OCCBilling from '../OCCBilling';
import { billingService } from '../../../services/BillingService';

vi.mock('../../../services/supabase', () => ({
  supabase: { auth: { getSession: vi.fn().mockResolvedValue({ data: { session: { access_token: 'tok' } } }) } },
}));

vi.mock('../../../repositories/InvoiceRepository', () => ({
  invoiceRepository: { getAll: vi.fn().mockResolvedValue([]) },
}));

vi.mock('../../../repositories/PaymentSubscriptionRepository', () => ({
  paymentSubscriptionRepository: {
    getFailedDebits: vi.fn().mockResolvedValue([]),
    getUnreconciledCount: vi.fn().mockResolvedValue(0),
  },
}));

vi.mock('../../../repositories/AffiliateRepository', () => ({ affiliateRepository: {} }));
vi.mock('../../../services/PdfService', () => ({ PdfService: {} }));
vi.mock('../../../services/AccountingService', () => ({ accountingService: {} }));
vi.mock('../../../services/FinancialService', () => ({
  financialService: {
    getPLSummary: vi.fn().mockResolvedValue(null),
    getExpensesByPeriod: vi.fn().mockResolvedValue([]),
  },
}));

vi.mock('../../../services/BillingService', () => ({
  billingService: {
    runMonthlyBillingCycle: vi.fn(),
    sendCashLinksForPeriod: vi.fn(),
  },
}));

const CHECKBOX_LABEL = /Enviar link de pago en efectivo \(Rapipago \/ Pago Fácil\) a los afiliados sin débito automático/;
const period = () => new Date().toISOString().substring(0, 7);

const cycleResult = {
  processedAgreements: 2,
  processedIndividuals: 5,
  totalAmount: 1000,
  skippedNoWindow: [],
};

const cashSummary = {
  ok: true as const, period: '', dryRun: false, total: 10, sent: 6, skipped: 2,
  failed: 1, already_notified: 1, excluded_active_debit: 3, truncated: false,
};

const runCycle = async () => {
  fireEvent.click(await screen.findByText('Procesar Ciclo Mensual'));
  await waitFor(() => expect(alertMock).toHaveBeenCalled());
  return alertMock.mock.calls[0][0] as string;
};

let alertMock: ReturnType<typeof vi.fn>;

describe('OCCBilling: link de efectivo tras el ciclo mensual (cash-payment-link-send S2, S4, S8)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    alertMock = vi.fn();
    vi.stubGlobal('alert', alertMock);
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ resolved: 0, stillPending: 0, needsAdmin: 0, fetchFailures: 0, linked: 0, cancelledAtMp: 0, reservationsReleased: 0, chargesRecovered: 0 }),
    }));
    vi.mocked(billingService.runMonthlyBillingCycle).mockResolvedValue(cycleResult);
    vi.mocked(billingService.sendCashLinksForPeriod).mockResolvedValue(cashSummary);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the cash link checkbox checked by default', async () => {
    render(<OCCBilling />);
    const checkbox = await screen.findByLabelText(CHECKBOX_LABEL);
    expect(checkbox).toBeChecked();
  });

  it('keeps the cycle call and its result text unchanged', async () => {
    render(<OCCBilling />);
    const message = await runCycle();

    expect(billingService.runMonthlyBillingCycle).toHaveBeenCalledTimes(1);
    expect(billingService.runMonthlyBillingCycle).toHaveBeenCalledWith(period());
    expect(message).toContain('Ciclo completado con éxito.');
    expect(message).toContain('Convenios: 2');
    expect(message).toContain('Directos: 5');
  });

  it('sends the cash links once for the cycle period and shows the summary line', async () => {
    render(<OCCBilling />);
    const message = await runCycle();

    expect(billingService.sendCashLinksForPeriod).toHaveBeenCalledTimes(1);
    expect(billingService.sendCashLinksForPeriod).toHaveBeenCalledWith(period());
    expect(message).toContain('Links de efectivo: 6 enviados, 2 sin contacto, 1 con error, 1 ya notificados');
    expect(message).toContain('Ciclo completado con éxito.');
  });

  it('does not send when the admin unchecks the option', async () => {
    render(<OCCBilling />);
    fireEvent.click(await screen.findByLabelText(CHECKBOX_LABEL));
    const message = await runCycle();

    expect(billingService.runMonthlyBillingCycle).toHaveBeenCalledTimes(1);
    expect(billingService.sendCashLinksForPeriod).not.toHaveBeenCalled();
    expect(message).not.toContain('Links de efectivo');
  });

  it('does not send when the cycle fails', async () => {
    vi.mocked(billingService.runMonthlyBillingCycle).mockRejectedValue(new Error('boom'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<OCCBilling />);
    const message = await runCycle();

    expect(billingService.sendCashLinksForPeriod).not.toHaveBeenCalled();
    expect(message).toBe('Error al procesar el ciclo.');
  });

  it('shows the server message as a warning and keeps the cycle result when the send fails', async () => {
    vi.mocked(billingService.sendCashLinksForPeriod).mockRejectedValue(new Error('Servicio de mensajería no disponible.'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    render(<OCCBilling />);
    const message = await runCycle();

    expect(alertMock).toHaveBeenCalledTimes(1);
    expect(message).toContain('Ciclo completado con éxito.');
    expect(message).toContain('Servicio de mensajería no disponible.');
    expect(message).not.toContain('Error al procesar el ciclo.');
    expect(message).not.toContain('Links de efectivo:');
  });

  it('shows the server counts on a second run (the server dedupes per invoice)', async () => {
    vi.mocked(billingService.sendCashLinksForPeriod)
      .mockResolvedValueOnce(cashSummary)
      .mockResolvedValueOnce({ ...cashSummary, sent: 0, already_notified: 7 });
    render(<OCCBilling />);
    await runCycle();
    fireEvent.click(await screen.findByText('Procesar Ciclo Mensual'));
    await waitFor(() => expect(alertMock).toHaveBeenCalledTimes(2));

    expect(alertMock.mock.calls[1][0]).toContain('Links de efectivo: 0 enviados, 2 sin contacto, 1 con error, 7 ya notificados');
    expect(billingService.sendCashLinksForPeriod).toHaveBeenCalledTimes(2);
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import OCCBilling from '../OCCBilling';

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
    hasCycleRunForPeriod: vi.fn().mockResolvedValue(true),
  },
}));

const LABEL = 'Probar aviso de cobros';
const jsonRes = (ok: boolean, body: unknown) => ({ ok, json: () => Promise.resolve(body) });

describe('OCCBilling: botón Probar aviso de cobros', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.clearAllMocks();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('alert', vi.fn());
  });
  afterEach(() => vi.unstubAllGlobals());

  it('calls the endpoint with the auth token and shows the success message', async () => {
    fetchMock.mockResolvedValue(jsonRes(true, { sent: 2, failed: 0, recipients: ['***0001', '***0002'] }));
    render(<OCCBilling />);
    fireEvent.click(await screen.findByRole('button', { name: LABEL }));

    await waitFor(() => expect(alert).toHaveBeenCalledWith(
      'Mensaje de prueba enviado a 2 número(s): ***0001, ***0002. Revisá tu WhatsApp.'
    ));
    expect(fetchMock).toHaveBeenCalledWith('/api/admin/debit-alert-test', {
      method: 'POST',
      headers: { Authorization: 'Bearer tok' },
    });
  });

  it('counts only delivered numbers when some failed', async () => {
    fetchMock.mockResolvedValue(jsonRes(true, { sent: 1, failed: 1, recipients: ['***0001', '***0002'] }));
    render(<OCCBilling />);
    fireEvent.click(await screen.findByRole('button', { name: LABEL }));
    await waitFor(() => expect(alert).toHaveBeenCalledTimes(1));
    expect(vi.mocked(alert).mock.calls[0][0]).toContain('1 de 2');
  });

  it('shows the server error text on failure', async () => {
    fetchMock.mockResolvedValue(jsonRes(false, { error: 'Esperá unos segundos antes de volver a probar.' }));
    render(<OCCBilling />);
    fireEvent.click(await screen.findByRole('button', { name: LABEL }));
    await waitFor(() => expect(alert).toHaveBeenCalledWith('Esperá unos segundos antes de volver a probar.'));
  });

  it('is disabled while sending', async () => {
    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<OCCBilling />);
    const button = await screen.findByRole('button', { name: LABEL });
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    resolve(jsonRes(true, { sent: 1, failed: 0, recipients: ['***0001'] }));
    await waitFor(() => expect(button).not.toBeDisabled());
  });
});

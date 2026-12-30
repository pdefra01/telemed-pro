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
    hasCycleRunForPeriod: vi.fn(),
  },
}));

const BANNER = 'Todavía no corriste el ciclo de facturación de 2026-12.';
const GO = 'Ir a Procesar Ciclo Mensual';

const setNow = (iso: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(iso));
};

describe('OCCBilling: recordatorio del ciclo mensual (manual-transfer-payment S10)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('alert', vi.fn());
    vi.stubGlobal('confirm', vi.fn().mockReturnValue(true));
    vi.mocked(billingService.hasCycleRunForPeriod).mockResolvedValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('shows the banner on a business day when the period has no recorded run', async () => {
    setNow('2026-12-02T15:00:00Z'); // Wednesday
    render(<OCCBilling />);

    expect(await screen.findByText(BANNER)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: GO })).toBeInTheDocument();
    expect(billingService.hasCycleRunForPeriod).toHaveBeenCalledWith('2026-12');
  });

  it('hides the banner when the period already has a recorded run', async () => {
    setNow('2026-12-02T15:00:00Z');
    vi.mocked(billingService.hasCycleRunForPeriod).mockResolvedValue(true);
    render(<OCCBilling />);

    await waitFor(() => expect(billingService.hasCycleRunForPeriod).toHaveBeenCalled());
    await screen.findByText('Procesar Ciclo Mensual');
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });

  it('hides the banner on a weekend', async () => {
    setNow('2026-12-05T15:00:00Z'); // Saturday
    render(<OCCBilling />);

    await screen.findByText('Procesar Ciclo Mensual');
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });

  it('hides the banner when loading the runs fails and never blocks the page', async () => {
    setNow('2026-12-02T15:00:00Z');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(billingService.hasCycleRunForPeriod).mockRejectedValue(new Error('rls'));
    render(<OCCBilling />);

    expect(await screen.findByText('Procesar Ciclo Mensual')).toBeInTheDocument();
    expect(screen.queryByText(BANNER)).not.toBeInTheDocument();
  });

  it('the button focuses "Procesar Ciclo Mensual" and does not run the cycle', async () => {
    setNow('2026-12-02T15:00:00Z');
    render(<OCCBilling />);

    fireEvent.click(await screen.findByRole('button', { name: GO }));

    expect(screen.getByRole('button', { name: 'Procesar Ciclo Mensual' })).toHaveFocus();
    expect(billingService.runMonthlyBillingCycle).not.toHaveBeenCalled();
  });

  it('hides the banner after the cycle is run', async () => {
    setNow('2026-12-02T15:00:00Z');
    vi.mocked(billingService.runMonthlyBillingCycle).mockResolvedValue({
      processedAgreements: 0, processedIndividuals: 0, totalAmount: 0, skippedNoWindow: [],
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ resolved: 0, stillPending: 0, needsAdmin: 0, fetchFailures: 0, linked: 0, cancelledAtMp: 0, reservationsReleased: 0, chargesRecovered: 0 }) }));
    vi.mocked(billingService.sendCashLinksForPeriod).mockResolvedValue({ ok: true, period: '', dryRun: false, total: 0, sent: 0, skipped: 0, failed: 0, already_notified: 0, excluded_active_debit: 0, truncated: false });
    render(<OCCBilling />);
    await screen.findByText(BANNER);

    vi.mocked(billingService.hasCycleRunForPeriod).mockResolvedValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Procesar Ciclo Mensual' }));

    await waitFor(() => expect(screen.queryByText(BANNER)).not.toBeInTheDocument());
  });
});

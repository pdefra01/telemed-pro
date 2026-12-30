import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Payments from '../Payments';
import { MOCK_PATIENT } from '../../../constants';
import { accountMovementRepository } from '../../../repositories/AccountMovementRepository';
import { invoiceRepository } from '../../../repositories/InvoiceRepository';
import { supabase } from '../../../services/supabase';

vi.mock('../../../repositories/AccountMovementRepository', () => ({
  accountMovementRepository: {
    getBalance: vi.fn(),
    getMovements: vi.fn(),
  },
}));

vi.mock('../../../repositories/InvoiceRepository', () => ({
  invoiceRepository: {
    getByEntity: vi.fn(),
  },
}));

vi.mock('../../../repositories/NotificationRepository', () => ({
  notificationRepository: {
    subscribeToNotifications: vi.fn().mockReturnValue({ unsubscribe: vi.fn() }),
  },
}));

vi.mock('../../../services/supabase', () => ({
  supabase: {
    auth: {
      getSession: vi.fn(),
    },
  },
}));

const mockToast = vi.fn();
vi.mock('../../../context/ToastContext', () => ({
  useToast: () => ({ toast: mockToast }),
}));

const originalLocation = window.location;
const originalFetch = global.fetch;

function makeInvoice(overrides: Partial<Record<string, any>> = {}) {
  return {
    id: 'inv-1',
    entityType: 'affiliate' as const,
    entityId: MOCK_PATIENT.id,
    period: 'Julio 2026',
    netAmount: 50000,
    taxAmount: 0,
    totalAmount: 50000,
    status: 'issued' as const,
    pdfUrl: undefined,
    createdAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeMovement(overrides: Partial<Record<string, any>> = {}) {
  return {
    id: 'mov-1',
    entityType: 'affiliate' as const,
    entityId: MOCK_PATIENT.id,
    type: 'charge' as const,
    amount: 50000,
    externalRef: 'charge:manual:inv-1',
    invoiceId: 'inv-1',
    source: null,
    createdAt: '2026-07-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('Patient Payments Screen (de-mocked)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(supabase.auth.getSession).mockResolvedValue({
      data: { session: { access_token: 'test-token' } },
    } as any);
    Object.defineProperty(window, 'location', {
      value: { ...originalLocation, href: '' },
      writable: true,
      configurable: true,
    });
    global.fetch = vi.fn();
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    });
    global.fetch = originalFetch;
  });

  it('scopes every read to the authenticated patient\'s own profile id (titular-only)', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);

    render(<Payments user={MOCK_PATIENT} />);

    await waitFor(() => {
      expect(accountMovementRepository.getBalance).toHaveBeenCalledWith(MOCK_PATIENT.id);
      expect(accountMovementRepository.getMovements).toHaveBeenCalledWith(MOCK_PATIENT.id);
      expect(invoiceRepository.getByEntity).toHaveBeenCalledWith('affiliate', MOCK_PATIENT.id);
    });
  });

  it('shows the "al día" state and never a fabricated pending amount when the computed balance is zero', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([makeMovement({ type: 'payment', id: 'mov-paid' })]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ status: 'paid' })]);

    render(<Payments user={MOCK_PATIENT} />);

    await waitFor(() => {
      expect(screen.getByText(/Tus pagos están al día/i)).toBeDefined();
    });
    expect(screen.queryByText('Regularizar Ahora')).toBeNull();
  });

  it('shows the pending banner with the real computed balance (not the invoice total) when balance > 0', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(35000);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([makeMovement()]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ totalAmount: 50000, status: 'issued' })]);

    render(<Payments user={MOCK_PATIENT} />);

    await waitFor(() => {
      expect(screen.getByText('Pago Pendiente Detectado')).toBeDefined();
    });
    expect(screen.getByText(`$${(35000).toLocaleString()}`)).toBeDefined();
    expect(screen.getByText(/Período correspondiente a Julio 2026/)).toBeDefined();
  });

  it('picks the OLDEST issued invoice for "Regularizar Ahora", not merely the most recently issued one', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(100000);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([
      makeInvoice({ id: 'inv-newer', period: 'Julio 2026', createdAt: '2026-07-01T00:00:00.000Z', status: 'issued' }),
      makeInvoice({ id: 'inv-older', period: 'Junio 2026', createdAt: '2026-06-01T00:00:00.000Z', status: 'issued' }),
    ]);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ initPoint: 'https://mp.example/checkout/inv-older' }),
    } as any);

    render(<Payments user={MOCK_PATIENT} />);

    const payButton = await screen.findByText('Regularizar Ahora');
    fireEvent.click(payButton);

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/payments/checkout-preference', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ invoiceId: 'inv-older' }),
      }));
    });
    await waitFor(() => {
      expect(window.location.href).toBe('https://mp.example/checkout/inv-older');
    });
  });

  it('redirects to the real MP Checkout Pro link on successful "Regularizar Ahora"', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(50000);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ status: 'issued' })]);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ initPoint: 'https://mp.example/checkout/xyz' }),
    } as any);

    render(<Payments user={MOCK_PATIENT} />);

    const payButton = await screen.findByText('Regularizar Ahora');
    fireEvent.click(payButton);

    await waitFor(() => {
      expect(window.location.href).toBe('https://mp.example/checkout/xyz');
    });
  });

  it('shows an error toast and does not redirect when checkout-preference fails', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(50000);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ status: 'issued' })]);
    vi.mocked(global.fetch).mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'La factura no está en estado pagable.' }),
    } as any);

    render(<Payments user={MOCK_PATIENT} />);

    const payButton = await screen.findByText('Regularizar Ahora');
    fireEvent.click(payButton);

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('La factura no está en estado pagable.', 'error');
    });
    expect(window.location.href).toBe('');
  });

  it('never fabricates a "Regularizar Ahora" call when there is a balance but no issued invoice to pay', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(50000);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);

    render(<Payments user={MOCK_PATIENT} />);

    const payButton = await screen.findByText('Regularizar Ahora');
    expect((payButton.closest('button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders real ledger movements as the transaction history, distinguishing charges from payments', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([
      makeMovement({ id: 'mov-charge', type: 'charge', amount: 50000, invoiceId: 'inv-1' }),
      makeMovement({ id: 'mov-payment', type: 'payment', amount: 50000, invoiceId: 'inv-1' }),
    ]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ status: 'paid' })]);

    render(<Payments user={MOCK_PATIENT} />);

    await waitFor(() => {
      expect(screen.getByText('2 Registros')).toBeDefined();
    });
    expect(screen.getByText(/Cargo · Julio 2026/)).toBeDefined();
    expect(screen.getByText(/Pago · Julio 2026/)).toBeDefined();
  });

  it('shows the receipt download disabled — honest "no receipt available" state — since Real Receipt From Invoice Records is deferred', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([
      makeMovement({ id: 'mov-payment', type: 'payment', amount: 50000, invoiceId: 'inv-1' }),
    ]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);

    render(<Payments user={MOCK_PATIENT} />);

    const downloadButton = await screen.findByTitle('Comprobante no disponible');
    expect((downloadButton as HTMLButtonElement).disabled).toBe(true);
  });

  it('renders an empty-state message when there are no ledger movements yet', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);

    render(<Payments user={MOCK_PATIENT} />);

    await waitFor(() => {
      expect(screen.getByText('Sin movimientos registrados todavía')).toBeDefined();
    });
  });

  it('shows a distinct error state — not the "al día" or pending-balance banners — when a fetch fails', async () => {
    vi.mocked(accountMovementRepository.getBalance).mockRejectedValue(new Error('network down'));
    vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
    vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);

    render(<Payments user={MOCK_PATIENT} />);

    await waitFor(() => {
      expect(screen.getByText(/No pudimos cargar tu información de pagos/i)).toBeDefined();
    });
    expect(screen.queryByText(/Tus pagos están al día/i)).toBeNull();
    expect(screen.queryByText('Pago Pendiente Detectado')).toBeNull();
    expect(screen.queryAllByText('Al día')).toHaveLength(0);
    expect(screen.queryByText('Sin movimientos registrados todavía')).toBeNull();
    expect(screen.getByText(/No pudimos cargar tu historial de transacciones/i)).toBeDefined();
  });

  describe('cash owed lookup', () => {
    const mockOwed = (owedBody: any, ok = true) => {
      vi.mocked(global.fetch).mockImplementation((async (url: string) => {
        if (url === '/api/payments/cash-owed') return { ok, json: async () => owedBody };
        return { ok: true, json: async () => ({}) };
      }) as any);
    };

    it('fetches /api/payments/cash-owed with the Bearer token on load', async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);
      mockOwed({ owed: false, reason: 'nothing_owed', period: null, amount: null, source: null });

      render(<Payments user={MOCK_PATIENT} />);

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-owed', {
          headers: { Authorization: 'Bearer test-token' },
        });
      });
    });

    it('offers cash with the period and amount when owed and there is NO pending invoice', async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);
      mockOwed({ owed: true, reason: 'window_cuota', period: '2026-12', amount: 49999, source: 'window' });

      render(<Payments user={MOCK_PATIENT} />);

      expect(await screen.findByText(/Pagar en efectivo \(Rapipago \/ Pago Fácil\)/)).toBeDefined();
      expect(screen.getByText(`Cuota 2026-12: $${(49999).toLocaleString('es-AR')}`)).toBeDefined();
      expect((screen.getByRole('button', { name: /^Rapipago$/ }) as HTMLButtonElement).disabled).toBe(false);
      expect((screen.getByRole('button', { name: /^Pago Fácil$/ }) as HTMLButtonElement).disabled).toBe(false);
      expect(screen.queryByText(/Tus pagos están al día/i)).toBeNull();
      expect(screen.queryByText('Regularizar Ahora')).toBeNull();
    });

    it('hides the cash block when nothing is owed', async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);
      mockOwed({ owed: false, reason: 'nothing_owed', period: null, amount: null, source: null });

      render(<Payments user={MOCK_PATIENT} />);

      expect(await screen.findByText(/Tus pagos están al día/i)).toBeDefined();
      await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-owed', expect.anything()));
      expect(screen.queryByText(/Pagar en efectivo/)).toBeNull();
      expect(screen.queryByRole('button', { name: /^Rapipago$/ })).toBeNull();
    });

    it('hides the cash block without crashing or toasting when the owed request fails (HTTP error)', async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(50000);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ status: 'issued' })]);
      mockOwed({ error: 'boom' }, false);

      render(<Payments user={MOCK_PATIENT} />);

      expect(await screen.findByText('Regularizar Ahora')).toBeDefined();
      await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-owed', expect.anything()));
      expect(screen.queryByText(/Pagar en efectivo/)).toBeNull();
      expect(mockToast).not.toHaveBeenCalled();
    });

    it('hides the cash block without crashing or toasting when the owed request rejects (network)', async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(50000);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ status: 'issued' })]);
      vi.mocked(global.fetch).mockRejectedValue(new Error('network down'));

      render(<Payments user={MOCK_PATIENT} />);

      expect(await screen.findByText('Regularizar Ahora')).toBeDefined();
      await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-owed', expect.anything()));
      expect(screen.queryByText(/Pagar en efectivo/)).toBeNull();
      expect(mockToast).not.toHaveBeenCalled();
    });
  });

  describe('cash payment (Rapipago / Pago Fácil)', () => {
    const cashTicket = {
      paymentMethodId: 'rapipago',
      ticketUrl: 'https://www.mercadopago.com.ar/payments/555/ticket?hash=zz',
      reference: '8009998887776',
      expiresAt: '2026-08-10T15:00:00.000-03:00',
      status: 'pending',
    };
    const owedBody = { owed: true, reason: 'issued_invoice', period: '2026-07', amount: 50000, source: 'invoice' };

    const mockCashFetch = (ticketResponse: any) => {
      vi.mocked(global.fetch).mockImplementation((async (url: string) => {
        if (url === '/api/payments/cash-owed') return { ok: true, json: async () => owedBody };
        if (url === '/api/payments/cash-ticket') return ticketResponse;
        return { ok: true, json: async () => ({}) };
      }) as any);
    };

    const cashCalls = () => vi.mocked(global.fetch).mock.calls.filter(c => c[0] === '/api/payments/cash-ticket');

    const renderPending = async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(50000);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([makeInvoice({ id: 'inv-cash', status: 'issued' })]);
      render(<Payments user={MOCK_PATIENT} />);
      await screen.findByText('Regularizar Ahora');
      await screen.findByRole('button', { name: /^Rapipago$/ });
    };

    it('offers the cash option next to the Mercado Pago button', async () => {
      mockCashFetch({ ok: true, json: async () => ({ ok: true, ticket: cashTicket }) });
      await renderPending();

      expect(screen.getByText('Regularizar Ahora')).toBeDefined();
      expect(screen.getByText(/Pagar en efectivo \(Rapipago \/ Pago Fácil\)/)).toBeDefined();
      expect(screen.getByText(`Cuota 2026-07: $${(50000).toLocaleString('es-AR')}`)).toBeDefined();
      expect(screen.getByRole('button', { name: /^Pago Fácil$/ })).toBeDefined();
    });

    it('requests the ticket with the Bearer token and ONLY the chosen method (no invoiceId), then renders the ticket card without redirecting', async () => {
      mockCashFetch({ ok: true, json: async () => ({ ok: true, ticket: cashTicket }) });
      await renderPending();

      fireEvent.click(screen.getByRole('button', { name: /^Rapipago$/ }));

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-ticket', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
          body: JSON.stringify({ paymentMethodId: 'rapipago' }),
        });
      });
      expect(String((cashCalls()[0][1] as any).body)).not.toContain('invoiceId');
      expect(await screen.findByText('8009998887776')).toBeDefined();
      expect(screen.getByText(/Vence el 10\/8\/2026\. Pagá en cualquier sucursal/)).toBeDefined();
      expect(screen.getByText('Mostrá este código en la ventanilla de Rapipago')).toBeDefined();
      const link = screen.getByRole('link', { name: /Abrir comprobante/i });
      expect(link.getAttribute('href')).toBe(cashTicket.ticketUrl);
      expect(window.location.href).toBe('');
      expect(cashCalls()).toHaveLength(1);
    });

    it('renders the ticket card with the period/amount of the response when present', async () => {
      mockCashFetch({
        ok: true,
        json: async () => ({ ok: true, ticket: cashTicket, period: '2026-06', amount: 42000 }),
      });
      await renderPending();

      fireEvent.click(screen.getByRole('button', { name: /^Rapipago$/ }));

      await screen.findByText('8009998887776');
      expect(screen.getByText(`$${(42000).toLocaleString('es-AR')}`)).toBeDefined();
      expect(screen.getByText('Cuota 2026-06')).toBeDefined();
    });

    it('falls back to the owed amount and period in the ticket card when the response has none', async () => {
      mockCashFetch({ ok: true, json: async () => ({ ok: true, ticket: cashTicket }) });
      await renderPending();

      fireEvent.click(screen.getByRole('button', { name: /^Rapipago$/ }));

      await screen.findByText('8009998887776');
      expect(screen.getByText('Monto a pagar')).toBeDefined();
      expect(screen.getByText('Cuota 2026-07')).toBeDefined();
    });

    it('sends pagofacil when Pago Fácil is chosen', async () => {
      mockCashFetch({ ok: true, json: async () => ({ ok: true, ticket: { ...cashTicket, paymentMethodId: 'pagofacil' } }) });
      await renderPending();

      fireEvent.click(screen.getByRole('button', { name: /^Pago Fácil$/ }));

      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-ticket', expect.objectContaining({
          body: JSON.stringify({ paymentMethodId: 'pagofacil' }),
        }));
      });
      expect(await screen.findByText('Mostrá este código en la ventanilla de Pago Fácil')).toBeDefined();
    });

    it('works end to end with NO pending invoice (owed by window)', async () => {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(0);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue([]);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue([]);
      vi.mocked(global.fetch).mockImplementation((async (url: string) => {
        if (url === '/api/payments/cash-owed') {
          return { ok: true, json: async () => ({ owed: true, reason: 'window', period: '2026-12', amount: 49999, source: 'window' }) };
        }
        return { ok: true, json: async () => ({ ok: true, ticket: cashTicket, period: '2026-12', amount: 49999 }) };
      }) as any);
      render(<Payments user={MOCK_PATIENT} />);

      fireEvent.click(await screen.findByRole('button', { name: /^Rapipago$/ }));

      expect(await screen.findByText('8009998887776')).toBeDefined();
      expect(global.fetch).toHaveBeenCalledWith('/api/payments/cash-ticket', expect.objectContaining({
        body: JSON.stringify({ paymentMethodId: 'rapipago' }),
      }));
    });

    it('shows the server message in an error toast, no ticket and no redirect (409)', async () => {
      mockCashFetch({
        ok: false,
        status: 409,
        json: async () => ({ error: 'Tu pago está en proceso, reintentá en unos segundos.' }),
      });
      await renderPending();

      fireEvent.click(screen.getByRole('button', { name: /^Rapipago$/ }));

      await waitFor(() => {
        expect(mockToast).toHaveBeenCalledWith('Tu pago está en proceso, reintentá en unos segundos.', 'error');
      });
      expect(screen.queryByRole('link', { name: /Abrir comprobante/i })).toBeNull();
      expect(window.location.href).toBe('');
    });

    it('does not call checkout-preference when paying in cash', async () => {
      mockCashFetch({ ok: true, json: async () => ({ ok: true, ticket: cashTicket }) });
      await renderPending();

      fireEvent.click(screen.getByRole('button', { name: /^Rapipago$/ }));
      await screen.findByText('8009998887776');

      const urls = vi.mocked(global.fetch).mock.calls.map(c => c[0]);
      expect(urls).not.toContain('/api/payments/checkout-preference');
    });
  });

  describe('transfer payments registered by an admin (S1/S8)', () => {
    const transfer = (overrides: Partial<Record<string, any>> = {}) => makeMovement({
      id: 'mov-transfer',
      type: 'payment',
      source: 'transferencia',
      externalRef: 'payment:transfer:x:2026-12',
      invoiceId: 'inv-t',
      createdAt: '2026-12-20T15:00:00.000Z',
      paidAt: '2026-12-05T02:00:00.000Z',
      bankReference: 'CBU-REF-998877',
      ...overrides,
    });
    const paidInvoice = () => makeInvoice({ id: 'inv-t', period: '2026-12', status: 'paid' });

    function setup(movements: any[], invoices: any[] = [paidInvoice()], balance = 0) {
      vi.mocked(accountMovementRepository.getBalance).mockResolvedValue(balance);
      vi.mocked(accountMovementRepository.getMovements).mockResolvedValue(movements);
      vi.mocked(invoiceRepository.getByEntity).mockResolvedValue(invoices);
      render(<Payments user={MOCK_PATIENT} />);
    }

    it('shows method label, transfer date in Buenos Aires time (not the posting date), reference and settled period', async () => {
      setup([transfer()]);
      await waitFor(() => expect(screen.getByText('Pago · 2026-12')).toBeDefined());
      expect(screen.getByText('Transferencia')).toBeDefined();
      // 2026-12-05T02:00Z is still 4/12 in America/Argentina/Buenos_Aires
      expect(screen.getByText('Fecha de transferencia: 4/12/2026')).toBeDefined();
      expect(screen.queryByText(/20\/12\/2026/)).toBeNull();
      expect(screen.getByText('Referencia: CBU-REF-998877')).toBeDefined();
    });

    it('falls back to the posting date only when paidAt is null, and hides the reference when absent', async () => {
      setup([transfer({ paidAt: null, bankReference: null })]);
      await waitFor(() => expect(screen.getByText('Transferencia')).toBeDefined());
      expect(screen.getByText('Fecha de transferencia: 20/12/2026')).toBeDefined();
      expect(screen.queryByText(/Referencia:/)).toBeNull();
    });

    it('labels Mercado Pago payments and leaves null/unknown sources without a method label', async () => {
      setup([
        makeMovement({ id: 'mp', type: 'payment', source: 'mercadopago', invoiceId: null }),
        makeMovement({ id: 'none', type: 'payment', source: null, invoiceId: null }),
        makeMovement({ id: 'odd', type: 'payment', source: 'algo raro', invoiceId: null }),
      ], [], 0);
      await waitFor(() => expect(screen.getByText('Mercado Pago')).toBeDefined());
      expect(screen.queryByText('Transferencia')).toBeNull();
      expect(screen.queryByText('algo raro')).toBeNull();
    });

    it('does not show the pending banner once the transfer settled the invoice and the balance is zero', async () => {
      setup([transfer()]);
      await waitFor(() => expect(screen.getByText('Transferencia')).toBeDefined());
      expect(screen.queryByText('Pago Pendiente Detectado')).toBeNull();
      expect(screen.getByText(/Tus pagos están al día/i)).toBeDefined();
    });

    it('does not render movements that belong to another entity', async () => {
      setup([transfer(), transfer({ id: 'mov-other', entityId: 'someone-else', bankReference: 'OTHER-REF' })]);
      await waitFor(() => expect(screen.getByText('Referencia: CBU-REF-998877')).toBeDefined());
      expect(screen.queryByText(/OTHER-REF/)).toBeNull();
      expect(screen.getByText('1 Registros')).toBeDefined();
    });
  });
});

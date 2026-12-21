import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { CashTicketCard } from '../CashTicketCard';

const ticket = {
  paymentMethodId: 'rapipago' as const,
  ticketUrl: 'https://www.mercadopago.com.ar/payments/123/ticket?hash=abc',
  reference: '8001234567890',
  expiresAt: '2026-08-10T15:00:00.000-03:00',
  status: 'pending',
};

describe('CashTicketCard', () => {
  const writeText = vi.fn();

  beforeEach(() => {
    writeText.mockReset();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });

  it('shows the method, amount, reference, expiry note and ventanilla instruction', () => {
    render(<CashTicketCard ticket={ticket} amount={50000} />);

    expect(screen.getByText('Rapipago')).toBeInTheDocument();
    expect(screen.getByText(/\$\s?50\.000/)).toBeInTheDocument();
    const reference = screen.getByText('8001234567890');
    expect(reference.className).toMatch(/font-mono/);
    expect(screen.getByText(/Vence el 10\/8\/2026\. Pagá en cualquier sucursal/)).toBeInTheDocument();
    expect(screen.getByText('Mostrá este código en la ventanilla de Rapipago')).toBeInTheDocument();
  });

  it('shows the period it covers when given, and nothing when omitted', () => {
    const { rerender } = render(<CashTicketCard ticket={ticket} amount={50000} period="2026-12" />);
    expect(screen.getByText('Cuota 2026-12')).toBeInTheDocument();

    rerender(<CashTicketCard ticket={ticket} amount={50000} />);
    expect(screen.queryByText(/^Cuota /)).toBeNull();
  });

  it('names Pago Fácil for the pagofacil method', () => {
    render(<CashTicketCard ticket={{ ...ticket, paymentMethodId: 'pagofacil' }} amount={null} />);

    expect(screen.getByText('Pago Fácil')).toBeInTheDocument();
    expect(screen.getByText('Mostrá este código en la ventanilla de Pago Fácil')).toBeInTheDocument();
  });

  it('opens the ticket in a new tab with rel noopener', () => {
    render(<CashTicketCard ticket={ticket} amount={50000} />);

    const link = screen.getByRole('link', { name: /Abrir comprobante/i });
    expect(link).toHaveAttribute('href', ticket.ticketUrl);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link.getAttribute('rel')).toMatch(/noopener/);
  });

  it('copies the reference to the clipboard and confirms', async () => {
    render(<CashTicketCard ticket={ticket} amount={50000} />);

    fireEvent.click(screen.getByRole('button', { name: /Copiar código/i }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('8001234567890'));
    expect(await screen.findByText(/Copiado/i)).toBeInTheDocument();
  });

  it('tells the user to copy manually when the clipboard fails', async () => {
    writeText.mockRejectedValue(new Error('denied'));
    render(<CashTicketCard ticket={ticket} amount={50000} />);

    fireEvent.click(screen.getByRole('button', { name: /Copiar código/i }));

    expect(await screen.findByText(/No pudimos copiar/i)).toBeInTheDocument();
  });
});

import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PaymentLinkActions } from '../PaymentLinkActions';
import { adhesionRepository } from '../../../repositories/AdhesionRepository';

vi.mock('../../../repositories/AdhesionRepository', () => ({
  adhesionRepository: { sendAdvisorPaymentLink: vi.fn(), sendAdvisorCashLink: vi.fn() },
}));

const send = vi.mocked(adhesionRepository.sendAdvisorPaymentLink);
const sendCash = vi.mocked(adhesionRepository.sendAdvisorCashLink);

const sub = () => within(screen.getByRole('group', { name: 'Enviar link de suscripción' }));

describe('PaymentLinkActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    send.mockResolvedValue({});
    sendCash.mockResolvedValue({});
  });

  it('sends the link by WhatsApp for an approved affiliate and confirms it', async () => {
    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(sub().getByRole('button', { name: /whatsapp/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Enlace enviado por WhatsApp.');
    expect(send).toHaveBeenCalledWith({ profileId: 'aff-1' }, 'whatsapp');
  });

  it('sends the link by email for an in-progress adhesion request', async () => {
    render(<PaymentLinkActions target={{ adhesionRequestId: 'req-1' }} />);
    fireEvent.click(sub().getByRole('button', { name: /email/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Enlace enviado por email.');
    expect(send).toHaveBeenCalledWith({ adhesionRequestId: 'req-1' }, 'email');
  });

  it('copies the link to the clipboard and shows it', async () => {
    send.mockResolvedValue({ paymentUrl: 'https://mp.test/pay' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(sub().getByRole('button', { name: /copiar link/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Enlace copiado.');
    expect(writeText).toHaveBeenCalledWith('https://mp.test/pay');
    expect(send).toHaveBeenCalledWith({ profileId: 'aff-1' }, 'copy');
  });

  it('shows the link to copy by hand when the clipboard is unavailable', async () => {
    send.mockResolvedValue({ paymentUrl: 'https://mp.test/pay' });
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });

    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(sub().getByRole('button', { name: /copiar link/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('https://mp.test/pay');
  });

  it('shows the server message when the send is rejected, with no success message', async () => {
    send.mockRejectedValue(new Error('El afiliado ya tiene el débito automático activo.'));
    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(sub().getByRole('button', { name: /whatsapp/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('El afiliado ya tiene el débito automático activo.');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('disables the buttons while a send is in flight', async () => {
    let resolve!: (v: object) => void;
    send.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(sub().getByRole('button', { name: /whatsapp/i }));

    await waitFor(() => expect(sub().getByRole('button', { name: /email/i })).toBeDisabled());
    resolve({});
    await screen.findByRole('status');
    expect(sub().getByRole('button', { name: /email/i })).toBeEnabled();
  });

  describe('cash link (Rapipago / Pago Fácil)', () => {
    const cashGroup = () => screen.getByRole('group', { name: /enviar link de efectivo/i });

    it('is shown for an affiliate with the helper text', () => {
      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      expect(screen.getByText('Enviar link de efectivo (Rapipago / Pago Fácil)')).toBeInTheDocument();
      expect(screen.getByText('El afiliado elige Rapipago o Pago Fácil al abrir el link.')).toBeInTheDocument();
    });

    it('is NOT shown for an adhesion request', () => {
      render(<PaymentLinkActions target={{ adhesionRequestId: 'req-1' }} />);
      expect(screen.queryByText(/link de efectivo/i)).not.toBeInTheDocument();
      expect(screen.getAllByRole('button')).toHaveLength(3);
    });

    it.each([
      ['WhatsApp', 'whatsapp', 'Link de efectivo enviado por WhatsApp.'],
      ['Email', 'email', 'Link de efectivo enviado por email.'],
    ])('sends by %s and confirms, without touching the Checkout Pro endpoint', async (label, channel, message) => {
      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      fireEvent.click(within(cashGroup()).getByRole('button', { name: label }));

      expect(await screen.findByRole('status')).toHaveTextContent(message);
      expect(sendCash).toHaveBeenCalledWith('aff-1', channel);
      expect(send).not.toHaveBeenCalled();
    });

    it('copies the url to the clipboard', async () => {
      sendCash.mockResolvedValue({ url: 'https://app.test/payments' });
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.assign(navigator, { clipboard: { writeText } });

      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      fireEvent.click(within(cashGroup()).getByRole('button', { name: /copiar link/i }));

      expect(await screen.findByRole('status')).toHaveTextContent('Enlace copiado.');
      expect(writeText).toHaveBeenCalledWith('https://app.test/payments');
      expect(sendCash).toHaveBeenCalledWith('aff-1', 'copy');
    });

    it('shows the url to copy by hand when the clipboard is unavailable', async () => {
      sendCash.mockResolvedValue({ url: 'https://app.test/payments' });
      Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });

      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      fireEvent.click(within(cashGroup()).getByRole('button', { name: /copiar link/i }));

      expect(await screen.findByRole('status')).toHaveTextContent('https://app.test/payments');
    });

    it('shows the server message on error, with no success message', async () => {
      sendCash.mockRejectedValue(new Error('El afiliado no tiene una factura abierta.'));
      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      fireEvent.click(within(cashGroup()).getByRole('button', { name: 'Email' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('El afiliado no tiene una factura abierta.');
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('disables every button while a send is in flight', async () => {
      let resolve!: (v: object) => void;
      sendCash.mockReturnValue(new Promise((r) => { resolve = r; }));
      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      fireEvent.click(within(cashGroup()).getByRole('button', { name: 'WhatsApp' }));

      await waitFor(() => screen.getAllByRole('button').forEach((b) => expect(b).toBeDisabled()));
      resolve({});
      await screen.findByRole('status');
      screen.getAllByRole('button').forEach((b) => expect(b).toBeEnabled());
    });

    it('keeps the Checkout Pro buttons calling the previous endpoint as before', async () => {
      render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
      fireEvent.click(screen.getAllByRole('button', { name: 'WhatsApp' })[0]);

      expect(await screen.findByRole('status')).toHaveTextContent('Enlace enviado por WhatsApp.');
      expect(send).toHaveBeenCalledWith({ profileId: 'aff-1' }, 'whatsapp');
      expect(sendCash).not.toHaveBeenCalled();
    });
  });
});

import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { PaymentLinkActions } from '../PaymentLinkActions';
import { adhesionRepository } from '../../../repositories/AdhesionRepository';

vi.mock('../../../repositories/AdhesionRepository', () => ({
  adhesionRepository: { sendAdvisorPaymentLink: vi.fn() },
}));

const send = vi.mocked(adhesionRepository.sendAdvisorPaymentLink);

describe('PaymentLinkActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    send.mockResolvedValue({});
  });

  it('sends the link by WhatsApp for an approved affiliate and confirms it', async () => {
    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /whatsapp/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Enlace enviado por WhatsApp.');
    expect(send).toHaveBeenCalledWith({ profileId: 'aff-1' }, 'whatsapp');
  });

  it('sends the link by email for an in-progress adhesion request', async () => {
    render(<PaymentLinkActions target={{ adhesionRequestId: 'req-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /email/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Enlace enviado por email.');
    expect(send).toHaveBeenCalledWith({ adhesionRequestId: 'req-1' }, 'email');
  });

  it('copies the link to the clipboard and shows it', async () => {
    send.mockResolvedValue({ paymentUrl: 'https://mp.test/pay' });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /copiar link/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('Enlace copiado.');
    expect(writeText).toHaveBeenCalledWith('https://mp.test/pay');
    expect(send).toHaveBeenCalledWith({ profileId: 'aff-1' }, 'copy');
  });

  it('shows the link to copy by hand when the clipboard is unavailable', async () => {
    send.mockResolvedValue({ paymentUrl: 'https://mp.test/pay' });
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });

    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /copiar link/i }));

    expect(await screen.findByRole('status')).toHaveTextContent('https://mp.test/pay');
  });

  it('shows the server message when the send is rejected, with no success message', async () => {
    send.mockRejectedValue(new Error('El afiliado ya tiene el débito automático activo.'));
    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /whatsapp/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent('El afiliado ya tiene el débito automático activo.');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('disables the buttons while a send is in flight', async () => {
    let resolve!: (v: object) => void;
    send.mockReturnValue(new Promise((r) => { resolve = r; }));
    render(<PaymentLinkActions target={{ profileId: 'aff-1' }} />);
    fireEvent.click(screen.getByRole('button', { name: /whatsapp/i }));

    await waitFor(() => expect(screen.getByRole('button', { name: /email/i })).toBeDisabled());
    resolve({});
    await screen.findByRole('status');
    expect(screen.getByRole('button', { name: /email/i })).toBeEnabled();
  });
});

import React, { useState } from 'react';
import { adhesionRepository } from '../../repositories/AdhesionRepository';

export type PaymentLinkTarget = { profileId: string } | { adhesionRequestId: string };
type Channel = 'whatsapp' | 'email' | 'copy';

interface PaymentLinkActionsProps {
  target: PaymentLinkTarget;
}

const SENT_MESSAGES: Record<'whatsapp' | 'email', string> = {
  whatsapp: 'Enlace enviado por WhatsApp.',
  email: 'Enlace enviado por email.',
};

/**
 * Advisor / supervisor controls to send the affiliate's subscription link by
 * WhatsApp or email, or to copy it and pass it on by hand. Ownership is
 * enforced by the server; a rejection is shown as the server wrote it.
 */
export const PaymentLinkActions: React.FC<PaymentLinkActionsProps> = ({ target }) => {
  const [busy, setBusy] = useState<Channel | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const run = async (channel: Channel) => {
    setBusy(channel);
    setNotice(null);
    try {
      const { paymentUrl } = await adhesionRepository.sendAdvisorPaymentLink(target, channel);
      if (channel !== 'copy') {
        setNotice({ kind: 'ok', text: SENT_MESSAGES[channel] });
      } else if (paymentUrl) {
        try {
          await navigator.clipboard.writeText(paymentUrl);
          setNotice({ kind: 'ok', text: 'Enlace copiado.' });
        } catch {
          // Clipboard blocked: show the link so it can be copied by hand.
          setNotice({ kind: 'ok', text: `Copialo manualmente: ${paymentUrl}` });
        }
      }
    } catch (err) {
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : 'No pudimos enviar el enlace de pago.' });
    } finally {
      setBusy(null);
    }
  };

  const buttonClass = 'px-2.5 py-1 rounded-lg border border-gray-200 bg-white text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('whatsapp')}>WhatsApp</button>
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('email')}>Email</button>
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('copy')}>Copiar link</button>
      </div>
      {notice?.kind === 'ok' && <p role="status" className="text-sm text-teal-700 break-all">{notice.text}</p>}
      {notice?.kind === 'error' && <p role="alert" className="text-sm text-red-600">{notice.text}</p>}
    </div>
  );
};

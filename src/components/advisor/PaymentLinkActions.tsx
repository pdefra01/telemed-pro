import React, { useState } from 'react';
import { adhesionRepository } from '../../repositories/AdhesionRepository';

export type PaymentLinkTarget = { profileId: string } | { adhesionRequestId: string };
type Channel = 'whatsapp' | 'email' | 'copy';
type Kind = 'subscription' | 'cash';

interface PaymentLinkActionsProps {
  target: PaymentLinkTarget;
}

const SENT_MESSAGES: Record<'whatsapp' | 'email', string> = {
  whatsapp: 'Enlace enviado por WhatsApp.',
  email: 'Enlace enviado por email.',
};

const CASH_SENT_MESSAGES: Record<'whatsapp' | 'email', string> = {
  whatsapp: 'Link de efectivo enviado por WhatsApp.',
  email: 'Link de efectivo enviado por email.',
};

/**
 * Advisor / supervisor controls to send the affiliate's subscription link by
 * WhatsApp or email, or to copy it and pass it on by hand. Ownership is
 * enforced by the server; a rejection is shown as the server wrote it.
 */
export const PaymentLinkActions: React.FC<PaymentLinkActionsProps> = ({ target }) => {
  const [busy, setBusy] = useState<Channel | null>(null);
  const isAffiliate = 'profileId' in target;
  // null = untouched: applyDiscount is only sent once the user interacted.
  const [discount, setDiscount] = useState<boolean | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const run = async (channel: Channel, kind: Kind = 'subscription') => {
    setBusy(channel);
    setNotice(null);
    try {
      let paymentUrl: string | undefined;
      if (kind === 'cash' && 'profileId' in target) {
        paymentUrl = (await adhesionRepository.sendAdvisorCashLink(target.profileId, channel)).url;
      } else {
        paymentUrl = (await adhesionRepository.sendAdvisorPaymentLink(
          target,
          channel,
          ...(discount === null ? [] : [{ applyDiscount: discount }])
        )).paymentUrl;
      }
      if (channel !== 'copy') {
        setNotice({ kind: 'ok', text: (kind === 'cash' ? CASH_SENT_MESSAGES : SENT_MESSAGES)[channel] });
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
      setNotice({ kind: 'error', text: err instanceof Error ? err.message : kind === 'cash' ? 'No pudimos enviar el link de efectivo.' : 'No pudimos enviar el enlace de pago.' });
    } finally {
      setBusy(null);
    }
  };

  const buttonClass = 'px-2.5 py-1 rounded-lg border border-gray-200 bg-white text-xs font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-50';

  return (
    <div className="space-y-2">
      <div role="group" aria-label="Enviar link de suscripción" className="flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('whatsapp')}>WhatsApp</button>
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('email')}>Email</button>
        <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('copy')}>Copiar link</button>
      </div>
      <div className="space-y-0.5">
        <label className="flex items-center gap-2 text-xs font-semibold text-gray-700">
          <input
            type="checkbox"
            checked={discount === true}
            disabled={busy !== null}
            onChange={(e) => setDiscount(e.target.checked)}
          />
          Aplicar descuento de $5.000 (Plan Individual Plus)
        </label>
        <p className="text-xs text-gray-500">Solo para el Plan Individual Plus. Se aplica antes de enviar el link.</p>
      </div>
      {isAffiliate && (
        <div role="group" aria-labelledby="cash-link-title" className="space-y-1 border-t border-gray-200 pt-2">
          <p id="cash-link-title" className="text-xs font-semibold text-gray-700">Enviar link de efectivo (Rapipago / Pago Fácil)</p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('whatsapp', 'cash')}>WhatsApp</button>
            <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('email', 'cash')}>Email</button>
            <button type="button" className={buttonClass} disabled={busy !== null} onClick={() => run('copy', 'cash')}>Copiar link</button>
          </div>
          <p className="text-xs text-gray-500">El afiliado elige Rapipago o Pago Fácil al abrir el link.</p>
        </div>
      )}
      {notice?.kind === 'ok' && <p role="status" className="text-sm text-teal-700 break-all">{notice.text}</p>}
      {notice?.kind === 'error' && <p role="alert" className="text-sm text-red-600">{notice.text}</p>}
    </div>
  );
};

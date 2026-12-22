import React, { useState } from 'react';
import { Banknote, Copy, Check, ExternalLink } from 'lucide-react';

export type CashPaymentMethodId = 'rapipago' | 'pagofacil';

export interface CashTicket {
  paymentMethodId: CashPaymentMethodId;
  ticketUrl: string;
  reference: string;
  expiresAt: string;
  status: string;
}

interface CashTicketCardProps {
  ticket: CashTicket;
  /** Amount the affiliate has to pay; omitted when it is not known client-side. */
  amount?: number | null;
  /** Period (YYYY-MM) the ticket covers; omitted when unknown. */
  period?: string | null;
}

export const CASH_METHOD_LABEL: Record<CashPaymentMethodId, string> = {
  rapipago: 'Rapipago',
  pagofacil: 'Pago Fácil',
};

const formatExpiry = (iso: string) => {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
};

export const CashTicketCard: React.FC<CashTicketCardProps> = ({ ticket, amount, period }) => {
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  const methodLabel = CASH_METHOD_LABEL[ticket.paymentMethodId] ?? ticket.paymentMethodId;
  const expiry = formatExpiry(ticket.expiresAt);

  const copyReference = async () => {
    try {
      await navigator.clipboard.writeText(ticket.reference);
      setCopyStatus('copied');
      setTimeout(() => setCopyStatus('idle'), 3000);
    } catch {
      setCopyStatus('error');
    }
  };

  return (
    <div className="bg-white/5 border border-white/10 rounded-3xl p-6 text-left space-y-4 w-full">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-emerald-500/10 text-emerald-400 rounded-xl flex items-center justify-center border border-emerald-500/20">
          <Banknote size={20} />
        </div>
        <div>
          <p className="text-[10px] font-bold uppercase tracking-widest text-slate-500">Pago en efectivo</p>
          <p className="text-white font-bold text-lg">{methodLabel}</p>
        </div>
      </div>

      {period && (
        <p className="text-slate-300 text-sm font-bold">{`Cuota ${period}`}</p>
      )}

      {typeof amount === 'number' && (
        <div>
          <p className="text-[10px] font-bold uppercase tracking-widest text-slate-500">Monto a pagar</p>
          <p className="text-white font-bold text-2xl">{`$${amount.toLocaleString('es-AR')}`}</p>
        </div>
      )}

      <div>
        <p className="text-[10px] font-bold uppercase tracking-widest text-slate-500">Código de pago</p>
        <div className="flex items-center gap-3 flex-wrap">
          <span className="font-mono text-2xl sm:text-3xl font-bold text-white tracking-wider break-all">{ticket.reference}</span>
          <button
            type="button"
            onClick={copyReference}
            className="px-3 py-2 rounded-xl bg-emerald-500/10 hover:bg-emerald-500/20 border border-emerald-500/30 text-emerald-300 text-xs font-bold flex items-center gap-1.5 cursor-pointer"
          >
            {copyStatus === 'copied' ? <Check size={14} /> : <Copy size={14} />}
            {copyStatus === 'copied' ? 'Copiado' : 'Copiar código'}
          </button>
        </div>
        {copyStatus === 'error' && (
          <p className="text-red-400 text-xs mt-2">No pudimos copiar el código. Copialo manualmente.</p>
        )}
      </div>

      <p className="text-slate-300 text-sm">Mostrá este código en la ventanilla de {methodLabel}</p>
      {expiry && (
        <p className="text-slate-400 text-xs">Vence el {expiry}. Pagá en cualquier sucursal</p>
      )}

      <a
        href={ticket.ticketUrl}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center justify-center gap-2 w-full py-3 px-4 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-sm"
      >
        <ExternalLink size={16} />
        Abrir comprobante
      </a>
    </div>
  );
};

export default CashTicketCard;

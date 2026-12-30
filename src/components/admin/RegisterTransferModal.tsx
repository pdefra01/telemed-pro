import React, { useEffect, useState } from 'react';
import { Landmark, AlertTriangle, Loader2 } from 'lucide-react';
import { billingService } from '../../services/BillingService';
import { paymentSubscriptionRepository } from '../../repositories/PaymentSubscriptionRepository';
import type { ManualPaymentResult } from '../../types';

interface Props {
  patient: { id: string; name: string };
  onClose: () => void;
  /** Called after a payment was actually posted (not for an `already_posted` replay). */
  onRegistered?: () => void;
}

/** Current month (YYYY-MM) in Argentina time. */
const argentinaPeriod = (now: Date = new Date()): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(now).slice(0, 7);

/** Accepts "14999.5", "14999,50" and "14.999,50". Returns NaN when it is not a number. */
const parseAmount = (raw: string): number => {
  const text = raw.trim().replace(/\s/g, '');
  if (!text) return NaN;
  if (text.includes(',')) return Number(text.replace(/\./g, '').replace(',', '.'));
  if (/^\d{1,3}(\.\d{3})+$/.test(text)) return Number(text.replace(/\./g, ''));
  return Number(text);
};

const EXTENSION_REASONS: Record<string, string> = {
  no_window: 'el afiliado no tiene ventana de cobertura.',
  window_reset: 'la ventana de cobertura se reinició.',
  period_already_extended: 'ese período ya la había extendido.',
};

/** Spanish outcome message for a `register_manual_payment` result. */
export function describeManualPaymentResult(result: ManualPaymentResult): string {
  if (result.deferredReason === 'already_posted') return 'Ya estaba registrado: no se modificó nada';
  if (result.deferredReason === 'partial_payment') {
    return 'Pago parcial registrado: la factura sigue pendiente por la diferencia y la cobertura no se extendió.';
  }
  if (result.deferredReason && EXTENSION_REASONS[result.deferredReason]) {
    return `Transferencia registrada. La cobertura no se extendió: ${EXTENSION_REASONS[result.deferredReason]}`;
  }
  return result.coverageExtended
    ? 'Transferencia registrada: la factura quedó paga y la cobertura se extendió un mes.'
    : 'Transferencia registrada: la factura quedó paga.';
}

const inputClass = 'w-full bg-white/5 border border-white/10 rounded-xl px-4 py-2.5 text-white text-sm focus:outline-none focus:border-indigo-500/50';
const labelClass = 'block text-[10px] text-slate-500 font-bold uppercase mb-1';

export const RegisterTransferModal: React.FC<Props> = ({ patient, onClose, onRegistered }) => {
  const [amount, setAmount] = useState('');
  const [paidDate, setPaidDate] = useState('');
  const [reference, setReference] = useState('');
  const [period, setPeriod] = useState(() => argentinaPeriod());
  const [extendCoverage, setExtendCoverage] = useState(false);
  const [pendingDebit, setPendingDebit] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    paymentSubscriptionRepository.getByProfileId(patient.id)
      .then(sub => { if (!cancelled) setPendingDebit(sub?.status === 'pending'); })
      .catch(() => { /* the warning is best-effort; never blocks the registration */ });
    return () => { cancelled = true; };
  }, [patient.id]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setOutcome(null);

    const parsedAmount = parseAmount(amount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) return setError('El monto debe ser mayor a cero.');
    if (!paidDate) return setError('Ingresá la fecha de la transferencia.');
    if (!period) return setError('Ingresá el período (mes y año).');

    setIsSubmitting(true);
    try {
      const result = await billingService.registerManualPayment({
        entityId: patient.id,
        period,
        amount: parsedAmount,
        // Noon in Argentina (UTC-3, no DST): the calendar day never shifts with the browser time zone.
        paidAt: `${paidDate}T12:00:00-03:00`,
        method: 'transferencia',
        reference: reference.trim() || null,
        extendCoverage,
      });
      setOutcome(describeManualPaymentResult(result));
      if (result.posted) onRegistered?.();
    } catch (err: any) {
      setError(err?.message || 'No pudimos registrar la transferencia.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#020617]/80 backdrop-blur-md p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Registrar transferencia: ${patient.name}`}
        className="bg-[#0f172a] border border-white/10 rounded-[2.5rem] p-8 w-full max-w-md shadow-2xl"
      >
        <div className="flex items-center gap-3 mb-6">
          <div className="h-12 w-12 flex items-center justify-center rounded-2xl bg-emerald-500/10 border border-emerald-500/20">
            <Landmark className="h-6 w-6 text-emerald-400" />
          </div>
          <div>
            <h3 className="text-lg font-bold text-white">Registrar transferencia</h3>
            <p className="text-xs text-slate-400">{patient.name}</p>
          </div>
        </div>

        {pendingDebit && (
          <div role="alert" className="mb-4 flex gap-2 p-3 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-300 text-xs">
            <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            <span>
              Este afiliado tiene un débito automático de MercadoPago pendiente de autorización. Si paga por transferencia,
              avisale que no lo autorice para no pagar dos veces.
            </span>
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <div>
            <label htmlFor="rt-amount" className={labelClass}>Monto</label>
            <input id="rt-amount" type="text" inputMode="decimal" value={amount} onChange={e => setAmount(e.target.value)} className={inputClass} placeholder="14999,00" />
          </div>
          <div>
            <label htmlFor="rt-date" className={labelClass}>Fecha de la transferencia</label>
            <input id="rt-date" type="date" value={paidDate} onChange={e => setPaidDate(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label htmlFor="rt-reference" className={labelClass}>Referencia bancaria</label>
            <input id="rt-reference" type="text" value={reference} onChange={e => setReference(e.target.value)} className={inputClass} placeholder="Opcional" />
          </div>
          <div>
            <label htmlFor="rt-period" className={labelClass}>Período</label>
            <input id="rt-period" type="month" value={period} onChange={e => setPeriod(e.target.value)} className={inputClass} />
          </div>
          <div>
            <label className="flex items-center gap-2 text-sm text-white font-medium">
              <input type="checkbox" checked={extendCoverage} onChange={e => setExtendCoverage(e.target.checked)} />
              Extender cobertura
            </label>
            <p className="text-[11px] text-slate-500 mt-1">
              Un pago del primer mes con la ventana ya abierta no debe extenderla. Activalo sólo en una renovación.
            </p>
          </div>

          {error && <p role="alert" className="text-sm text-rose-400 font-medium">{error}</p>}
          {outcome && <p role="status" className="text-sm text-emerald-400 font-medium">{outcome}</p>}

          <div className="flex justify-end gap-3 pt-2">
            <button type="button" onClick={onClose} className="px-5 py-2.5 text-slate-400 font-bold hover:text-white transition-colors">
              {outcome ? 'Cerrar' : 'Cancelar'}
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2.5 bg-emerald-600 text-white rounded-2xl font-bold hover:bg-emerald-500 transition-all disabled:opacity-50 flex items-center gap-2"
            >
              {isSubmitting && <Loader2 size={16} className="animate-spin" />}
              Registrar transferencia
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

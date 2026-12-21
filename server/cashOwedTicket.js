// server/cashOwedTicket.js
//
// Cash ticket for the cuota an affiliate owes WITHOUT a pre-issued invoice
// (odd/tasks/cash-payment-without-invoice.md, S1/S3/S5). The DB decides what is
// owed (`cash_owed_cuota`); this module never computes a period or an amount.
// When the ticket is paid, the `payment` webhook posts it through
// `post_cash_period_payment`, which issues the invoice at that moment.

import { CASH_PAYMENT_METHODS } from './cashPayments.js';
import { claimAndIssueTicket, createInvoiceCashTicket, joinName, MP_ERROR, fail } from './cashPaymentHandlers.js';

export const NOT_OWED_MESSAGES = {
  no_plan: 'No hay una cuota para pagar.',
  no_window: 'No hay una cuota para pagar.',
  nothing_unpaid: 'No hay una cuota para pagar.',
  bonus_month: 'Este mes no tiene cuota para pagar.',
  active_debit: 'Tenés el débito automático activo.',
  cancelled_affiliate: 'Tu cuenta no permite pagos en este momento.',
  suspended: 'Tu cuenta no permite pagos en este momento.',
};
export const NOT_OWED_DEFAULT = 'No se puede pagar esta cuota en efectivo.';

async function readOwed(supabaseAdmin, userId) {
  try {
    const { data, error } = await supabaseAdmin.rpc('cash_owed_cuota', { p_profile_id: userId });
    if (error || !data || typeof data !== 'object') {
      console.error('[payments/cash-owed] cash_owed_cuota failed:', error?.message ?? 'empty result');
      return null;
    }
    return data;
  } catch (err) {
    console.error('[payments/cash-owed] cash_owed_cuota threw:', err?.message);
    return null;
  }
}

/**
 * Cash ticket for the caller's oldest unpaid cuota, invoice or not.
 * Fails closed: if the owed rule cannot be read, nothing is created.
 */
export async function createOwedCashTicket(ctx, { user, paymentMethodId } = {}) {
  const { supabaseAdmin } = ctx;
  if (!paymentMethodId) return fail(400, 'Falta el campo paymentMethodId.');
  if (!CASH_PAYMENT_METHODS.includes(paymentMethodId)) {
    return fail(400, 'El medio de pago debe ser rapipago o pagofacil.');
  }

  try {
    const owed = await readOwed(supabaseAdmin, user?.id);
    if (!owed) return fail(502, MP_ERROR);

    if (!owed.owed) return fail(409, NOT_OWED_MESSAGES[owed.reason] ?? NOT_OWED_DEFAULT);

    if (owed.source === 'invoice' && owed.invoice_id) {
      return await createInvoiceCashTicket(ctx, { user, invoiceId: owed.invoice_id, paymentMethodId });
    }
    if (owed.source !== 'window' || !owed.period || !(Number(owed.amount) > 0)) {
      console.error('[payments/cash-ticket] Unusable cash_owed_cuota result:', owed.source);
      return fail(502, MP_ERROR);
    }

    const result = await claimAndIssueTicket(ctx, {
      target: { profileId: user.id, period: owed.period },
      paymentMethodId,
      amount: owed.amount,
      externalReference: `affiliate:${user.id}:period:${owed.period}`,
      payerEmail: user.email,
      description: `Medinex - Cuota ${owed.period}`,
      logTag: 'payments/cash-ticket',
      resolveRecipient: async () => {
        let profile = null;
        try {
          const { data } = await supabaseAdmin
            .from('profiles')
            .select('email, phone, first_name, last_name, full_name')
            .eq('id', user.id)
            .maybeSingle();
          profile = data;
        } catch (err) {
          console.error('[payments/cash-ticket] profile lookup for delivery failed:', err?.message);
        }
        return {
          email: profile?.email || user?.email || null,
          phone: profile?.phone || null,
          fullName: joinName(profile?.first_name, profile?.last_name) || profile?.full_name || null,
        };
      },
    });
    if (result.status === 200) {
      result.body = { ...result.body, period: owed.period, amount: owed.amount };
    }
    return result;
  } catch (err) {
    console.error('[payments/cash-ticket] Unexpected error:', err?.message);
    return fail(500, 'Error al generar el ticket de pago.');
  }
}

/** GET /api/payments/cash-owed: what the Payments screen may show, nothing else. */
export async function getCashOwed(ctx, { user } = {}) {
  const owed = await readOwed(ctx.supabaseAdmin, user?.id);
  if (!owed) return { status: 502, body: { ok: false, error: 'No se pudo consultar la cuota.' } };
  return {
    status: 200,
    body: {
      owed: owed.owed === true,
      reason: owed.reason ?? null,
      period: owed.period ?? null,
      amount: owed.amount ?? null,
      source: owed.source ?? null,
    },
  };
}

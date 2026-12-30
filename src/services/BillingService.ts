import { affiliateRepository } from '../repositories/AffiliateRepository';
import { agreementRepository } from '../repositories/AgreementRepository';
import { invoiceRepository } from '../repositories/InvoiceRepository';
import { taxRepository } from '../repositories/TaxRepository';
import { planRepository } from '../repositories/PlanRepository';
import { accountMovementRepository } from '../repositories/AccountMovementRepository';
import { billingCycleRunRepository } from '../repositories/BillingCycleRunRepository';
import { billingEngine } from './BillingEngine';
import { calculateElapsedMonths, classifyBillingPeriod } from './CoverageWindowBilling';
import { supabase } from './supabase';
import { Invoice, ManualPaymentResult, RegisterManualPaymentInput } from '../types';

export interface CashLinksSummary {
  ok: true;
  period: string;
  dryRun: boolean;
  total: number;
  sent: number;
  skipped: number;
  failed: number;
  already_notified: number;
  excluded_active_debit: number;
  truncated: boolean;
}

const AMOUNT_MSG = 'El monto debe ser mayor a cero.';
const PERIOD_MSG = 'Período inválido: se esperaba el formato AAAA-MM.';

/** Maps the exceptions of `register_manual_payment` to Spanish admin messages. */
function mapManualPaymentError(raw: unknown): Error {
  const message = String((raw as any)?.message ?? raw ?? '');
  if (/Acceso denegado/i.test(message)) return new Error('Acceso denegado: solo los administradores pueden registrar pagos manuales.');
  if (/baja pendiente/i.test(message)) return new Error('El afiliado tiene una baja pendiente; no se puede registrar el pago.');
  const invoice = message.match(/La factura del periodo (\d{4}-\d{2}) .* (esta cancelada|ya esta paga)/i);
  if (invoice) {
    return new Error(/cancelada/i.test(invoice[2])
      ? `La factura del período ${invoice[1]} está cancelada; no se registra el pago.`
      : `La factura del período ${invoice[1]} ya está paga; no se registra otro pago.`);
  }
  if (/Periodo invalido/i.test(message)) return new Error(PERIOD_MSG);
  if (/monto debe ser mayor/i.test(message)) return new Error(AMOUNT_MSG);
  if (/no encontrado/i.test(message)) return new Error('Afiliado no encontrado.');
  return new Error(`No pudimos registrar la transferencia: ${message}`);
}

export class BillingService {
  /**
   * Admin: sends the cash payment link (Rapipago / Pago Fácil) for the
   * period's issued invoices to affiliates without active automatic debit.
   * The server is idempotent per invoice. Throws the server's message on failure.
   *
   * @param period Formato 'YYYY-MM'
   */
  async sendCashLinksForPeriod(period: string, options: { dryRun?: boolean } = {}): Promise<CashLinksSummary> {
    const { data: { session } } = await supabase.auth.getSession();
    const response = await fetch('/api/admin/billing/send-cash-links', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session?.access_token || ''}`,
      },
      body: JSON.stringify({ period, dryRun: options.dryRun ?? false }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result?.ok) {
      throw new Error(result?.error || 'No pudimos enviar los links de efectivo.');
    }
    return result as CashLinksSummary;
  }

  /**
   * Ejecuta el ciclo de facturación mensual.
   *
   * Dos sub-lógicas coexisten en la misma corrida, sin mezclarse
   * (`sdd/cuenta-corriente-billing` — Scope Boundary):
   *  - CONVENIOS (B2B): ruta legacy, SIN MODIFICAR — `calculateAgreementTotal`
   *    + `createBulk`, con el pre-filtro `existingPeriodInvoices` de siempre.
   *  - AFILIADOS DIRECTOS (B2C): ruta NUEVA vía la ledger de cuenta corriente
   *    — cada cargo se posta atómicamente con `post_billing_charge` (upsert
   *    de factura + movimiento en una sola transacción), determinando
   *    cuota-pagada vs. cuota-bonificada contra el SNAPSHOT congelado de la
   *    ventana de cobertura (nunca el plan vivo). La idempotencia para
   *    afiliados ya no vive en `existingPeriodInvoices` — vive en la base
   *    (constraint UNIQUE + external_ref), así que una corrida parcial se
   *    autocorrige en el siguiente re-run en vez de quedar huérfana.
   *
   * @param period Formato 'YYYY-MM'
   */
  async runMonthlyBillingCycle(period: string): Promise<{
    processedAgreements: number;
    processedIndividuals: number;
    totalAmount: number;
    /** Afiliados con plan asignado pero sin ventana de cobertura abierta
     * (p.ej. alta vía `/approve-adhesion`, que nunca pasa por `assign_plan`)
     * — nunca se les fabrica un cargo; se reportan acá para que el admin que
     * corrió el ciclo los vea y decida cómo regularizarlos. */
    skippedNoWindow: { id: string; name: string }[];
  }> {
    console.log(`Iniciando ciclo de facturación para el periodo: ${period}`);

    // 1. Obtener configuración de impuestos y planes activa
    const [taxes, plans] = await Promise.all([
      taxRepository.getAll(),
      planRepository.getAll()
    ]);

    // 2. Facturas existentes del periodo — usado ÚNICAMENTE para el pre-filtro
    // de convenios (ruta legacy sin modificar). Para afiliados directos este
    // pre-filtro se DROPPEA (ver comentario arriba): la idempotencia ahora
    // vive en post_billing_charge (constraint UNIQUE(entity_type,entity_id,
    // period) + external_ref), nunca en un chequeo app-layer previo.
    const existingInvoices = await invoiceRepository.getAll();
    const existingPeriodInvoices = new Set(
      existingInvoices
        .filter(inv => inv.period === period)
        .map(inv => `${inv.entityType}-${inv.entityId}`)
    );

    // 3. Procesar Convenios (B2B) — LEGACY, SIN MODIFICAR
    const agreements = await agreementRepository.getAll();
    const activeAgreements = agreements.filter(a =>
      a.status === 'active' &&
      !existingPeriodInvoices.has(`agreement-${a.id}`)
    );

    // Traer todos los afiliados vinculados a convenios de una sola vez (Evita N+1)
    const allAgreementAffiliates = await affiliateRepository.getAllAffiliates();
    const affiliatesByAgreement = allAgreementAffiliates.reduce((acc, aff) => {
      const agreementId = aff.agreementId;
      if (agreementId) {
        if (!acc[agreementId]) acc[agreementId] = [];
        acc[agreementId].push(aff);
      }
      return acc;
    }, {} as Record<string, any[]>);

    const agreementInvoices: Partial<Invoice>[] = [];

    for (const agreement of activeAgreements) {
      const affiliates = affiliatesByAgreement[agreement.id] || [];
      if (affiliates.length === 0) continue;

      const netAmount = billingEngine.calculateAgreementTotal(
        affiliates.length,
        agreement.baseCostPerAffiliate
      );

      agreementInvoices.push(billingEngine.generateInvoiceData(
        agreement.id,
        'agreement',
        period,
        netAmount,
        taxes
      ));
    }

    if (agreementInvoices.length > 0) {
      await invoiceRepository.createBulk(agreementInvoices as Invoice[]);
    }

    // 4. Procesar Afiliados Directos (B2C) — NUEVO: vía ledger de cuenta
    // corriente. El costo NUNCA sale del plan vivo — sale del snapshot
    // congelado de la ventana de cobertura (D6), evitando que un cambio de
    // plan a mitad de ventana reclasifique retroactivamente meses ya
    // transcurridos.
    // Family groups of an active advisor are free of charge (advisor-affiliate-plan S2).
    const advisorFamilyGroupIds = await affiliateRepository.getActiveAdvisorFamilyGroupIds();
    // A requested cancellation stops billing at once (affiliate-cancellation S1).
    const cancellations = await affiliateRepository.getAffiliateCancellations();
    const directAffiliates = (await affiliateRepository.getDirectAffiliates())
      .filter(affiliate => !(affiliate.familyGroupId && advisorFamilyGroupIds.has(affiliate.familyGroupId)))
      .filter(affiliate => !cancellations.has(affiliate.id));
    const windowsByAffiliateId = await affiliateRepository.getCoverageWindowsForBilling(directAffiliates);

    const skippedNoWindow: { id: string; name: string }[] = [];
    let processedIndividuals = 0;
    let individualsAmount = 0;

    for (const affiliate of directAffiliates) {
      // Resolver el plan por id (nunca por nombre — el nombre es solo un cache
      // de display y puede quedar desactualizado si el admin renombra un plan).
      // Este chequeo sigue siendo una salvaguarda independiente del costo: un
      // afiliado sin un plan_id real resuelto nunca se factura, sea cual sea
      // el estado de su ventana.
      const plan = plans.find(p => p.id === affiliate.planId);

      if (!plan) {
        // Nunca fabricamos un costo por defecto: sin un plan_id real resuelto,
        // no sabemos cuánto cobrarle a este afiliado. Se omite su facturación
        // de este período (queda pendiente hasta que un admin le asigne un
        // plan) en vez de facturar un monto inventado.
        console.warn(`[BillingService] Afiliado ${affiliate.id} no tiene un plan válido asignado (planId: ${affiliate.planId ?? 'ninguno'}); se omite su facturación para el período ${period}.`);
        continue;
      }

      const window = windowsByAffiliateId.get(affiliate.id);
      if (!window) {
        // Plan asignado pero sin ventana de cobertura abierta (p.ej. alta vía
        // /approve-adhesion, que escribe plan_id/plan_status directo y nunca
        // pasa por assign_plan) — nunca se fabrica un cargo; se reporta al
        // admin en el resultado del ciclo en vez de solo loguearlo.
        skippedNoWindow.push({ id: affiliate.id, name: affiliate.name });
        continue;
      }

      const elapsedMonths = calculateElapsedMonths(window.periodStart, period);
      const classification = classifyBillingPeriod(elapsedMonths, window.paidMonthsSnapshot, window.bonusMonthsSnapshot);

      if (classification === 'expired') {
        // Ventana vencida (o el período es anterior a su apertura) — requiere
        // renovación explícita del admin; el ciclo mensual nunca renueva ni
        // factura automáticamente una ventana vencida.
        continue;
      }

      const amount = classification === 'paid' ? window.monthlyCostSnapshot : 0;

      // Atómico: upsert de factura + movimiento de cargo en una sola
      // transacción (D5b). Idempotente por external_ref — un re-run para el
      // mismo período nunca duplica, se autocorrige si el ciclo anterior
      // falló a mitad de camino.
      await accountMovementRepository.postBillingCharge({
        entityId: affiliate.id,
        period,
        amount,
        externalRef: `charge:affiliate:${affiliate.id}:${period}`,
      });

      processedIndividuals++;
      individualsAmount += amount;
    }

    const agreementsAmount = agreementInvoices.reduce((acc, curr) => acc + (curr.totalAmount || 0), 0);
    const totalAmount = agreementsAmount + individualsAmount;

    const result = {
      processedAgreements: agreementInvoices.length,
      processedIndividuals,
      totalAmount,
      skippedNoWindow,
    };

    // Record the run (S10) once the cycle completed, even if it invoiced 0.
    // A recording failure never turns a completed cycle into an error.
    try {
      await billingCycleRunRepository.record(period, {
        processedAgreements: result.processedAgreements,
        processedIndividuals,
        totalAmount,
        skippedNoWindow: skippedNoWindow.length,
      });
    } catch (recordError) {
      console.error('No se pudo registrar la corrida del ciclo de facturación', recordError);
    }

    return result;
  }

  /** True when the monthly cycle has a recorded run for the period (YYYY-MM). Throws on read errors. */
  async hasCycleRunForPeriod(period: string): Promise<boolean> {
    return billingCycleRunRepository.hasRunForPeriod(period);
  }

  /**
   * Concilia una factura (marcar como pagada y actualizar estados).
   *
   * Branchea por tipo de entidad (D5c):
   *  - `affiliate`: ruta NUEVA — un único RPC atómico (`post_payment_movement`)
   *    posta el movimiento de pago Y marca la factura `paid` Y reactiva el
   *    plan del afiliado, en una sola transacción.
   *  - `agreement`: ruta LEGACY, SIN MODIFICAR — status flip +
   *    `updateStatusByAgreement` (reactivación masiva de todos sus afiliados).
   */
  async reconcileInvoice(invoiceId: string): Promise<void> {
    const invoice = await invoiceRepository.getById(invoiceId);
    if (!invoice) throw new Error('Factura no encontrada');

    if (invoice.entityType === 'affiliate') {
      // external_ref determinístico (payment:manual:{invoice_id}) para que un
      // doble-click/retry de este mismo botón colapse sobre el mismo
      // movimiento en vez de crear uno nuevo (D4).
      await accountMovementRepository.postPaymentMovement({
        invoiceId,
        entityId: invoice.entityId,
        amount: invoice.totalAmount,
        externalRef: `payment:manual:${invoiceId}`,
      });
    } else if (invoice.entityType === 'agreement') {
      // Convenios: ruta legacy SIN MODIFICAR (fuera de alcance de este cambio).
      await invoiceRepository.updateStatus(invoiceId, 'paid');
      await affiliateRepository.updateStatusByAgreement(invoice.entityId, 'active');
    }
  }

  /**
   * Admin: registers a bank-transfer payment for ONE affiliate and period
   * (RPC `register_manual_payment`: invoice + charge + payment, idempotent,
   * optional coverage extension). Input is validated BEFORE any RPC call;
   * RPC exceptions are surfaced as Spanish messages. Deferral outcomes
   * (already_posted, partial_payment, no_window, ...) are returned, not thrown.
   */
  async registerManualPayment(input: RegisterManualPaymentInput): Promise<ManualPaymentResult> {
    if (!input.entityId) throw new Error('Falta seleccionar el afiliado.');
    if (typeof input.amount !== 'number' || !Number.isFinite(input.amount) || input.amount <= 0) throw new Error(AMOUNT_MSG);
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(input.period ?? '')) throw new Error(PERIOD_MSG);
    const paidAt = input.paidAt instanceof Date ? input.paidAt : new Date(input.paidAt);
    if (!input.paidAt || Number.isNaN(paidAt.getTime())) throw new Error('La fecha de la transferencia no es válida.');

    try {
      return await accountMovementRepository.registerManualPayment({
        entityId: input.entityId,
        period: input.period,
        amount: input.amount,
        paidAt: paidAt.toISOString(),
        method: input.method?.trim() || 'transferencia',
        reference: input.reference?.trim() || null,
        extendCoverage: input.extendCoverage,
      });
    } catch (error) {
      throw mapManualPaymentError(error);
    }
  }
}

export const billingService = new BillingService();

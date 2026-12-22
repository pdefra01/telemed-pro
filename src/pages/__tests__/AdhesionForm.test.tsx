import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AdhesionForm } from '../AdhesionForm';
import { adhesionRepository } from '../../repositories/AdhesionRepository';
import { producerRepository } from '../../repositories/ProducerRepository';
import { planRepository } from '../../repositories/PlanRepository';

// Mock AdhesionRepository and PlanRepository
vi.mock('../../repositories/AdhesionRepository', () => ({
  DNI_PHOTOS_REQUIRED_MESSAGE: 'Cargá las fotos del DNI del titular (frente y dorso).',
  adhesionRepository: {
    submitApplication: vi.fn(),
    activateApplication: vi.fn()
  }
}));

// Mock ProducerRepository (Esc.9 — landing-time promoter code validation)
vi.mock('../../repositories/ProducerRepository', () => ({
  producerRepository: {
    getProducerByCode: vi.fn()
  }
}));

// Offered catalog (new-plans-pricing): every price the form shows comes from these rows.
const OFFERED_PLANS = [
  { id: 'p-ind', name: 'Individual', monthlyCost: 14999, isUnlimited: true, maxFamilyMembers: 0, paidMonths: 1, bonusMonths: 0, planKind: 'individual', paymentOption: 'standard', isOffered: true },
  { id: 'p-fam', name: 'Familiar', monthlyCost: 49999, isUnlimited: true, maxFamilyMembers: 4, paidMonths: 1, bonusMonths: 0, planKind: 'familiar', paymentOption: 'standard', isOffered: true },
  { id: 'p-card', name: 'Familiar Débito Tarjeta', monthlyCost: 39999, isUnlimited: true, maxFamilyMembers: 4, paidMonths: 1, bonusMonths: 0, planKind: 'familiar', paymentOption: 'card_debit', isOffered: true },
  { id: 'p-s6', name: 'Familiar Semestral', monthlyCost: 39999, isUnlimited: true, maxFamilyMembers: 4, paidMonths: 6, bonusMonths: 1, planKind: 'familiar', paymentOption: 'prepaid_6', isOffered: true },
  { id: 'p-s12', name: 'Familiar Anual', monthlyCost: 39999, isUnlimited: true, maxFamilyMembers: 4, paidMonths: 12, bonusMonths: 2, planKind: 'familiar', paymentOption: 'prepaid_12', isOffered: true },
];

vi.mock('../../repositories/PlanRepository', () => ({
  planRepository: {
    getOffered: vi.fn()
  }
}));

// Mock ToastContext
const mockToast = vi.fn();
vi.mock('../../context/ToastContext', () => ({
  useToast: () => ({ toast: mockToast })
}));

// Email OTP verification is ON by default (only 'false' disables it). Most
// suites below exercise later steps, so they opt out explicitly; the
// verification suite re-enables it. Activation defaults to the "still being
// processed" outcome so pre-existing expectations keep the pending wording.
beforeEach(() => {
  vi.stubEnv('VITE_EMAIL_VERIFICATION_REQUIRED', 'false');
  vi.mocked(adhesionRepository.activateApplication).mockResolvedValue({ status: 'processing', message: 'En curso' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const renderForm = () => render(<AdhesionForm />, { wrapper: MemoryRouter });

const renderFormWithPromoter = (code: string) =>
  render(
    <MemoryRouter initialEntries={[`/adhesion?promoter=${code}`]}>
      <AdhesionForm />
    </MemoryRouter>
  );

const dniFront = new File(['front'], 'dni-frente.jpg', { type: 'image/jpeg' });
const dniBack = new File(['back'], 'dni-dorso.jpg', { type: 'image/jpeg' });

const fillTitularStep1 = (options?: { skipCuil?: boolean; cuilValue?: string; dniPhotos?: 'both' | 'front-only' | 'none' }) => {
  fireEvent.change(screen.getByPlaceholderText('Juan'), { target: { value: 'Juan' } });
  fireEvent.change(screen.getByPlaceholderText('Pérez'), { target: { value: 'Pérez' } });
  fireEvent.change(screen.getByPlaceholderText('Sin puntos ni espacios'), { target: { value: '30123456' } });
  if (!options?.skipCuil) {
    fireEvent.change(screen.getByPlaceholderText('Ej: 20-12345678-9'), {
      target: { value: options?.cuilValue ?? '20-30123456-7' }
    });
  }
  const birthDateInput = document.querySelector('input[type="date"]') as HTMLInputElement;
  fireEvent.change(birthDateInput, { target: { value: '1990-01-01' } });
  fireEvent.change(screen.getByPlaceholderText('Ej: Av. Belgrano 1234, Piso 2 A'), { target: { value: 'Calle Falsa 123' } });
  const selects = document.querySelectorAll('select');
  if (selects.length >= 3) {
    fireEvent.change(selects[1], { target: { value: 'Salta' } });
    fireEvent.change(selects[2], { target: { value: 'Salta' } });
  }
  fireEvent.change(screen.getByPlaceholderText('Centro'), { target: { value: 'Centro' } });
  fireEvent.change(screen.getByPlaceholderText('nombre@ejemplo.com'), { target: { value: 'juan@test.com' } });
  fireEvent.change(screen.getByPlaceholderText('3416123456'), { target: { value: '3416123456' } });
  const photos = options?.dniPhotos ?? 'both';
  if (photos !== 'none') {
    fireEvent.change(screen.getByLabelText('Foto DNI frente'), { target: { files: [dniFront] } });
  }
  if (photos === 'both') {
    fireEvent.change(screen.getByLabelText('Foto DNI dorso'), { target: { files: [dniBack] } });
  }
};

/**
 * Drives the wizard from Step 1 into Step 5, ready to submit. Email OTP
 * verification is disabled for most suites (VITE_EMAIL_VERIFICATION_REQUIRED
 * stubbed to 'false'); pass `verifyEmail` to complete the OTP in Step 1 when
 * it is enabled. Step 2 picks the plan
 * (Familiar by default) and, for Familiar, a payment option; Individual skips
 * the family step.
 */
const next = () => fireEvent.click(screen.getByRole('button', { name: /Siguiente/i }));

const completeEmailOtp = async () => {
  fireEvent.click(screen.getByRole('button', { name: /Validar Correo/i }));
  fireEvent.change(await screen.findByPlaceholderText('Ej: 123456'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: /Confirmar/i }));
  await screen.findByText(/^Verificado$/);
};

const advanceToSignatureStep = async (opts?: { kind?: 'individual' | 'familiar'; option?: RegExp; standardMethod?: string; verifyEmail?: boolean }) => {
  fillTitularStep1();
  if (opts?.verifyEmail) await completeEmailOtp();
  next(); // -> Step 2
  await screen.findByRole('button', { name: /Plan Individual/i });

  if (opts?.kind === 'individual') {
    fireEvent.click(screen.getByRole('button', { name: /Plan Individual/i }));
  } else {
    fireEvent.click(screen.getByRole('button', { name: /Plan Familiar/i }));
    if (opts?.option) fireEvent.click(screen.getByRole('button', { name: opts.option }));
    if (opts?.standardMethod) {
      fireEvent.change(screen.getByLabelText(/Medio de pago/i), { target: { value: opts.standardMethod } });
    }
  }
  next(); // -> Step 3 (Familiar) or Step 4 (Individual)
  if (opts?.kind !== 'individual') next(); // family step -> Step 4
  next(); // -> Step 5

  await waitFor(() => expect(screen.getByText(/Condiciones, Consentimiento y Firma/i)).toBeInTheDocument());
};

const signAndSubmit = (container: HTMLElement) => {
  fireEvent.click(screen.getByLabelText(/Autorizo el tratamiento de mis datos personales/i));
  const canvas = container.querySelector('canvas') as HTMLCanvasElement;
  fireEvent.mouseDown(canvas);
  fireEvent.mouseUp(canvas);
  fireEvent.click(screen.getByRole('button', { name: /Enviar Solicitud/i }));
};

describe('AdhesionForm - CUIL field and duplicate-rejection handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(planRepository.getOffered).mockResolvedValue(OFFERED_PLANS as any);

    // jsdom does not implement 2D canvas rendering; stub it so the signature step can be completed.
    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      strokeStyle: '',
      lineWidth: 0,
      lineCap: '',
      lineJoin: '',
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      clearRect: vi.fn()
    }) as any;
    HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue('data:image/png;base64,xxx') as any;

    vi.spyOn(window, 'fetch').mockImplementation(() =>
      Promise.resolve({ ok: true, json: async () => ({}) } as Response)
    );
  });

  it('renders a CUIL input for the titular in Step 1', () => {
    renderForm();
    expect(screen.getByPlaceholderText('Ej: 20-12345678-9')).toBeInTheDocument();
  });

  it('blocks advancing to Step 2 when the titular CUIL is missing', () => {
    renderForm();
    fillTitularStep1({ skipCuil: true });

    fireEvent.click(screen.getByRole('button', { name: /Siguiente/i }));

    expect(mockToast).toHaveBeenCalledWith(
      'Por favor completá todos los campos obligatorios del titular',
      'warning'
    );
  });

  it('blocks advancing to Step 2 until both DNI photos are uploaded', () => {
    renderForm();
    fillTitularStep1({ dniPhotos: 'front-only' });

    next();

    expect(mockToast).toHaveBeenCalledWith('Cargá las fotos del DNI del titular (frente y dorso).', 'warning');
    expect(screen.getByLabelText('Foto DNI dorso')).toBeInTheDocument();
  });

  it('rejects a DNI photo that is not JPG, PNG or WEBP', () => {
    renderForm();
    fillTitularStep1({ dniPhotos: 'front-only' });
    fireEvent.change(screen.getByLabelText('Foto DNI dorso'), {
      target: { files: [new File(['heic'], 'dni.heic', { type: 'image/heic' })] }
    });

    next();

    expect(mockToast).toHaveBeenCalledWith('Seleccioná una imagen JPG, PNG o WEBP del DNI', 'warning');
    expect(mockToast).toHaveBeenCalledWith('Cargá las fotos del DNI del titular (frente y dorso).', 'warning');
  });

  it('blocks advancing to Step 2 when the titular CUIL has an invalid format', () => {
    renderForm();
    fillTitularStep1({ cuilValue: '123' });

    fireEvent.click(screen.getByRole('button', { name: /Siguiente/i }));

    expect(mockToast).toHaveBeenCalledWith(
      'El CUIL debe tener 11 dígitos, con o sin guiones (formato NN-DDDDDDDD-C)',
      'warning'
    );
  });

  it('submits both DNI photos alongside the application payload', async () => {
    vi.mocked(adhesionRepository.submitApplication).mockRejectedValueOnce(new Error('stop here'));

    const { container } = renderForm();
    await advanceToSignatureStep();
    fireEvent.click(screen.getByLabelText(/Autorizo el tratamiento de mis datos personales/i));
    const canvas = container.querySelector('canvas') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas);
    fireEvent.mouseUp(canvas);
    fireEvent.click(screen.getByRole('button', { name: /Enviar Solicitud/i }));

    await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
    const [payload, photos] = vi.mocked(adhesionRepository.submitApplication).mock.calls[0] as any[];
    expect(payload.titular_dni).toBe('30123456');
    // jsdom cannot decode images, so compressImage hands back the originals.
    expect(photos).toEqual({ front: dniFront, back: dniBack });
  });

  it('surfaces the duplicate-check conflict message via toast when submitApplication is rejected', async () => {
    vi.mocked(adhesionRepository.submitApplication).mockRejectedValueOnce(
      new Error('Este DNI ya se encuentra afiliado a Medinex.')
    );

    const { container } = renderForm();
    await advanceToSignatureStep();

    fireEvent.click(
      screen.getByLabelText(/Autorizo el tratamiento de mis datos personales/i)
    );

    const canvas = container.querySelector('canvas') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas);
    fireEvent.mouseUp(canvas);

    fireEvent.click(screen.getByRole('button', { name: /Enviar Solicitud/i }));

    await waitFor(() => {
      expect(adhesionRepository.submitApplication).toHaveBeenCalled();
    });

    await waitFor(() => {
      expect(mockToast).toHaveBeenCalledWith('Este DNI ya se encuentra afiliado a Medinex.', 'error');
    });
  });

  it('creates an MP preapproval for débito automático after a successful submission, then shows the success screen with the pay link', async () => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-99' });
    const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, initPoint: 'https://mp.test/init' })
    } as Response);

    const { container } = renderForm();
    await advanceToSignatureStep(); // Familiar + credit-card auto debit by default

    fireEvent.click(screen.getByLabelText(/Autorizo el tratamiento de mis datos personales/i));
    const canvas = container.querySelector('canvas') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas);
    fireEvent.mouseUp(canvas);

    fireEvent.click(screen.getByRole('button', { name: /Enviar Solicitud/i }));

    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion/preapproval', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ adhesionRequestId: 'adhesion-99' })
      }));
    });

    await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());
  });

  it('stays on the payment step with a retry when MP creation fails, and retries only the MP call for the same id', async () => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-100' });
    const mpResponses = [
      { ok: false, json: async () => ({ ok: false, error: 'boom' }) },
      { ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/retry' }) },
    ];
    // Only /api/ calls consume the scripted MP responses (georef also uses fetch).
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) =>
      Promise.resolve((String(url).startsWith('/api/') ? mpResponses.shift() : { ok: false, json: async () => ({}) }) as Response));

    const { container } = renderForm();
    await advanceToSignatureStep();
    signAndSubmit(container);

    const retry = await screen.findByRole('button', { name: /Reintentar/i });
    expect(screen.getByRole('alert')).toHaveTextContent(/Mercado Pago/i);
    expect(screen.queryByText(/¡Solicitud Enviada!/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Condiciones, Consentimiento y Firma/i)).toBeInTheDocument();

    fireEvent.click(retry);

    await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());
    expect(adhesionRepository.submitApplication).toHaveBeenCalledTimes(1);
    const mpCalls = fetchSpy.mock.calls.filter((c: any[]) => String(c[0]).startsWith('/api/'));
    expect(mpCalls).toHaveLength(2);
    expect(mpCalls[1][1]).toEqual(expect.objectContaining({ body: JSON.stringify({ adhesionRequestId: 'adhesion-100' }) }));
    expect(screen.getByRole('link', { name: /Ir a pagar con Mercado Pago/i })).toHaveAttribute('href', 'https://mp.test/retry');
  });

  it.each([
    ['network error', () => Promise.reject(new Error('offline'))],
    ['ok true without initPoint', () => Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response)],
  ])('does not reach the success step on %s', async (_label, impl) => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-102' });
    vi.spyOn(window, 'fetch').mockImplementation(impl as any);

    const { container } = renderForm();
    await advanceToSignatureStep();
    signAndSubmit(container);

    await screen.findByRole('button', { name: /Reintentar/i });
    expect(screen.queryByText(/¡Solicitud Enviada!/i)).not.toBeInTheDocument();
  });

  it('a double click on Reintentar sends a single MP request', async () => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-103' });
    let resolveSecond: (r: Response) => void = () => {};
    let mpCallCount = 0;
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) => {
      if (!String(url).startsWith('/api/')) return Promise.resolve({ ok: false, json: async () => ({}) } as Response);
      mpCallCount += 1;
      if (mpCallCount === 1) return Promise.resolve({ ok: false, json: async () => ({ ok: false }) } as Response);
      return new Promise<Response>(r => { resolveSecond = r; });
    });

    const { container } = renderForm();
    await advanceToSignatureStep();
    signAndSubmit(container);

    const retry = await screen.findByRole('button', { name: /Reintentar/i });
    fireEvent.click(retry);
    fireEvent.click(retry);
    expect(mpCallCount).toBe(2);
    expect(fetchSpy).toBeDefined();
    resolveSecond({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/x' }) } as Response);
    await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());
  });

  describe('new plan catalog', () => {
    const submitWith = async (opts?: Parameters<typeof advanceToSignatureStep>[0]) => {
      vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-7' });
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
      const { container } = renderForm();
      await advanceToSignatureStep(opts);
      signAndSubmit(container);
      await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
      await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());
      return { fetchSpy, payload: vi.mocked(adhesionRepository.submitApplication).mock.calls[0][0] as any };
    };
    const preapprovalCalls = (spy: any) => spy.mock.calls.filter((c: any[]) => c[0] === '/api/adhesion/preapproval');
    const checkoutCalls = (spy: any) => spy.mock.calls.filter((c: any[]) => c[0] === '/api/adhesion/checkout-preference');

    it('loads only the offered plans and shows every price from the plan rows, with no promo banner', async () => {
      renderForm();
      fillTitularStep1();
      next();

      await screen.findByRole('button', { name: /Plan Individual/i });
      expect(planRepository.getOffered).toHaveBeenCalled();
      expect(screen.getAllByText(/\$14\.999/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/\$39\.999/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/\$239\.994/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/\$479\.988/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/\$49\.999/).length).toBeGreaterThan(0);
      expect(screen.queryByText(/PROMOCION AGOSTO/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/25\.000|40\.000|50\.000/)).not.toBeInTheDocument();
      expect(screen.getAllByText(/consultas ilimitadas/i).length).toBeGreaterThan(0);
    });

    it('Individual: no payment question, no family step, submits individual/monthly and creates an MP preapproval', async () => {
      const { fetchSpy, payload } = await submitWith({ kind: 'individual' });

      expect(payload.plan_type).toBe('individual');
      expect(payload.payment_method).toBe('monthly');
      expect(payload.family_members).toEqual([]);
      expect(payload.titular_phone).toBe('3416123456');
      expect(preapprovalCalls(fetchSpy)).toHaveLength(1);
      expect(checkoutCalls(fetchSpy)).toHaveLength(0);
    });

    describe('two Individual plans on sale', () => {
      const PLUS = { id: 'p-plus', name: 'Plan Individual Plus', monthlyCost: 20000, isUnlimited: true, maxFamilyMembers: 0, paidMonths: 1, bonusMonths: 0, planKind: 'individual', paymentOption: 'standard', planTier: 'plus', isOffered: true };
      beforeEach(() => {
        vi.mocked(planRepository.getOffered).mockResolvedValue([...OFFERED_PLANS, PLUS] as any);
      });
      afterEach(() => {
        vi.mocked(planRepository.getOffered).mockResolvedValue(OFFERED_PLANS as any);
      });

      it('shows both Individual plans with their own prices and names', async () => {
        renderForm();
        fillTitularStep1();
        next();
        await screen.findByRole('button', { name: /Plan Individual Plus/i });
        expect(screen.getByRole('button', { name: /Plan Individual(?! Plus)/i })).toBeInTheDocument();
        expect(screen.getAllByText(/\$20\.000/).length).toBeGreaterThan(0);
        expect(screen.getAllByText(/\$14\.999/).length).toBeGreaterThan(0);
      });

      it('submits the chosen Individual plan id (Plus)', async () => {
        vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-8' });
        vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
        const { container } = renderForm();
        fillTitularStep1();
        next();
        fireEvent.click(await screen.findByRole('button', { name: /Plan Individual Plus/i }));
        next(); next();
        await waitFor(() => expect(screen.getByText(/Condiciones, Consentimiento y Firma/i)).toBeInTheDocument());
        signAndSubmit(container);
        await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
        const payload = vi.mocked(adhesionRepository.submitApplication).mock.calls[0][0] as any;
        expect(payload.plan_type).toBe('individual');
        expect(payload.plan_id).toBe('p-plus');
      });

      it('submits the base Individual plan id when that card is chosen', async () => {
        vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-9' });
        vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
        const { container } = renderForm();
        fillTitularStep1();
        next();
        fireEvent.click(await screen.findByRole('button', { name: /Plan Individual(?! Plus)/i }));
        next(); next();
        await waitFor(() => expect(screen.getByText(/Condiciones, Consentimiento y Firma/i)).toBeInTheDocument());
        signAndSubmit(container);
        await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
        expect((vi.mocked(adhesionRepository.submitApplication).mock.calls[0][0] as any).plan_id).toBe('p-ind');
      });
    });

    it('Individual hides the payment options and the prepaid choices', async () => {
      renderForm();
      fillTitularStep1();
      next();
      fireEvent.click(await screen.findByRole('button', { name: /Plan Individual/i }));

      expect(screen.queryByRole('button', { name: /Pago anticipado/i })).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/Medio de pago/i)).not.toBeInTheDocument();
    });

    it('Familiar with credit-card auto debit submits card_debit and creates the MP preapproval', async () => {
      const { fetchSpy, payload } = await submitWith({ option: /Débito automático con tarjeta/i });

      expect(payload.plan_type).toBe('familiar');
      expect(payload.payment_method).toBe('card_debit');
      expect(preapprovalCalls(fetchSpy)).toHaveLength(1);
    });

    it('Familiar prepaid semester submits prepaid_6 and creates an MP preapproval', async () => {
      const { fetchSpy, payload } = await submitWith({ option: /Pago anticipado 6 meses/i });

      expect(payload.plan_type).toBe('familiar');
      expect(payload.payment_method).toBe('prepaid_6');
      expect(preapprovalCalls(fetchSpy)).toHaveLength(1);
    });

    it('Familiar prepaid annual submits prepaid_12', async () => {
      const { payload } = await submitWith({ option: /Pago anticipado 12 meses/i });
      expect(payload.payment_method).toBe('prepaid_12');
    });

    it.each(['transfer', 'cash', 'link'])('Familiar manual method %s creates an MP checkout preference, not a preapproval', async (method) => {
      const { fetchSpy, payload } = await submitWith({ option: /Pago mensual/i, standardMethod: method });

      expect(payload.payment_method).toBe(method);
      expect(checkoutCalls(fetchSpy)).toHaveLength(1);
      expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion/checkout-preference', expect.objectContaining({
        body: JSON.stringify({ adhesionRequestId: 'adhesion-7' })
      }));
      expect(preapprovalCalls(fetchSpy)).toHaveLength(0);
    });

    describe('Rapipago cash ticket', () => {
      const cashTicket = {
        paymentMethodId: 'rapipago',
        ticketUrl: 'https://www.mercadopago.com.ar/payments/777/ticket?hash=qq',
        reference: '8001112223334',
        expiresAt: '2026-08-10T15:00:00.000-03:00',
        status: 'pending',
      };

      const submitRapipago = async (cashResponse: any) => {
        vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-7' });
        const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation(async (url: any) => {
          if (url === '/api/adhesion/cash-ticket') return cashResponse as Response;
          return { ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response;
        });
        const { container } = renderForm();
        await advanceToSignatureStep({ option: /Pago mensual/i, standardMethod: 'rapipago' });
        signAndSubmit(container);
        await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
        return fetchSpy;
      };

      it('calls /api/adhesion/cash-ticket with rapipago and shows the ticket card instead of the Mercado Pago link', async () => {
        const fetchSpy = await submitRapipago({ ok: true, json: async () => ({ ok: true, ticket: cashTicket }) });

        expect(await screen.findByText('8001112223334')).toBeInTheDocument();
        expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion/cash-ticket', expect.objectContaining({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ adhesionRequestId: 'adhesion-7', paymentMethodId: 'rapipago' })
        }));
        expect(checkoutCalls(fetchSpy)).toHaveLength(0);
        expect(preapprovalCalls(fetchSpy)).toHaveLength(0);
        expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument();
        expect(screen.getByText(/Vence el 10\/8\/2026\. Pagá en cualquier sucursal/)).toBeInTheDocument();
        expect(screen.getByText('Mostrá este código en la ventanilla de Rapipago')).toBeInTheDocument();
        expect(screen.getByRole('link', { name: /Abrir comprobante/i })).toHaveAttribute('href', cashTicket.ticketUrl);
        expect(screen.queryByRole('link', { name: /Ir a pagar con Mercado Pago/i })).toBeNull();
      });

      it('stays on the payment step with a retry when the ticket request fails, retrying only the cash call', async () => {
        const fetchSpy = await submitRapipago({ ok: false, json: async () => ({ ok: false, error: 'boom' }) });

        const retry = await screen.findByRole('button', { name: /Reintentar/i });
        expect(screen.queryByText(/¡Solicitud Enviada!/i)).toBeNull();

        fetchSpy.mockImplementation(async () => ({ ok: true, json: async () => ({ ok: true, ticket: cashTicket }) } as Response));
        fireEvent.click(retry);

        expect(await screen.findByText('8001112223334')).toBeInTheDocument();
        expect(adhesionRepository.submitApplication).toHaveBeenCalledTimes(1);
        expect(checkoutCalls(fetchSpy)).toHaveLength(0);
      });
    });

    it('Familiar QR auto debit is an auto-debit method and creates the MP preapproval', async () => {
      const { fetchSpy, payload } = await submitWith({ option: /Pago mensual/i, standardMethod: 'qr_debit' });

      expect(payload.payment_method).toBe('qr_debit');
      expect(preapprovalCalls(fetchSpy)).toHaveLength(1);
    });

    it('caps the family section at the plan max (4) and clears members when switching to Individual', async () => {
      vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-8' });
      const { container } = renderForm();
      fillTitularStep1();
      next();
      await screen.findByRole('button', { name: /Plan Individual/i });
      next(); // Familiar default -> Step 3
      await screen.findByText(/Grupo Familiar Conviviente/i);

      for (let i = 0; i < 4; i++) {
        fireEvent.change(screen.getByPlaceholderText('Ej: María'), { target: { value: `Fam${i}` } });
        fireEvent.change(screen.getByPlaceholderText('Ej: Pérez'), { target: { value: 'Pérez' } });
        fireEvent.change(screen.getByPlaceholderText('Sin puntos'), { target: { value: `4000000${i}` } });
        fireEvent.change(screen.getByPlaceholderText('Ej: 27-31123456-4'), { target: { value: `20-4000000${i}-1` } });
        const dates = document.querySelectorAll('input[type="date"]');
        fireEvent.change(dates[dates.length - 1], { target: { value: '2000-01-01' } });
        fireEvent.click(screen.getByRole('button', { name: /Agregar Familiar al Grupo/i }));
      }
      expect(screen.getByText(/límite de 4 familiares adicionales/i)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Agregar Familiar al Grupo/i })).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Atrás/i })); // -> Step 2
      fireEvent.click(await screen.findByRole('button', { name: /Plan Individual/i }));
      next(); // -> Step 4 (family step skipped)
      next(); // -> Step 5
      await screen.findByText(/Condiciones, Consentimiento y Firma/i);
      signAndSubmit(container);

      await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
      const payload = vi.mocked(adhesionRepository.submitApplication).mock.calls[0][0] as any;
      expect(payload.plan_type).toBe('individual');
      expect(payload.family_members).toEqual([]);
    });

    it('warns the user when the plan catalog could not be loaded', async () => {
      vi.mocked(planRepository.getOffered).mockRejectedValue(new Error('down'));
      renderForm();
      fillTitularStep1();
      next();
      await waitFor(() => expect(mockToast).toHaveBeenCalledWith(expect.stringMatching(/planes/i), 'error'));
    });
  });

  it('step 6 success screen never claims the DNI is the login password, and points to email-delivered credentials instead', async () => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-101' });
    vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);

    const { container } = renderForm();
    await advanceToSignatureStep();

    fireEvent.click(screen.getByLabelText(/Autorizo el tratamiento de mis datos personales/i));
    const canvas = container.querySelector('canvas') as HTMLCanvasElement;
    fireEvent.mouseDown(canvas);
    fireEvent.mouseUp(canvas);

    fireEvent.click(screen.getByRole('button', { name: /Enviar Solicitud/i }));

    await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());

    expect(screen.queryByText(/contraseña temporal/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/DNI.*como usuario y contraseña/i)).not.toBeInTheDocument();
    expect(screen.getByText(/enlace para crear tu contraseña/i)).toBeInTheDocument();
  });
});

// sdd/advisor-auto-provisioning, design 3.6, Esc.9 — the referral link stops
// accepting new sign-ups for an advisor deactivated after the link was
// shared, instead of only failing at the final submit step (Step 4).
describe('AdhesionForm - promoter code validation on mount (Esc.9)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clears and unlocks promoterCode, showing an inline notice, when the code is inactive', async () => {
    vi.mocked(producerRepository.getProducerByCode).mockResolvedValueOnce({
      id: 'adv-1',
      name: 'Pedro Gómez',
      producerCode: 'PROMO_INACTIVE',
      email: 'pedro@medinex.com',
      commissionRate: 10,
      status: 'inactive',
    } as any);

    renderFormWithPromoter('PROMO_INACTIVE');

    await waitFor(() => {
      expect(producerRepository.getProducerByCode).toHaveBeenCalledWith('PROMO_INACTIVE');
    });

    const promoterInput = await screen.findByPlaceholderText(/PROMO_JUAN_123/i);
    await waitFor(() => expect(promoterInput).not.toBeDisabled());
    expect(promoterInput).toHaveValue('');
    expect(screen.getByText(/El código de promotor no es válido o ya no está activo/i)).toBeInTheDocument();
  });

  it('clears and unlocks promoterCode when the code does not exist', async () => {
    vi.mocked(producerRepository.getProducerByCode).mockResolvedValueOnce(null);

    renderFormWithPromoter('DOES_NOT_EXIST');

    const promoterInput = await screen.findByPlaceholderText(/PROMO_JUAN_123/i);
    await waitFor(() => expect(promoterInput).not.toBeDisabled());
    expect(promoterInput).toHaveValue('');
  });

  it('keeps the promoter code locked and shows no warning when the code is active', async () => {
    vi.mocked(producerRepository.getProducerByCode).mockResolvedValueOnce({
      id: 'adv-1',
      name: 'Pedro Gómez',
      producerCode: 'PROMO_ACTIVE',
      email: 'pedro@medinex.com',
      commissionRate: 10,
      status: 'active',
    } as any);

    renderFormWithPromoter('PROMO_ACTIVE');

    await waitFor(() => {
      expect(producerRepository.getProducerByCode).toHaveBeenCalledWith('PROMO_ACTIVE');
    });

    const promoterInput = await screen.findByPlaceholderText(/PROMO_JUAN_123/i);
    expect(promoterInput).toBeDisabled();
    expect(promoterInput).toHaveValue('PROMO_ACTIVE');
    expect(screen.queryByText(/El código de promotor no es válido o ya no está activo/i)).not.toBeInTheDocument();
  });

  it('does not call getProducerByCode when there is no ?promoter= param', () => {
    renderForm();

    expect(producerRepository.getProducerByCode).not.toHaveBeenCalled();
  });
});

// odd/adhesion-payment-link-delivery, M5 — step 6 lets the person choose how
// the Mercado Pago link reaches the affiliate (WhatsApp / copy / email),
// always shown alongside the existing direct MP link.
describe('AdhesionForm - step 6 payment link delivery (M5)', () => {
  const reachStep6 = async (container: HTMLElement) => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-201' });
    await advanceToSignatureStep();
    signAndSubmit(container);
    await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(planRepository.getOffered).mockResolvedValue(OFFERED_PLANS as any);

    HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
      strokeStyle: '',
      lineWidth: 0,
      lineCap: '',
      lineJoin: '',
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      clearRect: vi.fn()
    }) as any;
    HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue('data:image/png;base64,xxx') as any;
  });

  it('renders the direct MP link plus the three delivery actions', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    const { container } = renderForm();
    await reachStep6(container);

    expect(screen.getByRole('link', { name: /Ir a pagar con Mercado Pago/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Enviar por WhatsApp/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Copiar link/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Enviar por email/i })).toBeInTheDocument();
  });

  it('sends the payment link via WhatsApp and shows a success confirmation', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    const { container } = renderForm();
    await reachStep6(container);

    fireEvent.click(screen.getByRole('button', { name: /Enviar por WhatsApp/i }));

    await waitFor(() => expect(screen.getByText(/Enviado/i)).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/adhesion/adhesion-201/send-payment-link',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ channel: 'whatsapp' })
      })
    );
  });

  it('shows an error and allows retrying when the WhatsApp send fails', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.resolve({ ok: false, json: async () => ({ ok: false, error: 'no se pudo enviar' }) } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    const { container } = renderForm();
    await reachStep6(container);

    const whatsappButton = screen.getByRole('button', { name: /Enviar por WhatsApp/i });
    fireEvent.click(whatsappButton);

    await waitFor(() => expect(screen.getByText(/no se pudo enviar/i)).toBeInTheDocument());
    expect(whatsappButton).not.toBeDisabled();

    fetchSpy.mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    fireEvent.click(whatsappButton);
    await waitFor(() => expect(screen.getByText(/Enviado/i)).toBeInTheDocument());
  });

  it('sends the payment link via email and shows a success confirmation', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    const { container } = renderForm();
    await reachStep6(container);

    fireEvent.click(screen.getByRole('button', { name: /Enviar por email/i }));

    await waitFor(() => expect(screen.getByText(/Enviado/i)).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/adhesion/adhesion-201/send-payment-link',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ channel: 'email' })
      })
    );
  });

  it('shows an error and allows retrying when the email send fails (network error)', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.reject(new Error('network down'));
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    const { container } = renderForm();
    await reachStep6(container);

    const emailButton = screen.getByRole('button', { name: /Enviar por email/i });
    fireEvent.click(emailButton);

    await waitFor(() => expect(screen.getByText(/No pudimos enviar/i)).toBeInTheDocument());
    expect(emailButton).not.toBeDisabled();

    fetchSpy.mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true }) } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    fireEvent.click(emailButton);
    await waitFor(() => expect(screen.getByText(/Enviado/i)).toBeInTheDocument());
  });

  it('shows the generic fallback error when the send-payment-link response has no error field', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockImplementation((url: any) => {
      if (String(url).includes('send-payment-link')) {
        return Promise.resolve({ ok: false, json: async () => ({ ok: false }) } as Response);
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
    });
    const { container } = renderForm();
    await reachStep6(container);

    fireEvent.click(screen.getByRole('button', { name: /Enviar por WhatsApp/i }));

    await waitFor(() => expect(screen.getByText(/No pudimos enviar el enlace\. Reintentá en unos minutos\./i)).toBeInTheDocument());
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('copies the mpInitPoint link to the clipboard and shows a confirmation', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init-copy' }) } as Response);
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    const { container } = renderForm();
    await reachStep6(container);

    fireEvent.click(screen.getByRole('button', { name: /Copiar link/i }));

    await waitFor(() => expect(writeText).toHaveBeenCalledWith('https://mp.test/init-copy'));
    await waitFor(() => expect(screen.getByText(/Copiado/i)).toBeInTheDocument());
  });
});

const stubCanvas = () => {
  HTMLCanvasElement.prototype.getContext = vi.fn().mockReturnValue({
    strokeStyle: '',
    lineWidth: 0,
    lineCap: '',
    lineJoin: '',
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    stroke: vi.fn(),
    clearRect: vi.fn()
  }) as any;
  HTMLCanvasElement.prototype.toDataURL = vi.fn().mockReturnValue('data:image/png;base64,xxx') as any;
};

// odd/adhesion-auto-activation T4: the form activates the affiliate right
// after the payment link exists; activation never blocks the payment step.
describe('AdhesionForm - automatic activation after submit', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(planRepository.getOffered).mockResolvedValue(OFFERED_PLANS as any);
    vi.mocked(adhesionRepository.activateApplication).mockResolvedValue({ status: 'processing', message: 'En curso' });
    stubCanvas();
    vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
  });

  const submitForm = async (id: string) => {
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id });
    const { container } = renderForm();
    await advanceToSignatureStep();
    signAndSubmit(container);
    await waitFor(() => expect(screen.getByText(/¡Solicitud Enviada!/i)).toBeInTheDocument());
  };

  it('activates the created adhesion once, after the payment link was created', async () => {
    const fetchSpy = vi.mocked(window.fetch);
    await submitForm('adhesion-301');

    await waitFor(() => expect(adhesionRepository.activateApplication).toHaveBeenCalledWith('adhesion-301'));
    expect(adhesionRepository.activateApplication).toHaveBeenCalledTimes(1);
    const mpCall = fetchSpy.mock.calls.findIndex((c: any[]) => c[0] === '/api/adhesion/preapproval');
    expect(mpCall).toBeGreaterThanOrEqual(0);
    expect(fetchSpy.mock.invocationCallOrder[mpCall])
      .toBeLessThan(vi.mocked(adhesionRepository.activateApplication).mock.invocationCallOrder[0]);
  });

  it('tells the affiliate the account is active and to look for the password email (spam included)', async () => {
    vi.mocked(adhesionRepository.activateApplication).mockResolvedValue({ status: 'activated', activationEmailSent: true, message: 'ok' });
    await submitForm('adhesion-302');

    expect(await screen.findByText(/Tu cuenta ya está activa/i)).toBeInTheDocument();
    expect(screen.getByText(/crear tu contraseña/i)).toBeInTheDocument();
    expect(screen.getByText(/spam/i)).toBeInTheDocument();
    expect(screen.queryByText(/Nuestro equipo administrativo revisará/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Ir a pagar con Mercado Pago/i })).toHaveAttribute('href', 'https://mp.test/init');
  });

  it('says the account is active even when the password email could not be sent', async () => {
    vi.mocked(adhesionRepository.activateApplication).mockResolvedValue({ status: 'activated', activationEmailSent: false, message: 'ok' });
    await submitForm('adhesion-303');

    expect(await screen.findByText(/Tu cuenta ya está activa/i)).toBeInTheDocument();
    expect(screen.getByText(/No pudimos enviarte el correo/i)).toBeInTheDocument();
  });

  it('treats an already active adhesion like an activated one', async () => {
    vi.mocked(adhesionRepository.activateApplication).mockResolvedValue({ status: 'already_active', message: 'Ya activa' });
    await submitForm('adhesion-307');

    expect(await screen.findByText(/Tu cuenta ya está activa/i)).toBeInTheDocument();
  });

  it.each([
    ['failed', { status: 'failed', httpStatus: 409, error: 'Duplicado' }],
    ['processing', { status: 'processing', message: 'En curso' }],
    ['pending_review', { status: 'pending_review', httpStatus: 409, error: 'Pendiente de revisión' }],
    ['rate limited', { status: 'failed', httpStatus: 429, error: 'Demasiados intentos' }],
  ])('keeps the pending-review wording and the pay link when activation is %s', async (_label, result) => {
    vi.mocked(adhesionRepository.activateApplication).mockResolvedValue(result as any);
    await submitForm('adhesion-304');

    await waitFor(() => expect(adhesionRepository.activateApplication).toHaveBeenCalled());
    expect(await screen.findByText(/Nuestro equipo administrativo revisará/i)).toBeInTheDocument();
    expect(screen.getByText(/enlace para crear tu contraseña/i)).toBeInTheDocument();
    expect(screen.queryByText(/Tu cuenta ya está activa/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Ir a pagar con Mercado Pago/i })).toBeInTheDocument();
  });

  it('still reaches the payment step when activation rejects unexpectedly', async () => {
    vi.mocked(adhesionRepository.activateApplication).mockRejectedValue(new Error('boom'));
    await submitForm('adhesion-305');

    await waitFor(() => expect(adhesionRepository.activateApplication).toHaveBeenCalled());
    expect(screen.getByRole('link', { name: /Ir a pagar con Mercado Pago/i })).toBeInTheDocument();
    expect(screen.getByText(/Nuestro equipo administrativo revisará/i)).toBeInTheDocument();
  });

  it('does not activate while the payment link could not be created', async () => {
    vi.mocked(window.fetch).mockImplementation((url: any) =>
      Promise.resolve((String(url).startsWith('/api/')
        ? { ok: false, json: async () => ({ ok: false, error: 'boom' }) }
        : { ok: false, json: async () => ({}) }) as Response));
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-306' });
    const { container } = renderForm();
    await advanceToSignatureStep();
    signAndSubmit(container);

    await screen.findByRole('button', { name: /Reintentar/i });
    expect(adhesionRepository.activateApplication).not.toHaveBeenCalled();
  });
});

describe('AdhesionForm - email verification (ON by default)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    vi.mocked(planRepository.getOffered).mockResolvedValue(OFFERED_PLANS as any);
    vi.mocked(adhesionRepository.activateApplication).mockResolvedValue({ status: 'processing', message: 'En curso' });
    stubCanvas();
    vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, initPoint: 'https://mp.test/init' }) } as Response);
  });

  it('requires the OTP before leaving Step 1 when the env var is unset', () => {
    vi.stubEnv('VITE_EMAIL_VERIFICATION_REQUIRED', undefined);
    renderForm();
    fillTitularStep1();
    next();

    expect(mockToast).toHaveBeenCalledWith('Por favor verificá tu correo electrónico antes de avanzar', 'warning');
    expect(screen.getByRole('button', { name: /Validar Correo/i })).toBeInTheDocument();
  });

  it('only an explicit "false" disables the OTP', () => {
    vi.stubEnv('VITE_EMAIL_VERIFICATION_REQUIRED', ' FALSE ');
    renderForm();
    expect(screen.queryByRole('button', { name: /Validar Correo/i })).not.toBeInTheDocument();
  });

  it('submits email_verified true only after a successful OTP', async () => {
    vi.stubEnv('VITE_EMAIL_VERIFICATION_REQUIRED', 'true');
    vi.mocked(adhesionRepository.submitApplication).mockResolvedValueOnce({ id: 'adhesion-401' });
    const { container } = renderForm();
    await advanceToSignatureStep({ verifyEmail: true });
    signAndSubmit(container);

    await waitFor(() => expect(adhesionRepository.submitApplication).toHaveBeenCalled());
    const payload = vi.mocked(adhesionRepository.submitApplication).mock.calls[0][0] as any;
    expect(payload.email_verified).toBe(true);
    expect(window.fetch).toHaveBeenCalledWith('/api/email-verification/verify', expect.objectContaining({ method: 'POST' }));
  });

  it('keeps the user on Step 1 when the OTP is rejected', async () => {
    vi.stubEnv('VITE_EMAIL_VERIFICATION_REQUIRED', 'true');
    vi.mocked(window.fetch).mockImplementation((url: any) =>
      Promise.resolve((String(url) === '/api/email-verification/verify'
        ? { ok: false, json: async () => ({ error: 'Código incorrecto.' }) }
        : { ok: true, json: async () => ({ ok: true }) }) as Response));
    renderForm();
    fillTitularStep1();
    fireEvent.click(screen.getByRole('button', { name: /Validar Correo/i }));
    fireEvent.change(await screen.findByPlaceholderText('Ej: 123456'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: /Confirmar/i }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Código incorrecto.', 'error'));
    next();
    expect(mockToast).toHaveBeenCalledWith('Por favor verificá tu correo electrónico antes de avanzar', 'warning');
    expect(screen.queryByText(/Elegí tu Plan/i)).not.toBeInTheDocument();
  });
});

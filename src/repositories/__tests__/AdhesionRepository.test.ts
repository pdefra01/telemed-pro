import { describe, it, expect, vi, beforeEach } from 'vitest';
import { AdhesionRepository, AdhesionRequest, DniPhotos, DNI_PHOTOS_BUCKET, DNI_PHOTOS_REQUIRED_MESSAGE, DNI_PHOTOS_TYPE_MESSAGE, DNI_PHOTOS_UPLOAD_MESSAGE } from '../AdhesionRepository';
import { supabase } from '../../services/supabase';

vi.mock('../../services/supabase', () => {
  return {
    supabase: {
      from: vi.fn(),
      storage: {
        from: vi.fn()
      },
      auth: {
        getSession: vi.fn()
      }
    }
  };
});

const buildRequest = (overrides: Partial<AdhesionRequest> = {}): AdhesionRequest => ({
  titular_name: 'Juan Pérez',
  titular_first_name: 'Juan',
  titular_last_name: 'Pérez',
  titular_dni: '30123456',
  titular_cuil: '20-30123456-7',
  titular_birth_date: '1990-01-01',
  titular_address: 'Calle Falsa 123',
  titular_locality: 'Rosario',
  titular_neighborhood: 'Centro',
  titular_email: 'juan@test.com',
  titular_phone: '3416123456',
  titular_civil_status: 'Soltero/a',
  payment_method: 'debit',
  family_members: [
    { name: 'María Pérez', dni: '31123456', cuil: '27-31123456-4', parentesco: 'cónyuge' }
  ],
  consent_data_treatment: true,
  consent_promotions: false,
  signature_base64: 'data:image/png;base64,xxx',
  ...overrides
});

const dniPhotos: DniPhotos = {
  front: new Blob(['front'], { type: 'image/jpeg' }),
  back: new Blob(['back'], { type: 'image/png' })
};

const SERVER_ADHESION_ID = 'adhesion-1';

/** Answers POST /api/adhesion/dni-upload-urls the way server/adhesionDniPhotos.js does. */
const uploadUrlsResponse = (init?: RequestInit) => {
  const { front, back } = JSON.parse(String(init?.body));
  return {
    ok: true,
    json: async () => ({
      adhesionRequestId: SERVER_ADHESION_ID,
      front: { path: `${SERVER_ADHESION_ID}/front.${front}`, token: 'tok-front' },
      back: { path: `${SERVER_ADHESION_ID}/back.${back}`, token: 'tok-back' }
    })
  } as Response;
};

describe('AdhesionRepository', () => {
  let repository: AdhesionRepository;
  let uploadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    // Default fetch: the upload-URL endpoint answers like the server, every
    // other call (check-duplicates) passes. Tests queue their own answers
    // with mockResolvedValueOnce, which run before this implementation.
    vi.spyOn(window, 'fetch').mockImplementation(async (url, init) =>
      url === '/api/adhesion/dni-upload-urls'
        ? uploadUrlsResponse(init)
        : ({ ok: true, json: async () => ({ ok: true }) } as Response)
    );
    uploadMock = vi.fn().mockResolvedValue({ data: {}, error: null });
    vi.mocked(supabase.storage.from).mockReturnValue({ uploadToSignedUrl: uploadMock } as any);
    repository = new AdhesionRepository();
  });

  describe('titular DNI photos', () => {
    it('reserves the id server-side, uploads both sides with the signed tokens and stores both paths', async () => {
      const insertMock = vi.fn().mockResolvedValue({ error: null });
      vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

      const result = await repository.submitApplication(buildRequest(), dniPhotos);

      expect(result).toEqual({ id: SERVER_ADHESION_ID });
      expect(window.fetch).toHaveBeenCalledWith('/api/adhesion/dni-upload-urls', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ front: 'jpg', back: 'png' })
      }));
      expect(supabase.storage.from).toHaveBeenCalledWith(DNI_PHOTOS_BUCKET);
      expect(uploadMock).toHaveBeenCalledWith('adhesion-1/front.jpg', 'tok-front', dniPhotos.front, { contentType: 'image/jpeg' });
      expect(uploadMock).toHaveBeenCalledWith('adhesion-1/back.png', 'tok-back', dniPhotos.back, { contentType: 'image/png' });
      expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
        id: SERVER_ADHESION_ID,
        titular_dni_front_path: 'adhesion-1/front.jpg',
        titular_dni_back_path: 'adhesion-1/back.png'
      }));
      expect(uploadMock.mock.invocationCallOrder[1]).toBeLessThan(insertMock.mock.invocationCallOrder[0]);
    });

    it('rejects a submission missing either side without requesting upload URLs or inserting', async () => {
      const insertMock = vi.fn().mockResolvedValue({ error: null });
      vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

      await expect(repository.submitApplication(buildRequest(), undefined as unknown as DniPhotos)).rejects.toThrow(DNI_PHOTOS_REQUIRED_MESSAGE);
      await expect(
        repository.submitApplication(buildRequest(), { front: dniPhotos.front } as DniPhotos)
      ).rejects.toThrow(DNI_PHOTOS_REQUIRED_MESSAGE);

      expect(window.fetch).not.toHaveBeenCalledWith('/api/adhesion/dni-upload-urls', expect.anything());
      expect(uploadMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('rejects a non-image file without requesting upload URLs or inserting', async () => {
      const insertMock = vi.fn().mockResolvedValue({ error: null });
      vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

      await expect(
        repository.submitApplication(buildRequest(), { front: dniPhotos.front, back: new Blob(['x'], { type: 'application/pdf' }) })
      ).rejects.toThrow(DNI_PHOTOS_TYPE_MESSAGE);

      expect(window.fetch).not.toHaveBeenCalledWith('/api/adhesion/dni-upload-urls', expect.anything());
      expect(uploadMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('surfaces the server error (e.g. 429 rate limit) and does not upload or insert', async () => {
      vi.mocked(window.fetch)
        .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) } as Response)
        .mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({ error: 'Demasiados intentos de carga del DNI.' }) } as Response);
      const insertMock = vi.fn().mockResolvedValue({ error: null });
      vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

      await expect(repository.submitApplication(buildRequest(), dniPhotos)).rejects.toThrow('Demasiados intentos de carga del DNI.');
      expect(uploadMock).not.toHaveBeenCalled();
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('does not insert the request when an upload fails', async () => {
      uploadMock.mockResolvedValueOnce({ data: null, error: { message: 'mime type not allowed' } });
      const insertMock = vi.fn().mockResolvedValue({ error: null });
      vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

      await expect(repository.submitApplication(buildRequest(), dniPhotos)).rejects.toThrow(DNI_PHOTOS_UPLOAD_MESSAGE);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it('signs both stored paths and returns null for a missing side', async () => {
      const createSignedUrl = vi.fn().mockResolvedValue({ data: { signedUrl: 'https://signed/front' }, error: null });
      vi.mocked(supabase.storage.from).mockReturnValue({ createSignedUrl } as any);

      const urls = await repository.getDniPhotoUrls({ titular_dni_front_path: 'id/front.jpg', titular_dni_back_path: null });

      expect(urls).toEqual({ front: 'https://signed/front', back: null });
      expect(createSignedUrl).toHaveBeenCalledTimes(1);
      expect(createSignedUrl).toHaveBeenCalledWith('id/front.jpg', 600);
    });
  });

  it('calls POST /api/adhesion/check-duplicates before inserting the adhesion request', async () => {
    const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest();
    const result = await repository.submitApplication(request, dniPhotos);

    expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion/check-duplicates', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        titularDni: request.titular_dni,
        titularCuil: request.titular_cuil,
        titularPhone: request.titular_phone,
        planType: request.plan_type,
        family: [
          { dni: '31123456', cuil: '27-31123456-4', name: 'María Pérez' }
        ]
      })
    }));

    // check-duplicates must be called before the insert
    expect(fetchSpy.mock.invocationCallOrder[0]).toBeLessThan(insertMock.mock.invocationCallOrder[0]);

    // The id is reserved server-side with the DNI upload URLs (no SELECT
    // policy exists for the anon role, so the caller cannot rely on a
    // post-insert .select().single()) and returned so the caller (AdhesionForm.tsx) can create the
    // débito-automático MP preapproval against it.
    expect(result).toEqual({ id: 'adhesion-1' });

    vi.unstubAllGlobals();
  });

  it('includes titular_cuil in the insert payload and preserves cuil in each family member entry', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest();
    await repository.submitApplication(request, dniPhotos);

    expect(supabase.from).toHaveBeenCalledWith('adhesion_requests');
    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({
      titular_cuil: '20-30123456-7',
      family_members: [
        { name: 'María Pérez', dni: '31123456', cuil: '27-31123456-4', parentesco: 'cónyuge' }
      ]
    }));
  });

  it('throws a conflict message identifying the titular on a 409 response and does not insert', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        conflicts: [
          {
            identifier: 'dni',
            value: '30123456',
            person: 'titular',
            name: null,
            reason: 'affiliate',
            message: 'Este DNI ya se encuentra afiliado a Medinex.'
          }
        ]
      })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest();

    await expect(repository.submitApplication(request, dniPhotos)).rejects.toThrow(
      'Titular: Este DNI ya se encuentra afiliado a Medinex.'
    );

    expect(insertMock).not.toHaveBeenCalled();
  });

  it('renders a phone conflict for the titular', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        conflicts: [
          {
            identifier: 'phone',
            value: '3416123456',
            person: 'titular',
            name: null,
            reason: 'affiliate',
            message: 'El telefono ya esta registrado en otro afiliado o solicitud pendiente.'
          }
        ]
      })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    await expect(repository.submitApplication(buildRequest(), dniPhotos)).rejects.toThrow(
      'Titular: El telefono ya esta registrado en otro afiliado o solicitud pendiente.'
    );
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('surfaces the server error message (e.g. plan family cap) on a 400 response and does not insert', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: 'El plan Individual no admite integrantes adicionales.' })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    await expect(repository.submitApplication(buildRequest({ plan_type: 'individual' }), dniPhotos)).rejects.toThrow(
      'El plan Individual no admite integrantes adicionales.'
    );
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('joins multiple conflict messages, each identifying the specific person (titular or named family member)', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({
        ok: false,
        conflicts: [
          {
            identifier: 'dni',
            value: '30123456',
            person: 'titular',
            name: null,
            reason: 'affiliate',
            message: 'Este DNI ya se encuentra afiliado a Medinex.'
          },
          {
            identifier: 'cuil',
            value: '27-31123456-4',
            person: 'family',
            name: 'María Pérez',
            reason: 'pending_request',
            message: 'Ya existe una solicitud pendiente con este CUIL.'
          }
        ]
      })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest();

    await expect(repository.submitApplication(request, dniPhotos)).rejects.toThrow(
      'Titular: Este DNI ya se encuentra afiliado a Medinex. Familiar María Pérez: Ya existe una solicitud pendiente con este CUIL.'
    );

    expect(insertMock).not.toHaveBeenCalled();
  });

  // Corte 1 (design 3.7/3.6) — sdd/advisor-auto-provisioning: this branch
  // already existed before this change; this test only blinds/documents it,
  // with no production code touched.
  it('rejects submission with an inactive or non-existent promoter_id, never inserting the request', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true }),
    } as Response);

    const producerChain = {
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          }),
        }),
      }),
    };
    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockImplementation((table: string) =>
      (table === 'producers' ? producerChain : { insert: insertMock }) as any
    );

    const request = buildRequest({ promoter_id: 'PROMO_INACTIVE' });

    await expect(repository.submitApplication(request, dniPhotos)).rejects.toThrow(
      'El código de promotor ingresado no es válido o no está activo.'
    );

    expect(supabase.from).toHaveBeenCalledWith('producers');
    expect(insertMock).not.toHaveBeenCalled();
  });

  // Judgment Day finding K3: when the promoter_id validation query itself
  // errors (not "not found" — a network/DB error), the insert must never
  // persist the unvalidated code, and the caller's `data` object must stay
  // untouched (in case it's reused/shared by the caller).
  it('clears promoter_id from the insert (without mutating the caller object) when validation itself errors', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true }),
    } as Response);

    const producerChain = {
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: 'network error' } }),
          }),
        }),
      }),
    };
    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockImplementation((table: string) =>
      (table === 'producers' ? producerChain : { insert: insertMock }) as any
    );

    const request = buildRequest({ promoter_id: 'PROMO_UNVERIFIABLE' });
    await repository.submitApplication(request, dniPhotos);

    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({ promoter_id: null }));
    // The caller's own object must not have been mutated as a side effect
    expect(request.promoter_id).toBe('PROMO_UNVERIFIABLE');
  });

  // Judgment Day finding K6: server-side DNI format guard mirroring
  // AdhesionForm.tsx's client-side `/^\d{7,8}$/` check, so a direct API call
  // bypassing the UI can't persist a malformed titular_dni.
  it('rejects a titular_dni that does not match 7-8 numeric digits and does not insert', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true }),
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest({ titular_dni: '123ABC45' });

    await expect(repository.submitApplication(request, dniPhotos)).rejects.toThrow(
      /DNI debe contener entre 7 y 8 dígitos/
    );
    expect(insertMock).not.toHaveBeenCalled();
  });

  it('accepts a titular_dni with surrounding whitespace, trimming it before the format check and insert', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true }),
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest({ titular_dni: '  30123456  ' });
    await repository.submitApplication(request, dniPhotos);

    expect(insertMock).toHaveBeenCalledWith(expect.objectContaining({ titular_dni: '30123456' }));
  });

  it('throws when the insert itself fails, instead of silently returning an undefined id', async () => {
    vi.spyOn(window, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: async () => ({ ok: true })
    } as Response);

    const insertMock = vi.fn().mockResolvedValue({ error: { message: 'insert failed' } });
    vi.mocked(supabase.from).mockReturnValue({ insert: insertMock } as any);

    const request = buildRequest();

    await expect(repository.submitApplication(request, dniPhotos)).rejects.toThrow('insert failed');
  });

  describe('approveApplication (D7 — sends the session Bearer token)', () => {
    it('sends the current session access_token as an Authorization Bearer header', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
        data: { session: { access_token: 'admin-jwt-123' } }
      } as any);
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: 'ok' })
      } as Response);

      await repository.approveApplication('adhesion-1');

      expect(fetchSpy).toHaveBeenCalledWith('/api/approve-adhesion', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'Authorization': 'Bearer admin-jwt-123'
        }),
        body: JSON.stringify({ adhesionId: 'adhesion-1' })
      }));
    });

    it('sends an empty Bearer token (never omits the header) when there is no active session', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
        data: { session: null }
      } as any);
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({ message: 'ok' })
      } as Response);

      await repository.approveApplication('adhesion-2');

      expect(fetchSpy).toHaveBeenCalledWith('/api/approve-adhesion', expect.objectContaining({
        headers: expect.objectContaining({ 'Authorization': 'Bearer ' })
      }));
    });

    it('throws the server error message when the request is rejected (e.g. 401/403)', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
        data: { session: { access_token: 'x' } }
      } as any);
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: false,
        json: async () => ({ error: 'Acceso denegado. Se requieren permisos de administrador.' })
      } as Response);

      await expect(repository.approveApplication('adhesion-3')).rejects.toThrow(
        'Acceso denegado. Se requieren permisos de administrador.'
      );
    });
  });

  describe('updateApplicationEmail', () => {
    it('PATCHes the endpoint with the session Bearer token and returns the saved email', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({
        data: { session: { access_token: 'admin-jwt-9' } }
      } as any);
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, email: 'new@test.com', changed: true })
      } as Response);

      const email = await repository.updateApplicationEmail('adhesion-9', 'New@Test.com');

      expect(email).toBe('new@test.com');
      expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion-requests/adhesion-9/email', expect.objectContaining({
        method: 'PATCH',
        headers: expect.objectContaining({ 'Authorization': 'Bearer admin-jwt-9' }),
        body: JSON.stringify({ email: 'New@Test.com' })
      }));
    });

    it('surfaces the server error message (409 email in use)', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({ data: { session: { access_token: 'x' } } } as any);
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: false,
        json: async () => ({ error: 'Ese email ya pertenece a otra cuenta. Ingresá otro email.' })
      } as Response);

      await expect(repository.updateApplicationEmail('a', 'b@test.com')).rejects.toThrow(
        'Ese email ya pertenece a otra cuenta. Ingresá otro email.'
      );
    });

    it('falls back to a generic message when the error body is not JSON', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValueOnce({ data: { session: null } } as any);
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: false,
        json: async () => { throw new Error('not json'); }
      } as unknown as Response);

      await expect(repository.updateApplicationEmail('a', 'b@test.com')).rejects.toThrow('Error al actualizar el email de la solicitud.');
    });
  });

  describe('resendActivationEmail', () => {
    beforeEach(() => {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'jwt-1' } } } as any);
    });

    it('POSTs the profileId with the bearer token', async () => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, sent: true }) } as any);
      await repository.resendActivationEmail('p1');
      expect(fetchSpy).toHaveBeenCalledWith('/api/resend-activation', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-1' }),
        body: JSON.stringify({ profileId: 'p1' }),
      }));
    });

    it('surfaces the server message on error', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: false, json: async () => ({ error: 'Esperá 30 segundos.' }) } as any);
      await expect(repository.resendActivationEmail('p1')).rejects.toThrow('Esperá 30 segundos.');
    });

    it('falls back to a generic message when the body is not JSON', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: false, json: async () => { throw new Error('x'); } } as any);
      await expect(repository.resendActivationEmail('p1')).rejects.toThrow('Error al reenviar el mail de activación.');
    });
  });

  describe('sendPaymentLink', () => {
    it('POSTs the channel to the send-payment-link endpoint', async () => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, status: 'sent' }) } as any);
      await repository.sendPaymentLink('adh-1', 'whatsapp');
      expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion/adh-1/send-payment-link', expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ channel: 'whatsapp' }),
      }));
    });

    it('surfaces the server message on error', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: false, json: async () => ({ ok: false, error: 'El teléfono del titular no es válido para WhatsApp. Revisalo o usá otro medio.' }) } as any);
      await expect(repository.sendPaymentLink('adh-1', 'whatsapp')).rejects.toThrow('El teléfono del titular no es válido');
    });

    it('falls back to a generic message when the body is not JSON', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: false, json: async () => { throw new Error('x'); } } as any);
      await expect(repository.sendPaymentLink('adh-1', 'email')).rejects.toThrow('No pudimos enviar el enlace de pago.');
    });
  });

  describe('sendAffiliatePaymentLink', () => {
    beforeEach(() => {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'jwt-1' } } } as any);
    });

    it('POSTs the channel for the affiliate with the bearer token', async () => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, status: 'sent' }) } as any);
      await repository.sendAffiliatePaymentLink('p1', 'email');
      expect(fetchSpy).toHaveBeenCalledWith('/api/affiliates/p1/send-payment-link', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-1' }),
        body: JSON.stringify({ channel: 'email' }),
      }));
    });

    it('surfaces the server message on error', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: false, json: async () => ({ ok: false, error: 'El afiliado ya tiene el débito automático activo.' }) } as any);
      await expect(repository.sendAffiliatePaymentLink('p1', 'email')).rejects.toThrow('ya tiene el débito automático activo');
    });
  });

  describe('sendAdvisorPaymentLink (unchanged by the cash link)', () => {
    it('still POSTs to the advisor send-payment-link endpoints and returns the paymentUrl', async () => {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'jwt-1' } } } as any);
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValue({ ok: true, json: async () => ({ ok: true, paymentUrl: 'https://mp.test/x' }) } as any);
      await expect(repository.sendAdvisorPaymentLink({ profileId: 'p1' }, 'copy')).resolves.toEqual({ paymentUrl: 'https://mp.test/x' });
      expect(fetchSpy).toHaveBeenCalledWith('/api/advisor/affiliates/p1/send-payment-link', expect.objectContaining({ body: JSON.stringify({ channel: 'copy' }) }));
      await repository.sendAdvisorPaymentLink({ adhesionRequestId: 'r1' }, 'email');
      expect(fetchSpy).toHaveBeenCalledWith('/api/advisor/adhesion-requests/r1/send-payment-link', expect.objectContaining({ body: JSON.stringify({ channel: 'email' }) }));
    });
  });

  describe('applyDiscount on the send-payment-link calls (plan-individual-plus S4)', () => {
    beforeEach(() => {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'jwt-1' } } } as any);
    });
    const okResponse = { ok: true, json: async () => ({ ok: true, paymentUrl: 'https://mp.test/x' }) } as any;

    it.each([true, false])('advisor: includes applyDiscount=%s in the body', async (applyDiscount) => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce(okResponse);
      await repository.sendAdvisorPaymentLink({ profileId: 'p1' }, 'whatsapp', { applyDiscount });
      expect(fetchSpy).toHaveBeenCalledWith('/api/advisor/affiliates/p1/send-payment-link', expect.objectContaining({ body: JSON.stringify({ channel: 'whatsapp', applyDiscount }) }));
    });

    it.each([undefined, {}, { applyDiscount: undefined }, { applyDiscount: 'yes' as any }])('advisor: leaves the body unchanged for options %j', async (options) => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce(okResponse);
      await repository.sendAdvisorPaymentLink({ adhesionRequestId: 'r1' }, 'email', options as any);
      expect(fetchSpy).toHaveBeenCalledWith('/api/advisor/adhesion-requests/r1/send-payment-link', expect.objectContaining({ body: JSON.stringify({ channel: 'email' }) }));
    });

    it.each([true, false])('admin: includes applyDiscount=%s in the body', async (applyDiscount) => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce(okResponse);
      await repository.sendAffiliatePaymentLink('p1', 'email', { applyDiscount });
      expect(fetchSpy).toHaveBeenCalledWith('/api/affiliates/p1/send-payment-link', expect.objectContaining({ body: JSON.stringify({ channel: 'email', applyDiscount }) }));
    });

    it('admin: a call without options sends the same body as before', async () => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce(okResponse);
      await repository.sendAffiliatePaymentLink('p1', 'email');
      expect(fetchSpy).toHaveBeenCalledWith('/api/affiliates/p1/send-payment-link', expect.objectContaining({ body: JSON.stringify({ channel: 'email' }) }));
    });
  });

  describe('cash payment link (Rapipago / Pago Fácil)', () => {
    beforeEach(() => {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'jwt-1' } } } as any);
    });

    it.each(['whatsapp', 'email', 'copy'] as const)('advisor: POSTs %s to the advisor endpoint with the bearer token', async (channel) => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) } as any);
      await repository.sendAdvisorCashLink('p 1', channel);
      expect(fetchSpy).toHaveBeenCalledWith('/api/advisor/affiliates/p%201/send-cash-link', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-1', 'Content-Type': 'application/json' }),
        body: JSON.stringify({ channel }),
      }));
    });

    it.each(['whatsapp', 'email', 'copy'] as const)('admin: POSTs %s to the admin endpoint with the bearer token', async (channel) => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) } as any);
      await repository.sendAffiliateCashLink('p1', channel);
      expect(fetchSpy).toHaveBeenCalledWith('/api/affiliates/p1/send-cash-link', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-1' }),
        body: JSON.stringify({ channel }),
      }));
    });

    it('returns the url for copy', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, url: 'https://app.test/payments' }) } as any);
      await expect(repository.sendAdvisorCashLink('p1', 'copy')).resolves.toEqual({ url: 'https://app.test/payments' });
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, url: 'https://app.test/payments' }) } as any);
      await expect(repository.sendAffiliateCashLink('p1', 'copy')).resolves.toEqual({ url: 'https://app.test/payments' });
    });

    it('surfaces the server message on error (both roles)', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: 'El afiliado ya tiene el débito automático activo.' }) } as any);
      await expect(repository.sendAdvisorCashLink('p1', 'email')).rejects.toThrow('El afiliado ya tiene el débito automático activo.');
      await expect(repository.sendAffiliateCashLink('p1', 'email')).rejects.toThrow('El afiliado ya tiene el débito automático activo.');
    });

    it('falls back to a generic message when the body is not JSON', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValue({ ok: false, json: async () => { throw new Error('x'); } } as any);
      await expect(repository.sendAdvisorCashLink('p1', 'email')).rejects.toThrow('No pudimos enviar el link de efectivo.');
      await expect(repository.sendAffiliateCashLink('p1', 'email')).rejects.toThrow('No pudimos enviar el link de efectivo.');
    });
  });

  describe('releaseStuckActivation (admin recovery of a stale claim)', () => {
    beforeEach(() => {
      vi.mocked(supabase.auth.getSession).mockResolvedValue({ data: { session: { access_token: 'jwt-1' } } } as any);
    });

    it('POSTs to the release endpoint with the bearer token and returns the deleted user id', async () => {
      const fetchSpy = vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ released: true, deletedUserId: 'u-9' }),
      } as any);
      await expect(repository.releaseStuckActivation('a b')).resolves.toEqual({ deletedUserId: 'u-9' });
      expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion-requests/a%20b/release-activation', expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ Authorization: 'Bearer jwt-1' }),
      }));
    });

    it('returns a null deletedUserId when no orphan account existed', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ released: true, deletedUserId: null }),
      } as any);
      await expect(repository.releaseStuckActivation('id')).resolves.toEqual({ deletedUserId: null });
    });

    it('surfaces the server error (409 claim still fresh)', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 409,
        json: async () => ({ error: 'La activación está en curso; reintentá en unos minutos.' }),
      } as any);
      await expect(repository.releaseStuckActivation('id')).rejects.toThrow('La activación está en curso; reintentá en unos minutos.');
    });

    it('falls back to a generic message when the body is not JSON', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => { throw new Error('x'); },
      } as any);
      await expect(repository.releaseStuckActivation('id')).rejects.toThrow('Error al liberar la activación.');
    });
  });

  describe('activateApplication (public auto-activation, never throws)', () => {
    const respond = (status: number, body: unknown) =>
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: status >= 200 && status < 300,
        status,
        json: async () => body,
      } as unknown as Response);

    it('POSTs to /api/adhesion/:id/activate without credentials', async () => {
      const fetchSpy = respond(200, { activated: true, message: 'ok', activationEmailSent: true });
      await repository.activateApplication('a b');
      expect(fetchSpy).toHaveBeenCalledWith('/api/adhesion/a%20b/activate', expect.objectContaining({ method: 'POST' }));
      const headers = (fetchSpy.mock.calls[0][1] as RequestInit).headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBeUndefined();
    });

    it('maps 200 activated', async () => {
      respond(200, { activated: true, message: 'Cuenta activada', activationEmailSent: true });
      await expect(repository.activateApplication('id')).resolves.toEqual({
        status: 'activated',
        activationEmailSent: true,
        message: 'Cuenta activada',
      });
    });

    it('maps 200 activated with a failed activation email', async () => {
      respond(200, { activated: true, message: 'm', activationEmailSent: false });
      await expect(repository.activateApplication('id')).resolves.toMatchObject({
        status: 'activated',
        activationEmailSent: false,
      });
    });

    it('maps 200 alreadyActive', async () => {
      respond(200, { alreadyActive: true, message: 'Ya activa' });
      await expect(repository.activateApplication('id')).resolves.toEqual({ status: 'already_active', message: 'Ya activa' });
    });

    it('maps 202 processing', async () => {
      respond(202, { processing: true, message: 'En curso' });
      await expect(repository.activateApplication('id')).resolves.toEqual({ status: 'processing', message: 'En curso' });
    });

    it.each([400, 403, 404, 500, 503])('maps %i to a non-throwing failure with the server error', async (code) => {
      respond(code, { error: `err ${code}` });
      await expect(repository.activateApplication('id')).resolves.toEqual({
        status: 'failed',
        httpStatus: code,
        error: `err ${code}`,
      });
    });

    it('maps a 409 stale claim (pendingReview) to pending_review', async () => {
      respond(409, { ok: false, pendingReview: true, error: 'Tu solicitud quedó pendiente de revisión.' });
      await expect(repository.activateApplication('id')).resolves.toEqual({
        status: 'pending_review',
        httpStatus: 409,
        error: 'Tu solicitud quedó pendiente de revisión.',
      });
    });

    it('maps 429 rate limiting to a non-throwing failure with the server error', async () => {
      respond(429, { error: 'Demasiados intentos.' });
      await expect(repository.activateApplication('id')).resolves.toEqual({
        status: 'failed',
        httpStatus: 429,
        error: 'Demasiados intentos.',
      });
    });

    it('maps 409 duplicate conflicts to a failure', async () => {
      respond(409, { ok: false, error: 'Duplicado', conflicts: [{ person: 'titular' }] });
      await expect(repository.activateApplication('id')).resolves.toEqual({
        status: 'failed',
        httpStatus: 409,
        error: 'Duplicado',
      });
    });

    it('treats an unexpected 200 body as a failure', async () => {
      respond(200, { something: 'else' });
      await expect(repository.activateApplication('id')).resolves.toMatchObject({ status: 'failed', httpStatus: 200 });
    });

    it('falls back to a generic error when the body is not JSON', async () => {
      vi.spyOn(window, 'fetch').mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => { throw new Error('not json'); },
      } as unknown as Response);
      const result = await repository.activateApplication('id');
      expect(result.status).toBe('failed');
      expect(result).toMatchObject({ httpStatus: 500 });
      expect((result as { error: string }).error).toBeTruthy();
    });

    it('maps a network error to a non-throwing failure', async () => {
      vi.spyOn(window, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'));
      const result = await repository.activateApplication('id');
      expect(result.status).toBe('failed');
      expect(result).not.toHaveProperty('httpStatus');
    });
  });
});

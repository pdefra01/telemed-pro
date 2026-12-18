import { supabase } from '../services/supabase';
import { Producer } from '../types';
import { authRepository } from './AuthRepository';

export class ProducerRepository {
  /**
   * Obtiene todos los productores comerciales con el total de afiliados referidos acumulados
   */
  async getProducers(): Promise<Producer[]> {
    const { data: sups, error } = await supabase
      .from('producers')
      .select('*')
      .order('name', { ascending: true });

    if (error) throw error;

    const { data: profiles } = await supabase
      .from('profiles')
      .select('id, producer_id, dni, address');

    const referralCountMap: Record<string, number> = {};
    const detailsByProducerId: Record<string, { dni?: string; address?: string }> = {};
    (profiles || []).forEach(p => {
      if (p.producer_id) {
        referralCountMap[p.producer_id] = (referralCountMap[p.producer_id] || 0) + 1;
      }
      detailsByProducerId[p.id] = { dni: p.dni, address: p.address };
    });

    return (sups || []).map(row => ({
      id: row.id,
      name: row.name,
      producerCode: row.producer_code,
      email: row.email,
      phone: row.phone,
      dni: detailsByProducerId[row.id]?.dni,
      address: detailsByProducerId[row.id]?.address,
      // "Landing Directo (sin asesor)" and similar seed placeholders have a
      // producers row but no linked auth.users/profiles account — editing or
      // resetting a password for them has nothing real to act on.
      hasAccount: row.id in detailsByProducerId,
      commissionRate: Number(row.commission_rate),
      status: row.status,
      createdAt: row.created_at,
      totalAffiliatesReferred: referralCountMap[row.id] || 0,
      receivesBotLeads: row.receives_bot_leads === true
    }));
  }

  /**
   * Busca un productor por su código comercial (ej: PROD-101)
   */
  async getProducerByCode(code: string): Promise<Producer | null> {
    const cleanCode = code.trim().toUpperCase();
    const { data, error } = await supabase
      .from('producers')
      .select('*')
      .eq('producer_code', cleanCode)
      .maybeSingle();

    if (error) throw error;
    if (!data) return null;

    return {
      id: data.id,
      name: data.name,
      producerCode: data.producer_code,
      email: data.email,
      phone: data.phone,
      commissionRate: Number(data.commission_rate),
      status: data.status,
      createdAt: data.created_at
    };
  }

  /**
   * Actualiza los datos de un asesor/productor comercial existente.
   * Sincroniza email, teléfono y nombre entre `profiles` y `producers`
   * (comparten el mismo id) y el email de acceso real en Supabase Auth.
   */
  async updateProducer(id: string, data: {
    firstName?: string;
    lastName?: string;
    email?: string;
    phone?: string;
    dni?: string;
    address?: string;
    producerCode?: string;
  }): Promise<Producer> {
    if (data.email !== undefined) {
      await authRepository.updateEmailFromAdmin(id, data.email);
    }

    let cleanCode: string | undefined;
    if (data.producerCode !== undefined) {
      cleanCode = data.producerCode.trim().toUpperCase();
      // Check against producers.producer_code (the actual UNIQUE-constrained
      // source of truth) rather than profiles.promoter_code — placeholder
      // rows like "Landing Directo (sin asesor)" have a producer_code but no
      // linked profile, so checking profiles alone misses those collisions.
      const { data: existing } = await supabase
        .from('producers')
        .select('id')
        .eq('producer_code', cleanCode)
        .neq('id', id)
        .maybeSingle();

      if (existing) {
        throw new Error(`El código de promotor '${cleanCode}' ya se encuentra asignado a otro asesor.`);
      }
    }

    const fullName = data.firstName !== undefined || data.lastName !== undefined
      ? `${data.firstName ?? ''} ${data.lastName ?? ''}`.trim()
      : undefined;

    // Write producers first: it carries the UNIQUE constraint on producer_code,
    // so if anything still fails here, profiles is never touched.
    const producerData: any = {};
    if (fullName !== undefined) producerData.name = fullName;
    if (data.email !== undefined) producerData.email = data.email;
    if (data.phone !== undefined) producerData.phone = data.phone;
    if (cleanCode !== undefined) producerData.producer_code = cleanCode;

    const { data: result, error } = await supabase
      .from('producers')
      .update(producerData)
      .eq('id', id)
      .select()
      .single();

    if (error) throw error;

    const profileData: any = {};
    if (data.firstName !== undefined) profileData.first_name = data.firstName;
    if (data.lastName !== undefined) profileData.last_name = data.lastName;
    if (fullName !== undefined) profileData.full_name = fullName;
    if (data.email !== undefined) profileData.email = data.email;
    if (data.phone !== undefined) profileData.phone = data.phone;
    if (data.dni !== undefined) profileData.dni = data.dni;
    if (data.address !== undefined) profileData.address = data.address;
    if (cleanCode !== undefined) profileData.promoter_code = cleanCode;

    if (Object.keys(profileData).length > 0) {
      const { error: profileError } = await supabase
        .from('profiles')
        .update(profileData)
        .eq('id', id);

      if (profileError) throw profileError;
    }

    return {
      id: result.id,
      name: result.name,
      producerCode: result.producer_code,
      email: result.email,
      phone: result.phone,
      dni: data.dni,
      address: data.address,
      commissionRate: Number(result.commission_rate),
      status: result.status,
      createdAt: result.created_at
    };
  }

  /**
   * Admin toggle "Recibe leads del bot": puts the advisor in or out of the
   * WhatsApp bot round-robin. RLS lets only admins update producers; a blocked
   * update returns no row, which is reported as an error instead of a silent no-op.
   */
  async setReceivesBotLeads(id: string, value: boolean): Promise<void> {
    const { data, error } = await supabase
      .from('producers')
      .update({ receives_bot_leads: value })
      .eq('id', id)
      .select('id');
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) throw new Error('No se pudo actualizar el asesor.');
  }

  /**
   * Activa/desactiva un asesor comercial de forma atómica
   * (sdd/advisor-auto-provisioning, design 3.3). Mirrors
   * `AuthRepository.resetPasswordFromAdmin` — the fetch/Bearer plumbing
   * lives in the repository, never in the UI component.
   */
  async setAdvisorStatus(id: string, active: boolean): Promise<{
    success: boolean;
    id: string;
    status: 'active' | 'inactive';
    isActive: boolean;
    hasAccount: boolean;
  }> {
    const { data: { session } } = await supabase.auth.getSession();
    const response = await fetch(`/api/advisors/${id}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${session?.access_token || ''}`,
      },
      body: JSON.stringify({ active }),
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(result.error || 'Error al actualizar el estado del asesor.');
    }

    return result;
  }

  /**
   * Búsqueda ampliada de asesores por nombre, apellido, DNI, código o email
   * (sdd/advisor-auto-provisioning, design 3.4). Server-authoritative (D4):
   * an empty term omits `q` entirely so the endpoint returns the full list
   * (Esc.15) instead of the repository fabricating its own empty-query rule.
   */
  async searchAdvisors(q: string, opts?: { status?: 'all' | 'active' | 'inactive' }): Promise<Producer[]> {
    const { data: { session } } = await supabase.auth.getSession();

    const parts: string[] = [];
    const trimmedQ = q?.trim();
    if (trimmedQ) parts.push(`q=${encodeURIComponent(trimmedQ)}`);
    if (opts?.status) parts.push(`status=${encodeURIComponent(opts.status)}`);

    const query = parts.join('&');
    const url = query ? `/api/advisors/search?${query}` : '/api/advisors/search';

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${session?.access_token || ''}`,
      },
    });

    const result = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(result.error || 'Error al buscar asesores.');
    }

    return (result.results || []).map((row: any) => ({
      id: row.id,
      name: row.name,
      producerCode: row.producerCode,
      email: row.email,
      phone: row.phone,
      dni: row.dni,
      address: row.address ?? undefined,
      hasAccount: row.hasAccount,
      commissionRate: Number(row.commissionRate),
      status: row.status,
      totalAffiliatesReferred: row.totalAffiliatesReferred || 0,
      createdAt: row.createdAt,
      receivesBotLeads: row.receivesBotLeads === true,
    }));
  }

  /**
   * Crea un nuevo productor en el sistema (Admin)
   */
  async createProducer(producerData: Omit<Producer, 'id' | 'totalAffiliatesReferred'>): Promise<Producer> {
    const { data, error } = await supabase
      .from('producers')
      .insert({
        name: producerData.name.trim(),
        producer_code: producerData.producerCode.trim().toUpperCase(),
        email: producerData.email.trim(),
        phone: producerData.phone?.trim() || null,
        commission_rate: producerData.commissionRate || 10.00,
        status: producerData.status || 'active'
      })
      .select()
      .single();

    if (error) throw error;

    return {
      id: data.id,
      name: data.name,
      producerCode: data.producer_code,
      email: data.email,
      phone: data.phone,
      commissionRate: Number(data.commission_rate),
      status: data.status,
      createdAt: data.created_at
    };
  }
}

export const producerRepository = new ProducerRepository();

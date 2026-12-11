// server/advisorAffiliateAccess.js
//
// Ownership guard for advisor/supervisor actions on an affiliate. The server
// runs with the service role, so RLS does not protect these routes: access is
// decided here. A target is either an approved affiliate (profileId) or an
// adhesion request still in progress (adhesionRequestId).
//
//   - profile  -> owning advisor via advisor_for_affiliate() (producer_id first,
//                 then the approved request's promoter_id).
//   - request  -> advisor whose promoter_code = adhesion_requests.promoter_id.
//   - allowed  -> the owning advisor, or the supervisor of that advisor
//                 (profiles.supervisor_id, one level). Both must be active.

import { isAdvisorAccountActive } from './advisors.js';

const fail = (status, error) => ({ ok: false, status, body: { ok: false, error } });
const forbidden = () => fail(403, 'No tenés acceso a este afiliado.');

async function resolveOwningAdvisorId(supabaseAdmin, { profileId, adhesionRequestId }) {
  if (profileId) {
    const { data, error } = await supabaseAdmin.rpc('advisor_for_affiliate', { p_affiliate_id: profileId });
    if (error) throw error;
    return { advisorId: data ?? null };
  }

  const { data: request, error } = await supabaseAdmin
    .from('adhesion_requests')
    .select('promoter_id')
    .eq('id', adhesionRequestId)
    .maybeSingle();
  if (error) throw error;
  if (!request) return { notFound: true };
  if (!request.promoter_id) return { advisorId: null };

  const { data: advisor, error: advisorError } = await supabaseAdmin
    .from('profiles')
    .select('id')
    .eq('promoter_code', request.promoter_id)
    .eq('role', 'advisor')
    .maybeSingle();
  if (advisorError) throw advisorError;
  return { advisorId: advisor?.id ?? null };
}

/**
 * @param {{ supabaseAdmin: any }} ctx
 * @param {{ callerId?: string, profileId?: string, adhesionRequestId?: string }} params
 * @returns {Promise<{ ok: true, advisorId: string } | { ok: false, status: number, body: { ok: false, error: string } }>}
 */
export async function authorizeAdvisorAccess({ supabaseAdmin }, { callerId, profileId, adhesionRequestId } = {}) {
  if (!profileId && !adhesionRequestId) return fail(400, 'Falta el identificador del afiliado o de la solicitud.');
  if (!callerId) return forbidden();

  const { data: caller, error: callerError } = await supabaseAdmin
    .from('profiles')
    .select('id, role, is_active')
    .eq('id', callerId)
    .maybeSingle();
  if (callerError) throw callerError;
  if (!caller || !['advisor', 'supervisor'].includes(caller.role) || !isAdvisorAccountActive(caller)) {
    return forbidden();
  }

  const resolved = await resolveOwningAdvisorId(supabaseAdmin, { profileId, adhesionRequestId });
  if (resolved.notFound) return fail(404, 'No se encontró la solicitud de adhesión.');
  if (!resolved.advisorId) return forbidden();

  if (caller.role === 'advisor') {
    return resolved.advisorId === caller.id ? { ok: true, advisorId: resolved.advisorId } : forbidden();
  }

  const { data: advisor, error: advisorError } = await supabaseAdmin
    .from('profiles')
    .select('id, supervisor_id')
    .eq('id', resolved.advisorId)
    .maybeSingle();
  if (advisorError) throw advisorError;
  return advisor?.supervisor_id === caller.id ? { ok: true, advisorId: resolved.advisorId } : forbidden();
}

import React, { useState, useEffect } from 'react';
import { Producer } from '../../types';
import { producerRepository } from '../../repositories/ProducerRepository';
import { supervisorRepository, Supervisor } from '../../repositories/SupervisorRepository';
import { supabase } from '../../services/supabase';
import ResetPasswordModal from '../../components/admin/ResetPasswordModal';
import {
  Building2, Plus, Users, Award, DollarSign, CheckCircle, Search, Mail, Phone, TrendingUp, Key, Pencil, Ban, RotateCcw
} from 'lucide-react';

// Debounce window for server-side advisor search (design 3.5).
const SEARCH_DEBOUNCE_MS = 300;

export const ProducersAdmin: React.FC = () => {
  const [producers, setProducers] = useState<Producer[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [showModal, setShowModal] = useState<boolean>(false);
  const [searchTerm, setSearchTerm] = useState<string>('');
  // Status filter of the loaded list (search results are global and ignore it).
  const [statusFilter, setStatusFilter] = useState<'active' | 'inactive'>('active');
  // Server-side search results (design 3.5/D4) — null means "no active search,
  // show `producers` as loaded". Distinct from an empty array (no matches).
  const [searchResults, setSearchResults] = useState<Producer[] | null>(null);
  const [searchError, setSearchError] = useState<string>('');
  const [statusUpdatingId, setStatusUpdatingId] = useState<string | null>(null);
  const [botLeadsUpdatingId, setBotLeadsUpdatingId] = useState<string | null>(null);

  // Form states
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [dni, setDni] = useState('');
  const [address, setAddress] = useState('');
  const [password, setPassword] = useState('');

  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [toastMsg, setToastMsg] = useState<string>('');
  const [resetPasswordProducer, setResetPasswordProducer] = useState<Producer | null>(null);

  // Edit form state
  const [editingProducer, setEditingProducer] = useState<Producer | null>(null);
  const [editFirstName, setEditFirstName] = useState('');
  const [editLastName, setEditLastName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editDni, setEditDni] = useState('');
  const [editAddress, setEditAddress] = useState('');
  const [editCode, setEditCode] = useState('');
  const [isSubmittingEdit, setIsSubmittingEdit] = useState<boolean>(false);

  // Commercial hierarchy: supervisors and each advisor's current supervisor (by profile id).
  // null means it could not be loaded, so the selector is not offered.
  const [supervisors, setSupervisors] = useState<Supervisor[] | null>(null);
  const [supervisorByAdvisor, setSupervisorByAdvisor] = useState<Record<string, string | null>>({});
  const [assignError, setAssignError] = useState<string>('');

  useEffect(() => {
    loadProducers();
    loadSupervisors();
  }, []);

  const loadSupervisors = async () => {
    try {
      const [sups, advisors] = await Promise.all([
        supervisorRepository.listSupervisors(),
        supervisorRepository.listAdvisors(),
      ]);
      setSupervisors(sups);
      setSupervisorByAdvisor(Object.fromEntries(advisors.map(a => [a.id, a.supervisorId])));
    } catch (err) {
      console.error('Error cargando supervisores:', err);
      setSupervisors(null);
    }
  };

  const handleAssignSupervisor = async (p: Producer, value: string) => {
    const supervisorId = value || null;
    setAssignError('');
    try {
      await supervisorRepository.assignAdvisor(p.id, supervisorId);
      setSupervisorByAdvisor(current => ({ ...current, [p.id]: supervisorId }));
    } catch {
      setAssignError(`No se pudo asignar el supervisor de ${p.name}.`);
    }
  };

  // Server-authoritative search (design 3.5/D4): a term of length < 2 shows
  // `producers` as loaded (Esc.15, no client filter); length >= 2 debounces
  // 300ms then calls `searchAdvisors`, whose results (including inactive
  // advisors, Esc.18) replace the rendered list until the term is cleared.
  useEffect(() => {
    const trimmed = searchTerm.trim();
    if (trimmed.length < 2) {
      setSearchResults(null);
      setSearchError('');
      return;
    }

    const timer = setTimeout(async () => {
      try {
        const results = await producerRepository.searchAdvisors(trimmed);
        setSearchResults(results);
        setSearchError('');
      } catch (err: any) {
        setSearchError(err.message || 'Error al buscar asesores.');
      }
    }, SEARCH_DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [searchTerm]);

  const loadProducers = async () => {
    setLoading(true);
    try {
      const sups = await producerRepository.getProducers();
      setProducers(sups);
    } catch (err) {
      console.error("Error cargando productores:", err);
    } finally {
      setLoading(false);
    }
  };

  const handleSaveProducer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) {
      alert("La contraseña inicial es requerida.");
      return;
    }
    setIsSubmitting(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token || '';

      const res = await fetch('/api/create-advisor', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          firstName,
          lastName,
          promoterCode: code,
          email,
          phone,
          dni,
          address,
          password
        })
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Error al procesar la provisión del asesor.');
      }

      setToastMsg("Asesor comercial registrado y cuenta provisionada con éxito.");
      setShowModal(false);
      setFirstName('');
      setLastName('');
      setCode('');
      setEmail('');
      setPhone('');
      setDni('');
      setAddress('');
      setPassword('');
      await loadProducers();
    } catch (err: any) {
      alert(err.message || "Error al crear productor comercial.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleOpenEdit = (p: Producer) => {
    const [first, ...rest] = p.name.split(' ');
    setEditFirstName(first || '');
    setEditLastName(rest.join(' '));
    setEditEmail(p.email);
    setEditPhone(p.phone || '');
    setEditDni(p.dni || '');
    setEditAddress(p.address || '');
    setEditCode(p.producerCode);
    setEditingProducer(p);
  };

  const handleUpdateProducer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProducer) return;
    setIsSubmittingEdit(true);
    try {
      await producerRepository.updateProducer(editingProducer.id, {
        firstName: editFirstName,
        lastName: editLastName,
        email: editEmail,
        phone: editPhone,
        dni: editDni,
        address: editAddress,
        producerCode: editCode,
      });
      setToastMsg("Datos del asesor actualizados con éxito.");
      setEditingProducer(null);
      await loadProducers();
      // The rendered list comes from searchResults while a search is active,
      // so it must be refreshed too or it keeps showing the old data.
      const trimmed = searchTerm.trim();
      if (trimmed.length >= 2) {
        setSearchResults(await producerRepository.searchAdvisors(trimmed));
      }
    } catch (err: any) {
      alert(err.message || "Error al actualizar el asesor.");
    } finally {
      setIsSubmittingEdit(false);
    }
  };

  const displayedProducers = searchResults ?? producers.filter(p => (p.status === 'active') === (statusFilter === 'active'));

  const totalAffiliatesAllProducers = producers.reduce((sum, p) => sum + (p.totalAffiliatesReferred || 0), 0);

  /** Activa/desactiva un asesor con confirmación previa (propuesta 4.2). */
  const handleToggleAdvisorStatus = async (p: Producer) => {
    const willActivate = p.status !== 'active';
    const confirmMsg = willActivate
      ? `¿Reactivar a ${p.name}? Podrá volver a iniciar sesión y su link de referido volverá a aceptar altas.`
      : `¿Desactivar a ${p.name}? Su link de referido dejará de aceptar altas nuevas. Si no tiene plan Medinex, no podrá iniciar sesión; si tiene plan, pasa a ser afiliado y se le empieza a cobrar.`;

    if (!window.confirm(confirmMsg)) return;

    setStatusUpdatingId(p.id);
    try {
      await producerRepository.setAdvisorStatus(p.id, willActivate);
      setToastMsg(willActivate ? `Asesor ${p.name} reactivado.` : `Asesor ${p.name} desactivado.`);
      await loadProducers();
      if (searchTerm.trim().length >= 2) {
        try {
          const results = await producerRepository.searchAdvisors(searchTerm.trim());
          setSearchResults(results);
        } catch {
          // Keep the previous search results on a refresh failure — the
          // underlying list (loadProducers) already reflects the new state.
        }
      }
    } catch (err: any) {
      alert(err.message || 'Error al actualizar el estado del asesor.');
    } finally {
      setStatusUpdatingId(null);
    }
  };

  /** "Recibe leads del bot": the advisor enters or leaves the WhatsApp bot round-robin. */
  const handleToggleBotLeads = async (p: Producer) => {
    const next = !p.receivesBotLeads;
    setBotLeadsUpdatingId(p.id);
    try {
      await producerRepository.setReceivesBotLeads(p.id, next);
      setToastMsg(next ? `${p.name} recibe leads del bot.` : `${p.name} ya no recibe leads del bot.`);
      const update = (list: Producer[]) => list.map(x => (x.id === p.id ? { ...x, receivesBotLeads: next } : x));
      setSearchResults(prev => (prev ? update(prev) : prev));
      await loadProducers();
    } catch (err: any) {
      alert(err.message || 'Error al actualizar el asesor.');
    } finally {
      setBotLeadsUpdatingId(null);
    }
  };

  return (
    <div className="space-y-6 max-w-7xl mx-auto pb-12 animate-in fade-in duration-500">
      {/* Header */}
      <div className="bg-slate-900/60 p-6 rounded-3xl border border-white/5 flex flex-col md:flex-row justify-between items-center gap-6 backdrop-blur-xl shadow-2xl">
        <div className="flex items-center gap-4">
          <div className="w-14 h-14 bg-teal-500/10 text-teal-400 rounded-2xl flex items-center justify-center font-bold border border-teal-500/20 shadow-lg shadow-teal-500/5">
            <Award size={28} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-[10px] font-bold text-teal-400 uppercase tracking-[0.3em]">Commercial Network</span>
            </div>
            <h1 className="text-2xl font-bold text-white tracking-tight">Gestión de Productores & Asesores Comerciales</h1>
            <p className="text-xs text-slate-400 mt-0.5">Seguimiento de altas por comercial, comisiones asignadas y red de ventas.</p>
          </div>
        </div>

        <button
          onClick={() => setShowModal(true)}
          className="px-6 py-3 bg-teal-500 hover:bg-teal-400 text-slate-950 font-bold text-xs uppercase tracking-wider rounded-2xl transition-all shadow-lg shadow-teal-500/20 flex items-center gap-2 active:scale-95 cursor-pointer"
        >
          <Plus size={16} /> Nuevo Asesor Comercial
        </button>
      </div>

      {toastMsg && (
        <div className="bg-emerald-500/10 border border-emerald-500/30 rounded-2xl p-4 text-emerald-400 text-xs font-bold flex items-center justify-between">
          <div className="flex items-center gap-2">
            <CheckCircle size={18} />
            <span>{toastMsg}</span>
          </div>
          <button onClick={() => setToastMsg('')} className="hover:text-white">✕</button>
        </div>
      )}

      {/* HUD Metrics Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
        <div className="bg-slate-900/40 border border-white/5 p-6 rounded-3xl backdrop-blur-xl relative overflow-hidden">
          <span className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Total Asesores Activos</span>
          <div className="text-3xl font-extrabold text-white font-mono">{producers.filter(p => p.status === 'active').length}</div>
        </div>

        <div className="bg-slate-900/40 border border-teal-500/30 p-6 rounded-3xl backdrop-blur-xl relative overflow-hidden">
          <span className="text-[10px] font-bold text-teal-400 uppercase tracking-widest block mb-1">Altas Referidas por Red</span>
          <div className="text-3xl font-extrabold text-white font-mono">{totalAffiliatesAllProducers} <span className="text-xs text-slate-400 font-normal">afiliados</span></div>
        </div>
      </div>

      {/* Search & List */}
      <div className="space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center gap-3">
          <div className="relative max-w-md w-full">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 text-slate-500" size={16} />
            <input
              type="text"
              placeholder="Buscar por nombre, apellido, DNI, código o email"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              className="w-full bg-slate-900/60 border border-white/10 rounded-2xl pl-12 pr-4 py-3 text-white text-xs focus:outline-none focus:border-teal-500/50"
            />
          </div>
          <div className="inline-flex rounded-2xl border border-white/10 bg-slate-900/60 p-1 shrink-0">
            {([['active', 'Activos'], ['inactive', 'Inactivos']] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={statusFilter === value}
                onClick={() => setStatusFilter(value)}
                className={`px-4 py-2 rounded-xl text-xs font-bold transition-colors ${
                  statusFilter === value ? 'bg-teal-500/20 text-teal-300' : 'text-slate-400 hover:text-white'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {searchError && (
          <p className="text-red-400 text-xs font-bold">{searchError}</p>
        )}

        {assignError && (
          <p role="alert" className="text-red-400 text-xs font-bold">{assignError}</p>
        )}

        {supervisors && supervisors.length === 0 && (
          <p className="text-slate-400 text-xs">
            Todavía no hay supervisores, así que no se puede asignar ninguno a los asesores.{' '}
            <a href="#/admin/supervisors" className="text-teal-400 font-bold hover:underline">Crear supervisor</a>
          </p>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {displayedProducers.map(p => (
            <div key={p.id} className="bg-slate-900/40 border border-white/5 hover:border-teal-500/30 rounded-3xl p-6 space-y-4 transition-all duration-300 backdrop-blur-xl relative group">
              <div className="flex justify-between items-start">
                <div>
                  <span className="text-[10px] font-bold font-mono text-teal-400 uppercase tracking-widest px-2.5 py-1 bg-teal-500/10 rounded-full border border-teal-500/20 inline-block mb-2">
                    {p.producerCode}
                  </span>
                  <h3 className="text-lg font-bold text-white tracking-tight">{p.name}</h3>
                  <p className="text-xs text-slate-400">{p.email}</p>
                  {p.createdAt && (
                    <p className="text-[11px] text-slate-500 mt-0.5">
                      Alta: {new Date(p.createdAt).toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'America/Argentina/Buenos_Aires' })}
                    </p>
                  )}
                </div>
                <div className="flex items-start gap-2">
                  <span
                    className={`px-3 py-1 rounded-full text-[10px] font-bold uppercase border ${
                      p.status === 'active'
                        ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                        : 'bg-red-500/10 text-red-400 border-red-500/20'
                    }`}
                  >
                    {p.status === 'active' ? 'Activo' : 'Inactivo'}
                  </span>
                  {p.hasAccount && (
                    <>
                      <button
                        onClick={() => handleOpenEdit(p)}
                        className="p-1.5 bg-white/5 hover:bg-teal-500/20 text-teal-400 rounded-xl transition-colors border border-white/5"
                        title="Editar Datos"
                      >
                        <Pencil size={14} />
                      </button>
                      <button
                        onClick={() => setResetPasswordProducer(p)}
                        className="p-1.5 bg-white/5 hover:bg-amber-500/20 text-amber-500 rounded-xl transition-colors border border-white/5"
                        title="Restablecer Contraseña"
                      >
                        <Key size={14} />
                      </button>
                    </>
                  )}
                  <button
                    onClick={() => handleToggleAdvisorStatus(p)}
                    disabled={statusUpdatingId === p.id}
                    className={`p-1.5 rounded-xl transition-colors border border-white/5 disabled:opacity-50 ${
                      p.status === 'active'
                        ? 'bg-white/5 hover:bg-red-500/20 text-red-400'
                        : 'bg-white/5 hover:bg-emerald-500/20 text-emerald-400'
                    }`}
                    title={p.status === 'active' ? 'Desactivar Asesor' : 'Reactivar Asesor'}
                  >
                    {p.status === 'active' ? <Ban size={14} /> : <RotateCcw size={14} />}
                  </button>
                </div>
              </div>

              <div className="pt-3 border-t border-white/5 text-xs flex items-end justify-between gap-3">
                <div>
                  <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider block">Afiliados Traídos</span>
                  <span className="font-mono font-bold text-teal-400 text-lg">{p.totalAffiliatesReferred || 0}</span>
                </div>
                {p.status === 'active' && p.hasAccount && (
                  <div className="flex items-center gap-2 text-[10px] text-slate-400 font-bold uppercase tracking-wider">
                    <span id={`bot-leads-${p.id}`}>Recibe leads del bot</span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={p.receivesBotLeads === true}
                      aria-labelledby={`bot-leads-${p.id}`}
                      onClick={() => handleToggleBotLeads(p)}
                      disabled={botLeadsUpdatingId === p.id}
                      className={`relative inline-flex h-5 w-9 shrink-0 rounded-full border border-white/10 transition-colors disabled:opacity-50 ${
                        p.receivesBotLeads ? 'bg-teal-500' : 'bg-white/10'
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-3.5 w-3.5 rounded-full bg-white transition-transform ${
                          p.receivesBotLeads ? 'translate-x-4' : 'translate-x-0.5'
                        }`}
                      />
                    </button>
                  </div>
                )}
              </div>

              {p.hasAccount && supervisors && supervisors.length > 0 && p.id in supervisorByAdvisor && (
                <label className="block text-xs">
                  <span className="text-[10px] text-slate-500 font-bold uppercase tracking-wider block mb-1">Supervisor</span>
                  <select
                    aria-label={`Supervisor de ${p.name}`}
                    value={supervisorByAdvisor[p.id] ?? ''}
                    onChange={e => handleAssignSupervisor(p, e.target.value)}
                    className="w-full bg-slate-900/60 border border-white/10 rounded-xl px-3 py-2 text-white text-xs focus:outline-none focus:border-teal-500/50"
                  >
                    <option value="">Sin supervisor</option>
                    {supervisors.map(s => (
                      <option key={s.id} value={s.id}>{s.name}</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
          ))}
        </div>
      </div>

      {/* Modal Crear Productor */}
      {showModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-300">
          <div className="bg-[#0f172a] border border-white/10 rounded-3xl p-8 w-full max-w-md shadow-2xl relative space-y-6">
            <h3 className="text-xl font-bold text-white">Alta de Asesor Comercial / Productor</h3>
            <form onSubmit={handleSaveProducer} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Nombre:</label>
                  <input type="text" required value={firstName} onChange={e => setFirstName(e.target.value)} placeholder="Ej. Carlos" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Apellido:</label>
                  <input type="text" required value={lastName} onChange={e => setLastName(e.target.value)} placeholder="Ej. Gómez" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">N° DNI:</label>
                  <input type="text" required value={dni} onChange={e => setDni(e.target.value.replace(/\D/g, ''))} placeholder="Sin puntos" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">N° Celular:</label>
                  <input type="tel" required value={phone} onChange={e => setPhone(e.target.value)} placeholder="Ej. 3416123456" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Correo Personal:</label>
                <input type="email" required value={email} onChange={e => setEmail(e.target.value)} placeholder="Ej. carlos@gmail.com" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Código Único Comercial:</label>
                <input type="text" required value={code} onChange={e => setCode(e.target.value.toUpperCase())} placeholder="Ej. PROD-103" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Domicilio Particular:</label>
                <input type="text" required value={address} onChange={e => setAddress(e.target.value)} placeholder="Ej. Av. Pellegrini 1234, Rosario" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Contraseña Inicial Acceso Portal:</label>
                <input type="password" required value={password} onChange={e => setPassword(e.target.value)} placeholder="Ej. ClaveFuerte123" className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>

              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={() => setShowModal(false)} className="px-6 py-3 bg-white/5 text-slate-400 rounded-xl text-xs font-bold">Cancelar</button>
                <button type="submit" disabled={isSubmitting} className="px-6 py-3 bg-teal-500 text-slate-950 rounded-xl text-xs font-bold">{isSubmitting ? 'Guardando...' : 'Guardar Productor'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal Editar Asesor */}
      {editingProducer && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-300">
          <div className="bg-[#0f172a] border border-white/10 rounded-3xl p-8 w-full max-w-md shadow-2xl relative space-y-6">
            <h3 className="text-xl font-bold text-white">Editar Asesor: {editingProducer.name}</h3>
            <form onSubmit={handleUpdateProducer} className="space-y-4">
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Nombre:</label>
                  <input type="text" required value={editFirstName} onChange={e => setEditFirstName(e.target.value)} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Apellido:</label>
                  <input type="text" required value={editLastName} onChange={e => setEditLastName(e.target.value)} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">N° DNI:</label>
                  <input type="text" required value={editDni} onChange={e => setEditDni(e.target.value.replace(/\D/g, ''))} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
                <div>
                  <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">N° Celular:</label>
                  <input type="tel" required value={editPhone} onChange={e => setEditPhone(e.target.value)} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
                </div>
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Correo Personal:</label>
                <input type="email" required value={editEmail} onChange={e => setEditEmail(e.target.value)} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Domicilio Particular:</label>
                <input type="text" required value={editAddress} onChange={e => setEditAddress(e.target.value)} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>
              <div>
                <label className="text-[10px] font-bold text-slate-400 uppercase tracking-widest block mb-1">Código Único Comercial:</label>
                <input type="text" required value={editCode} onChange={e => setEditCode(e.target.value.toUpperCase())} className="w-full p-3 bg-white/5 border border-white/10 rounded-xl text-xs text-white" />
              </div>

              <div className="flex justify-end gap-3 pt-2">
                <button type="button" onClick={() => setEditingProducer(null)} className="px-6 py-3 bg-white/5 text-slate-400 rounded-xl text-xs font-bold">Cancelar</button>
                <button type="submit" disabled={isSubmittingEdit} className="px-6 py-3 bg-teal-500 text-slate-950 rounded-xl text-xs font-bold">{isSubmittingEdit ? 'Guardando...' : 'Guardar Cambios'}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Reset Password Modal */}
      {resetPasswordProducer && (
        <ResetPasswordModal
          userId={resetPasswordProducer.id}
          userName={resetPasswordProducer.name}
          userRole="advisor"
          onClose={() => setResetPasswordProducer(null)}
        />
      )}
    </div>
  );
};

export default ProducersAdmin;

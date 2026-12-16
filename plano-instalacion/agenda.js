/* Agenda de obras — shared module (window.NDAgenda).
 *
 * Used by plano-instalacion/index.html ("Esta semana" + Agenda/Novedades in each obra) and by
 * index.html (Panel Personal: "Mi semana" + "Requiere tu decisión"). Needs agenda.css.
 *
 * Database (already in Supabase, see the agenda migrations):
 *   rpc agenda_obras(p_desde, p_hasta)  all tasks in range (admin, supervisor, programacion, tecnico)
 *   rpc agenda_mia(p_desde, p_hasta)    tasks where the user's tecnico (user_profiles.tecnico_id) is assigned
 *   rpc novedades_direccion()           unresolved novedades that need dirección (admin, supervisor)
 *   rpc planos_tecnico_contenido(id)    plano HTML for every field role
 *   rpc campo_obras_list / review_obras_list   obras in progress + their revisiones
 *   rpc agenda_tecnicos()               técnicos for "¿Quién sos?" and the ABM (falls back to the
 *                                       cuadrilla_tecnicos view, which only admin/supervisor can read)
 *   tables obras_agenda, obras_agenda_asignados, obras_novedades (RLS decides who writes what)
 *
 * Shared accounts (user_profiles.tecnico_id null) pick "¿Quién sos?" once per device; the choice
 * is kept in localStorage and used to filter "lo mío" and as autor_nombre of the novedades.
 */
/* global manejarSesionExpirada */
(function () {
  'use strict';

  // ── CONSTANTS ─────────────────────────────────────────────────
  const ESTADOS = [
    ['programada', 'Programada'],
    ['en_curso', 'En curso'],
    ['bloqueada', 'Bloqueada'],
    ['cerrada', 'Cerrada'],
    ['reprogramada', 'Reprogramada'],
  ];
  const ESTADO_LBL = Object.fromEntries(ESTADOS);
  const TIPOS = [['obra', 'Obra'], ['reunion', 'Reunión'], ['viaje', 'Viaje'], ['control', 'Control'], ['otro', 'Otro']];
  const TIPO_LBL = Object.fromEntries(TIPOS);
  const TIPO_ICON = { obra: '🔧', reunion: '🤝', viaje: '🚐', control: '✅', otro: '📌' };
  const ROLES_ASIG = [['', '—'], ['responsable', 'Responsable'], ['equipo', 'Equipo'], ['seguimiento', 'Seguimiento']];
  const DIAS = ['Do', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá'];
  const WHO_KEY = 'nd-agenda-tecnico';
  const REV_NAME_KEY = 'nd-revisiones-nombre'; // name used by revisiones.html on the same device
  const UPCOMING_DAYS = 60;
  const TIPOS_CON_OBRA = ['obra', 'viaje']; // DB check: reunion/control/otro may go without obra

  // ── STATE ─────────────────────────────────────────────────────
  const cfg = { sb: null, base: '', role: null, fullName: '', tecnicoId: null, userId: null };
  const tasks = new Map();     // id -> v_obras_agenda row (everything loaded so far)
  const views = new Set();     // mounted views, reloaded after every change
  const novCache = new Map();  // filter key -> promise of novedades
  let tecnicosP = null, unitsP = null, upcomingP = null;

  // ── HELPERS ───────────────────────────────────────────────────
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const pad = n => String(n).padStart(2, '0');
  // `date` columns come as 'YYYY-MM-DD'; build local dates so Argentina (UTC-3) doesn't shift a day.
  function isoDate(d) { return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function parseISO(s) { const [y, m, d] = s.slice(0, 10).split('-').map(Number); return new Date(y, m - 1, d); }
  function addDays(iso, n) { const d = parseISO(iso); d.setDate(d.getDate() + n); return isoDate(d); }
  function todayISO() { return isoDate(new Date()); }
  function mondayOf(iso) { const d = parseISO(iso); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoDate(d); }
  function dm(iso) { const d = parseISO(iso); return pad(d.getDate()) + '/' + pad(d.getMonth() + 1); }
  function dayShort(iso) { const d = parseISO(iso); return DIAS[d.getDay()] + ' ' + d.getDate(); }
  function dayLong(iso) { return DIAS[parseISO(iso).getDay()] + ' ' + dm(iso); }
  function hhmm(t) { return t ? String(t).slice(0, 5) : ''; }
  function fmtWhen(ts) {
    return new Date(ts).toLocaleString('es-AR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }
  function niceName(n) {
    return String(n || '').toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  }
  function pgQuote(v) { return '"' + String(v).replace(/["\\]/g, '\\$&') + '"'; }

  const canEdit = () => ['admin', 'supervisor'].includes(cfg.role);
  const canEstado = () => canEdit() || cfg.role === 'programacion';
  const canResolve = () => ['admin', 'supervisor'].includes(cfg.role);

  function isAuthError(e) { return !!e && (e.code === 'PGRST301' || /JWT/i.test(e.message || '')); }
  function fail(e, msg) {
    console.error(msg, e);
    if (isAuthError(e) && typeof manejarSesionExpirada === 'function') { manejarSesionExpirada(); return; }
    toast(msg, 'error');
  }
  async function q(builder) {
    const { data, error } = await builder;
    if (error) throw error;
    return data;
  }

  let toastEl = null, toastT = null;
  function toast(msg, type) {
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.className = 'nda-toast'; document.body.appendChild(toastEl); }
    toastEl.textContent = msg;
    toastEl.className = 'nda-toast show' + (type ? ' ' + type : '');
    clearTimeout(toastT);
    toastT = setTimeout(() => { toastEl.className = 'nda-toast'; }, 3200);
  }

  // ── WHO AM I ──────────────────────────────────────────────────
  function readWho() {
    try { const v = JSON.parse(localStorage.getItem(WHO_KEY) || 'null'); return v && v.id ? v : null; } catch (e) { return null; }
  }
  function writeWho(t) {
    try {
      localStorage.setItem(WHO_KEY, JSON.stringify({ id: t.id, nombre: t.nombre }));
      localStorage.setItem(REV_NAME_KEY, niceName(t.nombre));
    } catch (e) { /* private mode: the choice lasts this page only */ }
    whoMemo = { id: t.id, nombre: t.nombre };
  }
  let whoMemo = null;
  const isShared = () => !cfg.tecnicoId;
  function me() {
    if (cfg.tecnicoId) return { id: cfg.tecnicoId, nombre: cfg.fullName, own: true };
    return readWho() || whoMemo;
  }
  function autorNombre() {
    if (!isShared()) return cfg.fullName;
    const w = me();
    return w ? niceName(w.nombre) : null;
  }

  // ── DATA ──────────────────────────────────────────────────────
  function loadTecnicos() {
    if (!tecnicosP) {
      tecnicosP = (async () => {
        const r = await cfg.sb.rpc('agenda_tecnicos');
        if (!r.error) return r.data || [];
        if (isAuthError(r.error)) throw r.error;
        // agenda_tecnicos() not installed yet: the view only answers admin/supervisor (RLS).
        return q(cfg.sb.from('cuadrilla_tecnicos').select('id,nombre,activo').order('nombre'));
      })().catch(e => { tecnicosP = null; throw e; });
    }
    return tecnicosP;
  }

  function loadUnits() {
    if (!unitsP) {
      unitsP = (async () => {
        const [a, b] = await Promise.all([cfg.sb.rpc('campo_obras_list'), cfg.sb.rpc('review_obras_list')]);
        if (a.error) throw a.error;
        const revTotal = {};
        (b.data || []).forEach(o => { if (o.codigo_obra) revTotal[o.codigo_obra] = o.total; });
        return (a.data || []).map(u => Object.assign({}, u, { rev_total: (u.codigo_obra && revTotal[u.codigo_obra]) || 0 }));
      })().catch(e => { unitsP = null; throw e; });
    }
    return unitsP;
  }
  function unitFor(t, units) {
    return (units || []).find(u => t.proyecto_id && u.proyecto_id === t.proyecto_id)
      || (units || []).find(u => t.codigo_obra && u.codigo_obra === t.codigo_obra)
      || null;
  }

  async function fetchRange(desde, hasta, mine) {
    const rows = await q(cfg.sb.rpc(mine ? 'agenda_mia' : 'agenda_obras', { p_desde: desde, p_hasta: hasta }));
    (rows || []).forEach(t => tasks.set(t.id, t));
    return rows || [];
  }
  function loadUpcoming() {
    if (!upcomingP) {
      const hoy = todayISO();
      upcomingP = fetchRange(hoy, addDays(hoy, UPCOMING_DAYS), false).catch(e => { upcomingP = null; throw e; });
    }
    return upcomingP;
  }

  function fetchNovedades(f, limit) {
    const ors = [];
    if (f.agenda_id) ors.push('agenda_id.eq.' + Number(f.agenda_id));
    if (f.proyecto_id) ors.push('proyecto_id.eq.' + Number(f.proyecto_id));
    if (f.codigo_obra) ors.push('codigo_obra.eq.' + pgQuote(f.codigo_obra));
    if (!ors.length) return Promise.resolve([]);
    const key = ors.join(',') + '|' + (limit || 20);
    if (!novCache.has(key)) {
      novCache.set(key, q(cfg.sb.from('obras_novedades').select('*').or(ors.join(','))
        .order('fecha', { ascending: false }).limit(limit || 20))
        .catch(e => { novCache.delete(key); throw e; }));
    }
    return novCache.get(key);
  }

  function refreshAll() {
    upcomingP = null;
    novCache.clear();
    views.forEach(v => {
      if (!v.el.isConnected) { views.delete(v); return; }
      v.reload();
    });
  }
  function rerenderAll() {
    views.forEach(v => { if (v.el.isConnected) v.render(); else views.delete(v); });
  }

  // ── SHEET (dialog) ────────────────────────────────────────────
  function sheet(title, subtitle, opts) {
    opts = opts || {};
    const dlg = document.createElement('dialog');
    dlg.className = 'nda-sheet';
    dlg.innerHTML =
      '<div class="nda-sheet-head"><h3>' + esc(title) + (subtitle ? '<small>' + esc(subtitle) + '</small>' : '') + '</h3>' +
      '<button type="button" class="nda-btn ghost nda-sheet-close" aria-label="Cerrar">×</button></div>' +
      '<div class="nda-sheet-body"></div>';
    document.body.appendChild(dlg);
    const close = () => { try { dlg.close(); } catch (e) { dlg.remove(); } };
    dlg.querySelector('.nda-sheet-close').addEventListener('click', close);
    dlg.addEventListener('close', () => dlg.remove());
    if (opts.backdropClose !== false) dlg.addEventListener('click', e => { if (e.target === dlg) close(); });
    try { dlg.showModal(); } catch (e) { dlg.setAttribute('open', ''); }
    return { dlg, body: dlg.querySelector('.nda-sheet-body'), close };
  }

  async function askWho() {
    let list;
    try { list = (await loadTecnicos()).filter(t => t.activo); } catch (e) { fail(e, 'No se pudo cargar la lista de técnicos.'); return null; }
    return new Promise(resolve => {
      const s = sheet('¿Quién sos?', 'Se guarda en este celular. Lo podés cambiar cuando quieras.');
      let picked = null;
      s.body.innerHTML = list.length
        ? '<div class="nda-asig" style="max-height:none">' + list.map(t =>
            '<button type="button" class="nda-btn block" data-pick="' + esc(t.id) + '">' + esc(niceName(t.nombre)) + '</button>').join('') + '</div>'
        : '<div class="nda-empty">Con esta cuenta no se puede leer la lista de técnicos todavía. Avisale a Agustín.</div>';
      s.body.addEventListener('click', e => {
        const b = e.target.closest('[data-pick]');
        if (!b) return;
        picked = list.find(t => t.id === b.dataset.pick) || null;
        if (picked) writeWho(picked);
        s.close();
      });
      s.dlg.addEventListener('close', () => { if (picked) rerenderAll(); resolve(picked); });
    });
  }

  // ── TASK CARD ─────────────────────────────────────────────────
  function obraLabel(t) {
    return t.obra_nombre || t.py_numero || t.codigo_obra || TIPO_LBL[t.tipo] || 'Tarea';
  }
  function whenLabel(t) {
    let s = t.fecha_desde === t.fecha_hasta ? dayLong(t.fecha_desde) : dayLong(t.fecha_desde) + ' → ' + dayLong(t.fecha_hasta);
    if (t.hora_inicio) s += ' · ' + hhmm(t.hora_inicio) + (t.hora_fin ? '–' + hhmm(t.hora_fin) : '');
    return s;
  }
  function peopleHtml(t, hideMine) {
    const resp = (t.responsables || []).map(n => '<span class="resp">' + esc(niceName(n)) + '</span>');
    const eq = (t.equipo || []).map(n => esc(niceName(n)));
    const parts = [];
    if (resp.length) parts.push((resp.length > 1 ? 'Responsables: ' : 'Responsable: ') + resp.join(', '));
    if (eq.length) parts.push('Equipo: ' + eq.join(', '));
    const m = me();
    const mine = !hideMine && m && (t.tecnico_ids || []).includes(m.id);
    if (!parts.length && !mine) return '<div class="nda-people">Sin responsable asignado</div>';
    return '<div class="nda-people">' + parts.join(' · ') + (mine ? (parts.length ? ' · ' : '') + '<span class="me">Estás en esta tarea</span>' : '') + '</div>';
  }
  function taskCard(t, ctx) {
    ctx = ctx || {};
    const st = t.estado || 'programada';
    const pyExtra = t.py_numero && t.obra_nombre ? ' · ' + t.py_numero : '';
    let bar = '';
    if (ctx.monday) {
      const hoy = todayISO();
      bar = '<div class="nda-bar6" aria-hidden="true">' + [0, 1, 2, 3, 4, 5].map(i => {
        const d = addDays(ctx.monday, i);
        const on = t.fecha_desde <= d && t.fecha_hasta >= d;
        return '<span class="' + (on ? 'on' : '') + (d === hoy ? ' today' : '') + '">' + DIAS[(i + 1) % 7] + '</span>';
      }).join('') + '</div>';
    }
    const unit = unitFor(t, ctx.units);
    const acts = [];
    if (t.plano_id) acts.push('<button type="button" class="nda-btn" data-act="plano" data-id="' + t.plano_id + '">Ver plano' + (t.plano_version ? ' v' + t.plano_version : '') + '</button>');
    const nOpen = Number(t.novedades_abiertas) || 0;
    acts.push('<button type="button" class="nda-btn' + (nOpen ? ' has-open' : '') + '" data-act="nov" data-id="' + t.id + '">Novedades <span class="n">(' + nOpen + ')</span></button>');
    if (unit && (unit.revs_abiertas > 0 || unit.rev_total > 0)) {
      acts.push('<a class="nda-btn" href="' + esc(cfg.base) + 'revisiones.html#obra=' + encodeURIComponent(unit.clave) + '&t=revisiones">Revisión de obra' +
        (unit.revs_abiertas ? ' <span class="n">(' + unit.revs_abiertas + ')</span>' : '') + '</a>');
    }
    if (canEstado()) acts.push('<button type="button" class="nda-btn ghost" data-act="manage" data-id="' + t.id + '">' + (canEdit() ? 'Gestionar' : 'Cambiar estado') + '</button>');
    return '' +
      '<article class="nda-card st-' + esc(st) + '">' +
        '<div class="nda-card-top">' +
          '<span class="nda-obra">' + (t.prioridad ? '<span class="flag" title="Prioridad">⚑</span>' : '') +
            (TIPO_ICON[t.tipo] || '') + ' ' + esc(obraLabel(t)) + esc(pyExtra) + '</span>' +
          '<span class="nda-st st-' + esc(st) + '">' + esc(ESTADO_LBL[st] || st) + '</span>' +
        '</div>' +
        '<h3 class="nda-title">' + esc(t.titulo) + '</h3>' +
        '<div class="nda-meta">' + esc(whenLabel(t)) + (t.lugar ? ' · 📍 ' + esc(t.lugar) : '') + '</div>' +
        (t.detalle ? '<div class="nda-detail">' + esc(t.detalle) + '</div>' : '') +
        bar +
        peopleHtml(t, ctx.hideMine) +
        '<div class="nda-actions">' + acts.join('') + '</div>' +
      '</article>';
  }
  function sortTasks(rows) {
    const closed = t => (t.estado === 'cerrada' || t.estado === 'reprogramada') ? 1 : 0;
    return rows.slice().sort((a, b) =>
      closed(a) - closed(b) || a.fecha_desde.localeCompare(b.fecha_desde) || (b.prioridad - a.prioridad) || (a.id - b.id));
  }

  // ── WEEK VIEW ─────────────────────────────────────────────────
  // opts.mode: 'all' (Esta semana, everybody) | 'mine' (Mi semana)
  // opts.title, opts.mineToggle (show "Todo el equipo / Lo mío" chips in 'all' mode)
  function mountWeek(el, opts) {
    opts = Object.assign({ mode: 'all', title: 'Esta semana', mineToggle: false }, opts || {});
    el.classList.add('nda');
    const v = {
      el, monday: mondayOf(todayISO()), day: 'all', onlyMine: opts.mode === 'mine',
      rows: null, units: [], error: false, seq: 0,
    };
    const useMia = () => opts.mode === 'mine' && !isShared();

    v.reload = async function () {
      const seq = ++v.seq;
      v.rows = null; v.error = false;
      v.render();
      try {
        const [rows, units] = await Promise.all([
          fetchRange(v.monday, addDays(v.monday, 5), useMia()),
          loadUnits().catch(e => { console.error('loadUnits', e); return []; }),
        ]);
        if (seq !== v.seq) return;
        v.rows = rows; v.units = units;
      } catch (e) {
        if (seq !== v.seq) return;
        v.error = true;
        fail(e, 'No se pudo cargar la agenda.');
      }
      v.render();
    };

    v.render = function () {
      const sat = addDays(v.monday, 5);
      const thisMonday = mondayOf(todayISO());
      const hoy = todayISO();
      const m = me();
      let html = '' +
        '<div class="nda-head">' +
          '<h2>' + esc(opts.title) + '<small>' + esc(dayLong(v.monday) + ' al ' + dayLong(sat)) + '</small></h2>' +
          '<div class="nda-nav">' +
            '<button type="button" class="nda-btn" data-wk="prev" aria-label="Semana anterior">‹</button>' +
            (v.monday !== thisMonday ? '<button type="button" class="nda-btn today" data-wk="today">Hoy</button>' : '') +
            '<button type="button" class="nda-btn" data-wk="next" aria-label="Semana siguiente">›</button>' +
          '</div>' +
        '</div>';

      const tools = [];
      if (canEdit()) tools.push('<button type="button" class="nda-btn primary" data-wk="new">+ Nueva tarea</button>');
      tools.push('<button type="button" class="nda-btn" data-wk="novnew">+ Cargar novedad</button>');
      html += '<div class="nda-tools">' + tools.join('') + '</div>';

      if (opts.mineToggle) {
        html += '<div class="nda-chips" role="group" aria-label="Filtro">' +
          '<button type="button" class="nda-chip' + (!v.onlyMine ? ' on' : '') + '" data-wk="mine0">Todo el equipo</button>' +
          '<button type="button" class="nda-chip' + (v.onlyMine ? ' on' : '') + '" data-wk="mine1">Lo mío' + (m ? ' · ' + esc(niceName(m.nombre)) : '') + '</button>' +
        '</div>';
      }
      if (v.onlyMine && isShared()) {
        html += m
          ? '<div class="nda-who"><span>Viendo la semana de <b>' + esc(niceName(m.nombre)) + '</b></span><button type="button" class="nda-btn ghost" data-wk="who">Cambiar</button></div>'
          : '<div class="nda-who"><span>Esta cuenta es compartida. Elegí quién sos para ver tu semana.</span><button type="button" class="nda-btn primary" data-wk="who">¿Quién sos?</button></div>';
      }

      if (v.rows === null) { el.innerHTML = html + (v.error ? '<div class="nda-empty">No se pudo cargar la agenda. <button type="button" class="nda-btn" data-wk="retry">Reintentar</button></div>' : '<div class="nda-loading">Cargando agenda…</div>'); return; }

      let rows = v.rows;
      if (v.onlyMine && !useMia()) rows = m ? rows.filter(t => (t.tecnico_ids || []).includes(m.id)) : [];
      const days = [0, 1, 2, 3, 4, 5].map(i => addDays(v.monday, i));
      const inDay = (t, d) => t.fecha_desde <= d && t.fecha_hasta >= d;
      if (v.day !== 'all' && !days.includes(v.day)) v.day = 'all';
      html += '<div class="nda-chips" role="group" aria-label="Día">' +
        '<button type="button" class="nda-chip' + (v.day === 'all' ? ' on' : '') + '" data-day="all">Semana<b>' + rows.length + '</b></button>' +
        days.map(d => {
          const n = rows.filter(t => inDay(t, d)).length;
          return '<button type="button" class="nda-chip' + (v.day === d ? ' on' : '') + (d === hoy ? ' today' : '') + '" data-day="' + d + '">' + esc(dayShort(d)) + '<b>' + n + '</b></button>';
        }).join('') + '</div>';

      const shown = sortTasks(v.day === 'all' ? rows : rows.filter(t => inDay(t, v.day)));
      if (!shown.length) {
        const why = v.onlyMine && isShared() && !m ? '' :
          v.day === 'all' ? 'No hay tareas cargadas para esta semana.' : 'No hay tareas para ' + dayLong(v.day) + '.';
        html += why ? '<div class="nda-empty">' + esc(why) + '</div>' : '';
      } else {
        html += shown.map(t => taskCard(t, { monday: v.monday, units: v.units, hideMine: v.onlyMine })).join('');
      }
      el.innerHTML = html;
    };

    el.addEventListener('click', async e => {
      const b = e.target.closest('[data-wk],[data-day]');
      if (!b || !el.contains(b)) return;
      if (b.dataset.day) { v.day = b.dataset.day; v.render(); return; }
      switch (b.dataset.wk) {
        case 'prev': v.monday = addDays(v.monday, -7); v.day = 'all'; v.reload(); break;
        case 'next': v.monday = addDays(v.monday, 7); v.day = 'all'; v.reload(); break;
        case 'today': v.monday = mondayOf(todayISO()); v.day = 'all'; v.reload(); break;
        case 'retry': v.reload(); break;
        case 'mine0': v.onlyMine = false; v.render(); break;
        case 'mine1':
          v.onlyMine = true;
          if (!me()) { v.render(); await askWho(); }
          v.render();
          break;
        case 'who': await askWho(); break;
        case 'new': openTaskForm(null, { defaultDate: v.day !== 'all' ? v.day : (v.monday === mondayOf(todayISO()) ? todayISO() : v.monday) }); break;
        case 'novnew': openNovedadForm({}); break;
      }
    });

    views.add(v);
    v.reload();
    return v;
  }

  // ── OBRA SECTION (ficha del plano) ────────────────────────────
  // target: { proyecto_id, codigo_obra, label }
  function mountObra(el, target) {
    el.classList.add('nda');
    const v = { el };
    const match = t => (target.proyecto_id && t.proyecto_id === target.proyecto_id) ||
      (target.codigo_obra && t.codigo_obra === target.codigo_obra);
    v.render = function () { v.reload(); };
    v.reload = async function () {
      el.innerHTML =
        '<div class="nda-section-title">Agenda</div><div data-part="agenda"><div class="nda-loading">Cargando…</div></div>' +
        '<div class="nda-section-title">Novedades</div>' +
        '<button type="button" class="nda-btn primary block" data-ob="novnew">+ Cargar novedad</button>' +
        '<div data-part="nov"><div class="nda-loading">Cargando…</div></div>';
      const agEl = el.querySelector('[data-part="agenda"]');
      const novEl = el.querySelector('[data-part="nov"]');
      const [up, units, novs] = await Promise.allSettled([
        loadUpcoming(), loadUnits(), fetchNovedades({ proyecto_id: target.proyecto_id, codigo_obra: target.codigo_obra }, 20),
      ]);
      if (!el.isConnected) return;
      if (up.status === 'fulfilled') {
        const mine = sortTasks(up.value.filter(match));
        agEl.innerHTML = mine.length
          ? mine.map(t => taskCard(t, { units: units.status === 'fulfilled' ? units.value : [] })).join('')
          : '<div class="nda-empty">No hay tareas programadas para esta obra en los próximos ' + UPCOMING_DAYS + ' días.</div>';
      } else {
        agEl.innerHTML = '<div class="nda-empty">No se pudo cargar la agenda.</div>';
        console.error('mountObra agenda', up.reason);
      }
      if (novs.status === 'fulfilled') {
        novEl.innerHTML = novs.value.length ? novs.value.map(n => novItem(n)).join('') : '<div class="nda-empty">Todavía no hay novedades de esta obra.</div>';
      } else {
        novEl.innerHTML = '<div class="nda-empty">No se pudieron cargar las novedades.</div>';
        console.error('mountObra novedades', novs.reason);
      }
    };
    el.addEventListener('click', e => {
      const b = e.target.closest('[data-ob]');
      if (b && b.dataset.ob === 'novnew') openNovedadForm({ preset: target });
    });
    views.add(v);
    v.reload();
    return v;
  }

  // ── NOVEDADES ─────────────────────────────────────────────────
  function novItem(n, opts) {
    opts = opts || {};
    const tags = [];
    if (n.requiere_direccion && !n.resuelto) tags.push('<span class="nda-nov-tag dir">⚑ Necesita a Agustín / dirección</span>');
    if (n.resuelto) tags.push('<span class="nda-nov-tag ok">✓ Resuelta' + (n.resuelto_en ? ' · ' + esc(fmtWhen(n.resuelto_en)) : '') + '</span>');
    const t = n.agenda_id && tasks.get(n.agenda_id);
    const ctx = opts.showObra ? (n.obra_nombre || n.codigo_obra || '') : (t ? t.titulo : '');
    return '' +
      '<div class="nda-nov" data-nov="' + n.id + '">' +
        '<div class="nda-nov-meta"><b>' + esc(n.autor_nombre || '—') + '</b> · ' + esc(fmtWhen(n.fecha)) + (ctx ? ' · ' + esc(ctx) : '') + '</div>' +
        '<div class="nda-nov-txt">' + esc(n.texto) + '</div>' +
        tags.join('') +
        (n.respuesta ? '<div class="nda-nov-resp">' + esc(n.respuesta) + '</div>' : '') +
        (canResolve() && !n.resuelto ? '<div class="nda-resolve" data-slot="resolve"><button type="button" class="nda-btn" data-nv="resolve" data-id="' + n.id + '">Responder y marcar resuelta</button></div>' : '') +
      '</div>';
  }

  // "Responder y marcar resuelta" works wherever a novedad is listed (sheet, obra, decisiones).
  document.addEventListener('click', async e => {
    const b = e.target.closest('[data-nv]');
    if (!b) return;
    const box = b.closest('.nda-nov');
    if (b.dataset.nv === 'resolve') {
      const slot = box.querySelector('[data-slot="resolve"]');
      slot.innerHTML =
        '<textarea class="nda-textarea" placeholder="Respuesta (opcional): qué se decidió"></textarea>' +
        '<button type="button" class="nda-btn primary" data-nv="resolve-ok" data-id="' + b.dataset.id + '">Marcar resuelta</button>';
      slot.querySelector('textarea').focus();
    } else if (b.dataset.nv === 'resolve-ok') {
      const respuesta = box.querySelector('textarea').value.trim() || null;
      b.disabled = true; b.textContent = 'Guardando…';
      try {
        const rows = await q(cfg.sb.from('obras_novedades')
          .update({ resuelto: true, resuelto_en: new Date().toISOString(), resuelto_por: cfg.userId, respuesta })
          .eq('id', Number(b.dataset.id)).select('id'));
        if (!rows || !rows.length) throw new Error('Sin permiso para resolver');
        toast('Novedad resuelta', 'ok');
        refreshAll();
        const dlgView = box.closest('dialog');
        if (dlgView && dlgView._ndaReload) dlgView._ndaReload();
      } catch (err) {
        b.disabled = false; b.textContent = 'Marcar resuelta';
        fail(err, 'No se pudo marcar como resuelta.');
      }
    }
  });

  function openNovedadesSheet(t) {
    const target = { agenda_id: t.id, proyecto_id: t.proyecto_id, codigo_obra: t.codigo_obra };
    const s = sheet('Novedades', obraLabel(t) + ' · ' + t.titulo);
    s.body.innerHTML =
      '<button type="button" class="nda-btn primary block" data-sh="add">+ Cargar novedad</button>' +
      '<div class="nda-section-title" style="margin-top:16px">Últimas novedades de la obra</div>' +
      '<div data-part="list"><div class="nda-loading">Cargando…</div></div>';
    const listEl = s.body.querySelector('[data-part="list"]');
    const load = async () => {
      try {
        const rows = await fetchNovedades(target, 20);
        listEl.innerHTML = rows.length ? rows.map(n => novItem(n)).join('') : '<div class="nda-empty">Todavía no hay novedades.</div>';
      } catch (e) {
        listEl.innerHTML = '<div class="nda-empty">No se pudieron cargar las novedades.</div>';
        console.error('novedades', e);
      }
    };
    s.dlg._ndaReload = load;
    s.body.addEventListener('click', e => {
      if (e.target.closest('[data-sh="add"]')) openNovedadForm({ preset: Object.assign({ task: t }, target), onSaved: load });
    });
    load();
  }

  function obraOptions(units, preset) {
    const out = [];
    const seen = new Set();
    const keyOf = o => o.proyecto_id ? 'p' + o.proyecto_id : (o.codigo_obra ? 'o' + o.codigo_obra : '');
    const push = o => { const k = keyOf(o); if (!k || seen.has(k)) return; seen.add(k); out.push(Object.assign({ key: k }, o)); };
    (units || []).forEach(u => push({
      proyecto_id: u.proyecto_id || null, codigo_obra: u.codigo_obra || null,
      label: u.numero ? u.numero + ' · ' + u.nombre : [u.codigo_obra, u.nombre].filter(Boolean).join(' · '),
    }));
    tasks.forEach(t => push({ proyecto_id: t.proyecto_id || null, codigo_obra: t.codigo_obra || null, label: [t.py_numero, t.obra_nombre || t.codigo_obra].filter(Boolean).join(' · ') }));
    out.sort((a, b) => a.label.localeCompare(b.label, 'es'));
    if (preset && (preset.proyecto_id || preset.codigo_obra)) {
      const k = keyOf(preset);
      const i = out.findIndex(o => o.key === k);
      const pre = i >= 0 ? out.splice(i, 1)[0] : Object.assign({ key: k }, preset, { label: preset.label || (preset.task ? obraLabel(preset.task) : k) });
      out.unshift(pre);
    }
    return out;
  }

  async function openNovedadForm(opts) {
    opts = opts || {};
    const preset = opts.preset || null;
    let autor = autorNombre();
    if (!autor) { const w = await askWho(); if (!w) return; autor = autorNombre(); }
    const task = preset && preset.task;
    const s = sheet('Nueva novedad', 'Carga: ' + autor, { backdropClose: false });
    s.body.innerHTML = '<div class="nda-loading">Cargando obras…</div>';
    let units = [];
    try { units = await loadUnits(); } catch (e) { console.error('loadUnits', e); }
    const options = obraOptions(units, preset);
    const taskOnly = task && !task.proyecto_id && !task.codigo_obra; // e.g. "Cierre semanal": no obra
    s.body.innerHTML =
      (task ? '<div class="nda-who" style="margin-bottom:12px"><span>Tarea: <b>' + esc(task.titulo) + '</b></span></div>' : '') +
      '<div class="nda-field"><label for="nda-nv-obra">Obra</label><select class="nda-select" id="nda-nv-obra">' +
        (taskOnly ? '<option value="">Sin obra (solo esta tarea)</option>' : (preset && (preset.proyecto_id || preset.codigo_obra) ? '' : '<option value="">— Elegí la obra —</option>')) +
        options.map(o => '<option value="' + esc(o.key) + '">' + esc(o.label) + '</option>').join('') +
      '</select></div>' +
      '<div class="nda-field"><label for="nda-nv-txt">¿Qué pasó?</label>' +
        '<textarea class="nda-textarea" id="nda-nv-txt" placeholder="Qué pasó, qué falta, qué se necesita…"></textarea></div>' +
      '<label class="nda-check warn"><input type="checkbox" id="nda-nv-dir"> Necesita a Agustín / dirección</label>' +
      '<div class="nda-sheet-foot"><button type="button" class="nda-btn primary block" id="nda-nv-save">Guardar novedad</button></div>';
    const sel = s.body.querySelector('#nda-nv-obra');
    const txt = s.body.querySelector('#nda-nv-txt');
    const btn = s.body.querySelector('#nda-nv-save');
    if (!task) setTimeout(() => (preset ? txt : sel).focus(), 50); else setTimeout(() => txt.focus(), 50);
    btn.addEventListener('click', async () => {
      const texto = txt.value.trim();
      if (!texto) { toast('Escribí la novedad.', 'error'); txt.focus(); return; }
      const opt = options.find(o => o.key === sel.value) || null;
      if (!opt && !taskOnly) { toast('Elegí la obra.', 'error'); sel.focus(); return; }
      // agenda_id only while the novedad stays on the task's own obra.
      const sameObra = task && (taskOnly ? !opt : (opt && opt.key === options[0].key));
      const row = {
        texto,
        autor_nombre: autor,
        requiere_direccion: s.body.querySelector('#nda-nv-dir').checked,
        agenda_id: sameObra ? task.id : null,
        proyecto_id: opt ? opt.proyecto_id : null,
        codigo_obra: opt ? opt.codigo_obra : null,
      };
      btn.disabled = true; btn.textContent = 'Guardando…';
      try {
        await q(cfg.sb.from('obras_novedades').insert(row));
        s.close();
        toast(row.requiere_direccion ? 'Novedad cargada. Le llega un aviso a Agustín.' : 'Novedad cargada.', 'ok');
        refreshAll();
        if (opts.onSaved) opts.onSaved();
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Guardar novedad';
        fail(e, 'No se pudo guardar la novedad. Revisá la señal y probá de nuevo.');
      }
    });
  }

  // ── REQUIERE TU DECISIÓN ──────────────────────────────────────
  function mountDecisiones(el, opts) {
    opts = opts || {};
    el.classList.add('nda');
    const v = { el };
    v.render = () => v.reload();
    v.reload = async function () {
      el.innerHTML = '<div class="nda-loading">Cargando…</div>';
      try {
        const rows = await q(cfg.sb.rpc('novedades_direccion'));
        if (opts.countEl) opts.countEl.textContent = rows.length ? rows.length + ' pendiente' + (rows.length === 1 ? '' : 's') : '';
        el.innerHTML = rows.length
          ? rows.map(n => novItem(Object.assign({ requiere_direccion: true, resuelto: false }, n), { showObra: true })).join('')
          : '<div class="nda-empty">Nada pendiente. Cuando alguien marque "Necesita a Agustín" en una novedad, aparece acá.</div>';
      } catch (e) {
        el.innerHTML = '<div class="nda-empty">No se pudieron cargar las novedades pendientes.</div>';
        console.error('novedades_direccion', e);
      }
    };
    views.add(v);
    v.reload();
    return v;
  }

  // ── PLANO ─────────────────────────────────────────────────────
  // Same strategy as plano-instalacion/index.html: document in a new tab, same origin as the portal.
  async function openPlano(planoId) {
    const win = window.open('', '_blank');
    try {
      const rows = await q(cfg.sb.rpc('planos_tecnico_contenido', { p_plano_id: Number(planoId) }));
      const row = rows && rows[0];
      if (!row) throw new Error('Plano no disponible');
      let html;
      if (row.html) html = row.html;
      else if (row.storage_path && row.storage_path.startsWith('http')) { win.location.href = row.storage_path; return; }
      else if (row.storage_path) {
        const { data, error } = await cfg.sb.storage.from('planos-instalacion').createSignedUrl(row.storage_path, 300);
        if (error) throw error;
        // Storage serves signed URLs with a non-HTML Content-Type; fetch and write it.
        const res = await fetch(data.signedUrl);
        if (!res.ok) throw new Error('No se pudo descargar el plano');
        html = await res.text();
      } else throw new Error('Plano sin contenido');
      win.document.open(); win.document.write(html); win.document.close();
    } catch (e) {
      if (win) win.close();
      fail(e, 'No se pudo abrir el plano.');
    }
  }

  // ── MANAGE: estado / editar / duplicar / eliminar ─────────────
  function openManage(t) {
    const s = sheet(t.titulo, obraLabel(t) + ' · ' + whenLabel(t));
    let html = '<div class="nda-label">Estado</div><div class="nda-estados">' +
      ESTADOS.map(([k, l]) => '<button type="button" class="nda-btn' + (t.estado === k ? ' on' : '') + '" data-st="' + k + '">' + esc(l) + '</button>').join('') +
      '</div>';
    if (canEdit()) {
      html += '<div class="nda-sheet-foot">' +
        '<button type="button" class="nda-btn block" data-mg="edit">Editar tarea</button>' +
        '<button type="button" class="nda-btn block" data-mg="dup">Duplicar a la semana siguiente</button>' +
        '<button type="button" class="nda-btn block" data-mg="dupedit">Duplicar y editar…</button>' +
        '<button type="button" class="nda-btn danger block" data-mg="del">Eliminar</button>' +
      '</div>';
    }
    s.body.innerHTML = html;
    s.body.addEventListener('click', async e => {
      const st = e.target.closest('[data-st]');
      const mg = e.target.closest('[data-mg]');
      if (st) {
        if (st.dataset.st === t.estado) return;
        st.disabled = true;
        try {
          const rows = await q(cfg.sb.from('obras_agenda').update({ estado: st.dataset.st }).eq('id', t.id).select('id'));
          if (!rows || !rows.length) throw new Error('Sin permiso para cambiar el estado');
          s.close();
          toast('Estado: ' + ESTADO_LBL[st.dataset.st], 'ok');
          refreshAll();
        } catch (err) { st.disabled = false; fail(err, 'No se pudo cambiar el estado.'); }
        return;
      }
      if (!mg) return;
      if (mg.dataset.mg === 'edit') { s.close(); openTaskForm(t); }
      else if (mg.dataset.mg === 'dupedit') { s.close(); openTaskForm(t, { duplicate: true }); }
      else if (mg.dataset.mg === 'dup') {
        mg.disabled = true;
        try { await duplicateNextWeek(t); s.close(); } catch (err) { mg.disabled = false; fail(err, 'No se pudo duplicar.'); }
      } else if (mg.dataset.mg === 'del') {
        if (!confirm('¿Eliminar "' + t.titulo + '"? Las novedades de la tarea quedan en la obra.')) return;
        try {
          await q(cfg.sb.from('obras_agenda').delete().eq('id', t.id));
          tasks.delete(t.id);
          s.close(); toast('Tarea eliminada', 'ok'); refreshAll();
        } catch (err) { fail(err, 'No se pudo eliminar.'); }
      }
    });
  }

  async function duplicateNextWeek(t) {
    const [raw, asig] = await Promise.all([
      q(cfg.sb.from('obras_agenda').select('*').eq('id', t.id).single()),
      q(cfg.sb.from('obras_agenda_asignados').select('tecnico_id,rol').eq('agenda_id', t.id)),
    ]);
    const row = taskRowFrom(raw);
    row.fecha_desde = addDays(raw.fecha_desde, 7);
    row.fecha_hasta = addDays(raw.fecha_hasta, 7);
    row.estado = 'programada';
    const created = await q(cfg.sb.from('obras_agenda').insert(row).select('id').single());
    if (asig.length) await q(cfg.sb.from('obras_agenda_asignados').insert(asig.map(a => ({ agenda_id: created.id, tecnico_id: a.tecnico_id, rol: a.rol }))));
    toast('Duplicada a la semana del ' + dm(mondayOf(row.fecha_desde)), 'ok');
    refreshAll();
  }
  function taskRowFrom(raw) {
    return {
      tipo: raw.tipo, titulo: raw.titulo, detalle: raw.detalle, lugar: raw.lugar,
      fecha_desde: raw.fecha_desde, fecha_hasta: raw.fecha_hasta, hora_inicio: raw.hora_inicio, hora_fin: raw.hora_fin,
      prioridad: !!raw.prioridad, estado: raw.estado, codigo_obra: raw.codigo_obra, proyecto_id: raw.proyecto_id,
    };
  }

  async function openTaskForm(t, o) {
    o = o || {};
    if (!canEdit()) return;
    const editing = !!t && !o.duplicate;
    const s = sheet(editing ? 'Editar tarea' : (o.duplicate ? 'Duplicar tarea' : 'Nueva tarea'), t ? t.titulo : '', { backdropClose: false });
    s.body.innerHTML = '<div class="nda-loading">Cargando…</div>';
    let raw = null, asig = [], tecs = [], units = [];
    try {
      const [r, a, tc, un] = await Promise.all([
        t ? q(cfg.sb.from('obras_agenda').select('*').eq('id', t.id).single()) : Promise.resolve(null),
        t ? q(cfg.sb.from('obras_agenda_asignados').select('tecnico_id,rol').eq('agenda_id', t.id)) : Promise.resolve([]),
        loadTecnicos(),
        loadUnits().catch(() => []),
      ]);
      raw = r; asig = a || []; tecs = tc || []; units = un || [];
    } catch (e) { s.close(); fail(e, 'No se pudo abrir la tarea.'); return; }

    const base = raw ? taskRowFrom(raw) : {
      tipo: 'obra', titulo: '', detalle: '', lugar: '', fecha_desde: o.defaultDate || todayISO(), fecha_hasta: o.defaultDate || todayISO(),
      hora_inicio: null, hora_fin: null, prioridad: false, estado: 'programada', codigo_obra: null, proyecto_id: null,
    };
    if (o.duplicate) { base.fecha_desde = addDays(base.fecha_desde, 7); base.fecha_hasta = addDays(base.fecha_hasta, 7); base.estado = 'programada'; }

    const assignedRole = new Map(asig.map(a => [a.tecnico_id, a.rol]));
    const inTasks = new Set();
    tasks.forEach(x => (x.tecnico_ids || []).forEach(id => inTasks.add(id)));
    const people = tecs.filter(x => x.activo || assignedRole.has(x.id) || inTasks.has(x.id) || x.id === cfg.tecnicoId);

    const obraOpts = obraOptions(units, null);
    const curKey = base.proyecto_id ? 'p' + base.proyecto_id : (base.codigo_obra ? 'o' + base.codigo_obra : '');
    if (curKey && !obraOpts.some(x => x.key === curKey)) {
      obraOpts.unshift({ key: curKey, proyecto_id: base.proyecto_id, codigo_obra: base.proyecto_id ? null : base.codigo_obra, label: t ? obraLabel(t) : curKey });
    }

    const opt = (v, l, cur) => '<option value="' + esc(v) + '"' + (v === cur ? ' selected' : '') + '>' + esc(l) + '</option>';
    s.body.innerHTML =
      '<div class="nda-row2">' +
        '<div class="nda-field"><label>Tipo</label><select class="nda-select" name="tipo">' + TIPOS.map(([k, l]) => opt(k, l, base.tipo)).join('') + '</select></div>' +
        '<div class="nda-field"><label>Estado</label><select class="nda-select" name="estado">' + ESTADOS.map(([k, l]) => opt(k, l, base.estado)).join('') + '</select></div>' +
      '</div>' +
      '<div class="nda-field"><label>Obra</label><select class="nda-select" name="obra">' + opt('', 'Sin obra', curKey) + obraOpts.map(x => opt(x.key, x.label, curKey)).join('') + '</select></div>' +
      '<div class="nda-field"><label>Título</label><input class="nda-input" name="titulo" maxlength="160" value="' + esc(base.titulo) + '" placeholder="Ej.: Canalización y pases de planta baja"></div>' +
      '<div class="nda-row2">' +
        '<div class="nda-field"><label>Desde</label><input class="nda-input" type="date" name="fecha_desde" value="' + esc(base.fecha_desde) + '"></div>' +
        '<div class="nda-field"><label>Hasta</label><input class="nda-input" type="date" name="fecha_hasta" value="' + esc(base.fecha_hasta) + '"></div>' +
      '</div>' +
      '<div class="nda-row2">' +
        '<div class="nda-field"><label>Hora inicio</label><input class="nda-input" type="time" name="hora_inicio" value="' + esc(hhmm(base.hora_inicio)) + '"></div>' +
        '<div class="nda-field"><label>Hora fin</label><input class="nda-input" type="time" name="hora_fin" value="' + esc(hhmm(base.hora_fin)) + '"></div>' +
      '</div>' +
      '<div class="nda-field"><label>Lugar</label><input class="nda-input" name="lugar" value="' + esc(base.lugar || '') + '" placeholder="Barrio, dirección"></div>' +
      '<div class="nda-field"><label>Detalle</label><textarea class="nda-textarea" name="detalle" placeholder="Qué hay que hacer">' + esc(base.detalle || '') + '</textarea></div>' +
      '<label class="nda-check warn" style="margin-bottom:12px"><input type="checkbox" name="prioridad"' + (base.prioridad ? ' checked' : '') + '> ⚑ Prioridad</label>' +
      '<div class="nda-label">Quién va</div>' +
      (people.length ? '<div class="nda-asig">' + people.map(p => {
        const r = assignedRole.get(p.id) || '';
        return '<div class="nda-asig-row' + (r ? ' set' : '') + '"><span>' + esc(niceName(p.nombre)) + (p.activo ? '' : ' <small style="color:var(--nda-muted)">(inactivo)</small>') + '</span>' +
          '<select class="nda-select" data-tec="' + esc(p.id) + '">' + ROLES_ASIG.map(([k, l]) => opt(k, l, r)).join('') + '</select></div>';
      }).join('') + '</div>' : '<div class="nda-empty">No se pudo leer la lista de técnicos.</div>') +
      '<div class="nda-sheet-foot"><button type="button" class="nda-btn primary block" data-save>' + (editing ? 'Guardar cambios' : 'Crear tarea') + '</button></div>';

    s.body.addEventListener('change', e => {
      const sel = e.target.closest('[data-tec]');
      if (sel) sel.closest('.nda-asig-row').classList.toggle('set', !!sel.value);
      if (e.target.name === 'fecha_desde') {
        const h = s.body.querySelector('[name="fecha_hasta"]');
        if (!h.value || h.value < e.target.value) h.value = e.target.value;
      }
    });

    const saveBtn = s.body.querySelector('[data-save]');
    saveBtn.addEventListener('click', async () => {
      const f = n => s.body.querySelector('[name="' + n + '"]');
      const obraSel = obraOpts.find(x => x.key === f('obra').value) || null;
      const row = {
        tipo: f('tipo').value,
        estado: f('estado').value,
        titulo: f('titulo').value.trim(),
        fecha_desde: f('fecha_desde').value,
        fecha_hasta: f('fecha_hasta').value || f('fecha_desde').value,
        hora_inicio: f('hora_inicio').value || null,
        hora_fin: f('hora_fin').value || null,
        lugar: f('lugar').value.trim() || null,
        detalle: f('detalle').value.trim() || null,
        prioridad: f('prioridad').checked,
        proyecto_id: obraSel ? obraSel.proyecto_id : null,
        codigo_obra: obraSel && !obraSel.proyecto_id ? obraSel.codigo_obra : null,
      };
      if (!row.titulo) { toast('Poné un título.', 'error'); f('titulo').focus(); return; }
      if (!row.fecha_desde) { toast('Poné la fecha.', 'error'); f('fecha_desde').focus(); return; }
      if (row.fecha_hasta < row.fecha_desde) { toast('"Hasta" no puede ser antes de "Desde".', 'error'); return; }
      if (TIPOS_CON_OBRA.includes(row.tipo) && !obraSel) { toast('Una tarea de ' + TIPO_LBL[row.tipo].toLowerCase() + ' necesita obra.', 'error'); f('obra').focus(); return; }
      const wanted = [...s.body.querySelectorAll('[data-tec]')].filter(x => x.value).map(x => ({ tecnico_id: x.dataset.tec, rol: x.value }));

      saveBtn.disabled = true; saveBtn.textContent = 'Guardando…';
      try {
        let id;
        if (editing) {
          const upd = await q(cfg.sb.from('obras_agenda').update(row).eq('id', t.id).select('id'));
          if (!upd || !upd.length) throw new Error('Sin permiso para editar');
          id = t.id;
          // Diff instead of delete-all + insert, so a failure halfway never leaves the task empty.
          const removed = asig.filter(a => !wanted.some(w => w.tecnico_id === a.tecnico_id)).map(a => a.tecnico_id);
          if (removed.length) await q(cfg.sb.from('obras_agenda_asignados').delete().eq('agenda_id', id).in('tecnico_id', removed));
          const changed = wanted.filter(w => assignedRole.get(w.tecnico_id) !== w.rol);
          if (changed.length) await q(cfg.sb.from('obras_agenda_asignados').upsert(changed.map(w => ({ agenda_id: id, tecnico_id: w.tecnico_id, rol: w.rol })), { onConflict: 'agenda_id,tecnico_id' }));
        } else {
          const created = await q(cfg.sb.from('obras_agenda').insert(row).select('id').single());
          id = created.id;
          if (wanted.length) await q(cfg.sb.from('obras_agenda_asignados').insert(wanted.map(w => ({ agenda_id: id, tecnico_id: w.tecnico_id, rol: w.rol }))));
        }
        s.close();
        toast(editing ? 'Tarea guardada' : 'Tarea creada para el ' + dayLong(row.fecha_desde), 'ok');
        refreshAll();
      } catch (e) {
        saveBtn.disabled = false; saveBtn.textContent = editing ? 'Guardar cambios' : 'Crear tarea';
        fail(e, 'No se pudo guardar la tarea.');
      }
    });
  }

  // Card buttons work in any mounted view (week, obra section).
  document.addEventListener('click', e => {
    const b = e.target.closest('.nda [data-act]');
    if (!b) return;
    const id = Number(b.dataset.id);
    if (b.dataset.act === 'plano') openPlano(id);
    else if (b.dataset.act === 'nov') { const t = tasks.get(id); if (t) openNovedadesSheet(t); }
    else if (b.dataset.act === 'manage') { const t = tasks.get(id); if (t) openManage(t); }
  });

  // ── PUBLIC API ────────────────────────────────────────────────
  window.NDAgenda = {
    /** cfg: { sb, base ('' from plano-instalacion/, 'plano-instalacion/' from the root), role, fullName, tecnicoId, userId } */
    init(c) { Object.assign(cfg, c || {}); return this; },
    mountWeek,
    mountObra,
    mountDecisiones,
    openNovedadForm,
    askWho,
    refresh: refreshAll,
  };
})();

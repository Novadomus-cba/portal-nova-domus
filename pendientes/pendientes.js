// pendientes/pendientes.js — shared core for the "Pendientes" to-do list (table public.pendientes).
//
// Used by:
//   - pendientes/index.html          full module (uses the helpers + rowHtml)
//   - obras/index.html               "Pendientes" block in the obra card      → mountObra()
//   - plano-instalacion/index.html   "Pendientes" block in the proyecto card  → mountObra()
//   - index.html (portal home)       "Mis pendientes" panel card              → mountMine()
//
// RLS: admin, supervisor and comercial read/create/edit; only admin deletes; every other role
// gets 0 rows. The widgets render nothing for other roles instead of an empty "no pending"
// block, which would be misleading.
//
// Every piece of user text goes through esc() before it reaches innerHTML.
(function () {
  'use strict';

  const ROLES = ['admin', 'supervisor', 'comercial'];
  // Roles that can open the obra/proyecto card the obra chip links to.
  const FICHA_ROLES = ['admin', 'supervisor'];
  const TIPOS = [
    { v: 'COMPRA', l: 'Compra' },
    { v: 'VISITA', l: 'Visita' },
    { v: 'ADMINISTRATIVO', l: 'Administrativo' },
    { v: 'COBRO', l: 'Cobro' },
    { v: 'OTRO', l: 'Otro' },
  ];
  const TIPO_LABEL = Object.fromEntries(TIPOS.map(t => [t.v, t.l]));
  const PROYECTO_ESTADOS_ACTIVOS = ['ACEPTADO', 'EN_OBRA'];
  const COLS = 'id,texto,tipo,proyecto_id,codigo_obra,responsable_id,vence_el,estado,hecho_en,hecho_por,creado_por,created_at,updated_at';
  const PROYECTO_COLS = 'id,numero,nombre,estado,obra_codigo_vinculado';

  // ── Text & dates ───────────────────────────────────────────────
  const ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ESC_MAP[c]); }

  // Local calendar date (not toISOString(): after 21:00 in Argentina that is already tomorrow).
  function ymd(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function today() { return ymd(new Date()); }
  function addDays(dateStr, n) {
    const d = new Date(dateStr + 'T00:00:00');
    d.setDate(d.getDate() + n);
    return ymd(d);
  }

  // '' | 'overdue' (red) | 'soon' (amber: due today or tomorrow). Only open items.
  function dueState(p, ref) {
    ref = ref || today();
    if (p.estado !== 'ABIERTO' || !p.vence_el) return '';
    if (p.vence_el < ref) return 'overdue';
    if (p.vence_el <= addDays(ref, 1)) return 'soon';
    return '';
  }

  const DIAS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
  function fmtDate(dateStr, ref) {
    ref = ref || today();
    const d = new Date(dateStr + 'T00:00:00');
    const dm = String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0');
    return dateStr.slice(0, 4) === ref.slice(0, 4) ? dm : dm + '/' + dateStr.slice(2, 4);
  }
  function fmtDue(dateStr, ref) {
    if (!dateStr) return '';
    ref = ref || today();
    if (dateStr === ref) return 'Vence hoy';
    if (dateStr === addDays(ref, 1)) return 'Vence mañana';
    if (dateStr === addDays(ref, -1)) return 'Venció ayer';
    const d = new Date(dateStr + 'T00:00:00');
    if (dateStr < ref) return 'Venció el ' + fmtDate(dateStr, ref);
    return DIAS[d.getDay()] + ' ' + fmtDate(dateStr, ref);
  }
  function fmtTimestamp(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return fmtDate(ymd(d)) + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  // Overdue → vence_el asc (no date last) → created_at desc.
  function compare(a, b, ref) {
    const ao = a.vence_el && a.vence_el < ref ? 0 : 1;
    const bo = b.vence_el && b.vence_el < ref ? 0 : 1;
    if (ao !== bo) return ao - bo;
    if (a.vence_el !== b.vence_el) {
      if (!a.vence_el) return 1;
      if (!b.vence_el) return -1;
      return a.vence_el < b.vence_el ? -1 : 1;
    }
    return a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0;
  }
  function sortOpen(list) { const ref = today(); return list.slice().sort((a, b) => compare(a, b, ref)); }
  function sortDone(list) { return list.slice().sort((a, b) => (a.hecho_en < b.hecho_en ? 1 : a.hecho_en > b.hecho_en ? -1 : 0)); }

  // ── Data access ────────────────────────────────────────────────
  function isAuthError(res) {
    const e = res.error;
    return res.status === 401 || (e && (e.code === 'PGRST301' || /JWT/i.test(e.message || '')));
  }
  function check(res) {
    if (res.error) {
      if (isAuthError(res) && typeof manejarSesionExpirada === 'function') manejarSesionExpirada();
      throw res.error;
    }
    return res.data;
  }
  // PostgREST or=() needs double quotes around values with reserved characters.
  function pgQuote(v) { return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }

  const api = {
    // build(q) adds filters to the base query.
    async list(sb, build) {
      let q = sb.from('pendientes').select(COLS);
      if (build) q = build(q);
      return check(await q.limit(1000)) || [];
    },
    async create(sb, row) {
      return check(await sb.from('pendientes').insert(row).select(COLS).single());
    },
    async update(sb, id, patch) {
      return check(await sb.from('pendientes').update(patch).eq('id', id).select(COLS).single());
    },
    async remove(sb, id) {
      const rows = check(await sb.from('pendientes').delete().eq('id', id).select('id'));
      if (!rows || !rows.length) throw new Error('No se pudo borrar (solo admin puede borrar).');
    },
    obraFilter(q, proyectoId, codigoObra) {
      const parts = [];
      if (proyectoId) parts.push('proyecto_id.eq.' + Number(proyectoId));
      if (codigoObra) parts.push('codigo_obra.eq.' + pgQuote(codigoObra));
      return q.or(parts.join(','));
    },
  };

  // ── Context: projects, obras and people for labels, links and selects ──
  // ctx = { sb, role, userId, userName, base, projects: Map, obrasByCode: Map, people: Map }
  function makeCtx(o) {
    return {
      sb: o.sb, role: o.role, userId: o.userId, userName: o.userName || '',
      base: o.base || '',
      projects: new Map(), obrasByCode: new Map(), people: new Map(),
    };
  }

  async function loadProjects(ctx, opts) {
    const reqs = [];
    if (opts.activos) reqs.push(ctx.sb.from('proyectos').select(PROYECTO_COLS).in('estado', PROYECTO_ESTADOS_ACTIVOS));
    const ids = [...new Set((opts.ids || []).filter(id => id && !ctx.projects.has(id)))];
    if (ids.length) reqs.push(ctx.sb.from('proyectos').select(PROYECTO_COLS).in('id', ids));
    const codes = [...new Set((opts.codes || []).filter(Boolean))];
    if (codes.length) reqs.push(ctx.sb.from('proyectos').select(PROYECTO_COLS).in('obra_codigo_vinculado', codes));
    const results = await Promise.all(reqs);
    results.forEach(res => (check(res) || []).forEach(p => ctx.projects.set(p.id, p)));
  }

  async function loadObras(ctx) {
    // Non-fatal: without it chips show the code but do not link to the obra card.
    try {
      const rows = check(await ctx.sb.from('obras').select('id,codigo_obra,nombre,estado'));
      (rows || []).forEach(o => { if (o.codigo_obra) ctx.obrasByCode.set(o.codigo_obra, o); });
    } catch (e) { console.warn('pendientes: obras', e); }
  }

  // People who can be responsible. user_profiles RLS only exposes the caller's own row, so the
  // full list comes from the RPC pendientes_responsables() when it exists; without it the list
  // falls back to the caller alone.
  let peopleCache = null;
  async function loadPeople(ctx) {
    if (!peopleCache) {
      peopleCache = (async () => {
        try {
          const { data, error } = await ctx.sb.rpc('pendientes_responsables');
          if (!error && Array.isArray(data)) return data;
        } catch (e) { /* fall through */ }
        try {
          const { data } = await ctx.sb.from('user_profiles').select('id,full_name,role');
          return data || [];
        } catch (e) { return []; }
      })();
    }
    const rows = await peopleCache;
    rows.forEach(r => ctx.people.set(r.id, r.full_name));
    if (ctx.userId && !ctx.people.has(ctx.userId) && ctx.userName) ctx.people.set(ctx.userId, ctx.userName);
  }

  function personName(id, ctx) {
    if (!id) return '';
    return ctx.people.get(id) || 'Otra persona';
  }
  function peopleSorted(ctx) {
    return [...ctx.people.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'es'));
  }

  // Project whose obra code is `code`, among the loaded ones.
  function projectByCode(code, ctx) {
    if (!code) return null;
    for (const p of ctx.projects.values()) if (p.obra_codigo_vinculado === code) return p;
    return null;
  }

  // Normalized key of the obra a pendiente belongs to: 'p:<proyecto_id>' or 'c:<codigo_obra>',
  // null when it has none. A code-only pendiente of an obra linked to a loaded proyecto gets the
  // proyecto key, so both group and filter together.
  function obraKey(p, ctx) {
    if (p.proyecto_id) return 'p:' + p.proyecto_id;
    if (p.codigo_obra) {
      const py = projectByCode(p.codigo_obra, ctx);
      return py ? 'p:' + py.id : 'c:' + p.codigo_obra;
    }
    return null;
  }

  // Patch for a select value produced by obraOptions().
  function obraPatch(value, ctx) {
    if (!value) return { proyecto_id: null, codigo_obra: null };
    if (value.startsWith('p:')) {
      const id = Number(value.slice(2));
      const py = ctx.projects.get(id);
      return { proyecto_id: id, codigo_obra: (py && py.obra_codigo_vinculado) || null };
    }
    return { proyecto_id: null, codigo_obra: value.slice(2) };
  }

  function obraInfo(key, ctx) {
    if (!key) return null;
    let py = null, code = null;
    if (key.startsWith('p:')) {
      py = ctx.projects.get(Number(key.slice(2))) || null;
      code = py && py.obra_codigo_vinculado;
    } else {
      code = key.slice(2);
    }
    const obra = code ? ctx.obrasByCode.get(code) : null;
    const short = (py && py.numero) || code || key.replace(/^p:/, 'PY #');
    const nombre = (py && py.nombre) || (obra && obra.nombre) || '';
    const label = [short, code && py ? code : ''].filter(Boolean).join(' · ');
    let href = null;
    if (FICHA_ROLES.includes(ctx.role)) {
      if (obra) href = ctx.base + 'obras/index.html?obra=' + encodeURIComponent(obra.id);
      else if (py) href = ctx.base + 'plano-instalacion/index.html?proyecto=' + py.id;
    }
    return { key, short, label, nombre, full: nombre ? short + ' · ' + nombre : short, href };
  }

  // Options for the obra/PY selects: active proyectos + the ones already referenced, and
  // obras in progress without a loaded proyecto. `extraKeys` keeps current values selectable.
  function obraOptions(ctx, extraKeys) {
    const pys = [...ctx.projects.values()].sort((a, b) => String(b.numero || '').localeCompare(String(a.numero || '')));
    const linked = new Set(pys.map(p => p.obra_codigo_vinculado).filter(Boolean));
    const codes = new Set();
    ctx.obrasByCode.forEach((o, code) => { if (o.estado === 'EN_CURSO' && !linked.has(code)) codes.add(code); });
    (extraKeys || []).forEach(k => { if (k && k.startsWith('c:') && !linked.has(k.slice(2))) codes.add(k.slice(2)); });
    const proyectos = pys.map(p => {
      const info = obraInfo('p:' + p.id, ctx);
      return { value: 'p:' + p.id, label: info.full + (p.obra_codigo_vinculado ? ' (' + p.obra_codigo_vinculado + ')' : '') };
    });
    const obras = [...codes].sort().map(code => {
      const o = ctx.obrasByCode.get(code);
      return { value: 'c:' + code, label: o && o.nombre ? code + ' · ' + o.nombre : code };
    });
    return { proyectos, obras };
  }

  function obraOptionsHtml(ctx, selected, extraKeys) {
    const { proyectos, obras } = obraOptions(ctx, (extraKeys || []).concat(selected ? [selected] : []));
    const opt = o => `<option value="${esc(o.value)}"${o.value === selected ? ' selected' : ''}>${esc(o.label)}</option>`;
    let html = '';
    if (proyectos.length) html += `<optgroup label="Proyectos">${proyectos.map(opt).join('')}</optgroup>`;
    if (obras.length) html += `<optgroup label="Obras sin PY">${obras.map(opt).join('')}</optgroup>`;
    if (selected && !proyectos.some(o => o.value === selected) && !obras.some(o => o.value === selected)) {
      html += `<option value="${esc(selected)}" selected>${esc(obraInfo(selected, ctx).short)}</option>`;
    }
    return html;
  }

  function peopleOptionsHtml(ctx, selected) {
    const list = peopleSorted(ctx);
    let html = list.map(p =>
      `<option value="${esc(p.id)}"${p.id === selected ? ' selected' : ''}>${esc(p.name)}${p.id === ctx.userId ? ' (yo)' : ''}</option>`
    ).join('');
    if (selected && !ctx.people.has(selected)) html += `<option value="${esc(selected)}" selected>Otra persona</option>`;
    return html;
  }

  function tipoOptionsHtml(selected) {
    return TIPOS.map(t => `<option value="${t.v}"${t.v === selected ? ' selected' : ''}>${t.l}</option>`).join('');
  }

  // ── Rendering ──────────────────────────────────────────────────
  // opts: { editable, hideObra, hideResp, extraHtml, expanded }
  function rowHtml(p, ctx, opts) {
    opts = opts || {};
    const done = p.estado === 'HECHO';
    const due = dueState(p);
    const chips = [];
    if (p.tipo && p.tipo !== 'OTRO') {
      chips.push(`<span class="ndp-chip ndp-t-${esc(p.tipo)}">${esc(TIPO_LABEL[p.tipo] || p.tipo)}</span>`);
    }
    if (!opts.hideObra) {
      const info = obraInfo(obraKey(p, ctx), ctx);
      if (info) {
        chips.push(info.href
          ? `<a class="ndp-chip ndp-chip-obra" href="${esc(info.href)}" title="${esc(info.full)}">${esc(info.short)}</a>`
          : `<span class="ndp-chip ndp-chip-obra" title="${esc(info.full)}">${esc(info.short)}</span>`);
      }
    }
    if (!opts.hideResp && p.responsable_id) {
      const name = personName(p.responsable_id, ctx);
      chips.push(`<span class="ndp-resp" title="Responsable">${esc(p.responsable_id === ctx.userId ? 'Yo' : name)}</span>`);
    }
    if (p.vence_el && !done) {
      chips.push(`<span class="ndp-due${due ? ' ndp-' + due : ''}" title="Vence el ${esc(fmtDate(p.vence_el))}">${esc(fmtDue(p.vence_el))}</span>`);
    }
    if (done && p.hecho_en) {
      chips.push(`<span class="ndp-hecho">Hecho ${esc(fmtTimestamp(p.hecho_en))}${p.hecho_por && p.hecho_por !== ctx.userId ? ' · ' + esc(personName(p.hecho_por, ctx)) : ''}</span>`);
    }
    const textAttrs = opts.editable && !done
      ? ' data-act="edit-text" tabindex="0" role="button" title="Click para editar"'
      : '';
    return `<li class="ndp-item${done ? ' is-done' : ''}${due ? ' is-' + due : ''}${opts.expanded ? ' is-expanded' : ''}" data-id="${esc(p.id)}">
      <label class="ndp-check" title="${done ? 'Reabrir' : 'Marcar como hecho'}">
        <input type="checkbox" data-act="toggle"${done ? ' checked' : ''} aria-label="${done ? 'Reabrir' : 'Marcar como hecho'}: ${esc(p.texto)}">
        <span aria-hidden="true"></span>
      </label>
      <div class="ndp-main">
        <div class="ndp-text"${textAttrs}><span>${esc(p.texto)}</span></div>
        ${chips.length ? `<div class="ndp-meta">${chips.join('')}</div>` : ''}
      </div>
      ${opts.editable ? `<button type="button" class="ndp-more" data-act="expand" aria-expanded="${opts.expanded ? 'true' : 'false'}" title="Editar detalles" aria-label="Editar detalles">⋯</button>` : ''}
      ${opts.extraHtml || ''}
    </li>`;
  }

  const reducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Toggles ABIERTO ⇄ HECHO with the short strike-through animation. Returns the updated row;
  // on error restores the checkbox and rethrows.
  async function toggle(ctx, p, li) {
    const next = p.estado === 'HECHO' ? 'ABIERTO' : 'HECHO';
    const cb = li && li.querySelector('input[data-act="toggle"]');
    if (cb) cb.disabled = true;
    if (li) li.classList.add(next === 'HECHO' ? 'is-checking' : 'is-unchecking');
    const wait = new Promise(r => setTimeout(r, reducedMotion() ? 0 : 520));
    try {
      const [row] = await Promise.all([api.update(ctx.sb, p.id, { estado: next }), wait]);
      return row;
    } catch (e) {
      if (li) li.classList.remove('is-checking', 'is-unchecking');
      if (cb) { cb.checked = p.estado === 'HECHO'; cb.disabled = false; }
      throw e;
    }
  }

  function flash(el, msg) {
    if (!el) return;
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(el._t);
    el._t = setTimeout(() => { el.hidden = true; }, 3500);
  }

  // ── Widget: obra block (obras/ and plano-instalacion/) ─────────
  // o: { sb, role, userId, userName, base, proyectoId?, codigoObra?, title? }
  const obraCache = new Map(); // key → { items, at }
  const OBRA_CACHE_MS = 60 * 1000;

  async function mountObra(el, o) {
    if (!el) return;
    if (!ROLES.includes(o.role)) { el.innerHTML = ''; el.hidden = true; return; }
    if (!o.proyectoId && !o.codigoObra) { el.innerHTML = ''; el.hidden = true; return; }
    el.hidden = false;
    const ctx = makeCtx(o);
    const key = (o.proyectoId || '') + '|' + (o.codigoObra || '');
    el.innerHTML = `<div class="ndp ndp-block">
      <div class="ndp-block-head">
        <span class="ndp-block-title">${esc(o.title || 'Pendientes')}</span>
        <span class="ndp-count"></span>
      </div>
      <ul class="ndp-list"><li class="ndp-empty">Cargando…</li></ul>
      <form class="ndp-add" autocomplete="off">
        <input class="ndp-input" name="texto" maxlength="500" placeholder="Agregar pendiente de esta obra… (Enter)" enterkeyhint="done" aria-label="Nuevo pendiente de esta obra">
      </form>
      <div class="ndp-msg" hidden></div>
      <a class="ndp-link" href="${esc(ctx.base)}pendientes/">Ver todos los pendientes →</a>
    </div>`;
    const listEl = el.querySelector('.ndp-list');
    const countEl = el.querySelector('.ndp-count');
    const msgEl = el.querySelector('.ndp-msg');
    const form = el.querySelector('.ndp-add');
    const link = el.querySelector('.ndp-link');
    let proyectoId = o.proyectoId || null;
    let codigoObra = o.codigoObra || null;
    let items = [];

    function render() {
      const open = sortOpen(items.filter(p => p.estado === 'ABIERTO'));
      const vencidos = open.filter(p => dueState(p) === 'overdue').length;
      countEl.textContent = open.length
        ? open.length + (open.length === 1 ? ' abierto' : ' abiertos') + (vencidos ? ' · ' + vencidos + (vencidos === 1 ? ' vencido' : ' vencidos') : '')
        : '';
      listEl.innerHTML = open.length
        ? open.map(p => rowHtml(p, ctx, { hideObra: true })).join('')
        : '<li class="ndp-empty">Sin pendientes abiertos para esta obra.</li>';
      obraCache.set(key, { items, proyectoId, codigoObra, at: Date.now() });
    }

    function setLink() {
      link.href = ctx.base + 'pendientes/?obra=' + encodeURIComponent(proyectoId ? 'p:' + proyectoId : 'c:' + codigoObra);
    }

    async function load() {
      // Resolve the obra ↔ proyecto bridge so both kinds of pendientes show up.
      if (!proyectoId && codigoObra) {
        const res = await ctx.sb.from('proyectos').select(PROYECTO_COLS).eq('obra_codigo_vinculado', codigoObra).limit(1);
        const py = (check(res) || [])[0];
        if (py) proyectoId = py.id;
      } else if (proyectoId && !codigoObra) {
        const res = await ctx.sb.from('proyectos').select(PROYECTO_COLS).eq('id', proyectoId).limit(1);
        const py = (check(res) || [])[0];
        if (py && py.obra_codigo_vinculado) codigoObra = py.obra_codigo_vinculado;
      }
      setLink();
      const [rows] = await Promise.all([
        api.list(ctx.sb, q => api.obraFilter(q.eq('estado', 'ABIERTO'), proyectoId, codigoObra)),
        loadPeople(ctx),
      ]);
      items = rows;
      render();
    }

    listEl.addEventListener('change', async ev => {
      const cb = ev.target.closest('input[data-act="toggle"]');
      if (!cb) return;
      const li = cb.closest('.ndp-item');
      const p = items.find(x => String(x.id) === li.dataset.id);
      if (!p) return;
      try {
        const row = await toggle(ctx, p, li);
        items = items.map(x => (x.id === row.id ? row : x));
        render();
      } catch (e) {
        console.error('pendientes toggle', e);
        flash(msgEl, 'No se pudo actualizar el pendiente.');
      }
    });

    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      const input = form.elements.texto;
      const texto = input.value.trim();
      if (!texto) return;
      input.disabled = true;
      try {
        const row = await api.create(ctx.sb, {
          texto, proyecto_id: proyectoId, codigo_obra: codigoObra, responsable_id: ctx.userId || null,
        });
        items = items.concat(row);
        input.value = '';
        render();
      } catch (e) {
        console.error('pendientes create', e);
        flash(msgEl, 'No se pudo guardar el pendiente.');
      } finally {
        input.disabled = false;
        input.focus();
      }
    });

    const cached = obraCache.get(key);
    if (cached && Date.now() - cached.at < OBRA_CACHE_MS) {
      ({ items, proyectoId, codigoObra } = cached);
      await loadPeople(ctx);
      setLink();
      render();
      return;
    }
    try {
      await load();
    } catch (e) {
      console.error('pendientes obra', e);
      listEl.innerHTML = '<li class="ndp-empty">No se pudieron cargar los pendientes.</li>';
    }
  }

  // ── Widget: "Mis pendientes" (portal home) ─────────────────────
  // o: { sb, role, userId, userName, base, countEl, max }
  async function mountMine(el, o) {
    if (!el) return;
    if (!ROLES.includes(o.role)) { el.innerHTML = ''; return; }
    const ctx = makeCtx(o);
    const max = o.max || 8;
    let items = [];
    if (!el.querySelector('.ndp-list')) el.innerHTML = '<div class="ndp"><ul class="ndp-list"><li class="ndp-empty">Cargando…</li></ul><div class="ndp-msg" hidden></div></div>';
    const listEl = el.querySelector('.ndp-list');

    function render() {
      const open = sortOpen(items.filter(p => p.estado === 'ABIERTO'));
      const vencidos = open.filter(p => dueState(p) === 'overdue').length;
      if (o.countEl) {
        o.countEl.textContent = open.length
          ? open.length + (open.length === 1 ? ' abierto' : ' abiertos') + (vencidos ? ' · ' + vencidos + (vencidos === 1 ? ' vencido' : ' vencidos') : '')
          : '';
      }
      listEl.innerHTML = open.length
        ? open.slice(0, max).map(p => rowHtml(p, ctx, { hideResp: true })).join('') +
          (open.length > max ? `<li class="ndp-empty ndp-more-count">y ${open.length - max} más</li>` : '')
        : '<li class="ndp-empty">No tenés pendientes abiertos asignados.</li>';
    }

    if (!el._ndpBound) {
      el._ndpBound = true;
      el.addEventListener('change', async ev => {
        const cb = ev.target.closest('input[data-act="toggle"]');
        if (!cb || !el._ndp) return;
        const st = el._ndp;
        const li = cb.closest('.ndp-item');
        const p = st.items().find(x => String(x.id) === li.dataset.id);
        if (!p) return;
        try {
          const row = await toggle(st.ctx, p, li);
          st.set(st.items().map(x => (x.id === row.id ? row : x)));
        } catch (e) {
          console.error('pendientes toggle', e);
          flash(el.querySelector('.ndp-msg'), 'No se pudo actualizar el pendiente.');
        }
      });
    }
    el._ndp = { ctx, items: () => items, set: v => { items = v; render(); } };

    try {
      const rows = await api.list(ctx.sb, q => q.eq('estado', 'ABIERTO').eq('responsable_id', ctx.userId));
      await Promise.all([
        loadProjects(ctx, { ids: rows.map(r => r.proyecto_id), codes: rows.map(r => r.codigo_obra) }),
        loadObras(ctx),
      ]);
      items = rows;
      render();
    } catch (e) {
      console.error('pendientes mine', e);
      listEl.innerHTML = '<li class="ndp-empty">No se pudieron cargar los pendientes.</li>';
      if (o.countEl) o.countEl.textContent = '';
    }
  }

  window.NDPendientes = {
    ROLES, FICHA_ROLES, TIPOS, TIPO_LABEL,
    esc, today, addDays, dueState, fmtDue, fmtDate, fmtTimestamp, sortOpen, sortDone,
    api, makeCtx, loadProjects, loadObras, loadPeople, personName, peopleSorted,
    obraKey, obraInfo, obraPatch, obraOptions, obraOptionsHtml, peopleOptionsHtml, tipoOptionsHtml,
    rowHtml, toggle, flash, mountObra, mountMine,
  };
})();

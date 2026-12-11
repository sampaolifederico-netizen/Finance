'use strict';
/* Finanze: app locale. Dati salvati solo sul telefono (file interno dell'app). */

// ---------- Storage locale + cloud (Firebase) ----------
const HAS_BRIDGE = false;
const LS = window.localStorage;
let DB = null;
function emptyDB() { return { version: 1, updatedAt: 0, rilevazioni: [], note: [], stipendiStorici: [] }; }
function loadDB() {
  const raw = LS.getItem('finanze-data');
  try { DB = raw ? normalize(JSON.parse(raw)) : emptyDB(); } catch (e) { DB = emptyDB(); }
}
function normalize(d) {
  if (!d || !Array.isArray(d.rilevazioni)) throw new Error('File non valido');
  d.version = 1;
  d.updatedAt = +d.updatedAt || 0;
  d.note = Array.isArray(d.note) ? d.note : [];
  d.stipendiStorici = Array.isArray(d.stipendiStorici) ? d.stipendiStorici : [];
  d.rilevazioni.forEach(r => {
    r.id = r.id || uid(); r.saldoPrima = num(r.saldoPrima) || 0; r.stipendio = num(r.stipendio); r.tredicesima = num(r.tredicesima); r.extra = num(r.extra);
    r.rettifica = num(r.rettifica) || 0; r.nota = r.nota || ''; r.extraNota = r.extraNota || '';
    // versioni precedenti: la tredicesima era dentro gli extra
    if (r.extra && r.tredicesima === null && /tredicesima/i.test(r.extraNota)) { r.tredicesima = r.extra; r.extra = null; r.extraNota = r.extraNota.replace(/tredicesima[^;]*;?/i, '').trim(); }
  });
  d.note.forEach(n => { n.id = n.id || uid(); n.importo = num(n.importo); n.tipo = n.tipo === 'entrata' ? 'entrata' : 'uscita'; n.voce = n.voce || ''; });
  return d;
}
// opts.keepTime: non aggiorna la data di modifica (dati arrivati dal cloud)
function saveDB(opts) {
  opts = opts || {};
  if (!opts.keepTime) DB.updatedAt = Date.now();
  try { LS.setItem('finanze-data', JSON.stringify(DB)); } catch (e) { toast('Errore nel salvataggio!'); }
  invalidate();
  if (!opts.keepTime) scheduleSync();
}

// ---- Firebase ----
let fbApp = null, fbAuth = null, fbDb = null, USER = null, unsubSnap = null;
const SYNC = { state: 'off', at: null, msg: '' };
function cfg() { return window.FB_CONFIG || null; }
function lastSynced() { return +LS.getItem('finanze-lastSynced') || 0; }
function setLastSynced(t) { LS.setItem('finanze-lastSynced', String(t)); }
function userDoc() { return FB.doc(fbDb, 'utenti', USER.uid); }
function setSync(state, msg) { SYNC.state = state; SYNC.msg = msg || ''; if (state === 'ok') SYNC.at = new Date(); paintSync(); }
function paintSync() {
  const el = document.getElementById('syncDot'); if (!el) return;
  const m = { ok: ['✓', 'Sincronizzato'], busy: ['⟳', 'Sincronizzazione…'], err: ['!', 'Non sincronizzato: ' + SYNC.msg], off: ['', ''] }[SYNC.state];
  el.textContent = m[0]; el.title = m[1]; el.className = 'sync-' + SYNC.state;
}

function initFirebase() {
  if (!cfg() || typeof FB === 'undefined') return false;
  fbApp = FB.initializeApp(cfg());
  fbAuth = FB.getAuth(fbApp);
  fbDb = FB.getFirestore(fbApp);
  FB.onAuthStateChanged(fbAuth, u => {
    const prevUid = LS.getItem('finanze-uid');
    USER = u;
    if (u) {
      if (prevUid && prevUid !== u.uid) { LS.removeItem('finanze-data'); LS.removeItem('finanze-lastSynced'); loadDB(); }
      LS.setItem('finanze-uid', u.uid);
      startSnapshot();
      syncNow();
    } else if (unsubSnap) { unsubSnap(); unsubSnap = null; }
    render();
  });
  return true;
}
function startSnapshot() {
  if (unsubSnap) unsubSnap();
  unsubSnap = FB.onSnapshot(userDoc(), snap => {
    if (snap.metadata.hasPendingWrites) return;
    const r = snap.exists() ? snap.data() : null;
    if (r && +r.updatedAt !== lastSynced()) syncNow();
  }, e => setSync('err', e.code || e.message));
}

let syncing = false, syncAgain = false, syncTimer = null;
function scheduleSync() { clearTimeout(syncTimer); syncTimer = setTimeout(syncNow, 600); }
async function syncNow() {
  if (!USER || !fbDb) return;
  if (syncing) { syncAgain = true; return; }
  syncing = true; setSync('busy');
  try {
    const snap = await FB.getDoc(userDoc());
    const remote = snap.exists() ? snap.data() : null;
    const last = lastSynced(), L = DB.updatedAt || 0;
    const localDirty = L > last;
    if (!remote) {
      if (DB.rilevazioni.length || DB.note.length) { if (!L) DB.updatedAt = Date.now(), saveDB({ keepTime: true }); await pushRemote(); }
    } else {
      const Rt = +remote.updatedAt || 0;
      const remoteChanged = Rt !== last;
      if (remoteChanged && !localDirty) adoptRemote(remote, false);
      else if (localDirty && !remoteChanged) await pushRemote();
      else if (localDirty && remoteChanged) {
        if (L >= Rt) { await saveConflict(remote.data, Rt, 'cloud'); await pushRemote(); }
        else { await saveConflict(JSON.stringify(DB), L, 'questo dispositivo'); adoptRemote(remote, true); }
        showConflict();
      }
    }
    setSync('ok');
  } catch (e) {
    setSync('err', navigator.onLine ? (e.code || e.message) : 'sei offline, i dati sono salvati qui e si sincronizzano appena torni online');
  } finally {
    syncing = false;
    if (!DB.rilevazioni.length) rerender();
    if (syncAgain) { syncAgain = false; syncNow(); }
  }
}
async function pushRemote() {
  await FB.setDoc(userDoc(), { updatedAt: DB.updatedAt, data: JSON.stringify(DB), device: deviceName(), savedAt: new Date().toISOString() });
  setLastSynced(DB.updatedAt);
}
function adoptRemote(remote, quiet) {
  const d = normalize(JSON.parse(remote.data));
  d.updatedAt = +remote.updatedAt;
  const had = DB.rilevazioni.length > 0;
  DB = d; saveDB({ keepTime: true }); setLastSynced(d.updatedAt);
  rerender();
  if (had && !quiet) toast('Dati aggiornati da ' + (remote.device || 'altro dispositivo'));
}
async function saveConflict(data, t, from) {
  await FB.addDoc(FB.collection(fbDb, 'utenti', USER.uid, 'copie'), { data, updatedAt: t, from, savedAt: new Date().toISOString() });
}
function showConflict() {
  openSheet(`<h3>Modifiche su due dispositivi</h3><p>Hai modificato i dati su due dispositivi prima che si sincronizzassero. Ho tenuto la versione modificata per ultima. L'altra è salvata come copia di sicurezza: la trovi in Backup → Copie di sicurezza.</p><button class="btn block" onclick="closeSheet()">Ok</button>`);
}
function deviceName() { return /Android/i.test(navigator.userAgent) ? 'telefono' : 'PC'; }
async function listCopies() {
  const q = FB.query(FB.collection(fbDb, 'utenti', USER.uid, 'copie'), FB.orderBy('savedAt', 'desc'), FB.limit(10));
  const res = await FB.getDocs(q); const out = []; res.forEach(d => out.push(Object.assign({ id: d.id }, d.data()))); return out;
}
async function showCopies() {
  let cs; try { cs = await listCopies(); } catch (e) { toast('Impossibile leggere le copie: ' + (e.code || e.message)); return; }
  window._copies = cs;
  openSheet(`<h3>Copie di sicurezza</h3>${cs.length ? cs.map((c, i) => `<div class="item" style="padding:10px 0"><div class="main"><div class="t">${new Date(c.savedAt).toLocaleString('it-IT')}</div><div class="s">versione di: ${esc(c.from)}</div></div><button class="btn sec" onclick="dlCopy(${i})">Scarica</button></div>`).join('') : '<p class="muted">Nessuna copia.</p>'}
    <p class="muted">Per ripristinarne una: scaricala e usa "Importa backup".</p><button class="btn block" onclick="closeSheet()">Chiudi</button>`);
}
function dlCopy(i) { const c = window._copies[i]; doExport('finanze-copia-' + c.savedAt.slice(0, 16).replace(/[:T]/g, '-') + '.json', 'application/json', b64utf8(c.data)); }

async function loginGoogle() {
  try { await FB.signInWithPopup(fbAuth, new FB.GoogleAuthProvider()); }
  catch (e) { if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') toast('Accesso non riuscito: ' + (e.code || e.message)); }
}
async function loginEmail() {
  const em = document.getElementById('lEmail').value.trim(), pw = document.getElementById('lPw').value;
  if (!em || !pw) return toast('Inserisci email e password');
  try { await FB.signInWithEmailAndPassword(fbAuth, em, pw); } catch (e) { toast('Accesso non riuscito: ' + (e.code || e.message)); }
}
function logout() {
  openSheet(`<h3>Uscire?</h3><p>I dati restano salvati online. Su questo dispositivo vengono cancellati e tornano al prossimo accesso.</p>
    <div class="row-btns"><button class="btn sec" onclick="closeSheet()">Annulla</button><button class="btn danger" id="loOk">Esci</button></div>`);
  document.getElementById('loOk').onclick = async () => {
    closeSheet();
    if (DB.updatedAt > lastSynced()) { try { await syncNow(); } catch (e) { } }
    await FB.signOut(fbAuth);
    ['finanze-data', 'finanze-lastSynced', 'finanze-uid'].forEach(k => LS.removeItem(k));
    loadDB(); render();
  };
}
function renderGate() {
  if (!cfg()) return `<div class="card"><h2>Configurazione mancante</h2><div class="muted">Manca la configurazione del database (config.js).</div></div>`;
  return `<div class="login"><img src="icon-192.png" width="72" height="72" style="border-radius:16px"><h2>Finanze</h2><p class="muted">Accedi per vedere i tuoi dati.</p>
    <button class="btn block gbtn" onclick="loginGoogle()"><span class="g">G</span> Accedi con Google</button>
</div>`;
}
function uid() { return 'x' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function num(v) { if (v === null || v === undefined || v === '') return null; const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/\./g, '').replace(',', '.')); return isFinite(n) ? n : null; }

// ---------- Formatting ----------
const MESI = ['Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno', 'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'];
const MESI3 = ['gen', 'feb', 'mar', 'apr', 'mag', 'giu', 'lug', 'ago', 'set', 'ott', 'nov', 'dic'];
const nf = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 0, useGrouping: 'always' });
function eur(v) { return v === null || v === undefined ? '–' : nf.format(Math.round(v)) + ' €'; }
function sgn(v) { if (v === null || v === undefined) return '–'; const r = Math.round(v); return (r > 0 ? '+' : r < 0 ? '−' : '') + nf.format(Math.abs(r)) + ' €'; }
function cls(v) { return v > 0 ? 'pos' : v < 0 ? 'neg' : ''; }
function pd(s) { const [y, m, d] = s.split('-').map(Number); return { y, m, d }; }
function dShort(s) { const p = pd(s); return p.d + ' ' + MESI3[p.m - 1]; }
function dLong(s) { const p = pd(s); return p.d + ' ' + MESI3[p.m - 1] + ' ' + p.y; }
function today() { const t = new Date(); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); }
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }

// ---------- Calcoli ----------
let CACHE = null;
function invalidate() { CACHE = null; }
function calc() {
  if (CACHE) return CACHE;
  const cmpR = (a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : ((a.stipendio === null ? 0 : 1) - (b.stipendio === null ? 0 : 1));
  // Tutte le rilevazioni, con entrate e saldo dopo
  const ALL = [...DB.rilevazioni].sort(cmpR).map(r => {
    const inc = incOf(r);
    return { r, data: r.data, isSal: r.stipendio !== null, inc, saldo: r.saldoPrima, dopo: r.saldoPrima + inc + (inc ? (r.rettifica || 0) : 0) };
  });
  const notes = [...DB.note].sort((a, b) => a.data < b.data ? -1 : 1);
  const P = [];
  let prevS = null, buf = [];
  ALL.forEach(x => {
    if (!x.isSal) { buf.push(x); return; }
    const r = x.r, prev = P[P.length - 1] || null;
    const mid = buf; buf = [];
    const all = mid.concat([x]);
    const sum = f => all.reduce((a, y) => a + (f(y.r) || 0), 0);
    const midInc = mid.reduce((a, y) => a + y.inc + (y.inc ? (y.r.rettifica || 0) : 0), 0);
    const p = pd(r.data);
    const per = {
      r, i: P.length, y: p.y, m: p.m, label: MESI[p.m - 1] + ' ' + p.y, short: MESI3[p.m - 1] + ' ' + String(p.y).slice(2),
      dal: prev ? prev.r.data : null, al: r.data,
      saldoPrima: r.saldoPrima, saldoDopo: x.dopo,
      stipendio: r.stipendio, tredicesima: sum(z => z.tredicesima) || null, extra: sum(z => z.extra) || null,
      extraNote: all.filter(y => y.r.extra && y.r.extraNota).map(y => y.r.extraNota),
      entrate: all.reduce((a, y) => a + y.inc, 0),
      pending: false,
      spese: prev ? prev.saldoDopo + midInc - r.saldoPrima : null,
      bilancio: prev ? x.dopo - prev.saldoDopo : null,
      notes: notes.filter(n => (prev ? n.data > prev.r.data : true) && n.data <= r.data),
      libere: mid,
    };
    per.hasDot = per.notes.length > 0 || per.libere.some(y => y.r.nota);
    P.push(per);
  });
  const last = P[P.length - 1];
  const openNotes = last ? notes.filter(n => n.data > last.r.data) : notes;
  const openRil = buf;
  const latest = ALL[ALL.length - 1] || null;

  // Stipendi per mese di competenza (stipendio accreditato a inizio mese = mese precedente)
  // chiavi: 'y-m' (m 1..12), 'y-13' = tredicesima, 'y-14' = altre entrate extra (anno di accredito)
  const sal = {};
  DB.stipendiStorici.forEach(s => { const k = s.anno + '-' + s.mese; sal[k] = (sal[k] || 0) + (s.importo || 0); });
  ALL.forEach(x => {
    const p = pd(x.data), r = x.r;
    if (r.stipendio !== null) { let cy = p.y, cm = p.m - 1; if (cm === 0) { cm = 12; cy--; } sal[cy + '-' + cm] = r.stipendio; }
    if (r.tredicesima) { const k = p.y + '-13'; sal[k] = (sal[k] || 0) + r.tredicesima; }
    if (r.extra) { const k = p.y + '-14'; sal[k] = (sal[k] || 0) + r.extra; }
  });
  const salYears = [...new Set(Object.keys(sal).map(k => +k.split('-')[0]))].sort();
  const salSeries = [];
  salYears.forEach(y => { for (let m = 1; m <= 12; m++) { const v = sal[y + '-' + m]; if (v !== undefined) salSeries.push({ y, m, v }); } });

  // Riepilogo per anno (anno della rilevazione di stipendio)
  const years = {};
  P.forEach(p => {
    const Y = years[p.y] || (years[p.y] = { y: p.y, entrate: 0, stipendi: 0, tredicesima: 0, extra: 0, spese: 0, bilancio: 0, saldoFine: null, n: 0 });
    Y.entrate += p.entrate; Y.stipendi += p.stipendio || 0; Y.tredicesima += p.tredicesima || 0; Y.extra += p.extra || 0;
    if (p.spese !== null) Y.spese += p.spese;
    if (p.bilancio !== null) Y.bilancio += p.bilancio;
    Y.saldoFine = p.saldoDopo; Y.n++;
  });
  CACHE = { P, last, openNotes, openRil, latest, ALL, sal, salYears, salSeries, years };
  return CACHE;
}
function incOf(r) { return (r.stipendio || 0) + (r.tredicesima || 0) + (r.extra || 0); }
function prevPeriod(p) { return calc().P[p.i - 1] || null; }
function sameMonthLastYear(p) { return calc().P.find(q => q.y === p.y - 1 && q.m === p.m) || null; }
function salaryComp(p) { let cy = p.y, cm = p.m - 1; if (cm === 0) { cm = 12; cy--; } return { cy, cm }; }
function notesTotal(ns, tipo) { return ns.filter(n => n.tipo === tipo && n.importo).reduce((a, n) => a + n.importo, 0); }

// ---------- Navigation ----------
let TAB = 'home';
const STACK = []; // pagine aperte sopra la tab: {render, title}
let charts = [];
function destroyCharts() { charts.forEach(c => c.destroy()); charts = []; }

function go(tab) {
  if (tab !== 'home' && TAB === 'home') navPush();
  TAB = tab; STACK.length = 0;
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  render();
}
function navPush() { try { history.pushState({ f: 1 }, ''); } catch (e) { } }
function push(page) { navPush(); STACK.push(page); render(); window.scrollTo(0, 0); }
function back() { if (!document.getElementById('sheet').classList.contains('hidden')) { closeSheet(); return true; } if (STACK.length) { STACK.pop(); render(); return true; } if (TAB !== 'home') { go('home'); return true; } return false; }
window.handleBack = back;
window.addEventListener('popstate', () => { if (!back()) { try { history.back(); } catch (e) { } } });

function render() {
  destroyCharts();
  const view = document.getElementById('view');
  const gated = !USER;
  document.body.classList.toggle('gated', gated);
  if (gated) { document.getElementById('backBtn').classList.add('hidden'); document.getElementById('topAction').innerHTML = ''; setTitle('Finanze'); const f = document.querySelector('.fab'); if (f) f.remove(); view.innerHTML = renderGate(); return; }
  if (!DB.rilevazioni.length && SYNC.state !== 'busy' && !STACK.length && TAB !== 'altro') { document.getElementById('backBtn').classList.add('hidden'); setTitle('Finanze'); view.innerHTML = renderEmpty(); return; }
  const top = STACK[STACK.length - 1];
  document.getElementById('backBtn').classList.toggle('hidden', !top);
  document.getElementById('topAction').innerHTML = '';
  const old = document.querySelector('.fab'); if (old) old.remove();
  const sy = window.scrollY;
  if (top) { setTitle(top.title()); view.innerHTML = top.render(); top.after && top.after(); }
  else { const T = TABS[TAB]; setTitle(T.title); view.innerHTML = T.render(); T.after && T.after(); }
  return sy;
}
function renderEmpty() {
  return `<div class="card"><h2>Benvenuto</h2><p>Il database è vuoto. Per caricare tutto il tuo storico:</p>
    <ol class="muted"><li>apri la vecchia app Finanze sul telefono</li><li>vai in <b>Backup → Esporta backup (.json)</b></li><li>qui tocca <b>Importa backup</b> e scegli quel file</li></ol>
    <button class="btn block" onclick="importJson()">Importa backup (.json)</button>
    <button class="btn sec block" style="margin-top:8px" onclick="editRil()">Oppure inizia con una rilevazione</button></div>`;
}
function setTitle(t) { document.getElementById('title').textContent = t; }
function rerender() { const y = window.scrollY; render(); window.scrollTo(0, y); }

// ---------- Charts helpers ----------
function css(v) { return getComputedStyle(document.documentElement).getPropertyValue(v).trim(); }
function baseOpts(extra) {
  const grid = css('--grid'), t2 = css('--text2');
  Chart.defaults.font.family = 'system-ui, Roboto, sans-serif';
  Chart.defaults.color = t2;
  const o = {
    responsive: true, maintainAspectRatio: false, animation: false,
    interaction: { mode: 'index', intersect: false },
    plugins: {
      legend: { display: false, labels: { boxWidth: 12, boxHeight: 12, usePointStyle: true } },
      tooltip: { callbacks: { label: c => (c.dataset.label ? c.dataset.label + ': ' : '') + eur(c.parsed.y) } },
    },
    scales: {
      x: { grid: { display: false }, ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 6 } },
      y: { grid: { color: grid }, border: { display: false }, ticks: { maxTicksLimit: 5, callback: v => nf.format(v) } },
    },
  };
  return deepMerge(o, extra || {});
}
function deepMerge(a, b) { for (const k in b) { if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) && a[k] && typeof a[k] === 'object') deepMerge(a[k], b[k]); else a[k] = b[k]; } return a; }
function mkChart(id, cfg) { const el = document.getElementById(id); if (!el) return; charts.push(new Chart(el, cfg)); }
function lineDs(label, data, color, extra) { return Object.assign({ label, data, borderColor: color, backgroundColor: color, borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, tension: 0.25, spanGaps: true }, extra || {}); }

// ---------- HOME ----------
let homeRange = '24';
const TABS = {};
TABS.home = {
  title: 'Finanze',
  render() {
    const { P, last, openNotes } = calc();
    if (!last) return `<div class="card empty">Nessuna rilevazione. Aggiungi la prima.</div>` + btnNew();
    const prevDone = [...P].reverse().find(p => !p.pending && p.bilancio !== null);
    const ultimi12 = P.filter(p => p.spese !== null).slice(-12);
    const mediaSpese = ultimi12.reduce((a, p) => a + p.spese, 0) / (ultimi12.length || 1);
    const stip = P.filter(p => p.stipendio !== null);
    const sLast = stip[stip.length - 1], sPrev = stip[stip.length - 2];
    const Y = calc().years[last.y] || { bilancio: 0 };
    const { latest, openRil } = calc();
    let h = '';
    h += `<div class="card"><div class="muted">Saldo sul conto · ${dLong(latest.data)}</div><div class="hero">${eur(latest.dopo)}</div>`;
    if (openRil.length) { const d = latest.dopo - last.saldoDopo; h += `<div class="muted" style="margin-top:4px">Dall'ultimo stipendio (${dShort(last.al)}): <b class="${cls(d)}">${sgn(d)}</b></div>`; }
    h += `</div>`;
    if (prevDone) {
      h += `<div class="card" onclick="openPeriod('${prevDone.r.id}')"><div class="muted">Da stipendio a stipendio · ${prevDone.label}${prevDone.hasDot ? '<span class="dot"></span>' : ''}</div>
      <div class="hero ${cls(prevDone.bilancio)}">${sgn(prevDone.bilancio)}</div>
      <div class="muted">Entrate ${eur(prevDone.entrate)} · spese ${eur(prevDone.spese)}</div></div>`;
    }
    h += `<div class="kpis" style="margin-bottom:12px">
      <div class="kpi"><div class="l">Ultimo stipendio</div><div class="v">${eur(sLast && sLast.stipendio)}</div><div class="d ${cls(sLast && sPrev ? sLast.stipendio - sPrev.stipendio : 0)}">${sLast && sPrev ? sgn(sLast.stipendio - sPrev.stipendio) + ' sul precedente' : ''}</div></div>
      <div class="kpi"><div class="l">Spesa media (12 mesi)</div><div class="v">${eur(mediaSpese)}</div><div class="d muted">al mese</div></div>
      <div class="kpi"><div class="l">Risparmio ${last.y}</div><div class="v ${cls(Y.bilancio)}">${sgn(Y.bilancio)}</div><div class="d muted">da inizio anno</div></div>
      <div class="kpi" onclick="openOpen()"><div class="l">Periodo in corso${openNotes.length ? '<span class="dot"></span>' : ''}</div><div class="v">${openNotes.length} note</div><div class="d muted">dal ${dShort(last.al)} ›</div></div>
    </div>`;
    h += `<div class="card"><h2>Andamento del conto</h2>
      <div class="chips">${[['12', '1 anno'], ['24', '2 anni'], ['36', '3 anni'], ['all', 'Tutto']].map(([k, l]) => `<button class="chip ${homeRange === k ? 'on' : ''}" onclick="homeRange='${k}';rerender()">${l}</button>`).join('')}</div>
      <div class="chart-box"><canvas id="cHome"></canvas></div></div>`;
    h += `<div class="row-btns" style="margin-bottom:12px"><button class="btn" onclick="editRil()">+ Rilevazione</button><button class="btn sec" onclick="editNote()">+ Nota spesa</button></div>`;
    return h;
  },
  after() {
    const { P } = calc(); if (!P.length) return;
    contoChart('cHome', contoSeries(homeRange));
  },
};
function contoSeries(range) {
  const { ALL } = calc();
  if (range === 'all' || !ALL.length) return ALL;
  const t = new Date(); t.setMonth(t.getMonth() - (+range));
  const cut = t.toISOString().slice(0, 10);
  return ALL.filter(x => x.data >= cut);
}
function openPoint(x) {
  const { P, last } = calc();
  const p = P.find(q => q.r.data >= x.data);
  if (p) openPeriod(p.r.id); else openOpen();
}
function contoChart(id, S) {
  mkChart(id, { type: 'line', data: { labels: S.map(x => { const p = pd(x.data); return p.d + ' ' + MESI3[p.m - 1] + ' ' + String(p.y).slice(2); }),
    datasets: [lineDs('Saldo', S.map(x => x.dopo), css('--s1'), { pointRadius: S.map(x => x.isSal ? 0 : 3), pointBackgroundColor: css('--s2'), pointBorderColor: css('--s2'), fill: { target: 'origin', above: hexA(css('--s1'), .10) } })] },
    options: baseOpts({ onClick: (e, els) => { if (els.length) openPoint(S[els[0].index]); }, plugins: { tooltip: { callbacks: { afterLabel: c => S[c.dataIndex].isSal ? 'giorno di stipendio' : 'rilevazione libera' + (S[c.dataIndex].r.nota ? ': ' + S[c.dataIndex].r.nota.slice(0, 60) : '') } } } }) });
}
function btnNew() { return `<button class="btn block" onclick="editRil()">+ Nuova rilevazione</button>`; }
function hexA(hex, a) { const h = hex.replace('#', ''); const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16); return `rgba(${n >> 16 & 255},${n >> 8 & 255},${n & 255},${a})`; }

// ---------- MESI ----------
TABS.mesi = {
  title: 'Mesi',
  render() {
    const { P, openNotes, last } = calc();
    let h = '';
    if (last) {
      h += `<div class="list"><div class="item" onclick="openOpen()"><div class="main"><div class="t">Periodo in corso${openNotes.length ? '<span class="dot"></span>' : ''}</div><div class="s">dal ${dShort(last.al)} · ${openNotes.length} note spese</div></div><div class="r muted">›</div></div></div>`;
    }
    const byY = {};
    [...P].reverse().forEach(p => (byY[p.y] = byY[p.y] || []).push(p));
    Object.keys(byY).sort((a, b) => b - a).forEach(y => {
      const Y = calc().years[y];
      h += `<div class="list"><div class="yh">${y} · risparmio <span class="${cls(Y.bilancio)}">${sgn(Y.bilancio)}</span></div>`;
      byY[y].forEach(p => {
        h += `<div class="item" onclick="openPeriod('${p.r.id}')"><div class="main"><div class="t">${MESI[p.m - 1]}${p.hasDot ? '<span class="dot"></span>' : ''}</div>
        <div class="s">${p.pending ? '<span class="badge">stipendio da inserire</span> ' : 'Stip. ' + eur(p.stipendio) + (p.tredicesima ? ' + 13ª ' + eur(p.tredicesima) : '') + (p.extra ? ' + extra ' + eur(p.extra) : '') + ' · '}spese ${eur(p.spese)}</div></div>
        <div class="r"><div class="big ${cls(p.bilancio)}">${p.bilancio === null ? '–' : sgn(p.bilancio)}</div><div class="muted">${eur(p.saldoDopo)}</div></div></div>`;
      });
      h += `</div>`;
    });
    return h;
  },
  after() { addFab(() => editRil()); },
};
function addFab(fn) { const b = document.createElement('button'); b.className = 'fab'; b.textContent = '+'; b.onclick = fn; document.body.appendChild(b); }

function openPeriod(id) {
  push({
    title: () => { const p = calc().P.find(q => q.r.id === id); return p ? p.label : 'Mese'; },
    render: () => renderPeriod(id),
    after: () => afterPeriod(id),
  });
}
function renderPeriod(id) {
  const p = calc().P.find(q => q.r.id === id);
  if (!p) { setTimeout(back, 0); return ''; }
  const prev = prevPeriod(p), ly = sameMonthLastYear(p);
  document.getElementById('topAction').innerHTML = `<button onclick="editRil('${id}')">Modifica</button>`;
  const cmp = (a, b, invert) => (a === null || b === null || a === undefined || b === undefined) ? '' : `<div class="muted ${cls(invert ? b - a : a - b)}">${sgn(a - b)}</div>`;
  let h = `<div class="card"><div class="muted">${p.dal ? 'Dal ' + dLong(p.dal) + ' al ' + dLong(p.al) : 'Prima rilevazione · ' + dLong(p.al)}</div>
    <div class="muted" style="margin-top:8px">Bilancio da stipendio a stipendio</div>
    <div class="hero ${cls(p.bilancio)}">${p.bilancio === null ? '–' : sgn(p.bilancio)}</div>
    ${p.pending ? '<div class="notebox" style="border-color:var(--s1)">Stipendio non ancora inserito: il bilancio conta solo le spese. <a href="#" onclick="editRil(\'' + id + '\');return false">Aggiungilo</a></div>' : ''}
  </div>`;
  h += `<div class="card"><div class="grid2">
    <div><div class="l">Saldo prima dello stipendio</div><div class="v">${eur(p.saldoPrima)}</div></div>
    <div><div class="l">Saldo dopo</div><div class="v">${eur(p.saldoDopo)}</div></div>
    <div><div class="l">Stipendio</div><div class="v">${eur(p.stipendio)}</div>${prev ? cmp(p.stipendio, prev.stipendio) : ''}</div>
    <div><div class="l">Tredicesima / extra</div><div class="v">${p.tredicesima || p.extra ? [p.tredicesima ? eur(p.tredicesima) + ' <span class="muted">13ª</span>' : '', p.extra ? eur(p.extra) + ' <span class="muted">extra</span>' : ''].filter(Boolean).join('<br>') : '–'}</div></div>
    <div><div class="l">Spese del periodo</div><div class="v">${eur(p.spese)}</div>${prev ? cmp(p.spese, prev.spese, true) : ''}</div>
    <div><div class="l">Entrate totali</div><div class="v">${eur(p.entrate)}</div></div>
  </div>
  ${p.extraNote.length ? `<div class="notebox" style="border-color:var(--s1)">Entrate extra: ${esc(p.extraNote.join('; '))}</div>` : ''}
  ${p.r.rettifica ? `<div class="muted" style="margin-top:8px">Altri movimenti il giorno dello stipendio: ${sgn(p.r.rettifica)}</div>` : ''}
  ${p.r.nota ? `<div class="notebox">${esc(p.r.nota)}</div>` : ''}
  </div>`;
  h += `<div class="card"><h2>Confronto</h2><table class="t"><tr><th></th><th>${esc(p.short)}</th><th>Mese prima</th><th>Anno prima</th></tr>
    ${[['Stipendio', 'stipendio'], ['Spese', 'spese'], ['Bilancio', 'bilancio'], ['Saldo', 'saldoDopo']].map(([l, k]) => `<tr><td>${l}</td><td>${eur(p[k])}</td><td>${prev ? eur(prev[k]) : '–'}</td><td>${ly ? eur(ly[k]) : '–'}</td></tr>`).join('')}
  </table><div class="chart-box" style="height:180px;margin-top:10px"><canvas id="cPer"></canvas></div></div>`;
  h += `<div class="card"><h2>Rilevazioni libere nel periodo</h2>${rilList(p.libere, prev ? prev.saldoDopo : null)}</div>`;
  h += `<div class="card"><h2>Note spese del periodo ${p.hasDot ? '<span class="dot"></span>' : ''}</h2>${notesList(p.notes)}
    <button class="btn sec block" style="margin-top:10px" onclick="editNote(null,'${p.al}')">+ Aggiungi nota in questo periodo</button></div>`;
  return h;
}
function afterPeriod(id) {
  const { P } = calc(); const k = P.findIndex(q => q.r.id === id); if (k < 0) return;
  const S = P.slice(Math.max(0, k - 5), k + 1).filter(p => p.spese !== null);
  mkChart('cPer', { type: 'bar', data: { labels: S.map(p => p.short), datasets: [
    { label: 'Entrate', data: S.map(p => p.entrate), backgroundColor: css('--s1'), borderRadius: 4, barPercentage: .8, categoryPercentage: .7 },
    { label: 'Spese', data: S.map(p => p.spese), backgroundColor: css('--s2'), borderRadius: 4, barPercentage: .8, categoryPercentage: .7 },
  ] }, options: baseOpts({ plugins: { legend: { display: true, position: 'bottom' } } }) });
}
function openOpen() {
  push({ title: () => 'Periodo in corso', render: () => {
    const { last, openNotes, openRil, latest } = calc();
    const d = openRil.length ? latest.dopo - last.saldoDopo : null;
    return `<div class="card"><div class="muted">Dall'ultimo stipendio (${dLong(last.al)}) a oggi</div>
      <div class="hero ${cls(d)}">${d === null ? '–' : sgn(d)}</div>
      <div class="muted">${openRil.length ? 'Saldo dopo lo stipendio ' + eur(last.saldoDopo) + ' → ultima rilevazione ' + eur(latest.dopo) + ' (' + dShort(latest.data) + ')' : 'Nessuna rilevazione libera dopo lo stipendio. Aggiungine una quando vuoi.'}</div>
      <div class="grid2" style="margin-top:10px">
      <div><div class="l">Uscite annotate</div><div class="v">${eur(notesTotal(openNotes, 'uscita'))}</div></div>
      <div><div class="l">Entrate annotate</div><div class="v">${eur(notesTotal(openNotes, 'entrata'))}</div></div></div></div>
      <div class="card"><h2>Rilevazioni libere</h2>${rilList(openRil, last.saldoDopo)}</div>
      <div class="card"><h2>Note spese</h2>${notesList(openNotes)}<button class="btn sec block" style="margin-top:10px" onclick="editNote()">+ Nota spesa</button></div>
      <button class="btn block" onclick="editRil()">+ Nuova rilevazione</button>`;
  } });
}
function rilList(rs, base) {
  if (!rs.length) return `<div class="muted">Nessuna.</div>`;
  return rs.map(x => `<div class="item" style="padding:10px 0" onclick="editRil('${x.r.id}')"><div class="main"><div class="t" style="font-weight:500">${dLong(x.data)}</div><div class="s" style="white-space:normal">${x.inc ? 'entrata ' + eur(x.inc) + (x.r.nota ? ' · ' : '') : ''}${esc(x.r.nota) || (x.inc ? '' : 'rilevazione libera')}</div></div>
    <div class="r"><div class="big">${eur(x.dopo)}</div>${base !== null ? `<div class="muted ${cls(x.dopo - base)}">${sgn(x.dopo - base)} dallo stipendio</div>` : ''}</div></div>`).join('');
}
function notesList(ns) {
  if (!ns.length) return `<div class="muted">Nessuna nota.</div>`;
  return ns.map(n => `<div class="item" style="padding:10px 0" onclick="editNote('${n.id}')"><div class="main"><div class="t" style="font-weight:500;white-space:normal">${esc(n.voce) || '<i>senza descrizione</i>'}</div><div class="s">${dLong(n.data)} · ${n.tipo}</div></div>
    <div class="r big ${n.tipo === 'entrata' ? 'pos' : ''}">${n.importo ? (n.tipo === 'entrata' ? '+' : '−') + eur(n.importo) : ''}</div></div>`).join('');
}

// ---------- GRAFICI ----------
let gSec = 'conto', gYear = null, gRange = 'all';
TABS.grafici = {
  title: 'Grafici',
  render() {
    const { P, years, salYears } = calc();
    const yrs = Object.keys(years).map(Number).sort();
    if (!P.length) return '<div class="card empty">Ancora nessun dato.</div>';
    if (gYear === null) gYear = yrs[yrs.length - 1];
    let h = `<div class="seg">${[['conto', 'Conto'], ['anno', 'Anno'], ['stipendio', 'Stipendio']].map(([k, l]) => `<button class="${gSec === k ? 'on' : ''}" onclick="gSec='${k}';rerender()">${l}</button>`).join('')}</div>`;
    if (gSec === 'conto') {
      h += `<div class="chips">${[['12', '1 anno'], ['24', '2 anni'], ['36', '3 anni'], ['all', 'Tutto']].map(([k, l]) => `<button class="chip ${gRange === k ? 'on' : ''}" onclick="gRange='${k}';rerender()">${l}</button>`).join('')}</div>`;
      h += `<div class="card"><h2>Andamento totale del conto <span class="sub">tutte le rilevazioni; pallino = rilevazione libera</span></h2><div class="chart-box tall"><canvas id="cConto"></canvas></div></div>`;
      h += `<div class="card"><h2>Bilancio da stipendio a stipendio <span class="sub">tocca una barra per aprire il mese</span></h2><div class="chart-box"><canvas id="cBil"></canvas></div></div>`;
      h += `<div class="card"><h2>Spese per periodo</h2><div class="chart-box"><canvas id="cSpese"></canvas></div></div>`;
    } else if (gSec === 'anno') {
      h += `<div class="chips">${yrs.map(y => `<button class="chip ${gYear === y ? 'on' : ''}" onclick="gYear=${y};rerender()">${y}</button>`).join('')}</div>`;
      const Y = years[gYear], Yp = years[gYear - 1];
      const d = (a, b) => b ? `<div class="d ${cls(a - b)}" style="font-size:12px">${sgn(a - b)} su ${gYear - 1}</div>` : '';
      h += `<div class="kpis" style="margin-bottom:12px">
        <div class="kpi"><div class="l">Entrate ${gYear}</div><div class="v">${eur(Y.entrate)}</div>${d(Y.entrate, Yp && Yp.entrate)}</div>
        <div class="kpi"><div class="l">Spese ${gYear}</div><div class="v">${eur(Y.spese)}</div>${Yp ? `<div class="d ${cls(Yp.spese - Y.spese)}" style="font-size:12px">${sgn(Y.spese - Yp.spese)} su ${gYear - 1}</div>` : ''}</div>
        <div class="kpi"><div class="l">Risparmio</div><div class="v ${cls(Y.bilancio)}">${sgn(Y.bilancio)}</div></div>
        <div class="kpi"><div class="l">Saldo a fine anno</div><div class="v">${eur(Y.saldoFine)}</div></div></div>`;
      h += `<div class="card"><h2>Entrate e spese ${gYear} <span class="sub">tocca un mese per aprirlo</span></h2><div class="chart-box tall"><canvas id="cAnno"></canvas></div></div>`;
      h += `<div class="card"><h2>Mesi del ${gYear}</h2><div class="scroll-x"><table class="t"><tr><th>Mese</th><th>Stipendio</th><th>Spese</th><th>Bilancio</th><th>Saldo</th></tr>
        ${P.filter(p => p.y === gYear).map(p => `<tr onclick="openPeriod('${p.r.id}')"><td>${MESI3[p.m - 1]}${p.hasDot ? '<span class="dot"></span>' : ''}</td><td>${eur(p.stipendio)}</td><td>${eur(p.spese)}</td><td class="${cls(p.bilancio)}">${sgn(p.bilancio)}</td><td>${eur(p.saldoDopo)}</td></tr>`).join('')}</table></div></div>`;
      h += `<div class="card"><h2>Tutti gli anni</h2><div class="scroll-x"><table class="t"><tr><th>Anno</th><th>Entrate</th><th>Spese</th><th>Risparmio</th><th>Saldo fine</th></tr>
        ${yrs.map(y => { const Z = years[y]; return `<tr><td>${y}</td><td>${eur(Z.entrate)}</td><td>${eur(Z.spese)}</td><td class="${cls(Z.bilancio)}">${sgn(Z.bilancio)}</td><td>${eur(Z.saldoFine)}</td></tr>`; }).join('')}</table></div>
        <div class="muted" style="margin-top:6px">L'anno è quello della rilevazione: ogni mese va da uno stipendio al successivo.</div></div>`;
    } else {
      const { sal } = calc();
      h += `<div class="card"><h2>Andamento dello stipendio <span class="sub">per mese di competenza</span></h2><div class="chart-box tall"><canvas id="cSal"></canvas></div></div>`;
      h += `<div class="card"><h2>Tredicesima per anno</h2><div class="chart-box" style="height:200px"><canvas id="cTred"></canvas></div></div>`;
      h += `<div class="card"><h2>Anno su anno</h2><div class="chart-box tall"><canvas id="cSalY"></canvas></div></div>`;
      const ys = salYears;
      h += `<div class="card"><h2>Tabella stipendi</h2><div class="scroll-x"><table class="t"><tr><th>Mese</th>${ys.map(y => `<th>${y}</th>`).join('')}</tr>
        ${MESI3.concat(['tredicesima', 'altre entrate']).map((ml, i) => `<tr><td>${ml}</td>${ys.map((y, j) => { const v = sal[y + '-' + (i + 1)]; const pv = j > 0 ? sal[ys[j - 1] + '-' + (i + 1)] : undefined; return `<td>${v === undefined ? '–' : eur(v)}${v !== undefined && pv !== undefined ? `<div class="${cls(v - pv)}" style="font-size:11px">${sgn(v - pv)}</div>` : ''}</td>`; }).join('')}</tr>`).join('')}
        <tr><th>Media</th>${ys.map(y => { const v = []; for (let m = 1; m <= 12; m++) if (sal[y + '-' + m] !== undefined) v.push(sal[y + '-' + m]); return `<th>${v.length ? eur(v.reduce((a, b) => a + b, 0) / v.length) : '–'}</th>`; }).join('')}</tr>
        <tr><th>Totale</th>${ys.map(y => { let t = 0; for (let m = 1; m <= 13; m++) t += sal[y + '-' + m] || 0; return `<th>${eur(t)}</th>`; }).join('')}</tr>
        </table></div><div class="muted" style="margin-top:6px">Lo stipendio accreditato a inizio mese è quello del mese prima. Il totale comprende stipendi e tredicesima; le altre entrate (730, rimborsi, welfare) sono a parte.</div></div>`;
    }
    return h;
  },
  after() {
    const { P, salSeries, sal, salYears } = calc();
    if (!P.length) return;
    if (gSec === 'conto') {
      const S0 = contoSeries(gRange); const S = S0.length ? P.filter(p => p.al >= S0[0].data) : P;
      const click = (e, els) => { if (els.length) openPeriod(S[els[0].index].r.id); };
      contoChart('cConto', contoSeries(gRange));
      mkChart('cBil', { type: 'bar', data: { labels: S.map(p => p.short), datasets: [{ label: 'Bilancio', data: S.map(p => p.bilancio), backgroundColor: S.map(p => (p.bilancio || 0) >= 0 ? css('--pos') : css('--neg')), borderRadius: 3 }] },
        options: baseOpts({ onClick: click, plugins: { tooltip: { callbacks: { label: c => 'Bilancio: ' + sgn(c.parsed.y), afterLabel: c => S[c.dataIndex].notes.length ? '● ' + S[c.dataIndex].notes.map(n => n.voce).join(', ').slice(0, 80) : '' } } } }) });
      mkChart('cSpese', { type: 'bar', data: { labels: S.map(p => p.short), datasets: [{ label: 'Spese', data: S.map(p => p.spese), backgroundColor: css('--s2'), borderRadius: 3 }] },
        options: baseOpts({ onClick: click, plugins: { tooltip: { callbacks: { afterLabel: c => S[c.dataIndex].notes.length ? '● ' + S[c.dataIndex].notes.map(n => n.voce).join(', ').slice(0, 80) : '' } } } }) });
    } else if (gSec === 'anno') {
      const S = P.filter(p => p.y === gYear);
      mkChart('cAnno', { type: 'bar', data: { labels: S.map(p => MESI3[p.m - 1] + (p.hasDot ? ' ●' : '')), datasets: [
        { label: 'Entrate', data: S.map(p => p.entrate), backgroundColor: css('--s1'), borderRadius: 4, barPercentage: .85, categoryPercentage: .75 },
        { label: 'Spese', data: S.map(p => p.spese), backgroundColor: css('--s2'), borderRadius: 4, barPercentage: .85, categoryPercentage: .75 },
      ] }, options: baseOpts({ onClick: (e, els) => { if (els.length) openPeriod(S[els[0].index].r.id); }, scales: { x: { ticks: { maxTicksLimit: 12 } } }, plugins: { legend: { display: true, position: 'bottom' } } }) });
    } else {
      mkChart('cSal', { type: 'line', data: { labels: salSeries.map(s => MESI3[s.m - 1] + ' ' + String(s.y).slice(2)), datasets: [lineDs('Stipendio', salSeries.map(s => s.v), css('--s1'), { pointRadius: 2 })] }, options: baseOpts() });
      const ty = salYears.filter(y => sal[y + '-13'] !== undefined);
      mkChart('cTred', { type: 'bar', data: { labels: ty.map(String), datasets: [{ label: 'Tredicesima', data: ty.map(y => sal[y + '-13']), backgroundColor: css('--s1'), borderRadius: 4, maxBarThickness: 48 }] },
        options: baseOpts({ scales: { x: { ticks: { maxTicksLimit: 12 } } }, plugins: { tooltip: { callbacks: { afterLabel: c => c.dataIndex > 0 ? sgn(c.parsed.y - sal[ty[c.dataIndex - 1] + '-13']) + ' sull\'anno prima' : '' } } } }) });
      const pal = ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'];
      const palD = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
      const dark = matchMedia('(prefers-color-scheme: dark)').matches;
      const ys = salYears.slice(-5);
      mkChart('cSalY', { type: 'line', data: { labels: MESI3, datasets: ys.map((y, i) => lineDs(String(y), MESI3.map((_, m) => sal[y + '-' + (m + 1)] ?? null), (dark ? palD : pal)[i], { pointRadius: 2, tension: 0, borderWidth: y === ys[ys.length - 1] ? 3 : 2 })) },
        options: baseOpts({ scales: { x: { ticks: { maxTicksLimit: 12 } } }, plugins: { legend: { display: true, position: 'bottom' } } }) });
    }
  },
};

// ---------- NOTE ----------
let noteFilter = '';
TABS.note = {
  title: 'Note spese',
  render() {
    const { P, openNotes } = calc();
    let h = `<div class="card muted">Annota spese o entrate particolari (es. una multa, l'assicurazione). Servono a ricordare cosa è successo: il mese con delle note si segna con un pallino <span class="dot"></span>. Non cambiano i calcoli, che arrivano dal saldo del conto.</div>`;
    h += `<label class="f"><input id="nf" placeholder="Cerca nelle note…" value="${esc(noteFilter)}" oninput="noteFilter=this.value;filterNotes()"></label>`;
    h += `<div id="notesWrap">${notesHtml()}</div>`;
    return h;
  },
  after() { addFab(() => editNote()); },
};
function notesHtml() {
  const { P, openNotes, last } = calc();
  const q = noteFilter.trim().toLowerCase();
  const f = ns => q ? ns.filter(n => (n.voce || '').toLowerCase().includes(q)) : ns;
  let h = '';
  const on = f(openNotes);
  if (on.length) h += `<div class="list"><div class="yh">Periodo in corso</div><div style="padding:0 14px">${notesList([...on].reverse())}</div></div>`;
  [...P].reverse().forEach(p => { const ns = f(p.notes); if (ns.length) h += `<div class="list"><div class="yh" onclick="openPeriod('${p.r.id}')">${p.label} ›</div><div style="padding:0 14px">${notesList([...ns].reverse())}</div></div>`; });
  return h || `<div class="empty">Nessuna nota.</div>`;
}
function filterNotes() { document.getElementById('notesWrap').innerHTML = notesHtml(); }

// ---------- BACKUP ----------
TABS.altro = {
  title: 'Backup',
  render() {
    const { P } = calc();
    return `<div class="card"><h2>Account</h2><div class="muted">Accesso come <b>${esc(USER ? (USER.email || USER.displayName) : '')}</b><br>${P.length} rilevazioni, ${DB.note.length} note spese, salvate online nel tuo database e su questo dispositivo.<br>${SYNC.state === 'ok' ? 'Ultima sincronizzazione: ' + SYNC.at.toLocaleTimeString('it-IT') : SYNC.state === 'err' ? '<span class="neg">' + esc(SYNC.msg) + '</span>' : ''}</div>
      <div class="row-btns" style="margin-top:10px"><button class="btn sec" onclick="syncNow().then(()=>{rerender();toast(SYNC.state==='ok'?'Sincronizzato':'Non sincronizzato')})">Sincronizza ora</button><button class="btn danger" onclick="logout()">Esci</button></div>
      <button class="btn sec block" style="margin-top:8px" onclick="showCopies()">Copie di sicurezza</button></div>
    <div class="card"><h2>Esporta backup</h2><div class="muted" style="margin-bottom:10px">I dati sono già online, ma puoi sempre tenerti una copia su file (.json), da reimportare quando vuoi.</div>
      <button class="btn block" onclick="exportJson()">Esporta backup (.json)</button>
      <button class="btn sec block" style="margin-top:8px" onclick="exportXlsx()">Esporta in Excel (.xlsx)</button>
      <div class="muted" style="margin-top:6px">Il file Excel serve per leggere i dati sul PC. Per ripristinare usa il backup .json.</div></div>
    <div class="card"><h2>Importa backup</h2><div class="muted" style="margin-bottom:10px">Sostituisce i dati (qui e online) con quelli del file .json scelto.</div>
      <button class="btn sec block" onclick="importJson()">Importa backup (.json)</button></div>
    <div class="card"><h2>Come funziona</h2><div class="muted">
      <p><b>Rilevazione libera</b>: quando vuoi (es. dopo una spesa importante) scrivi il saldo del conto. Compare nel grafico del conto e ti dice quanto sei sopra o sotto rispetto all'ultimo stipendio.</p>
      <p><b>Rilevazione con stipendio</b>: il giorno dello stipendio scrivi il saldo <i>prima</i>, l'importo dello stipendio e, se vuoi, il saldo <i>dopo</i>. L'app calcola le spese dall'ultimo stipendio e il bilancio (+300 €, −600 €…).</p>
      <p><b>Spese del periodo</b> = saldo dopo lo stipendio precedente − saldo prima di questo stipendio.</p>
      <p><b>Bilancio</b> = saldo dopo questo stipendio − saldo dopo il precedente.</p>
      <p><b>Mesi</b>: ogni mese è il periodo che finisce con lo stipendio di quel mese.</p></div></div>
    <div class="muted" style="text-align:center;margin:10px">Finanze 2.0</div>`;
  },
};
function b64utf8(s) { return btoa(unescape(encodeURIComponent(s))); }
function stamp() { return today(); }
function doExport(name, mime, b64) {
  { const a = document.createElement('a'); a.href = 'data:' + mime + ';base64,' + b64; a.download = name; a.click(); }
}
function exportJson() { doExport('finanze-backup-' + stamp() + '.json', 'application/json', b64utf8(JSON.stringify(DB, null, 1))); }
function exportXlsx() {
  const { P } = calc();
  const wb = XLSX.utils.book_new();
  const r1 = P.map(p => ({ 'Mese': p.label, 'Data rilevazione': p.al, 'Saldo prima stipendio': p.saldoPrima, 'Stipendio': p.stipendio, 'Tredicesima': p.tredicesima, 'Altre entrate': p.extra, 'Nota entrate': p.extraNote.join('; '), 'Altri movimenti giorno stipendio': p.r.rettifica || null, 'Saldo dopo': p.saldoDopo, 'Spese periodo': p.spese, 'Bilancio': p.bilancio, 'Nota': p.r.nota, 'Note spese nel periodo': p.notes.map(n => n.voce + (n.importo ? ' (' + n.importo + ' €)' : '')).join('; ') }));
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(r1), 'Mesi');
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(DB.note.slice().sort((a, b) => a.data < b.data ? -1 : 1).map(n => ({ 'Data': n.data, 'Tipo': n.tipo, 'Importo': n.importo, 'Voce': n.voce }))), 'Note spese');
  const { years } = calc();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(Object.values(years).map(Y => ({ 'Anno': Y.y, 'Entrate': Y.entrate, 'di cui stipendi': Y.stipendi, 'di cui tredicesima': Y.tredicesima, 'di cui altre entrate': Y.extra, 'Spese': Y.spese, 'Risparmio': Y.bilancio, 'Saldo fine anno': Y.saldoFine }))), 'Anni');
  const { sal, salYears } = calc();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Mese', ...salYears]].concat(MESI.concat(['Tredicesima', 'Altre entrate']).map((m, i) => [m, ...salYears.map(y => sal[y + '-' + (i + 1)] ?? null)]))), 'Stipendi');
  const b64 = XLSX.write(wb, { bookType: 'xlsx', type: 'base64' });
  doExport('finanze-' + stamp() + '.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', b64);
}
window.onExportDone = s => toast(s === 'ok' ? 'File salvato' : s === 'annullato' ? 'Esportazione annullata' : 'Errore: ' + s);
function importJson() {
  const i = document.createElement('input'); i.type = 'file'; i.onchange = () => { const r = new FileReader(); r.onload = () => window.onImportFile(r.result); r.readAsText(i.files[0]); }; i.click();
}
window.onImportError = e => toast('Errore lettura file: ' + e);
window.onImportFile = text => {
  if (!text) return;
  let d;
  try { d = normalize(JSON.parse(text)); } catch (e) { toast('Questo file non è un backup valido di Finanze (.json)'); return; }
  openSheet(`<h3>Importare il backup?</h3><p>Il file contiene ${d.rilevazioni.length} rilevazioni e ${d.note.length} note spese. I dati attuali (${DB.rilevazioni.length} rilevazioni) verranno sostituiti, anche online.</p>
    <div class="row-btns"><button class="btn sec" onclick="closeSheet()">Annulla</button><button class="btn" id="impOk">Importa</button></div>`);
  document.getElementById('impOk').onclick = () => { DB = d; saveDB(); closeSheet(); toast('Backup importato'); go('home'); };
};

// ---------- Forms ----------
function openSheet(html) { if (document.getElementById('sheet').classList.contains('hidden')) navPush(); document.getElementById('sheetBody').innerHTML = html; document.getElementById('sheet').classList.remove('hidden'); }
function closeSheet() { document.getElementById('sheet').classList.add('hidden'); document.getElementById('sheetBody').innerHTML = ''; }
document.querySelector('.sheet-bg').addEventListener('click', closeSheet);
function val(id) { return num(document.getElementById(id).value); }
function fmtIn(v) { return v === null || v === undefined ? '' : String(v); }

let rilMode = 'stip', TOUCH = {};
const TIPI = [['stipendio', 'Stipendio'], ['tredicesima', 'Tredicesima'], ['extra', 'Entrata extra']];
function entrLine(tipo, imp, nota) {
  return `<div class="eline"><select class="eTipo" onchange="lineTipo(this)">${TIPI.map(([k, l]) => `<option value="${k}" ${k === tipo ? 'selected' : ''}>${l}</option>`).join('')}</select>
    <input class="eImp" inputmode="decimal" placeholder="Importo €" value="${fmtIn(imp)}" oninput="updRilCalc()">
    <button class="icon-btn edel" onclick="this.parentNode.remove();updRilCalc()" aria-label="Togli">×</button>
    <input class="eNota ${tipo === 'extra' ? '' : 'hidden'}" placeholder="Descrizione (es. rimborso 730)" value="${esc(nota || '')}"></div>`;
}
function lineTipo(sel) { sel.parentNode.querySelector('.eNota').classList.toggle('hidden', sel.value !== 'extra'); updRilCalc(); }
function addLine(tipo) {
  const used = [...document.querySelectorAll('.eTipo')].map(x => x.value);
  const t = tipo || (TIPI.map(x => x[0]).find(k => !used.includes(k)) || 'extra');
  document.getElementById('eLines').insertAdjacentHTML('beforeend', entrLine(t, null, ''));
}
function readLines() {
  return [...document.querySelectorAll('.eline')].map(l => ({ tipo: l.querySelector('.eTipo').value, imp: num(l.querySelector('.eImp').value), nota: l.querySelector('.eNota').value.trim() })).filter(l => l.imp !== null);
}
function editRil(id, mode) {
  const r = id ? DB.rilevazioni.find(x => x.id === id) : null;
  const isNew = !r;
  const hasInc = r && incOf(r) > 0;
  if (r) rilMode = hasInc ? 'stip' : 'libera';
  else if (mode) rilMode = mode;
  else { const t = today(), d = +t.slice(8, 10); const salThisMonth = DB.rilevazioni.some(x => x.stipendio !== null && x.data.slice(0, 7) === t.slice(0, 7)); rilMode = (!salThisMonth && d >= 4 && d <= 16) ? 'stip' : 'libera'; }
  let lines = '';
  if (hasInc) {
    if (r.stipendio !== null) lines += entrLine('stipendio', r.stipendio);
    if (r.tredicesima) lines += entrLine('tredicesima', r.tredicesima);
    if (r.extra) lines += entrLine('extra', r.extra, r.extraNota);
  } else lines = entrLine('stipendio', null);
  const dopo = r ? r.saldoPrima + incOf(r) + (hasInc ? (r.rettifica || 0) : 0) : null;
  TOUCH = { prima: !!r, dopo: !!(r && hasInc && r.rettifica) };
  openSheet(`<h3>${isNew ? 'Nuova rilevazione' : 'Modifica rilevazione'}</h3>
    <div class="seg"><button id="mL" onclick="setRilMode('libera')">Rilevazione libera</button><button id="mS" onclick="setRilMode('stip')">Con entrata</button></div>
    <label class="f">Data<input type="date" id="fData" value="${r ? r.data : today()}"></label>
    <label class="f"><span id="lSaldo">Saldo sul conto (€)</span><input id="fSaldo" inputmode="decimal" value="${fmtIn(r && r.saldoPrima)}" placeholder="es. 9990"></label>
    <div id="stipFields">
      <div class="f-l">Entrate</div>
      <div id="eLines">${lines}</div>
      <button class="btn sec" style="padding:8px 12px;font-size:14px;margin-bottom:12px" onclick="addLine()">+ Aggiungi un'altra entrata</button>
      <label class="f">Saldo dopo l'entrata (€)<input id="fDopo" inputmode="decimal" value="${fmtIn(hasInc ? dopo : null)}"></label>
      <div class="muted" style="margin:-6px 0 12px">Scrivi il saldo prima <i>o</i> quello dopo: l'altro si calcola con l'importo.</div>
    </div>
    <label class="f">Nota (facoltativa)<textarea id="fNota" placeholder="es. comprato il divano">${esc(r ? r.nota : '')}</textarea></label>
    <div class="calc" id="fCalc"></div>
    <div class="row-btns">${isNew ? '' : `<button class="btn danger" onclick="delRil('${id}')">Elimina</button>`}<button class="btn sec" onclick="closeSheet()">Annulla</button><button class="btn" onclick="saveRil(${id ? `'${id}'` : 'null'})">Salva</button></div>`);
  window._rilId = id || null;
  document.getElementById('fData').addEventListener('input', updRilCalc);
  document.getElementById('fSaldo').addEventListener('input', e => { TOUCH.prima = e.target.value.trim() !== ''; if (!TOUCH.prima && !TOUCH.dopo) document.getElementById('fDopo').value = ''; updRilCalc(); });
  document.getElementById('fDopo').addEventListener('input', e => { TOUCH.dopo = e.target.value.trim() !== ''; if (!TOUCH.prima && !TOUCH.dopo) document.getElementById('fSaldo').value = ''; updRilCalc(); });
  setRilMode(rilMode);
}
function setRilMode(m) {
  rilMode = m;
  document.getElementById('mL').classList.toggle('on', m === 'libera');
  document.getElementById('mS').classList.toggle('on', m === 'stip');
  document.getElementById('stipFields').classList.toggle('hidden', m !== 'stip');
  document.getElementById('lSaldo').textContent = m === 'stip' ? "Saldo prima dell'entrata (€)" : 'Saldo sul conto (€)';
  updRilCalc();
}
function dopoOf(x) { const inc = incOf(x); return x.saldoPrima + inc + (inc ? (x.rettifica || 0) : 0); }
// Calcola il saldo mancante (prima o dopo) dall'importo delle entrate
function autoFill() {
  const tot = readLines().reduce((a, l) => a + l.imp, 0);
  const fp = document.getElementById('fSaldo'), fd = document.getElementById('fDopo');
  fp.classList.toggle('auto', !TOUCH.prima && TOUCH.dopo); fd.classList.toggle('auto', TOUCH.prima && !TOUCH.dopo);
  if (TOUCH.prima && !TOUCH.dopo) { const v = num(fp.value); fd.value = v === null ? '' : String(Math.round((v + tot) * 100) / 100); }
  else if (TOUCH.dopo && !TOUCH.prima) { const v = num(fd.value); fp.value = v === null ? '' : String(Math.round((v - tot) * 100) / 100); }
  return tot;
}
function updRilCalc() {
  const el = document.getElementById('fCalc'); if (!el) return;
  const id = window._rilId, data = document.getElementById('fData').value;
  const tot = rilMode === 'stip' ? autoFill() : 0;
  const sp = val('fSaldo');
  if (sp === null) { el.innerHTML = 'Inserisci il saldo per vedere il calcolo.'; return; }
  const prev = [...DB.rilevazioni].filter(x => x.stipendio !== null && x.id !== id && x.data < data).sort((a, b) => a.data < b.data ? -1 : 1).pop();
  if (rilMode === 'libera') {
    el.innerHTML = prev ? `Dall'ultimo stipendio (${dShort(prev.data)}, saldo dopo ${eur(dopoOf(prev))}): <b class="${cls(sp - dopoOf(prev))}">${sgn(sp - dopoOf(prev))}</b>` : 'Rilevazione libera: entra nel grafico del conto.';
    return;
  }
  const dIn = val('fDopo');
  const dopo = dIn !== null ? dIn : sp + tot;
  let s = `Entrate: <b>${eur(tot)}</b> · saldo dopo: <b>${eur(dopo)}</b>`;
  if (TOUCH.prima && TOUCH.dopo && Math.round(dopo - sp - tot) !== 0) s += `<br><span class="muted">Prima + entrate e saldo dopo differiscono di ${sgn(dopo - sp - tot)}: li registro come altri movimenti del giorno.</span>`;
  const hasStip = readLines().some(l => l.tipo === 'stipendio');
  if (prev && hasStip) { const pdp = dopoOf(prev); s += `<br>Spese dal ${dShort(prev.data)}: <b>${eur(pdp - sp)}</b><br>Bilancio da stipendio a stipendio: <b class="${cls(dopo - pdp)}">${sgn(dopo - pdp)}</b>`; }
  else if (prev) s += `<br>Dall'ultimo stipendio (${dShort(prev.data)}): <b class="${cls(dopo - dopoOf(prev))}">${sgn(dopo - dopoOf(prev))}</b>`;
  el.innerHTML = s;
}
function saveRil(id) {
  const data = document.getElementById('fData').value, sp = val('fSaldo');
  if (!data) return toast('Inserisci la data');
  if (sp === null) return toast(rilMode === 'stip' ? 'Inserisci il saldo prima o quello dopo' : 'Inserisci il saldo del conto');
  const o = { data, saldoPrima: sp, nota: document.getElementById('fNota').value.trim(), stipendio: null, tredicesima: null, extra: null, extraNota: '', rettifica: 0 };
  if (rilMode === 'stip') {
    const L = readLines(); if (!L.length) return toast("Inserisci l'importo dell'entrata, oppure scegli \"Rilevazione libera\"");
    const sum = t => { const v = L.filter(l => l.tipo === t); return v.length ? v.reduce((a, l) => a + l.imp, 0) : null; };
    Object.assign(o, { stipendio: sum('stipendio'), tredicesima: sum('tredicesima'), extra: sum('extra'), extraNota: L.filter(l => l.tipo === 'extra' && l.nota).map(l => l.nota).join('; ') });
    const dIn = val('fDopo'), tot = incOf(o);
    o.rettifica = (TOUCH.prima && TOUCH.dopo && dIn !== null) ? Math.round((dIn - sp - tot) * 100) / 100 : 0;
  }
  if (id) Object.assign(DB.rilevazioni.find(x => x.id === id), o);
  else DB.rilevazioni.push(Object.assign({ id: uid() }, o));
  saveDB(); closeSheet(); toast('Rilevazione salvata'); rerender();
}
function delRil(id) {
  openSheet(`<h3>Eliminare la rilevazione?</h3><p>Le note spese restano. Puoi sempre reinserirla.</p><div class="row-btns"><button class="btn sec" onclick="editRil('${id}')">Annulla</button><button class="btn danger" id="delOk">Elimina</button></div>`);
  document.getElementById('delOk').onclick = () => { DB.rilevazioni = DB.rilevazioni.filter(x => x.id !== id); saveDB(); closeSheet(); if (STACK.length) STACK.pop(); rerender(); toast('Eliminata'); };
}

let noteTipo = 'uscita';
function editNote(id, dataDefault) {
  const n = id ? DB.note.find(x => x.id === id) : null;
  noteTipo = n ? n.tipo : 'uscita';
  openSheet(`<h3>${n ? 'Modifica nota' : 'Nuova nota spesa'}</h3>
    <div class="seg"><button id="tU" onclick="setTipo('uscita')">Uscita</button><button id="tE" onclick="setTipo('entrata')">Entrata</button></div>
    <label class="f">Voce / descrizione<input id="nVoce" value="${esc(n ? n.voce : '')}" placeholder="es. Multa non preventivata"></label>
    <label class="f">Importo (€, facoltativo)<input id="nImp" inputmode="decimal" value="${fmtIn(n && n.importo)}"></label>
    <label class="f">Data<input type="date" id="nData" value="${n ? n.data : (dataDefault && dataDefault < today() ? dataDefault : today())}"></label>
    <div class="row-btns">${n ? `<button class="btn danger" onclick="delNote('${id}')">Elimina</button>` : ''}<button class="btn sec" onclick="closeSheet()">Annulla</button><button class="btn" onclick="saveNote(${id ? `'${id}'` : 'null'})">Salva</button></div>`);
  setTipo(noteTipo);
}
function setTipo(t) { noteTipo = t; document.getElementById('tU').classList.toggle('on', t === 'uscita'); document.getElementById('tE').classList.toggle('on', t === 'entrata'); }
function saveNote(id) {
  const voce = document.getElementById('nVoce').value.trim(), data = document.getElementById('nData').value;
  if (!voce) return toast('Scrivi una descrizione');
  if (!data) return toast('Inserisci la data');
  const o = { voce, data, importo: val('nImp'), tipo: noteTipo };
  if (id) Object.assign(DB.note.find(x => x.id === id), o); else DB.note.push(Object.assign({ id: uid() }, o));
  saveDB(); closeSheet(); toast('Nota salvata'); rerender();
}
function delNote(id) { DB.note = DB.note.filter(x => x.id !== id); saveDB(); closeSheet(); rerender(); toast('Nota eliminata'); }

let toastT;
function toast(s) { const t = document.getElementById('toast'); t.textContent = s; t.classList.remove('hidden'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.add('hidden'), 2500); }

// ---------- Init ----------
document.querySelectorAll('#tabs button').forEach(b => b.addEventListener('click', () => go(b.dataset.tab)));
document.getElementById('backBtn').addEventListener('click', back);
loadDB();
window.addEventListener('online', syncNow);
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncNow(); });
if (!initFirebase()) render(); else document.getElementById('view').innerHTML = '<div class="empty">Caricamento…</div>';
if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js');

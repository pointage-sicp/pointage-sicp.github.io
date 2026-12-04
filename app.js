import { MONTH_NAMES, LEAVE_LABELS } from './calendar.js';
import { renderSheetSVG, esc } from './sheet.js';
import { sheetToPdfBlob, saveFile } from './export-pdf.js';
import {
  REMINDER, localISO, parseLocalISO, dayKind, holidayName, recentPlaces, monthProgress, missingDays,
  emptyWorkdays, isReminderWindow, cleanPlace, cleanTime, hourLabel, googleReminderUrl,
} from './logic.js';
import {
  cityKey, isCoordinates, monthTravel, totalTravel, geocode, routeKm,
} from './travel.js';
import {
  loadSaved, persist, askPersistentStorage, makeBackup, readBackup, mergeImport, listSnapshots,
} from './store.js';

const DEFAULTS = {
  places: {},
  leaves: {}, // jours posés : absence ou congé payé
  name: globalThis.POINTAGE_DEFAULT_NAME ?? '',
  lastAutoAsk: '',
  lastExport: 0,
  homeAddress: '',
  reminder: REMINDER,
  welcomed: false,
  recoverIgnored: [],
  deleted: {},
  clearedAt: 0,
  savedAt: 0,
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

// iPhone / iPad : sert seulement à afficher les consignes propres à Safari.
const IS_IOS = /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  || new URLSearchParams(location.search).has('ios');
const IN_FRAME = window.top !== window.self; // page claude.ai
const INSTALLED = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
const IN_SAFARI_TAB = IS_IOS && !INSTALLED && !IN_FRAME;
const IS_TOUCH = matchMedia('(pointer: coarse)').matches;

let state = { ...DEFAULTS };
const ROUTES_KEY = 'pointage:routes';
const readRoutes = () => { try { return JSON.parse(localStorage.getItem(ROUTES_KEY) ?? '{}'); } catch { return {}; } };
let routes = readRoutes(); // { _home: adresse, home: {lat, lon}, city-key: km aller simple }
let routing = false;

function writeRoutes() {
  try { localStorage.setItem(ROUTES_KEY, JSON.stringify(routes)); } catch { /* stockage plein : recalcul plus tard */ }
}

// Les distances gardées ne valent que pour l'adresse de départ actuelle.
function syncRoutesHome() {
  const home = state.homeAddress ?? '';
  if (routes._home !== home) {
    routes = { _home: home };
    writeRoutes();
  }
}

// Calcule en arrière-plan la distance des villes notées pas encore connues. Une requête par seconde.
async function ensureRoutes() {
  if (routing || IN_FRAME || !state.homeAddress) return;
  syncRoutesHome();
  const todo = [...new Set(Object.values(state.places))]
    .filter((c) => c.toUpperCase() !== 'FERIE' && !isCoordinates(c) && routes[cityKey(c)] == null);
  if (!todo.length) return;
  routing = true;
  try {
    if (!routes.home) {
      const h = await geocode(state.homeAddress);
      if (!h) {
        toast('Adresse de départ introuvable : vérifie-la dans Réglages.');
        return;
      }
      routes.home = h;
    }
    for (const city of todo) {
      try {
        const to = await geocode(`${city}, France`);
        if (to) {
          const km = await routeKm(routes.home, to);
          if (km != null) routes[cityKey(city)] = km;
        }
      } catch {
        return; // réseau indisponible : on réessaiera à la prochaine ouverture
      }
      writeRoutes();
      renderTravel();
      await new Promise((r) => setTimeout(r, 1100));
    }
  } finally {
    writeRoutes();
    routing = false;
  }
}

function renderTravel() {
  const box = $('#travel');
  if (!box) return;
  syncRoutesHome();
  const g = totalTravel(state.places, routes);
  $('#travel-total').textContent = `${g.total.toFixed(2).replace('.', ',')} €`;
  $('#travel-total-detail').textContent = `${plural(g.days, 'jour de déplacement', 'jours de déplacement')} depuis le début${g.pending ? `, ${g.pending} en attente de distance` : ''}.`;
  const { year, month } = view;
  const t = monthTravel(state.places, year, month, routes);
  const pending = t.rows.filter((r) => r.amount == null).length;
  if (!state.homeAddress) {
    box.innerHTML = '<p class="muted">Ajoute ton adresse de départ dans Réglages pour calculer les indemnités.</p>';
    return;
  }
  if (!t.rows.length) {
    box.innerHTML = '<p class="muted">Aucun déplacement noté ce mois-ci.</p>';
    return;
  }
  const rowsHtml = t.rows.map((r) => `<tr>
      <td>${esc(shortDate(r.date))}</td>
      <td>${esc(r.city)}</td>
      <td class="num">${r.km == null ? '…' : r.km + ' km'}</td>
      <td class="num">${r.amount == null ? 'à calculer' : r.amount.toFixed(2).replace('.', ',') + ' €'}</td>
    </tr>`).join('');
  box.innerHTML = `
    <table class="travel-table">
      <thead><tr><th>Jour</th><th>Lieu</th><th>Aller-retour</th><th>Indemnité</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
      <tfoot><tr><th colspan="3">Total du mois</th><th class="num">${t.total.toFixed(2).replace('.', ',')} €</th></tr></tfoot>
    </table>
    <p class="muted small">Départ : ${esc(state.homeAddress)}. Distances par la route, aller-retour, barème SAS SICP.${pending ? ` ${pending} lieu(x) en attente de distance (connexion nécessaire).` : ''}</p>`;
}


let lastSave = null;
let recover = null;
let persisted = null;
const now0 = new Date();
const view = { year: now0.getFullYear(), month: now0.getMonth(), zoom: false };
let toastTimer = null;
let saveChain = Promise.resolve();
let mergeDbOnNextSave = false; // IndexedDB illisible au démarrage : fusionner avec sa copie à la prochaine sauvegarde
let askedAt = 0; // question automatique déjà posée dans cette session
let hiddenAt = 0;

// --- Utilitaires -------------------------------------------------------------

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const monthLabel = (y, m) => `${cap(MONTH_NAMES[m].toLowerCase())} ${y}`;
const prettyDate = (d) => cap(d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' }));
const shortDate = (iso) => parseLocalISO(iso).toLocaleDateString('fr-FR', { weekday: 'short', day: 'numeric', month: 'short' });
const longDate = (iso) => parseLocalISO(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  el.classList.remove('show');
  void el.offsetWidth;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

// Les sauvegardes passent une par une, dans l'ordre : deux saisies rapprochées ne se marchent pas dessus.
function save() {
  const run = saveChain.then(async () => {
    lastSave = await persist(state, { mergeDb: mergeDbOnNextSave });
    if (mergeDbOnNextSave && lastSave.places) state.places = { ...lastSave.places };
    mergeDbOnNextSave = false;
    state.savedAt = lastSave.savedAt;
    renderSaveStatus();
    return lastSave;
  });
  saveChain = run.catch(() => {});
  return run;
}

// --- Onglets -----------------------------------------------------------------

const VIEWS = { today: '', sheet: 'feuille', travel: 'deplacements', settings: 'reglages' };

function showView(name, { push = true } = {}) {
  for (const key of Object.keys(VIEWS)) $(`#view-${key}`).hidden = key !== name;
  $$('.tabs button').forEach((b) => b.toggleAttribute('aria-current', b.dataset.view === name));
  if (name === 'sheet') renderSheet();
  if (name === 'travel') renderTravelView();
  if (name === 'settings') renderSettings();
  if (push) {
    try {
      history.replaceState(null, '', VIEWS[name] ? `#${VIEWS[name]}` : location.pathname + location.search);
    } catch {
      // historique indisponible dans certains cadres
    }
  }
  window.scrollTo({ top: 0 });
}

function viewFromHash() {
  const h = location.hash.replace('#', '');
  return Object.keys(VIEWS).find((k) => VIEWS[k] && VIEWS[k] === h) ?? 'today';
}

// --- Aujourd'hui -------------------------------------------------------------

// Jours remplis : lieu noté ou jour posé (absence, congé payé).
const filledDays = () => ({ ...state.places, ...state.leaves });
const LEAVE_NAMES = { absence: 'Absence', cp: 'Congé payé' };

const recoverDays = () => (recover?.days ?? []).filter((d) => !state.places[d] && !state.leaves?.[d] && !(state.recoverIgnored ?? []).includes(d));

function needsExportReminder(now) {
  const count = Object.keys(state.places).length;
  if (!count || IN_FRAME) return false;
  const days = (now - (state.lastExport || 0)) / 86400000;
  return (now.getDay() === 5 && days > 7) || days > 30;
}

function renderToday() {
  const now = new Date();
  const key = localISO(now);
  const kind = dayKind(now);
  const place = state.places[key] ?? LEAVE_NAMES[state.leaves?.[key]];
  const card = $('#answer-card');

  $('#safari-banner').hidden = !IN_SAFARI_TAB;
  $('#today-date').textContent = prettyDate(now);
  if (place) $('#today-title').textContent = 'C’est noté.';
  else if (kind === 'sunday') $('#today-title').textContent = 'Bon dimanche.';
  else if (kind === 'saturday') $('#today-title').textContent = 'Bon week-end.';
  else if (kind === 'holiday') $('#today-title').textContent = 'Jour férié.';
  else $('#today-title').textContent = 'Où es-tu aujourd’hui ?';

  card.dataset.state = place ? 'done' : kind;
  card.classList.toggle('due', !place && isReminderWindow(state.reminder, now));
  if (place) $('#answer-text').textContent = place;
  else if (kind === 'sunday') $('#answer-text').textContent = 'Rien à pointer le dimanche';
  else if (kind === 'saturday') $('#answer-text').textContent = 'Pas de pointage obligatoire le samedi';
  else if (kind === 'holiday') $('#answer-text').textContent = `${holidayName(now)}, noté FERIE`;
  else $('#answer-text').textContent = 'Pas encore noté';
  $('#answer-edit').hidden = !place;

  // Le dimanche n'existe pas sur la feuille : rien à noter.
  const sunday = kind === 'sunday';
  $('#big-actions').hidden = sunday;
  const chips = sunday ? [] : recentPlaces(state.places);
  $('#recent-wrap').hidden = chips.length === 0;
  $('#recent-chips').innerHTML = chips.map((p) => `<button type="button" class="chip" data-place="${esc(p)}">${esc(p)}</button>`).join('');

  const prog = monthProgress(filledDays(), now.getFullYear(), now.getMonth(), now);
  $('#progress-label').textContent = cap(MONTH_NAMES[now.getMonth()].toLowerCase());
  $('#progress-text').textContent = `${prog.done} sur ${prog.due} jours notés`;
  $('#progress-bar').style.width = `${prog.due ? Math.round((prog.done / prog.due) * 100) : 0}%`;
  $('#progress-bar').parentElement.classList.toggle('full', prog.due > 0 && prog.done === prog.due);
  $('#head-progress').textContent = `${prog.filled} / ${prog.total}`;

  // Le jour même est déjà rappelé par la carte du haut : le lien ne compte que les autres jours.
  // En début de mois, les jours oubliés du mois précédent passent en premier (sa feuille est à rendre).
  const link = $('#missing-link');
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevMissing = now.getDate() <= 10 ? missingDays(filledDays(), prev.getFullYear(), prev.getMonth(), now, state.reminder) : [];
  const others = missingDays(filledDays(), now.getFullYear(), now.getMonth(), now, state.reminder).filter((d) => d !== key);
  if (prevMissing.length) {
    link.hidden = false;
    link.dataset.month = `${prev.getFullYear()}-${prev.getMonth()}`;
    link.textContent = `${plural(prevMissing.length, 'jour reste', 'jours restent')} sans lieu en ${MONTH_NAMES[prev.getMonth()].toLowerCase()}`;
  } else {
    link.hidden = others.length === 0;
    link.dataset.month = `${now.getFullYear()}-${now.getMonth()}`;
    link.textContent = `${plural(others.length, 'jour reste', 'jours restent')} sans lieu ce mois-ci`;
  }

  const rec = recoverDays();
  $('#recover-row').hidden = rec.length === 0;
  if (rec.length) {
    const list = rec.slice(0, 4).map(shortDate).join(', ') + (rec.length > 4 ? '…' : '');
    $('#recover-text').textContent = `${plural(rec.length, 'jour noté', 'jours notés')} dans tes copies datées ${rec.length > 1 ? 'manquent' : 'manque'} maintenant (${list}).`;
  }
  $('#export-row').hidden = !needsExportReminder(now);
  $('#name-hint').hidden = Boolean(state.name.trim());
}

// --- Fenêtre « Où es-tu ? » --------------------------------------------------

let locateToken = 0;

function openAsk(date, mode) {
  const dlg = $('#ask');
  dlg.dataset.date = date;
  locateToken++;
  const todayKey = localISO(new Date());
  $('#ask-date').textContent = prettyDate(parseLocalISO(date));
  $('#ask-title').textContent = date === todayKey ? 'Où es-tu aujourd’hui ?' : date < todayKey ? 'Où étais-tu ?' : 'Où seras-tu ?';
  $('#ask-input').value = state.places[date] ?? '';
  $('#ask-input').dataset.touched = '';
  const extra = state.details?.[date] ?? {};
  $('#ask-chantier').value = extra.chantier ?? '';
  $('#ask-heures').value = extra.heures ?? '';
  setExtraOpen(Boolean(extra.chantier || extra.heures));
  $('#ask-status').textContent = '';
  $('#ask-gps').disabled = false;
  $('#ask-gps').classList.remove('busy');
  $('#ask-chips').innerHTML = recentPlaces(state.places, 8)
    .map((p) => `<button type="button" class="chip" data-fill="${esc(p)}">${esc(p)}</button>`).join('');
  if (!dlg.open) dlg.showModal();
  // showModal place le focus sur le premier bouton : on le met dans le champ pour taper directement.
  if (mode === 'gps') locate();
  else $('#ask-input').focus();
}

function setExtraOpen(open) {
  $('#ask-extra').hidden = !open;
  $('#ask-more').setAttribute('aria-expanded', String(open));
  $('#ask-more').textContent = open ? '− Chantier et heures' : '+ Chantier et heures';
}

// Chantier et heures (facultatifs) : gardés à part des lieux, enregistrés avec eux.
function setDetails(date, chantier, heures) {
  const c = String(chantier ?? '').trim().slice(0, 40);
  const h = String(heures ?? '').trim().slice(0, 20);
  state.details ??= {};
  const before = JSON.stringify(state.details[date] ?? {});
  if (c || h) state.details[date] = { ...(c && { chantier: c }), ...(h && { heures: h }) };
  else delete state.details[date];
  return before !== JSON.stringify(state.details[date] ?? {});
}

async function setPlace(date, value) {
  const v = cleanPlace(value);
  const had = Boolean(state.places[date]);
  state.deleted ??= {};
  if (v) {
    state.places[date] = v;
    delete state.deleted[date];
    delete state.leaves?.[date]; // un lieu noté remplace le jour posé
  } else if (had) {
    delete state.places[date];
    state.deleted[date] = Date.now(); // effacement volontaire : ne revient pas depuis une copie
  }
  const result = await save();
  renderToday();
  if (!$('#view-sheet').hidden) renderSheet();
  ensureRoutes();
  if (!result.ok) {
    toast('Lieu noté, mais l’enregistrement a échoué. Exporte une copie dans Réglages.');
    return;
  }
  if (v) {
    if (date === localISO(new Date())) {
      const card = $('#answer-card');
      card.classList.remove('just-saved');
      void card.offsetWidth;
      card.classList.add('just-saved');
    }
    toast(`${had ? 'Modifié' : 'Noté'} : ${v}. Enregistré.`);
  } else if (had) {
    toast('Lieu effacé');
  }
}

async function reverseGeocode(lat, lon) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=fr&lat=${lat}&lon=${lon}`;
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) return null;
    const j = await r.json();
    const a = j.address ?? {};
    return a.city || a.town || a.village || a.municipality || a.suburb || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function locate() {
  const status = $('#ask-status');
  const btn = $('#ask-gps');
  const dlg = $('#ask');
  if (!('geolocation' in navigator)) {
    status.textContent = 'Position indisponible sur cet appareil : écris le lieu.';
    return;
  }
  const token = ++locateToken;
  const date = dlg.dataset.date;
  $('#ask-input').dataset.touched = ''; // demande explicite : le résultat remplacera ce qui est tapé
  // Le résultat n'est utilisé que si la fenêtre est toujours ouverte, pour le même jour, sans saisie entre-temps.
  const stillValid = () => token === locateToken && dlg.open && dlg.dataset.date === date && !$('#ask-input').dataset.touched;
  btn.disabled = true;
  btn.classList.add('busy');
  status.textContent = 'Recherche de ta position…';
  try {
    const pos = await new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 15000, maximumAge: 300000 });
    });
    const { latitude, longitude } = pos.coords;
    const city = await reverseGeocode(latitude, longitude);
    if (!stillValid()) return;
    $('#ask-input').value = city ?? `${latitude.toFixed(4)}, ${longitude.toFixed(4)}`;
    status.textContent = city ? `Trouvé : ${city}. Vérifie puis valide.` : 'Position trouvée, mais pas le nom de la ville : corrige si besoin.';
  } catch (err) {
    if (!stillValid()) return;
    status.textContent = err?.code === 1
      ? 'Position refusée ou indisponible ici : écris le lieu.'
      : 'Position introuvable pour l’instant : écris le lieu.';
  } finally {
    if (token === locateToken) {
      btn.disabled = false;
      btn.classList.remove('busy');
    }
  }
}

// --- Ma feuille --------------------------------------------------------------

function renderSheet() {
  const { year, month } = view;
  resetPdf();
  $('#sheet-month').textContent = monthLabel(year, month);
  const { total, filled } = monthProgress(filledDays(), year, month, new Date());
  $('#sheet-progress').textContent = `${plural(filled, 'jour travaillé noté', 'jours travaillés notés')} sur ${total}`;
  $('#sheet-holder').innerHTML = renderSheetSVG({
    year, month, name: state.name, places: state.places, details: state.details, leaves: state.leaves, selected: [...(posing ?? [])], interactive: true,
  });
  renderPose();
  $('#sheet-holder').classList.toggle('zoomed', view.zoom);
  $('#btn-zoom').textContent = view.zoom ? 'Vue d’ensemble' : 'Agrandir';

  const missing = missingDays(filledDays(), year, month, new Date(), state.reminder);
  const box = $('#missing');
  box.hidden = new Date(year, month, 1) > new Date();
  box.classList.toggle('complete', missing.length === 0);
  $('#missing-title').textContent = missing.length
    ? `${plural(missing.length, 'jour travaillé', 'jours travaillés')} sans lieu`
    : 'Tous les jours travaillés passés sont remplis.';
  $('#missing-chips').innerHTML = missing
    .map((d) => `<button type="button" class="chip" data-date="${d}">${esc(shortDate(d))}</button>`).join('');
}

// Poser des jours : on touche les jours voulus, puis Absence, Congé payé ou Retirer.
let posing = null; // Set des jours choisis, ou null hors de ce mode

function renderPose() {
  const on = Boolean(posing);
  $('#pose-bar').hidden = !on;
  $('#btn-pose').hidden = on;
  $('#sheet-hint').textContent = on ? 'Touche les jours à poser, puis choisis.' : 'Touche une journée pour changer son lieu.';
  if (!on) return;
  const n = posing.size;
  $('#pose-count').textContent = n ? plural(n, 'jour choisi', 'jours choisis') : 'Aucun jour choisi';
  for (const id of ['#pose-absence', '#pose-cp', '#pose-remove']) $(id).disabled = n === 0;
}

function setPosing(on) {
  posing = on ? new Set() : null;
  renderSheet();
}

async function applyLeave(kind) {
  const days = [...(posing ?? [])];
  if (!days.length) return;
  state.leaves ??= {};
  state.deleted ??= {};
  for (const d of days) {
    if (kind) {
      state.leaves[d] = kind;
      // Un jour posé n'a ni lieu ni chantier : il ne compte pas dans les déplacements.
      if (state.places[d]) {
        delete state.places[d];
        state.deleted[d] = Date.now();
      }
      delete state.details?.[d];
    } else {
      delete state.leaves[d];
    }
  }
  posing = null;
  const result = await save();
  renderSheet();
  renderToday();
  const what = { absence: 'Absence posée', cp: 'Congé payé posé' }[kind] ?? 'Retiré';
  toast(result.ok ? `${what} : ${plural(days.length, 'jour', 'jours')}. Enregistré.` : 'Enregistrement échoué. Exporte une copie dans Réglages.');
}

function moveMonth(delta, render = renderSheet) {
  const d = new Date(view.year, view.month + delta, 1);
  view.year = d.getFullYear();
  view.month = d.getMonth();
  render();
}

function renderTravelView() {
  $('#travel-month').textContent = monthLabel(view.year, view.month);
  renderTravel();
  ensureRoutes();
}

const FILE_MONTHS = ['janvier', 'fevrier', 'mars', 'avril', 'mai', 'juin', 'juillet', 'aout', 'septembre', 'octobre', 'novembre', 'decembre'];
let pending = null; // PDF prêt, en attente d'un tap pour le partage (iPhone)
let exportArmed = null; // mois dont l'export est confirmé malgré des jours vides

const pdfKey = () => `${view.year}-${view.month}:${state.savedAt}:${state.name}`;

function setPdfLabel(label) {
  $('#btn-pdf span').textContent = label;
}

function resetPdf() {
  pending = null;
  exportArmed = null;
  setPdfLabel('PDF du mois');
}

// Sur téléphone : feuille de partage (Enregistrer dans Fichiers, Mail…). Sinon : téléchargement.
async function shareOrSave(blob, filename, type) {
  if (IS_TOUCH && !IN_FRAME && navigator.canShare) {
    const file = new File([blob], filename, { type });
    if (navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      } catch (err) {
        if (err?.name === 'AbortError') return 'cancelled';
        if (err?.name === 'NotAllowedError') return 'needs-tap';
      }
    }
  }
  await saveFile(blob, filename);
  return 'saved';
}

async function downloadPdf() {
  const { year, month } = view;
  const btn = $('#btn-pdf');
  if (btn.disabled) return;

  if (pending && pending.key === pdfKey()) {
    // L'iPhone exige un tap juste avant le partage : le fichier est prêt et à jour.
    const { blob, filename } = pending;
    resetPdf();
    await shareOrSave(blob, filename, 'application/pdf').catch(() => toast('Partage impossible'));
    return;
  }

  // Contrôle avant export : jours travaillés encore vides (à venir compris).
  const empty = emptyWorkdays(filledDays(), year, month);
  if (empty.length && exportArmed !== pdfKey()) {
    exportArmed = pdfKey();
    setPdfLabel('Exporter quand même');
    toast(`${plural(empty.length, 'jour travaillé est vide', 'jours travaillés sont vides')} ce mois-ci. Touche encore pour exporter quand même.`);
    return;
  }

  btn.disabled = true;
  btn.classList.add('busy');
  try {
    const key = pdfKey();
    const svg = renderSheetSVG({ year, month, name: state.name, places: state.places, details: state.details, leaves: state.leaves });
    const blob = await sheetToPdfBlob(svg);
    const filename = `feuille-pointage-${year}-${String(month + 1).padStart(2, '0')}-${FILE_MONTHS[month]}.pdf`;
    const result = await shareOrSave(blob, filename, 'application/pdf');
    if (result === 'needs-tap') {
      pending = { blob, filename, key };
      setPdfLabel('Partager le PDF');
      toast('PDF prêt : touche « Partager le PDF »');
    } else {
      resetPdf();
      if (result !== 'cancelled') toast('PDF prêt');
    }
  } catch (err) {
    resetPdf();
    if (err?.code === 'declined') return;
    if (err?.code === 'host_unavailable') {
      toast('Ouvre la page dans un navigateur pour enregistrer le PDF');
      return;
    }
    printMonth();
  } finally {
    btn.disabled = false;
    btn.classList.remove('busy');
  }
}

// Secours : l'aperçu d'impression, puis « Enregistrer en PDF ».
function printMonth() {
  const { year, month } = view;
  $('#print-area').innerHTML = renderSheetSVG({ year, month, name: state.name, places: state.places, details: state.details, leaves: state.leaves });
  const title = document.title;
  document.title = `Feuille de pointage ${monthLabel(year, month)}`;
  const restore = () => { document.title = title; };
  window.addEventListener('afterprint', restore, { once: true });
  try {
    window.print();
  } catch {
    toast('Impression indisponible ici');
  }
  setTimeout(restore, 3000);
}

// --- Réglages : nom, sauvegarde, copies datées ----------------------------------

function whenLabel(ts) {
  const d = new Date(ts);
  return localISO(d) === localISO(new Date())
    ? `aujourd’hui à ${d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`
    : `le ${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })}`;
}

function renderSaveStatus() {
  const el = $('#save-status');
  if (!el) return;
  const count = Object.keys(state.places).length;
  if (lastSave && !lastSave.ok) {
    el.textContent = 'La dernière sauvegarde a échoué. Exporte une copie pour ne rien perdre.';
  } else if (!state.savedAt) {
    el.textContent = 'Chaque lieu est enregistré sur ce téléphone dès que tu le valides.';
  } else {
    const partial = lastSave && !lastSave.db ? ' La copie de secours n’a pas pu être écrite : exporte une copie.' : '';
    el.textContent = `Dernière sauvegarde ${whenLabel(state.savedAt)} : ${plural(count, 'lieu', 'lieux')}. Une copie datée est prise chaque jour et gardée 70 jours.${partial}`;
  }
  const exp = $('#export-status');
  if (exp) {
    const keep = persisted === false && IS_IOS && !INSTALLED ? ' Dans Safari, le téléphone peut effacer ces données : installe l’app sur l’écran d’accueil.' : '';
    exp.textContent = (state.lastExport ? `Dernière copie exportée ${whenLabel(state.lastExport)}.` : 'Aucune copie exportée pour l’instant.') + keep;
  }
}

async function renderSnapshots() {
  const select = $('#snap-select');
  const snaps = await listSnapshots();
  $('#snap-group').hidden = snaps.length === 0;
  select.innerHTML = snaps
    .map((s) => `<option value="${esc(s.key)}">Copie du ${esc(longDate(s.date))} : ${plural(s.count, 'lieu', 'lieux')}</option>`).join('');
}

function renderReminder() {
  const time = cleanTime(state.reminder);
  $('#rem-hour').textContent = hourLabel(time);
  for (const id of ['#set-time', '#w-time']) $(id).value = time;
  for (const id of ['#btn-gcal', '#w-gcal']) $(id).href = googleReminderUrl(time);
}

async function setReminder(value) {
  state.reminder = cleanTime(value);
  renderReminder();
  await save();
  renderToday();
  toast(`Rappel à ${hourLabel(state.reminder)} : touche le bouton Google Agenda`);
}

function renderSettings() {
  $('#set-name').value = state.name;
  $('#set-home').value = state.homeAddress ?? '';
  renderReminder();
  $('#ios-card').hidden = !IS_IOS || IN_FRAME;
  renderSaveStatus();
  renderSnapshots();
}

async function exportBackup() {
  const blob = new Blob([makeBackup(state)], { type: 'application/json' });
  const filename = `pointage-sauvegarde-${localISO(new Date())}.json`;
  try {
    let result = await shareOrSave(blob, filename, 'application/json');
    if (result === 'needs-tap') {
      await saveFile(blob, filename);
      result = 'saved';
    }
    if (result !== 'cancelled') {
      state.lastExport = Date.now();
      await save();
      renderToday();
      toast('Copie exportée');
    }
  } catch (err) {
    if (err?.code !== 'declined') toast('Export impossible ici');
  }
}

async function mergeInto(places, what) {
  const r = mergeImport(state.places, places);
  state.places = r.places;
  const result = await save();
  renderToday();
  renderSettings();
  if (!result.ok) {
    toast('Import fait, mais l’enregistrement a échoué. Réessaie.');
    return r;
  }
  const kept = r.kept ? ` ${plural(r.kept, 'jour différent gardé', 'jours différents gardés')} tel qu’il est sur le téléphone.` : '';
  toast(`${what} : ${plural(r.added, 'lieu ajouté', 'lieux ajoutés')}.${kept}`);
  return r;
}

async function importBackup(file) {
  try {
    const { name, places, details, leaves, homeAddress } = readBackup(await file.text());
    state.leaves = { ...leaves, ...(state.leaves ?? {}) };
    if (!state.name && name) state.name = name;
    if (!state.homeAddress && homeAddress) state.homeAddress = homeAddress;
    state.details = { ...details, ...(state.details ?? {}) }; // le téléphone garde ses propres saisies
    await mergeInto(places, 'Copie importée');
  } catch (err) {
    toast(err.message || 'Import impossible');
  }
}

async function restoreSnapshot() {
  const key = $('#snap-select').value;
  const snap = (await listSnapshots()).find((s) => s.key === key);
  if (snap) await mergeInto(snap.places, `Copie du ${longDate(snap.date)}`);
}

async function restoreRecovered() {
  const days = recoverDays();
  if (!days.length) return;
  const places = Object.fromEntries(days.map((d) => [d, recover.places[d]]));
  for (const d of days) delete state.deleted?.[d];
  await mergeInto(places, 'Jours retrouvés');
  recover = null;
  renderToday();
}

function dismissRecover() {
  state.recoverIgnored = [...new Set([...(state.recoverIgnored ?? []), ...recoverDays()])];
  recover = null;
  save();
  renderToday();
}

// Effacer : deux touchers distincts (un double-toucher rapide ne suffit pas).
let resetArmedAt = 0;
async function resetPlaces() {
  const btn = $('#btn-reset');
  const nowMs = Date.now();
  if (!resetArmedAt || nowMs - resetArmedAt > 5000) {
    resetArmedAt = nowMs;
    btn.textContent = 'Touche encore pour tout effacer';
    btn.classList.add('armed');
    setTimeout(() => {
      if (Date.now() - resetArmedAt >= 5000) {
        resetArmedAt = 0;
        btn.textContent = 'Effacer…';
        btn.classList.remove('armed');
      }
    }, 5100);
    return;
  }
  if (nowMs - resetArmedAt < 800) return;
  resetArmedAt = 0;
  state.places = {};
  state.deleted = {};
  state.clearedAt = Date.now(); // les copies plus anciennes ne reviennent pas toutes seules
  recover = null;
  await save();
  btn.textContent = 'Effacer…';
  btn.classList.remove('armed');
  renderToday();
  toast('Tous les lieux sont effacés. Une copie datée reste dans Réglages.');
}

// --- Liens directs et question automatique -------------------------------------

// ?ask=today[&mode=gps|write]  ouvre la question ;
// ?ask=today&place=Caen          enregistre directement ;
// ?ask=today&lat=49.18&lon=-0.37 enregistre la ville de cette position.
function handleDeepLink() {
  const params = new URLSearchParams(location.search);
  let ask = params.get('ask');
  if (!ask) return false;
  if (ask === 'today') ask = localISO(new Date());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ask)) return false;
  const place = cleanPlace(params.get('place'));
  const lat = Number(params.get('lat'));
  const lon = Number(params.get('lon'));
  if (IN_SAFARI_TAB && (place || params.has('lat'))) {
    // Dans Safari, rien ne serait visible dans l'app installée : on n'enregistre pas.
    toast('Ouvre l’app Pointage depuis son icône pour noter ce lieu : Safari a des données séparées.');
  } else if (place) {
    setPlace(ask, place);
  } else if (params.has('lat') && Number.isFinite(lat) && Number.isFinite(lon)) {
    reverseGeocode(lat, lon).then((city) => (city ? setPlace(ask, city) : openAsk(ask)));
  } else {
    openAsk(ask, params.get('mode'));
  }
  try {
    history.replaceState(null, '', location.pathname + location.hash);
  } catch {
    // ignoré
  }
  return true;
}

// À l'ouverture de l'app après 11 h, un jour travaillé sans lieu : la question s'affiche.
// Si on la ferme sans répondre, elle revient à la prochaine ouverture de l'app.
// Une fois par ouverture : si on la ferme sans répondre, elle ne revient qu'à la prochaine ouverture de l'app
// (après au moins 5 minutes en arrière-plan), jamais toute seule pendant qu'on s'en sert.
function autoAsk() {
  const now = new Date();
  const key = localISO(now);
  if ($('#ask').open || state.places[key] || askedAt) return;
  if (!isReminderWindow(state.reminder, now)) return;
  askedAt = Date.now();
  openAsk(key);
}

// --- Démarrage -----------------------------------------------------------------

function bindEvents() {
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  window.addEventListener('hashchange', () => showView(viewFromHash(), { push: false }));

  const today = () => localISO(new Date());
  $('#btn-gps').addEventListener('click', () => openAsk(today(), 'gps'));
  $('#btn-write').addEventListener('click', () => openAsk(today(), 'write'));
  $('#answer-edit').addEventListener('click', () => openAsk(today(), 'write'));
  $('#recent-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-place]');
    if (chip) setPlace(today(), chip.dataset.place);
  });
  $('#missing-link').addEventListener('click', (e) => {
    const [y, m] = (e.currentTarget.dataset.month ?? '').split('-').map(Number);
    if (Number.isFinite(y) && Number.isFinite(m)) {
      view.year = y;
      view.month = m;
    }
    showView('sheet');
  });
  $('#safari-banner').addEventListener('click', () => {
    showView('settings');
    setTimeout(() => $('#ios-card').scrollIntoView({ behavior: 'smooth', block: 'start' }), 80);
  });
  $('#name-hint').addEventListener('click', () => {
    showView('settings');
    setTimeout(() => $('#set-name').focus(), 80);
  });
  $('#export-row').addEventListener('click', () => showView('settings'));
  $('#recover-yes').addEventListener('click', restoreRecovered);
  $('#recover-no').addEventListener('click', dismissRecover);

  const dlg = $('#ask');
  $('#ask-gps').addEventListener('click', locate);
  $('#ask-cancel').addEventListener('click', () => dlg.close());
  $('#ask-clear').addEventListener('click', () => {
    $('#ask-input').value = '';
    $('#ask-input').dataset.touched = '1';
    $('#ask-input').focus();
  });
  $('#ask-input').addEventListener('input', () => { $('#ask-input').dataset.touched = '1'; });
  $('#ask-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-fill]');
    if (!chip) return;
    $('#ask-input').value = chip.dataset.fill;
    $('#ask-input').dataset.touched = '1';
  });
  $('#ask-more').addEventListener('click', () => {
    setExtraOpen($('#ask-extra').hidden);
    if (!$('#ask-extra').hidden) $('#ask-chantier').focus();
  });
  $('#ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const date = dlg.dataset.date;
    const detailsChanged = setDetails(date, $('#ask-chantier').value, $('#ask-heures').value);
    const placeChanged = cleanPlace($('#ask-input').value) !== (state.places[date] ?? '');
    if (placeChanged || !detailsChanged) setPlace(date, $('#ask-input').value);
    else save().then(() => { renderSheet(); toast('Enregistré'); });
    dlg.close();
  });
  // Toucher hors de la fenêtre la ferme, sauf si une saisie est en cours (seul « Annuler » l'abandonne).
  dlg.addEventListener('click', (e) => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (inside) return;
    const typed = cleanPlace($('#ask-input').value);
    if (typed && typed !== (state.places[dlg.dataset.date] ?? '')) return;
    dlg.close();
  });
  dlg.addEventListener('close', () => {
    locateToken++;
    renderToday();
  });

  $('#prev-month').addEventListener('click', () => moveMonth(-1));
  $('#next-month').addEventListener('click', () => moveMonth(1));
  $('#t-prev-month').addEventListener('click', () => moveMonth(-1, renderTravelView));
  $('#t-next-month').addEventListener('click', () => moveMonth(1, renderTravelView));
  $('#sheet-holder').addEventListener('click', (e) => {
    const hit = e.target.closest('[data-date]');
    if (!hit) return;
    const d = hit.dataset.date;
    if (!posing) return openAsk(d, 'write');
    if (posing.has(d)) posing.delete(d);
    else posing.add(d);
    renderSheet();
  });
  $('#btn-pose').addEventListener('click', () => setPosing(true));
  $('#pose-cancel').addEventListener('click', () => setPosing(false));
  $('#pose-absence').addEventListener('click', () => applyLeave('absence'));
  $('#pose-cp').addEventListener('click', () => applyLeave('cp'));
  $('#pose-remove').addEventListener('click', () => applyLeave(null));
  $('#missing-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-date]');
    if (chip) openAsk(chip.dataset.date, 'write');
  });
  $('#btn-zoom').addEventListener('click', () => {
    view.zoom = !view.zoom;
    renderSheet();
  });
  $('#btn-pdf').addEventListener('click', downloadPdf);

  // Nom toujours en majuscules, dès la frappe.
  for (const id of ['#set-name', '#w-name']) {
    $(id).addEventListener('input', (e) => {
      const el = e.target;
      const pos = el.selectionStart;
      el.value = el.value.toUpperCase();
      el.setSelectionRange(pos, pos);
    });
  }
  $('#welcome-form').addEventListener('submit', (e) => {
    e.preventDefault();
    closeWelcome(true);
  });
  $('#w-later').addEventListener('click', () => closeWelcome(false));
  $('#welcome').addEventListener('cancel', (e) => {
    e.preventDefault();
    closeWelcome(false);
  });
  $('#set-name').addEventListener('change', async (e) => {
    state.name = e.target.value.trim().toUpperCase();
    e.target.value = state.name;
    await save();
    renderToday();
    toast('Nom enregistré');
  });
  $('#set-home').addEventListener('change', async (e) => {
    state.homeAddress = e.target.value.trim().replace(/\s+/g, ' ').slice(0, 160);
    e.target.value = state.homeAddress;
    await save();
    syncRoutesHome(); // nouvelle adresse : toutes les distances sont recalculées
    ensureRoutes();
    toast(state.homeAddress ? 'Adresse enregistrée : les distances vont être recalculées' : 'Adresse effacée');
  });
  for (const id of ['#set-time', '#w-time']) $(id).addEventListener('change', (e) => setReminder(e.target.value));
  for (const id of ['#btn-gcal', '#w-gcal']) $(id).addEventListener('click', () => renderReminder()); // date de départ à jour
  $('#btn-export').addEventListener('click', exportBackup);
  $('#btn-import').addEventListener('click', () => $('#import-file').click());
  $('#import-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) importBackup(file);
    e.target.value = '';
  });
  $('#btn-restore').addEventListener('click', restoreSnapshot);
  $('#btn-reset').addEventListener('click', resetPlaces);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') {
      hiddenAt = Date.now();
      return;
    }
    if (hiddenAt && Date.now() - hiddenAt > 5 * 60 * 1000) askedAt = 0; // nouvelle ouverture de l'app
    renderToday();
    autoAsk();
  });
}

function readLocalState() {
  try {
    return JSON.parse(localStorage.getItem('pointage:v2') ?? 'null');
  } catch {
    return null;
  }
}

// Les crédits se posent juste au-dessus de la barre d'onglets, quelle que soit sa hauteur réelle.
function placeCredits() {
  const tabs = $('.tabs');
  const set = () => document.documentElement.style.setProperty('--tabs-h', `${tabs.offsetHeight}px`);
  set();
  if ('ResizeObserver' in window) new ResizeObserver(set).observe(tabs);
}

// Première ouverture : bienvenue, nom en majuscules et adresse de départ.
function showWelcome() {
  $('#w-name').value = state.name ?? '';
  $('#w-home').value = state.homeAddress ?? '';
  renderReminder();
  $('#welcome').showModal();
  $('#w-name').focus();
}

async function closeWelcome(saveFields) {
  if (saveFields) {
    state.name = $('#w-name').value.trim().replace(/\s+/g, ' ').toUpperCase();
    const home = $('#w-home').value.trim().replace(/\s+/g, ' ').slice(0, 160);
    const homeChanged = home !== (state.homeAddress ?? '');
    state.homeAddress = home;
    if (homeChanged) syncRoutesHome();
  }
  state.welcomed = true;
  $('#welcome').close();
  await save();
  renderToday();
  ensureRoutes();
  if (saveFields) toast('C’est enregistré. Tu peux les changer dans Réglages.');
}

async function init() {
  placeCredits();
  // Rien n'est cliquable tant que les lieux enregistrés ne sont pas relus : aucune sauvegarde ne peut écraser le mois.
  document.body.classList.add('loading');
  let loaded = { state: null, restoredFrom: null, recover: null, dbOk: true };
  try {
    // 4 s au plus : si IndexedDB est figé, on démarre sur la copie locale et on fusionnera à la première sauvegarde.
    loaded = await Promise.race([
      loadSaved(),
      new Promise((resolve) => setTimeout(() => resolve({ state: readLocalState(), restoredFrom: null, recover: null, dbOk: false }), 4000)),
    ]);
  } catch {
    loaded = { state: readLocalState(), restoredFrom: null, recover: null, dbOk: false };
  }
  try {
    state = { ...DEFAULTS, ...(loaded.state ?? {}), places: { ...(loaded.state?.places ?? {}) } };
    mergeDbOnNextSave = !loaded.dbOk;
    recover = loaded.recover;
    bindEvents();
    renderToday();
    showView(viewFromHash(), { push: false });
    if (loaded.restoredFrom) toast(`Tes lieux ont été récupérés depuis la copie du ${longDate(loaded.restoredFrom)}.`);
    if (!handleDeepLink()) {
      if (!state.welcomed) showWelcome();
      else autoAsk();
    }
  } catch {
    toast('Un problème est survenu au démarrage : ferme et rouvre l’app.');
  } finally {
    document.body.classList.remove('loading');
  }
  askPersistentStorage().then((p) => {
    persisted = p;
    renderSaveStatus();
  });

  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !IN_FRAME) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  setInterval(renderToday, 60 * 1000);
}

init();

import { MONTH_NAMES, LEAVE_LABELS } from './calendar.js';
import { renderSheetSVG, esc } from './sheet.js';
import { sheetToPdfBlob, saveFile } from './export-pdf.js';
import {
  REMINDER, localISO, parseLocalISO, dayKind, holidayName, recentPlaces, monthProgress, missingDays,
  emptyWorkdays, isReminderWindow, cleanPlace, cleanTime, hourLabel, googleReminderUrl,
  isOther, makeOther, otherText, displayPlace, yesterdayEntry, recentOthers,
} from './logic.js';
import { suggestPlaces, nearestLocal, communes as normandie, loadCommunes } from './communes.js';
import {
  cityKey, isCoordinates, monthTravel, payslipLines, totalTravel, geocode, routeKm,
  ROUTES_VERSION, communePoint, mairieAt, nearestCommune,
} from './travel.js';
import {
  STORAGE_KEY, readLocal, loadSaved, persist, askPersistentStorage, makeBackup, readBackup, mergeImport, listSnapshots, clearSnapshots,
} from './store.js';
import * as cloud from './cloud.js';
import { pendingRows, markSynced, applyRows, nextCursor, stateFromRows } from './sync.js';

const DEFAULTS = {
  places: {},
  leaves: {}, // jours posés : absence ou congé payé
  name: '',
  lastAutoAsk: '',
  lastExport: 0,
  homeAddress: '',
  reminder: REMINDER,
  welcomed: false,
  recoverIgnored: [],
  deleted: {},
  clearedAt: 0,
  savedAt: 0,
  owner: null, // compte à qui appartiennent ces données
  synced: {}, // dernière version connue du serveur, jour par jour
  syncCursor: null, // heure serveur de la dernière ligne reçue ; null = première synchro à faire
  profileDirty: false, // nom ou adresse changés, à envoyer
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

// Installation sur l'écran d'accueil. Android (Chrome) : la fenêtre d'installation du téléphone s'ouvre au bouton.
// iPhone : aucun site ne peut s'installer seul, on montre les gestes à faire dans Safari.
let installPrompt = null;
let installDone = false;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installPrompt = e;
  renderInstall();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  installDone = true;
  renderInstall();
  const status = document.querySelector('#install-status');
  if (status) status.textContent = 'C’est installé : ouvre Pointage depuis ton écran d’accueil.';
});

let state = { ...DEFAULTS };
const ROUTES_KEY = 'pointage:routes';
const readRoutes = () => { try { return JSON.parse(localStorage.getItem(ROUTES_KEY) ?? '{}'); } catch { return {}; } };
let routes = readRoutes(); // { _home: adresse, home: {lat, lon}, city-key: km aller simple }
let routing = false;
// Villes choisies dans la liste de suggestions : leurs coordonnées exactes servent au calcul des distances.
const COMMUNES_KEY = 'pointage:communes';
let communes = (() => { try { return JSON.parse(localStorage.getItem(COMMUNES_KEY) ?? '{}'); } catch { return {}; } })();

function rememberCommune(name, lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  const key = cityKey(name);
  const old = communes[key];
  if (old && Math.abs(old.lat - lat) < 1e-4 && Math.abs(old.lon - lon) < 1e-4) return;
  saveCommune(key, { lat, lon }, true);
  if (old || routes[key] != null) delete routes[key]; // autre ville du même nom : distance à recalculer
  delete routes._miss?.[key]; // ville choisie dans la liste : on la cherche de nouveau
  writeRoutes();
}

// `m` : méthode de calcul du point (ROUTES_VERSION) ; `list` : commune choisie dans la liste (point sûr).
function saveCommune(key, point, list = false) {
  communes[key] = { lat: point.lat, lon: point.lon, m: ROUTES_VERSION, ...(list && { list: 1 }) };
  try { localStorage.setItem(COMMUNES_KEY, JSON.stringify(communes)); } catch { /* stockage plein */ }
}

// Point d'arrivée d'une ville : on la situe (liste des communes, sinon OpenStreetMap), puis on prend la mairie
// de la commune à cet endroit. Les points de la version 2 (recherche par nom, ex. Vire → Viré) sont refaits.
async function destination(city, signal) {
  const key = cityKey(city);
  const known = communes[key];
  if (known?.m === ROUTES_VERSION) return known;
  const trusted = known && (!known.m || known.list || known.m >= 3);
  const base = trusted ? known
    : await geocode(`${city}, France`, signal) ?? await nearestCommune(city, routes.home, signal);
  if (!base) return null;
  let point = base;
  try {
    point = await mairieAt(base, city, signal);
  } catch {
    // base des communes indisponible : on garde le point de la ville
  }
  saveCommune(key, point, Boolean(known?.list));
  return point;
}

// Signal qui coupe une requête trop longue (sinon un réseau figé bloquerait tous les calculs).
function timeoutSignal(ms) {
  if (AbortSignal.timeout) return AbortSignal.timeout(ms);
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), ms);
  return ctrl.signal;
}

function writeRoutes() {
  if (viewing) return; // distances d'un autre utilisateur : gardées en mémoire seulement
  try { localStorage.setItem(ROUTES_KEY, JSON.stringify(routes)); } catch { /* stockage plein : recalcul plus tard */ }
}

// Les distances gardées ne valent que pour l'adresse de départ actuelle et la méthode de calcul actuelle.
function syncRoutesHome() {
  const home = state.homeAddress ?? '';
  if (routes._home !== home || routes._v !== ROUTES_VERSION) {
    routes = { _home: home, _v: ROUTES_VERSION };
    writeRoutes();
  }
}

// Lieu introuvable (« Dépôt », faute de frappe…) : pas de nouvel essai avant une semaine.
const MISS_RETRY_MS = 7 * 24 * 3600 * 1000;
const isMissed = (city) => Date.now() - (routes._miss?.[cityKey(city)] ?? 0) < MISS_RETRY_MS;

// Calcule en arrière-plan la distance des villes notées pas encore connues. Une requête par seconde.
async function ensureRoutes() {
  if (routing || IN_FRAME || !state.homeAddress) return;
  syncRoutesHome();
  const todo = [...new Set(Object.values(state.places))]
    .filter((c) => c.toUpperCase() !== 'FERIE' && !isOther(c) && !isCoordinates(c) && routes[cityKey(c)] == null && !isMissed(c));
  if (!todo.length) return;
  routing = true;
  try {
    if (!routes.home) {
      const h = await geocode(state.homeAddress, timeoutSignal(15000));
      if (!h) {
        toast('Adresse de départ introuvable : vérifie-la dans Réglages.');
        return;
      }
      routes.home = h;
    }
    let failures = 0;
    for (const city of todo) {
      try {
        const signal = timeoutSignal(15000);
        const to = await destination(city, signal);
        if (to) {
          const km = await routeKm(routes.home, to, signal);
          if (km != null) routes[cityKey(city)] = km;
        } else {
          routes._miss = { ...routes._miss, [cityKey(city)]: Date.now() };
        }
      } catch {
        // Une ville en échec ne bloque pas les suivantes ; 3 échecs : réseau indisponible, on réessaiera plus tard.
        if (++failures >= 3) return;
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

// Récap repliable, mêmes lignes que la fiche de paie. Reste ouvert d'un affichage à l'autre.
let payslipOpen = false;
const money = (n) => n.toFixed(2).replace('.', ',');
function payslipHtml(rows) {
  const lines = payslipLines(rows);
  if (!lines.length) return '';
  const body = lines.map((l) => `<tr><td>${l.label}</td><td class="num">${money(l.count)}</td><td class="num">${money(l.rate)}</td><td class="num">${money(l.amount)}</td></tr>`).join('');
  return `<details class="payslip" id="payslip"${payslipOpen ? ' open' : ''}>
      <summary>Comme sur la fiche de paie</summary>
      <div class="payslip-body"><table class="payslip-table">
        <thead><tr><th>Ligne</th><th class="num">Nombre</th><th class="num">Taux</th><th class="num">Montant</th></tr></thead>
        <tbody>${body}</tbody>
      </table></div>
    </details>`;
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
  $('#travel-month-total').textContent = `${t.total.toFixed(2).replace('.', ',')} €`;
  const counted = t.rows.length - pending;
  $('#travel-month-detail').textContent = state.homeAddress && t.rows.length
    ? `${plural(counted, 'jour de déplacement', 'jours de déplacement')}${pending ? `, ${pending} en attente de distance` : ''}.`
    : '';
  if (!state.homeAddress) {
    box.innerHTML = '<p class="muted">Ajoute ton adresse de départ dans Réglages pour calculer les indemnités.</p>';
    return;
  }
  if (!t.rows.length) {
    box.innerHTML = '<p class="muted">Aucun déplacement noté ce mois-ci.</p>';
    return;
  }
  const missed = t.rows.filter((r) => r.amount == null && isMissed(r.city)).length;
  const waiting = pending - missed;
  const rowsHtml = t.rows.map((r) => `<tr>
      <td>${esc(shortDate(r.date))}</td>
      <td>${esc(r.city)}</td>
      <td class="num">${r.km == null ? '…' : r.km + ' km'}</td>
      <td class="num">${r.amount != null ? r.amount.toFixed(2).replace('.', ',') + ' €' : isMissed(r.city) ? 'introuvable' : 'à calculer'}</td>
    </tr>`).join('');
  box.innerHTML = `
    <table class="travel-table">
      <thead><tr><th>Jour</th><th>Lieu</th><th>Aller-retour</th><th>Indemnité</th></tr></thead>
      <tbody>${rowsHtml}</tbody>
    </table>
    <p class="muted small">Départ : ${esc(state.homeAddress)}. Distances par la route, aller-retour, barème SAS SICP.${waiting ? ` ${waiting} lieu(x) en attente de distance (connexion nécessaire).` : ''}${missed ? ` ${missed} lieu(x) introuvable(s) : touche le jour dans Ma feuille et choisis la ville dans la liste proposée.` : ''}</p>
    ${payslipHtml(t.rows)}`;
}


let lastSave = null;
let recover = null;
let persisted = null;
const now0 = new Date();
const view = { year: now0.getFullYear(), month: now0.getMonth() };
let toastTimer = null;
let saveChain = Promise.resolve();
let mergeDbOnNextSave = false; // IndexedDB illisible au démarrage : fusionner avec sa copie à la prochaine sauvegarde
let askedAt = 0; // question automatique déjà posée dans cette session
let hiddenAt = 0;
let locked = false; // écran de connexion affiché
let viewing = null; // admin : profil dont on consulte la feuille
let ownState = null; // ma feuille, gardée de côté pendant ce temps
let ownRecover = null;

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
// Chaque sauvegarde sur le téléphone est suivie d'un envoi vers le compte (dès qu'il y a du réseau).
function save({ sync = true } = {}) {
  if (viewing) return saveViewing();
  const s = state;
  const run = saveChain.then(async () => {
    lastSave = await persist(s, { mergeDb: mergeDbOnNextSave });
    if (mergeDbOnNextSave && lastSave.places) s.places = { ...lastSave.places };
    mergeDbOnNextSave = false;
    s.savedAt = lastSave.savedAt;
    renderSaveStatus();
    return lastSave;
  });
  saveChain = run.catch(() => {});
  if (sync) run.then(() => scheduleSync(), () => {});
  return run;
}

// Admin sur la feuille d'un autre : rien n'est gardé sur ce téléphone, tout part directement dans son compte.
async function saveViewing() {
  const s = state;
  const rows = pendingRows(s, viewing.id);
  let ok = true;
  try {
    if (rows.length) await cloud.pushDays(rows);
    markSynced(s, rows);
    if (s.profileDirty) {
      await cloud.updateProfile(viewing.id, { name: s.name, home_address: s.homeAddress });
      s.profileDirty = false;
    }
  } catch {
    ok = false;
  }
  s.savedAt = Date.now();
  return { ok, local: ok, db: ok, savedAt: s.savedAt, count: Object.keys(s.places).length, places: s.places };
}

const saveFailText = (what) => (viewing
  ? 'Pas envoyé : vérifie la connexion, puis recommence.'
  : `${what}, mais l’enregistrement a échoué. Exporte une copie dans Réglages.`);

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
const LEAVE_NAMES = { absence: 'Sans solde', cp: 'Congé payé' };

const recoverDays = () => (recover?.days ?? []).filter((d) => !state.places[d] && !state.leaves?.[d] && !(state.recoverIgnored ?? []).includes(d));

// Mode clair ou sombre, propre à ce téléphone. Le script du <head> l'applique avant le premier affichage.
const THEME_KEY = 'pointage:theme';
// Dégradé (clé « anthracite ») : fond sombre en léger dégradé (3e apparence, à côté de Clair et Sombre).
const THEME_BG = { light: '#ebe7e1', dark: '#1c1a18', anthracite: '#211e1c' };
const themeOf = (t) => (THEME_BG[t] ? t : 'light');

function setTheme(theme) {
  const t = themeOf(theme);
  try { localStorage.setItem(THEME_KEY, t); } catch { /* stockage indisponible : le choix vaut pour cette visite */ }
  const root = document.documentElement;
  root.dataset.theme = t;
  root.style.colorScheme = t === 'light' ? 'light' : 'dark';
  root.style.background = THEME_BG[t];
  $$('meta[name="theme-color"]').forEach((m) => { m.removeAttribute('media'); m.content = THEME_BG[t]; });
  renderTheme();
}

function renderTheme() {
  const t = themeOf(document.documentElement.dataset.theme);
  $$('[data-theme-pick]').forEach((b) => {
    const on = b.dataset.themePick === t;
    b.setAttribute('aria-pressed', String(on));
    b.classList.toggle('btn-primary', on);
    b.classList.toggle('btn-outline', !on);
  });
}

function renderToday() {
  const now = new Date();
  const key = localISO(now);
  const kind = dayKind(now);
  const place = (state.places[key] && displayPlace(state.places[key])) ?? LEAVE_NAMES[state.leaves?.[key]];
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
  $('#progress-bar').style.transform = `scaleX(${prog.due ? Math.min(1, prog.done / prog.due) : 0})`;
  $('#progress-bar').parentElement.classList.toggle('full', prog.due > 0 && prog.done === prog.due);
  $('#head-progress').textContent = `${prog.done} / ${prog.due}`;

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
  $('#name-hint').hidden = Boolean(state.name.trim());
}

// --- Fenêtre « Où es-tu ? » --------------------------------------------------

let locateToken = 0;
let askDays = null; // plusieurs jours choisis dans Ma feuille, ou null pour un seul jour
let askPrefill = { place: '', chantier: '', heures: '' }; // valeurs affichées à l'ouverture
let askYesterday = null; // { place, chantier, heures } de la veille, pour « Comme hier »
let askRaw = ''; // valeur enregistrée derrière le texte affiché (un motif « Autre » s'affiche sans son préfixe)

// Lieu à enregistrer : le texte tapé, ou la valeur d'origine si le texte affiché n'a pas changé.
function typedPlace() {
  const typed = cleanPlace($('#ask-input').value);
  return isOther(askRaw) && typed === otherText(askRaw) ? askRaw : typed;
}

// Valeur commune à tous les jours, sinon vide.
const common = (days, get) => {
  const values = new Set(days.map((d) => get(d) ?? ''));
  return values.size === 1 ? [...values][0] : '';
};

function openAsk(date, mode, days = null) {
  const dlg = $('#ask');
  askDays = days?.length ? [...days].sort() : null;
  if (askDays) date = askDays[askDays.length - 1];
  dlg.dataset.date = date;
  locateToken++;
  hideSuggest();
  const todayKey = localISO(new Date());
  $('#ask-date').textContent = askDays
    ? `${plural(askDays.length, 'jour', 'jours')} : du ${shortDate(askDays[0])} au ${shortDate(date)}`
    : prettyDate(parseLocalISO(date));
  $('#ask-title').textContent = date === todayKey && !askDays ? 'Où es-tu aujourd’hui ?' : date <= todayKey ? 'Où étais-tu ?' : 'Où seras-tu ?';
  const all = askDays ?? [date];
  askPrefill = {
    place: common(all, (d) => state.places[d]),
    chantier: common(all, (d) => state.details?.[d]?.chantier),
    heures: common(all, (d) => state.details?.[d]?.heures),
  };
  askRaw = askPrefill.place;
  $('#ask-input').value = displayPlace(askPrefill.place);
  $('#ask-input').dataset.touched = '';
  // « Comme hier » : la veille exacte du (premier) jour, si elle a un lieu différent.
  askYesterday = yesterdayEntry(state, askDays?.[0] ?? date);
  const showYesterday = Boolean(askYesterday) && askYesterday.place !== askPrefill.place;
  $('#ask-yesterday').hidden = !showYesterday;
  if (showYesterday) $('#ask-yesterday-place').textContent = displayPlace(askYesterday.place);
  $('#ask-chantier').value = askPrefill.chantier;
  $('#ask-heures').value = askPrefill.heures;
  setExtraOpen(Boolean(askPrefill.chantier || askPrefill.heures));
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
    toast(saveFailText('Lieu noté'));
    return;
  }
  if (v) {
    if (date === localISO(new Date())) {
      const card = $('#answer-card');
      card.classList.remove('just-saved');
      void card.offsetWidth;
      card.classList.add('just-saved');
    }
    toast(`${had ? 'Modifié' : 'Noté'} : ${displayPlace(v)}. Enregistré.`);
  } else if (had) {
    toast('Lieu effacé');
  }
}

// Même lieu (et chantier, heures) sur plusieurs jours d'un coup. Seul ce qui a été changé est appliqué.
async function setPlaces(days, value, details) {
  const v = cleanPlace(value);
  const placeChanged = v !== askPrefill.place;
  state.deleted ??= {};
  for (const d of days) {
    if (placeChanged && v) {
      state.places[d] = v;
      delete state.deleted[d];
      delete state.leaves?.[d];
    } else if (placeChanged && state.places[d]) {
      delete state.places[d];
      state.deleted[d] = Date.now();
    }
    if (details) setDetails(d, details.chantier, details.heures);
  }
  posing = null;
  const result = await save();
  renderToday();
  renderSheet();
  ensureRoutes();
  const n = plural(days.length, 'jour', 'jours');
  if (!result.ok) toast(saveFailText('Lieu noté'));
  else if (placeChanged) toast(v ? `${displayPlace(v)} noté sur ${n}. Enregistré.` : `Lieu effacé sur ${n}.`);
  else toast(`Modifié sur ${n}. Enregistré.`);
}

// --- Suggestions de villes (base officielle des communes, geo.api.gouv.fr) ---
let suggestTimer = 0;
let suggestCtrl = null;

function hideSuggest() {
  clearTimeout(suggestTimer);
  suggestCtrl?.abort();
  suggestCtrl = null;
  const box = $('#ask-suggest');
  box.hidden = true;
  box.innerHTML = '';
  $('#ask-input').setAttribute('aria-expanded', 'false');
}

function postcodes(list = []) {
  if (!list.length) return '';
  const sorted = [...list].sort();
  return sorted.length === 1 ? sorted[0] : `${sorted[0]} à ${sorted[sorted.length - 1]}`;
}

// Dès la 1re lettre : lieux récents puis communes de Normandie, filtrés sur le téléphone (instantané, hors ligne).
// S'il en manque, la base en ligne complète (reste de la France) un quart de seconde plus tard.
function querySuggest() {
  const q = cleanPlace($('#ask-input').value);
  clearTimeout(suggestTimer);
  suggestCtrl?.abort();
  if (!q || isCoordinates(q)) return hideSuggest();
  const local = suggestPlaces(normandie(), q, { recent: recentPlaces(state.places, 30), home: routes.home ?? null });
  renderSuggest(local);
  if (local.length >= 6 || q.length < 2 || /^\d{1,4}$/.test(q)) return;
  suggestTimer = setTimeout(async () => {
    const ctrl = new AbortController();
    suggestCtrl = ctrl;
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const by = /^\d{5}$/.test(q) ? `codePostal=${q}` : `nom=${encodeURIComponent(q)}`;
      const r = await fetch(`https://geo.api.gouv.fr/communes?${by}&fields=nom,codesPostaux,departement,centre,mairie&boost=population&limit=6`, { signal: ctrl.signal });
      const list = r.ok ? await r.json() : [];
      if (ctrl !== suggestCtrl || !Array.isArray(list)) return;
      const seen = new Set(local.map((s) => cityKey(s.nom)));
      const online = list.filter((c) => !seen.has(cityKey(c.nom))).map((c) => ({
        nom: c.nom,
        meta: [postcodes(c.codesPostaux), c.departement?.nom].filter(Boolean).join(' · '),
        ...(communePoint(c) ?? {}),
      }));
      renderSuggest([...local, ...online].slice(0, 6));
    } catch {
      // hors ligne : on garde les suggestions locales et la saisie libre
    } finally {
      clearTimeout(timer);
    }
  }, 250);
}

function renderSuggest(list) {
  const box = $('#ask-suggest');
  if (!list.length) return hideSuggest();
  box.innerHTML = list.map((s) => `<button type="button" class="suggest-item${s.recent ? ' is-recent' : ''}" role="option" data-nom="${esc(s.nom)}" data-lat="${s.lat ?? ''}" data-lon="${s.lon ?? ''}">
      <span class="suggest-name">${esc(s.nom)}</span><span class="suggest-meta">${esc(s.meta)}</span></button>`).join('');
  box.hidden = false;
  $('#ask-input').setAttribute('aria-expanded', 'true');
}

function pickSuggest(item) {
  const input = $('#ask-input');
  input.value = item.dataset.nom;
  input.dataset.touched = '1';
  rememberCommune(item.dataset.nom, parseFloat(item.dataset.lat), parseFloat(item.dataset.lon));
  hideSuggest();
  $('#ask-status').textContent = `Choisi : ${item.dataset.nom}. Touche « Valider ».`;
}

// Nom de la ville à une position. Jamais de coordonnées : sans nom, null.
// 1. base officielle des communes (la commune exacte) ; 2. OpenStreetMap ; 3. hors ligne : commune proche dans la liste.
async function reverseGeocode(lat, lon) {
  const ask = async (url, pick) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const r = await fetch(url, { signal: ctrl.signal });
      return r.ok ? pick(await r.json()) : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  return await ask(`https://geo.api.gouv.fr/communes?lat=${lat}&lon=${lon}&fields=nom`, (j) => j?.[0]?.nom || null)
    ?? await ask(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&accept-language=fr&lat=${lat}&lon=${lon}`, (j) => {
      const a = j?.address ?? {};
      return a.city || a.town || a.village || a.municipality || null;
    })
    ?? nearestLocal(normandie(), lat, lon)?.nom
    ?? null;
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
    hideSuggest();
    if (city) {
      $('#ask-input').value = city;
      status.textContent = `Trouvé : ${city}. Vérifie puis valide.`;
    } else {
      status.textContent = 'Ville introuvable à cette position : écris-la ci-dessous.';
      $('#ask-input').focus();
    }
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
  // Même compte que l'en-tête : les jours travaillés passés (mois à venir : tous ceux du mois).
  const p = monthProgress(filledDays(), year, month, new Date());
  const [done, due] = p.due ? [p.done, p.due] : [p.filled, p.total];
  $('#sheet-progress').textContent = `${done} sur ${due} jours notés`;
  $('#sheet-holder').innerHTML = renderSheetSVG({
    year, month, name: state.name, places: state.places, details: state.details, leaves: state.leaves, selected: [...(posing ?? [])], interactive: true,
  });
  renderPose();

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

// Sélectionner des jours : on touche les jours voulus, puis un lieu, Absence, Congé payé ou Retirer.
let posing = null; // Set des jours choisis, ou null hors de ce mode

function renderPose() {
  const on = Boolean(posing);
  $('#pose-bar').hidden = !on;
  $('#btn-pose').hidden = on;
  $('#sheet-actions').hidden = on;
  $('#sheet-hint').textContent = on ? 'Touche les jours voulus, puis choisis.' : 'Touche une journée pour changer son lieu.';
  if (!on) return;
  const n = posing.size;
  $('#pose-count').textContent = n ? plural(n, 'jour choisi', 'jours choisis') : 'Aucun jour choisi';
  for (const id of ['#pose-place', '#pose-absence', '#pose-cp', '#pose-other', '#pose-remove']) $(id).disabled = n === 0;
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
      // Retirer : le jour redevient vide (jour posé, lieu, chantier et heures).
      delete state.leaves[d];
      if (state.places[d]) {
        delete state.places[d];
        state.deleted[d] = Date.now();
      }
      delete state.details?.[d];
    }
  }
  posing = null;
  const result = await save();
  renderSheet();
  renderToday();
  const what = { absence: 'Sans solde posé', cp: 'Congé payé posé' }[kind] ?? 'Retiré';
  toast(result.ok ? `${what} : ${plural(days.length, 'jour', 'jours')}. Enregistré.` : saveFailText('Noté'));
}

// Motif libre sur les jours choisis : écrit sur la feuille comme un lieu, jamais compté en déplacement.
async function applyOther(text) {
  const days = [...(posing ?? [])];
  if (!days.length) return;
  const value = makeOther(text);
  state.deleted ??= {};
  for (const d of days) {
    state.places[d] = value;
    delete state.deleted[d];
    delete state.leaves?.[d];
    delete state.details?.[d];
  }
  posing = null;
  const result = await save();
  renderSheet();
  renderToday();
  toast(result.ok ? `${otherText(value)} posé : ${plural(days.length, 'jour', 'jours')}. Enregistré.` : saveFailText('Noté'));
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
  setPdfLabel('Partager mes pointages');
}

// Sur téléphone : fenêtre de partage du téléphone (Gmail, Messages, Snapchat, Fichiers…). Sinon : téléchargement.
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
      setPdfLabel('Partager maintenant');
      toast('Feuille prête : touche « Partager maintenant »');
    } else {
      resetPdf();
      if (result === 'saved') toast('PDF du mois enregistré');
    }
  } catch {
    resetPdf();
    printMonth(); // secours : aperçu d'impression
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
  renderNotif();
}

async function setReminder(value) {
  state.reminder = cleanTime(value);
  renderReminder();
  await save();
  renderToday();
  const sub = await pushSub();
  if (sub && Notification.permission === 'granted') {
    try {
      await cloud.savePush(sub.endpoint, state.reminder);
      toast(`Notification à ${hourLabel(state.reminder)}`);
    } catch {
      pushSaved = false; // renvoyée à la prochaine synchro
      toast(`Heure enregistrée : la notification passera à ${hourLabel(state.reminder)} dès que le réseau revient.`);
    }
  } else toast(`Heure du rappel : ${hourLabel(state.reminder)}`);
}

// --- Notifications de rappel ---------------------------------------------------------------------
// Envoyées par la fonction Supabase « rappel » : du lundi au vendredi hors fériés, à l'heure choisie,
// seulement si le lieu du jour n'est pas encore noté. Sur iPhone, il faut l'app installée (iOS 16.4 ou plus).

const PUSH_OK = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window
  && location.protocol !== 'file:' && !IN_FRAME;
let pushSaved = false; // abonnement renvoyé au serveur depuis l'ouverture (heure et compte à jour)

async function pushSub() {
  if (!PUSH_OK) return null;
  const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
  return reg ? reg.pushManager.getSubscription().catch(() => null) : null;
}

function keyBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

async function renderNotif() {
  const buttons = $$('[data-notif]');
  const sub = await pushSub();
  const hour = hourLabel(state.reminder);
  let text;
  let label = 'Activer les notifications';
  let show = true;
  if (!PUSH_OK) {
    show = false;
    text = IN_SAFARI_TAB
      ? 'Pour recevoir le rappel, installe d’abord Pointage : Partager, « Sur l’écran d’accueil », puis ouvre-le depuis son icône.'
      : 'Ce navigateur ne reçoit pas les notifications : utilise le lien Google Agenda ci-dessous.';
  } else if (Notification.permission === 'denied') {
    show = false;
    text = 'Notifications refusées : autorise-les pour Pointage dans les réglages du téléphone, puis reviens ici.';
  } else if (sub && Notification.permission === 'granted') {
    label = 'Couper les notifications';
    text = `Notifications activées : rappel à ${hour}, du lundi au vendredi sauf jours fériés, si tu n’as pas encore noté ton lieu.`;
  } else {
    text = `Pointage t’envoie une notification à ${hour}, du lundi au vendredi sauf jours fériés, si tu n’as pas encore noté ton lieu.`;
  }
  for (const b of buttons) {
    b.hidden = !show;
    b.dataset.on = sub && Notification.permission === 'granted' ? '1' : '';
    if (b.closest('#welcome')) b.textContent = b.dataset.on ? 'Activées' : 'Activer';
    else {
      b.textContent = label;
      b.classList.toggle('btn-primary', !b.dataset.on);
      b.classList.toggle('btn-outline', Boolean(b.dataset.on));
    }
  }
  for (const p of $$('[data-notif-status]')) p.textContent = text;
}

async function toggleNotif(button) {
  if (button.dataset.on) {
    if (button.closest('#welcome')) return;
    const sub = await pushSub();
    if (sub) {
      const endpoint = sub.endpoint;
      await sub.unsubscribe().catch(() => {});
      cloud.deletePush(endpoint).catch(() => {});
    }
    toast('Notifications coupées');
    renderNotif();
    return;
  }
  // La demande d'autorisation doit partir tout de suite après le toucher (exigence de l'iPhone).
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    toast('Notifications non autorisées.');
    renderNotif();
    return;
  }
  await busy(button, async () => {
    try {
      const reg = await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(await cloud.pushKey()) });
      await cloud.savePush(sub.endpoint, cleanTime(state.reminder));
      pushSaved = true;
      toast(`Notifications activées : rappel à ${hourLabel(state.reminder)}`);
    } catch (err) {
      toast(err?.offline ? 'Pas de connexion : réessaie quand tu as du réseau.' : 'Activation impossible pour le moment : réessaie plus tard.');
    }
  });
  renderNotif();
}

// Une fois par ouverture, après la synchro : le serveur connaît le bon compte et la bonne heure pour ce téléphone.
async function refreshPush() {
  if (pushSaved || !cloud.getSession()) return;
  const sub = await pushSub();
  if (!sub || Notification.permission !== 'granted') return;
  await cloud.savePush(sub.endpoint, cleanTime((ownState ?? state).reminder));
  pushSaved = true;
}

function renderSettings() {
  $('#set-name').value = state.name;
  $('#set-home').value = state.homeAddress ?? '';
  renderReminder();
  renderTheme();
  $('#ios-card').hidden = !IS_IOS || IN_FRAME;
  renderSaveStatus();
  renderAccount();
  if (viewing) return;
  renderSnapshots();
  if (cloud.getSession()?.admin) renderUsers();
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
  } catch {
    toast('Export impossible ici');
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
    state.profileDirty = true;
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

// À l'ouverture de l'app après l'heure du rappel, un jour travaillé sans lieu : la question s'affiche.
// Une fois par ouverture : si on la ferme sans répondre, elle ne revient qu'à la prochaine ouverture de l'app
// (après au moins 5 minutes en arrière-plan), jamais toute seule pendant qu'on s'en sert.
function autoAsk() {
  const now = new Date();
  const key = localISO(now);
  if (locked || entering || viewing || $('#ask').open || $('#welcome').open || state.places[key] || askedAt) return;
  if (!isReminderWindow(state.reminder, now)) return;
  askedAt = Date.now();
  openAsk(key);
}

// --- Compte : synchronisation ---------------------------------------------------

let syncTimer = null;
let syncing = null;
let syncAgain = false;
let lastSyncAt = 0;
let syncError = null;

function currentView() {
  return Object.keys(VIEWS).find((k) => !$(`#view-${k}`).hidden) ?? 'today';
}

function renderAll() {
  renderToday();
  const v = currentView();
  if (v === 'sheet') renderSheet();
  else if (v === 'travel') renderTravelView();
  else if (v === 'settings') renderSettings();
}

function scheduleSync(delay = 1500) {
  if (viewing || locked || !cloud.getSession()) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(syncNow, delay);
}

// Nom et adresse : à la première synchro, le téléphone garde ce qu'il a et le compte complète ce qui manque.
async function syncProfile(s, uid, first) {
  if (!first && s.profileDirty) {
    await cloud.updateProfile(uid, { name: s.name, home_address: s.homeAddress });
    s.profileDirty = false;
    return false;
  }
  const p = await cloud.getProfile(uid);
  if (!p) return false;
  const remote = { name: p.name ?? '', homeAddress: p.home_address ?? '' };
  const before = `${s.name}|${s.homeAddress}`;
  if (first) {
    if (!s.name && remote.name) s.name = remote.name;
    if (!s.homeAddress && remote.homeAddress) s.homeAddress = remote.homeAddress;
    if (s.name !== remote.name || s.homeAddress !== remote.homeAddress) {
      await cloud.updateProfile(uid, { name: s.name, home_address: s.homeAddress });
    }
  } else {
    s.name = remote.name;
    s.homeAddress = remote.homeAddress;
  }
  s.profileDirty = false;
  return before !== `${s.name}|${s.homeAddress}`;
}

// Envoie ce qui a changé sur le téléphone, puis reçoit ce qui a changé ailleurs (autre téléphone, admin).
// Première synchro : le compte fait foi pour les jours qu'il connaît, les autres jours du téléphone y sont ajoutés.
function syncNow() {
  if (viewing || locked) return Promise.resolve();
  if (syncing) {
    syncAgain = true;
    return syncing;
  }
  const session = cloud.getSession();
  if (!session) return Promise.resolve();
  const uid = session.user.id;
  const s = state;
  syncing = (async () => {
    renderAccount();
    try {
      const first = s.syncCursor == null;
      let out = first ? [] : pendingRows(s, uid);
      if (out.length) {
        await cloud.pushDays(out);
        markSynced(s, out);
      }
      // Marge de 10 s : une ligne écrite au même moment ailleurs n'est pas manquée.
      const since = first ? null : new Date(Date.parse(s.syncCursor) - 10000).toISOString();
      const rows = await cloud.pullDays(uid, since);
      const changed = applyRows(s, rows, { force: first });
      s.syncCursor = nextCursor(s.syncCursor, rows) ?? s.syncCursor ?? new Date(0).toISOString();
      out = pendingRows(s, uid);
      if (out.length) {
        await cloud.pushDays(out);
        markSynced(s, out);
      }
      const profileChanged = await syncProfile(s, uid, first);
      if (profileChanged) syncRoutesHome();
      lastSyncAt = Date.now();
      syncError = null;
      refreshPush().catch(() => {});
      if (state === s) {
        await save({ sync: false });
        if (changed || profileChanged) {
          renderAll();
          ensureRoutes();
        }
      }
      if (first && rows.length) toast(`Compte synchronisé : ${plural(rows.length, 'jour reçu', 'jours reçus')}.`);
    } catch (err) {
      syncError = err;
      if (err.auth && !cloud.getSession()) showAuth({ message: err.message });
    } finally {
      // Rôle admin vérifié même si la synchro a échoué : l'espace admin ne dépend pas des jours.
      if (cloud.getSession()) cloud.checkAdmin().then(() => { if (currentView() === 'settings') renderSettings(); }).catch(() => {});
      syncing = null;
      renderAccount();
      if (syncAgain) {
        syncAgain = false;
        scheduleSync(500);
      }
    }
  })();
  return syncing;
}

function renderAccount() {
  const s = cloud.getSession();
  const group = $('#account-group');
  if (!group) return;
  group.hidden = !s;
  $('#admin-group').hidden = !s?.admin;
  if (!s) return;
  $('#account-line').textContent = `Connecté : ${s.user.email}`;
  const mine = ownState ?? state;
  const waiting = pendingRows(mine, s.user.id).length;
  const wait = waiting ? ` ${plural(waiting, 'jour attend', 'jours attendent')} d’être envoyé${waiting > 1 ? 's' : ''}.` : '';
  let text;
  if (syncing) text = 'Synchronisation…';
  else if (syncError?.offline) text = `Pas de connexion : envoi dès que le réseau revient.${wait}`;
  else if (syncError) text = `Synchronisation impossible pour l’instant. Nouvel essai automatique.${wait}`;
  else if (lastSyncAt) text = `Tes jours sont dans ton compte (à jour ${whenLabel(lastSyncAt)}).${wait}`;
  else text = mine.syncCursor == null ? 'Première synchronisation en attente de connexion.' : `En attente de synchronisation.${wait}`;
  $('#sync-status').textContent = text;
}

// Le compte qui se connecte reprend les données du téléphone ; un autre compte repart d'une feuille vide.
async function claimOwner(uid) {
  if (state.owner === uid) return;
  if (state.owner) {
    state = { ...DEFAULTS, reminder: state.reminder, clearedAt: Date.now(), places: {}, leaves: {}, details: {}, deleted: {}, synced: {} };
    recover = null;
    await clearSnapshots().catch(() => {});
    $('#recover-row').hidden = true;
  }
  state.owner = uid;
  state.synced = {};
  state.syncCursor = null;
  await save({ sync: false });
}

// --- Compte : connexion -----------------------------------------------------------

// Admin : montre la page de connexion telle que la voit une personne, sans déconnecter ni rien envoyer.
let previewing = false;
function previewAuth() {
  previewing = true;
  $('#auth-preview').hidden = false;
  $('#login-form').reset();
  document.body.classList.add('locked');
  $('#auth').hidden = false;
  $('#auth').scrollTop = 0;
  $('#auth-status').textContent = '';
}

function closeAuthPreview() {
  previewing = false;
  $('#auth-preview').hidden = true;
  if (locked) return;
  document.body.classList.remove('locked');
  $('#auth').hidden = true;
  $('#auth-status').textContent = '';
}

function showAuth({ message = '' } = {}) {
  closeAuthPreview();
  locked = true;
  for (const d of $$('dialog[open]')) d.close();
  document.body.classList.add('locked');
  $('#auth').hidden = false;
  $('#auth-status').textContent = message;
}

function hideAuth() {
  locked = false;
  document.body.classList.remove('locked');
  $('#auth').hidden = true;
  $('#auth-status').textContent = '';
}

// Connecté : on rattache les données au compte, on synchronise, puis l'app reprend son cours normal.
// Un compte qui arrive sur ce téléphone sans NOM Prénom (nouveau compte) voit d'abord la bienvenue.
let entering = false;
async function enterApp() {
  hideAuth();
  const uid = cloud.getSession()?.user.id;
  if (!uid) return showAuth();
  const newHere = state.owner !== uid;
  entering = true;
  try {
    if (newHere) {
      await claimOwner(uid);
      renderAll();
      toast('Synchronisation de ton compte…');
      await syncNow();
      renderAll();
    } else {
      syncNow();
    }
  } finally {
    entering = false;
  }
  renderAccount();
  if (!handleDeepLink()) {
    if (!state.welcomed || (newHere && !state.name)) showWelcome();
    else autoAsk();
  }
}

async function busy(btn, fn) {
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.disabled = false;
  }
}

let logoutArmedAt = 0;
async function logout() {
  const uid = cloud.getSession()?.user.id;
  await syncNow();
  const waiting = uid ? pendingRows(state, uid).length : 0;
  if (waiting && Date.now() - logoutArmedAt > 5000) {
    logoutArmedAt = Date.now();
    toast(`${plural(waiting, 'jour n’est pas encore envoyé', 'jours ne sont pas encore envoyés')} (pas de connexion). Touche encore pour te déconnecter quand même.`);
    return;
  }
  logoutArmedAt = 0;
  // Ce téléphone ne reçoit plus les rappels de ce compte.
  const sub = await pushSub();
  if (sub) {
    await cloud.deletePush(sub.endpoint).catch(() => {});
    await sub.unsubscribe().catch(() => {});
  }
  pushSaved = false;
  await cloud.signOut();
  lastSyncAt = 0;
  syncError = null;
  showAuth({ message: 'Tu es déconnecté.' });
}

function bindAccount() {
  $('#login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const status = $('#auth-status');
    if (previewing) {
      status.textContent = 'Aperçu : la connexion est désactivée ici.';
      return;
    }
    const code = $('#login-password').value.trim();
    if (!/^\d{6}$/.test(code)) {
      status.textContent = 'Le mot de passe fait 6 chiffres.';
      return;
    }
    const email = $('#login-email').value;
    busy(e.submitter ?? $('#login-form button[type=submit]'), async () => {
      status.textContent = 'Connexion…';
      try {
        try {
          await cloud.signIn(email, code);
        } catch (err) {
          // Pas encore de compte : première connexion avec le code donné par l'admin.
          // Un compte déjà connecté sur ce téléphone a seulement fait une faute de mot de passe.
          if (!err.invalid || cloud.isKnownEmail(email)) throw err;
          await cloud.claimAccess(email, code);
          await cloud.signIn(email, code);
        }
        $('#login-password').value = '';
        await enterApp();
      } catch (err) {
        status.textContent = err.message;
      }
    });
  });
  $('#btn-logout').addEventListener('click', logout);
  bindAdmin();
}

// --- Espace admin ---------------------------------------------------------------------

let users = null; // liste chargée : [{ id, email, name, home_address, neverSignedIn, revoked }]
let seats = []; // places en attente : [{ id, created_at, expires_at }]

async function loadUsers() {
  const [profiles, accounts] = await Promise.all([
    cloud.listProfiles(),
    cloud.listAccounts().catch(() => ({ users: [], codes: [] })),
  ]);
  const byId = Object.fromEntries(accounts.users.map((a) => [a.id, a]));
  users = profiles.map((p) => ({ ...p, ...(byId[p.id] ?? {}) }));
  seats = accounts.codes;
}

const seatDate = (iso) => new Date(iso).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });

function renderSeatsLine() {
  const active = users.filter((u) => !u.revoked).length;
  const line = [plural(active, 'personne a accès', 'personnes ont accès')];
  if (seats.length) line.push(plural(seats.length, 'place en attente', 'places en attente'));
  $('#seats-line').textContent = line.join(' · ');
}

async function renderUsers(reload = false) {
  const box = $('#users');
  if (reload || !users) {
    box.innerHTML = '<p class="muted small">Chargement…</p>';
    try {
      await loadUsers();
    } catch (err) {
      box.innerHTML = `<p class="muted small">${esc(err.offline ? 'Pas de connexion : liste indisponible.' : 'Liste indisponible pour l’instant.')}</p>`;
      return;
    }
  }
  renderSeatsLine();
  const me = cloud.getSession()?.user.id;
  const pending = seats.map((s) => `<div class="user-row">
      <span class="who">Place en attente</span>
      <span class="muted small">Créée le ${esc(seatDate(s.created_at))} · valable jusqu’au ${esc(seatDate(s.expires_at))}</span>
      <div class="row-actions"><button type="button" class="link link-danger" data-act="cancel" data-id="${esc(s.id)}">Annuler</button></div>
    </div>`).join('');
  box.innerHTML = pending + users.map((u) => {
    const status = u.revoked ? 'Accès coupé' : u.neverSignedIn ? 'Pas encore connecté' : '';
    const actions = u.id === me ? '<span class="muted small">C’est toi</span>' : [
      `<button type="button" class="link" data-act="view" data-id="${esc(u.id)}">Voir la feuille</button>`,
      `<button type="button" class="link" data-act="code" data-id="${esc(u.id)}">Nouveau code</button>`,
      u.revoked
        ? `<button type="button" class="link" data-act="restore" data-id="${esc(u.id)}">Rendre l’accès</button>`
        : `<button type="button" class="link link-danger" data-act="revoke" data-id="${esc(u.id)}">Couper l’accès</button>`,
    ].join('');
    return `<div class="user-row">
      <span class="who">${esc(u.name || u.email || 'Sans nom')}</span>
      <span class="muted small">${esc(u.email ?? '')}${status ? ` · <span class="tag">${esc(status)}</span>` : ''}</span>
      <div class="row-actions">${actions}</div>
    </div>`;
  }).join('') || '<p class="muted small">Aucun utilisateur.</p>';
}

// Mot de passe de 6 chiffres, tiré au hasard par le téléphone de l'admin.
function newCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
}

function showCode(title, code, note) {
  $('#new-code').hidden = false;
  $('#new-code-who').textContent = title;
  $('#new-code-value').textContent = code;
  $('#new-code-note').textContent = note;
  $('#new-code').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function cancelSeat(btn) {
  await busy(btn, async () => {
    try {
      await cloud.cancelAccessCode(btn.dataset.id);
      $('#new-code').hidden = true;
      toast('Place annulée : ce code ne marche plus.');
    } catch (err) {
      toast(err.offline ? 'Pas de connexion.' : 'Annulation impossible pour l’instant.');
    }
  });
  renderUsers(true);
}

let revokeArmed = null;
async function userAction(btn) {
  if (btn.dataset.act === 'cancel') return cancelSeat(btn);
  const u = users?.find((x) => x.id === btn.dataset.id);
  if (!u) return;
  const act = btn.dataset.act;
  if (act === 'view') return enterViewing(u);
  if (act === 'revoke' && revokeArmed !== u.id) {
    revokeArmed = u.id;
    btn.textContent = 'Toucher encore pour couper';
    setTimeout(() => { if (revokeArmed === u.id) { revokeArmed = null; renderUsers(); } }, 5000);
    return;
  }
  revokeArmed = null;
  await busy(btn, async () => {
    try {
      if (act === 'code') {
        const code = newCode();
        await cloud.setUserPassword(u.id, code);
        showCode(`${u.name || u.email} · ${u.email}`, code, 'C’est son nouveau mot de passe.');
        return;
      }
      if (act === 'revoke') await cloud.revokeUser(u.id);
      if (act === 'restore') await cloud.restoreUser(u.id);
      toast({ revoke: `Accès coupé pour ${u.name || u.email}. Ses jours sont gardés.`, restore: `Accès rendu à ${u.name || u.email}.` }[act]);
    } catch (err) {
      toast(err.offline ? 'Pas de connexion.' : err.message);
    }
  });
  renderUsers(true);
}

function bindAdmin() {
  $('#btn-add-seat').addEventListener('click', (e) => {
    const status = $('#invite-status');
    busy(e.currentTarget, async () => {
      status.textContent = '';
      $('#new-code').hidden = true;
      try {
        const { code, expiresAt } = await cloud.newAccessCode();
        showCode('Code à donner à la personne', code,
          `À sa première connexion, elle entre son e-mail et ce code. Valable jusqu’au ${seatDate(expiresAt)}.`);
        renderUsers(true);
      } catch (err) {
        status.textContent = err.offline ? 'Pas de connexion.' : 'Ajout impossible pour l’instant.';
      }
    });
  });
  $('#users').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]');
    if (btn) userAction(btn);
  });
  $('#users-refresh').addEventListener('click', () => renderUsers(true));
  $('#btn-preview-auth').addEventListener('click', previewAuth);
  $('#auth-preview-close').addEventListener('click', closeAuthPreview);
  $('#viewing-exit').addEventListener('click', exitViewing);
}

// Feuille d'un autre : chargée depuis son compte, modifiée directement dans son compte.
async function enterViewing(u) {
  if (syncing) await syncing;
  toast(`Chargement de la feuille de ${u.name || u.email}…`);
  let rows;
  try {
    rows = await cloud.pullDays(u.id);
  } catch (err) {
    toast(err.offline ? 'Pas de connexion : feuille indisponible.' : err.message);
    return;
  }
  ownState = state;
  ownRecover = recover;
  recover = null;
  posing = null;
  for (const d of $$('dialog[open]')) d.close();
  state = { ...DEFAULTS, ...stateFromRows(rows, u), welcomed: true, owner: u.id, savedAt: Date.now(), reminder: ownState.reminder };
  viewing = { id: u.id, name: u.name || u.email };
  routes = {};
  document.body.classList.add('viewing');
  $('#viewing-bar').hidden = false;
  $('#viewing-name').textContent = viewing.name;
  renderToday();
  showView('sheet');
  ensureRoutes();
}

function exitViewing() {
  if (!viewing) return;
  posing = null;
  for (const d of $$('dialog[open]')) d.close();
  state = ownState;
  recover = ownRecover;
  ownState = null;
  ownRecover = null;
  viewing = null;
  routes = readRoutes();
  document.body.classList.remove('viewing');
  $('#viewing-bar').hidden = true;
  renderToday();
  showView('settings');
  scheduleSync(0);
}

// --- Démarrage -----------------------------------------------------------------

function bindEvents() {
  $$('.tabs button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
  window.addEventListener('hashchange', () => showView(viewFromHash(), { push: false }));

  const today = () => localISO(new Date());
  $('#btn-gps').addEventListener('click', () => openAsk(today(), 'gps'));
  $('#btn-write').addEventListener('click', () => openAsk(today(), 'write'));
  $('#answer-edit').addEventListener('click', () => openAsk(today(), 'write'));
  $('#travel').addEventListener('toggle', (e) => {
    if (e.target.id === 'payslip') payslipOpen = e.target.open;
  }, true);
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
  $$('[data-theme-pick]').forEach((b) => b.addEventListener('click', () => setTheme(b.dataset.themePick)));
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
  $('#ask-input').addEventListener('input', () => {
    $('#ask-input').dataset.touched = '1';
    querySuggest();
  });
  $('#ask-suggest').addEventListener('click', (e) => {
    const item = e.target.closest('.suggest-item');
    if (item) pickSuggest(item);
  });
  $('#ask-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-fill]');
    if (!chip) return;
    hideSuggest();
    $('#ask-input').value = chip.dataset.fill;
    $('#ask-input').dataset.touched = '1';
  });
  $('#ask-more').addEventListener('click', () => {
    setExtraOpen($('#ask-extra').hidden);
    if (!$('#ask-extra').hidden) $('#ask-chantier').focus();
  });
  $('#ask-form').addEventListener('submit', (e) => {
    e.preventDefault();
    hideSuggest();
    if (askDays) {
      const chantier = $('#ask-chantier').value.trim();
      const heures = $('#ask-heures').value.trim();
      const detailsTouched = chantier !== askPrefill.chantier || heures !== askPrefill.heures;
      setPlaces(askDays, typedPlace(), detailsTouched ? { chantier, heures } : null);
      dlg.close();
      return;
    }
    const date = dlg.dataset.date;
    const detailsChanged = setDetails(date, $('#ask-chantier').value, $('#ask-heures').value);
    const placeChanged = typedPlace() !== (state.places[date] ?? '');
    if (placeChanged || !detailsChanged) setPlace(date, typedPlace());
    else save().then(() => { renderSheet(); toast('Enregistré'); });
    dlg.close();
  });
  // Toucher hors de la fenêtre la ferme, sauf si une saisie est en cours (seul « Annuler » l'abandonne).
  dlg.addEventListener('click', (e) => {
    if (e.target !== dlg) return;
    const r = dlg.getBoundingClientRect();
    const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
    if (inside) return;
    const typed = typedPlace();
    if (typed && typed !== askPrefill.place) return;
    dlg.close();
  });
  $('#ask-yesterday').addEventListener('click', () => {
    if (!askYesterday) return;
    hideSuggest();
    askRaw = askYesterday.place;
    $('#ask-input').value = displayPlace(askYesterday.place);
    $('#ask-input').dataset.touched = '1';
    $('#ask-chantier').value = askYesterday.chantier;
    $('#ask-heures').value = askYesterday.heures;
    $('#ask-form').requestSubmit();
  });

  // Autre motif (atelier, dépôt, arrêt maladie…) sur les jours choisis.
  const other = $('#other');
  $('#pose-other').addEventListener('click', () => {
    if (!posing?.size) return;
    $('#other-date').textContent = plural(posing.size, 'jour choisi', 'jours choisis');
    $('#other-input').value = '';
    const suggestions = [...new Set([...recentOthers(state.places), 'Atelier', 'Dépôt', 'Arrêt maladie'])].slice(0, 6);
    $('#other-chips').innerHTML = suggestions.map((t) => `<button type="button" class="chip" data-fill="${esc(t)}">${esc(t)}</button>`).join('');
    other.showModal();
    $('#other-input').focus();
  });
  $('#other-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-fill]');
    if (!chip) return;
    $('#other-input').value = chip.dataset.fill;
    $('#other-input').focus();
  });
  $('#other-cancel').addEventListener('click', () => other.close());
  other.addEventListener('click', (e) => { if (e.target === other) other.close(); });
  $('#other-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = cleanPlace($('#other-input').value);
    if (!text) return;
    other.close();
    applyOther(text);
  });
  dlg.addEventListener('close', () => {
    locateToken++;
    hideSuggest();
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
  $('#btn-select').addEventListener('click', () => setPosing(true));
  $('#pose-place').addEventListener('click', () => {
    if (posing?.size) openAsk(null, 'write', [...posing]);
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
    state.profileDirty = true;
    await save();
    renderToday();
    toast('Nom enregistré');
  });
  $('#set-home').addEventListener('change', async (e) => {
    state.homeAddress = e.target.value.trim().replace(/\s+/g, ' ').slice(0, 160);
    e.target.value = state.homeAddress;
    state.profileDirty = true;
    await save();
    syncRoutesHome(); // nouvelle adresse : toutes les distances sont recalculées
    ensureRoutes();
    toast(state.homeAddress ? 'Adresse enregistrée : les distances vont être recalculées' : 'Adresse effacée');
  });
  for (const id of ['#set-time', '#w-time']) $(id).addEventListener('change', (e) => setReminder(e.target.value));
  for (const id of ['#btn-gcal', '#w-gcal']) $(id).addEventListener('click', () => renderReminder()); // date de départ à jour
  for (const b of $$('[data-notif]')) b.addEventListener('click', () => toggleNotif(b));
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
    scheduleSync(0);
  });
  window.addEventListener('online', () => scheduleSync(0));

  bindAccount();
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
    state.profileDirty = true;
    if (homeChanged) syncRoutesHome();
  }
  state.welcomed = true;
  $('#welcome').close();
  await save();
  renderToday();
  ensureRoutes();
  if (saveFields) toast('C’est enregistré. Tu peux les changer dans Réglages.');
}

// --- Écran « Installe Pointage » : à chaque ouverture dans le navigateur d'un téléphone ----------------
const INSTALL_SKIP = 'pointage:install-skip';
// Les 4 gestes, tels qu’Apple et Google les décrivent (iOS 26, Chrome Android, déc. 2026). La démo animée les suit.
const INSTALL_STEPS = {
  ios: [
    'Touche ⋯ à droite de l’adresse, puis « Partager ».',
    'Touche « En voir plus », puis « Sur l’écran d’accueil ».',
    'Laisse « Ouvrir comme app web » activé et touche « Ajouter ».',
    'Ouvre Pointage depuis sa nouvelle icône et connecte-toi.',
  ],
  android: [
    'Touche ⋮ en haut à droite.',
    'Choisis « Installer et créer un raccourci ».',
    'Confirme avec « Installer ».',
    'Ouvre Pointage depuis sa nouvelle icône et connecte-toi.',
  ],
};

function wantsInstall() {
  if (INSTALLED || IN_FRAME) return false;
  if (new URLSearchParams(location.search).has('install')) return true;
  let skipped = false;
  try { skipped = sessionStorage.getItem(INSTALL_SKIP) === '1'; } catch { /* navigation privée */ }
  return IS_TOUCH && !skipped;
}

function renderInstall() {
  const box = $('#install');
  if (!box || box.hidden) return;
  const os = IS_IOS ? 'ios' : 'android';
  // Android : la fenêtre d’installation du téléphone en un toucher, quand Chrome la propose.
  $('#btn-install').hidden = installDone || !installPrompt;
  $('#install-demo').hidden = installDone;
  $('#install-demo').dataset.os = os;
  const list = $('#install-steps');
  if (list.dataset.os !== os) {
    list.innerHTML = INSTALL_STEPS[os].map((s) => `<li>${esc(s)}</li>`).join('');
    list.dataset.os = os;
  }
}

function bindInstall() {
  $('#btn-install').addEventListener('click', async () => {
    if (!installPrompt) return;
    const prompt = installPrompt;
    installPrompt = null;
    prompt.prompt();
    const { outcome } = await prompt.userChoice.catch(() => ({ outcome: 'dismissed' }));
    if (outcome === 'accepted') {
      installDone = true;
      $('#install-status').textContent = 'C’est installé : ouvre Pointage depuis ton écran d’accueil.';
    } else installPrompt = prompt;
    renderInstall();
  });
  $('#install-skip').addEventListener('click', () => {
    $('#install').hidden = true;
    try { sessionStorage.setItem(INSTALL_SKIP, '1'); } catch { /* navigation privée */ }
  });
}

async function init() {
  placeCredits();
  bindInstall();
  if (wantsInstall()) {
    $('#install').hidden = false;
    renderInstall();
  }
  // Rien n'est cliquable tant que les lieux enregistrés ne sont pas relus : aucune sauvegarde ne peut écraser le mois.
  document.body.classList.add('loading');
  let loaded = { state: null, restoredFrom: null, recover: null, dbOk: true };
  try {
    // 4 s au plus : si IndexedDB est figé, on démarre sur la copie locale et on fusionnera à la première sauvegarde.
    loaded = await Promise.race([
      loadSaved(),
      new Promise((resolve) => setTimeout(() => resolve({ state: readLocal(STORAGE_KEY), restoredFrom: null, recover: null, dbOk: false }), 4000)),
    ]);
  } catch {
    loaded = { state: readLocal(STORAGE_KEY), restoredFrom: null, recover: null, dbOk: false };
  }
  try {
    state = { ...DEFAULTS, ...(loaded.state ?? {}), places: { ...(loaded.state?.places ?? {}) } };
    mergeDbOnNextSave = !loaded.dbOk;
    recover = loaded.recover;
    bindEvents();
    loadCommunes(); // en arrière-plan, une fois : liste des communes pour la recherche instantanée
    renderToday();
    showView(viewFromHash(), { push: false });
    if (loaded.restoredFrom) toast(`Tes lieux ont été récupérés depuis la copie du ${longDate(loaded.restoredFrom)}.`);
    // Sans compte connecté, l'app reste fermée. Connecté, elle marche aussi hors ligne.
    const session = cloud.getSession();
    if (!session) showAuth();
    else enterApp();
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
  setInterval(() => { if (document.visibilityState === 'visible') scheduleSync(0); }, 5 * 60 * 1000);
}

init();

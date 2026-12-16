// Mémoire de l'app : chaque lieu est enregistré deux fois sur le téléphone (localStorage + IndexedDB),
// relu pour vérification, et une copie datée est prise chaque jour (gardée 70 jours) pour pouvoir récupérer.

export const STORAGE_KEY = 'pointage:v2';
const LEGACY_KEY = 'pointage:v1';
const DB_NAME = 'pointage';
const DB_STORE = 'kv';
const KEEP_DAYS = 70;
const DB_TIMEOUT = 1500; // au-delà, on continue avec localStorage seul plutôt que de bloquer l'app
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// --- Fonctions pures (testées) --------------------------------------------------

const isSaved = (c) => c && typeof c === 'object' && c.places && typeof c.places === 'object';

export function pickNewest(...candidates) {
  return candidates.filter(isSaved).sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0))[0] ?? null;
}

export function cleanPlaces(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [date, value] of Object.entries(raw)) {
    if (!DATE_RE.test(date) || typeof value !== 'string') continue;
    const v = value.trim().replace(/\s+/g, ' ').slice(0, 60);
    if (v) out[date] = v;
  }
  return out;
}

// Fusion jour par jour : un lieu présent dans une seule copie est gardé ; en cas de conflit, la plus récente gagne.
// Les effacements volontaires sont respectés : un jour effacé (deleted) ou tout effacé (clearedAt)
// ne revient pas depuis une copie plus ancienne que l'effacement.
export function mergeSaved(...candidates) {
  const valid = candidates.filter(isSaved).sort((a, b) => (a.savedAt ?? 0) - (b.savedAt ?? 0));
  if (!valid.length) return null;
  const newest = valid.at(-1);
  const places = {};
  const source = {};
  const deleted = {};
  let clearedAt = 0;
  for (const c of valid) {
    for (const [d, v] of Object.entries(cleanPlaces(c.places))) {
      places[d] = v;
      source[d] = c.savedAt ?? 0;
    }
    for (const [d, t] of Object.entries(c.deleted ?? {})) deleted[d] = Math.max(deleted[d] ?? 0, Number(t) || 0);
    clearedAt = Math.max(clearedAt, Number(c.clearedAt) || 0);
  }
  for (const d of Object.keys(places)) {
    if ((deleted[d] && deleted[d] >= source[d]) || (clearedAt && source[d] < clearedAt)) delete places[d];
  }
  for (const d of Object.keys(deleted)) if (places[d]) delete deleted[d];
  const { restored, ...rest } = newest;
  return { ...rest, places, deleted, clearedAt };
}

// Import d'une copie : on ajoute les jours absents ; un jour déjà noté sur le téléphone n'est pas remplacé.
export function mergeImport(current, incoming) {
  const places = { ...current };
  let added = 0;
  let kept = 0;
  for (const [date, value] of Object.entries(cleanPlaces(incoming))) {
    if (!places[date]) {
      places[date] = value;
      added++;
    } else if (places[date] !== value) {
      kept++;
    }
  }
  return { places, added, kept };
}

export function missingFrom(current, snapshot) {
  return Object.keys(cleanPlaces(snapshot)).filter((d) => !current[d]).sort();
}

// Jours présents dans au moins une copie datée mais absents maintenant ; valeur prise dans la copie la plus récente.
// `snaps` est trié de la plus récente à la plus ancienne.
export function findRecoverable(current, snaps, { deleted = {}, clearedAt = 0, ignored = [] } = {}) {
  const places = {};
  for (const snap of snaps) {
    if (clearedAt && (snap.savedAt ?? 0) < clearedAt) continue;
    for (const [d, v] of Object.entries(cleanPlaces(snap.places))) {
      if (!current[d] && !places[d] && !deleted[d] && !ignored.includes(d)) places[d] = v;
    }
  }
  const days = Object.keys(places).sort();
  return { days, places };
}

export function makeBackup(state, now = new Date()) {
  return JSON.stringify({
    app: 'pointage-sicp',
    version: 2,
    exportedAt: now.toISOString(),
    name: state.name ?? '',
    places: state.places ?? {},
    details: state.details ?? {},
    leaves: state.leaves ?? {},
    homeAddress: state.homeAddress ?? '',
  }, null, 2);
}

export function readBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Ce fichier n’est pas une sauvegarde Pointage.');
  }
  if (!data || data.app !== 'pointage-sicp' || typeof data.places !== 'object') {
    throw new Error('Ce fichier n’est pas une sauvegarde Pointage.');
  }
  const details = data.details && typeof data.details === 'object' ? data.details : {};
  const homeAddress = typeof data.homeAddress === 'string' ? data.homeAddress : '';
  return { name: typeof data.name === 'string' ? data.name : '', places: cleanPlaces(data.places), details, leaves: cleanLeaves(data.leaves), homeAddress };
}

// Jours posés : { 'AAAA-MM-JJ': 'absence' | 'cp' }.
export function cleanLeaves(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [date, kind] of Object.entries(raw)) {
    if (DATE_RE.test(date) && (kind === 'absence' || kind === 'cp')) out[date] = kind;
  }
  return out;
}

export function snapshotsToDrop(keys, todayISO, keepDays = KEEP_DAYS) {
  const limit = new Date(`${todayISO}T12:00:00Z`);
  limit.setUTCDate(limit.getUTCDate() - keepDays);
  const cut = limit.toISOString().slice(0, 10);
  return keys.filter((k) => typeof k === 'string' && k.startsWith('snap:') && k.slice(5) < cut);
}

// --- IndexedDB, avec délais et reconnexion ------------------------------------------

let dbPromise = null;

function openDB() {
  return new Promise((resolve) => {
    let done = false;
    const finish = (db) => {
      if (done) {
        db?.close?.();
        return;
      }
      done = true;
      resolve(db);
    };
    setTimeout(() => finish(null), DB_TIMEOUT);
    try {
      if (!('indexedDB' in globalThis)) return finish(null);
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => { dbPromise = null; };
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        finish(db);
      };
      req.onerror = () => finish(null);
      req.onblocked = () => finish(null);
    } catch {
      finish(null);
    }
  });
}

async function getDB() {
  dbPromise ??= openDB();
  const db = await dbPromise;
  if (!db) dbPromise = null; // on retentera au prochain appel
  return db;
}

// Résout { value } en cas de succès, null en cas d'échec (jamais d'exception, jamais d'attente infinie).
async function withStore(mode, fn, retry = true) {
  const db = await getDB();
  if (!db) return null;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (!settled) {
        settled = true;
        resolve(v);
      }
    };
    const timer = setTimeout(() => finish(null), DB_TIMEOUT * 2);
    try {
      const tx = db.transaction(DB_STORE, mode);
      const req = fn(tx.objectStore(DB_STORE));
      tx.oncomplete = () => {
        clearTimeout(timer);
        finish({ value: req?.result });
      };
      tx.onerror = () => {
        clearTimeout(timer);
        finish(null);
      };
      tx.onabort = tx.onerror;
    } catch {
      clearTimeout(timer);
      dbPromise = null; // connexion coupée par iOS : on rouvre une fois
      if (retry) withStore(mode, fn, false).then(finish);
      else finish(null);
    }
  });
}

const idbRead = async (key) => {
  const r = await withStore('readonly', (s) => s.get(key));
  return r ? { ok: true, value: r.value ?? null } : { ok: false, value: null };
};
const idbGet = async (key) => (await idbRead(key)).value;
const idbPut = async (key, value) => (await withStore('readwrite', (s) => s.put(value, key))) !== null;
const idbKeys = async () => (await withStore('readonly', (s) => s.getAllKeys()))?.value ?? [];
const idbDelete = async (key) => (await withStore('readwrite', (s) => s.delete(key))) !== null;

export function readLocal(key) {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    return null;
  }
}

function writeLocal(record) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(record));
    return readLocal(STORAGE_KEY)?.savedAt === record.savedAt;
  } catch {
    return false;
  }
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const countOf = (s) => Object.keys(s?.places ?? {}).length;

// --- API de l'app ---------------------------------------------------------------

export async function listSnapshots() {
  const keys = (await idbKeys()).filter((k) => String(k).startsWith('snap:')).sort().reverse();
  const out = [];
  for (const key of keys) {
    const snap = await idbGet(key);
    if (snap?.places) out.push({ key, date: key.slice(5), savedAt: snap.savedAt ?? 0, count: Object.keys(snap.places).length, places: snap.places });
  }
  return out;
}

// Relit et fusionne les deux copies, répare celle qui manque, et signale les jours qu'une copie datée
// contient encore alors qu'ils ont disparu.
export async function loadSaved({ ignored = [] } = {}) {
  const local = readLocal(STORAGE_KEY);
  const dbRead = await idbRead('state');
  const fromDb = dbRead.value;
  let best = mergeSaved(local, fromDb);
  let restoredFrom = null;

  const legacy = readLocal(LEGACY_KEY);
  if (legacy && typeof legacy === 'object' && !legacy.places) {
    best = mergeSaved({ places: legacy, savedAt: 0 }, best ?? { places: {}, savedAt: 1 });
    try {
      localStorage.removeItem(LEGACY_KEY); // repris une fois pour toutes
    } catch {
      // ignoré
    }
  }

  const snaps = await listSnapshots();
  const lastFull = snaps.find((s) => s.count > 0) ?? null;
  // Récupération automatique seulement si rien n'a été effacé volontairement.
  if (countOf(best) === 0 && lastFull && !best?.clearedAt) {
    best = { ...(best ?? {}), places: { ...lastFull.places }, savedAt: best?.savedAt ?? 0 };
    restoredFrom = lastFull.date;
  }

  // Réparation : réécrire une copie absente, plus ancienne ou incomplète.
  if (best) {
    const stamp = best.savedAt ?? 0;
    if (!local || (local.savedAt ?? -1) < stamp || countOf(local) < countOf(best)) writeLocal({ ...best, savedAt: stamp });
    // IndexedDB n'est réparé que si sa lecture a réussi (une lecture expirée n'est pas une copie absente).
    if (dbRead.ok && (!fromDb || (fromDb.savedAt ?? -1) < stamp || countOf(fromDb) < countOf(best))) await idbPut('state', { ...best, savedAt: stamp });
  }

  const recover = best ? findRecoverable(best.places, snaps, { deleted: best.deleted, clearedAt: best.clearedAt, ignored }) : null;
  return { state: best, restoredFrom, recover: recover?.days.length ? recover : null, dbOk: dbRead.ok };
}

// Le localStorage est écrit tout de suite, avant toute attente : si l'app est fermée juste après, le lieu est déjà sauvé.
// La copie datée du jour est prise une seule fois, avec l'état d'avant la première modification de la journée.
// Si la lecture d'IndexedDB avait échoué au démarrage (mergeDb), on fusionne d'abord avec sa copie.
export async function persist(state, { mergeDb = false } = {}) {
  const { restored, ...clean } = state;
  const savedAt = Date.now();
  let record = { ...clean, savedAt };
  const prevLocal = readLocal(STORAGE_KEY);
  const local = writeLocal(record);

  const fromDb = await idbGet('state');
  if (mergeDb && fromDb) {
    record = { ...mergeSaved({ ...fromDb, savedAt: Math.min(fromDb.savedAt ?? 0, savedAt - 1) }, record), savedAt };
    writeLocal(record);
  }
  const today = todayISO();
  const snapKey = `snap:${today}`;
  if (!(await idbGet(snapKey))) {
    const previous = pickNewest(prevLocal, fromDb);
    const base = countOf(previous) > 0 ? previous : record;
    await idbPut(snapKey, { savedAt: base.savedAt ?? savedAt, places: base.places });
  }
  const db = (await idbPut('state', record)) && (await idbGet('state'))?.savedAt === savedAt;

  // Ménage des vieilles copies, sans faire attendre la saisie suivante.
  idbKeys().then((keys) => Promise.all(snapshotsToDrop(keys, today).map(idbDelete))).catch(() => {});
  return { savedAt, local, db, ok: local || db, count: Object.keys(record.places).length, places: record.places };
}

// Autre compte sur ce téléphone : les copies datées du précédent ne doivent pas lui être proposées.
export async function clearSnapshots() {
  const keys = (await idbKeys()).filter((k) => String(k).startsWith('snap:'));
  await Promise.all(keys.map(idbDelete));
}

// Demande au navigateur de ne jamais effacer ces données pour gagner de la place.
export async function askPersistentStorage() {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}

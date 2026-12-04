// Synchronisation avec le compte : fonctions pures (testées), sans réseau.
// Un jour = { place, chantier, heures, leave } ; une ligne sans rien = jour vidé.
// state.synced garde, pour chaque jour, la dernière version connue du serveur : tout écart est à envoyer.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function dayRecord(state, day) {
  const det = state.details?.[day] ?? {};
  return {
    place: state.places?.[day] || null,
    chantier: det.chantier || null,
    heures: det.heures || null,
    leave: state.leaves?.[day] || null,
  };
}

export const recordKey = (r) => JSON.stringify([r.place || '', r.chantier || '', r.heures || '', r.leave || '']);
const EMPTY = recordKey({});

// Jours modifiés sur le téléphone depuis la dernière synchro, prêts à envoyer.
export function pendingRows(state, userId) {
  const days = new Set([
    ...Object.keys(state.places ?? {}), ...Object.keys(state.details ?? {}),
    ...Object.keys(state.leaves ?? {}), ...Object.keys(state.synced ?? {}),
  ]);
  const rows = [];
  for (const day of [...days].sort()) {
    if (!DATE_RE.test(day)) continue;
    const rec = dayRecord(state, day);
    const key = recordKey(rec);
    const known = state.synced?.[day] ?? EMPTY;
    if (key !== known) rows.push({ user_id: userId, day, ...rec });
  }
  return rows;
}

// Après un envoi réussi : ces versions sont maintenant celles du serveur.
export function markSynced(state, rows) {
  state.synced ??= {};
  for (const r of rows) state.synced[r.day] = recordKey(r);
}

const clean = (v, max) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');

// Applique les lignes reçues du serveur. Un jour modifié sur le téléphone et pas encore envoyé est gardé,
// sauf `force` (première synchro : le compte fait foi). Renvoie le nombre de jours changés.
export function applyRows(state, rows, { force = false, now = Date.now() } = {}) {
  state.places ??= {};
  state.details ??= {};
  state.leaves ??= {};
  state.deleted ??= {};
  state.synced ??= {};
  let changed = 0;
  for (const row of rows) {
    const day = row?.day;
    if (!DATE_RE.test(day ?? '')) continue;
    const local = recordKey(dayRecord(state, day));
    if (!force && local !== (state.synced[day] ?? EMPTY)) continue;
    const place = clean(row.place, 60);
    const chantier = clean(row.chantier, 40);
    const heures = clean(row.heures, 20);
    const leave = row.leave === 'absence' || row.leave === 'cp' ? row.leave : '';
    if (place) {
      state.places[day] = place;
      delete state.deleted[day];
    } else if (state.places[day]) {
      delete state.places[day];
      state.deleted[day] = now; // effacé ailleurs : ne revient pas depuis une copie datée
    }
    if (chantier || heures) state.details[day] = { ...(chantier && { chantier }), ...(heures && { heures }) };
    else delete state.details[day];
    if (leave) state.leaves[day] = leave;
    else delete state.leaves[day];
    const key = recordKey({ place, chantier, heures, leave });
    state.synced[day] = key;
    if (key !== local) changed++;
  }
  return changed;
}

// Plus grande heure serveur reçue : point de départ de la prochaine synchro.
export function nextCursor(cursor, rows) {
  let best = cursor ?? null;
  for (const r of rows) if (r.synced_at && (!best || Date.parse(r.synced_at) > Date.parse(best))) best = r.synced_at;
  return best;
}

// Feuille d'un autre utilisateur (espace admin), construite à partir de ses lignes.
export function stateFromRows(rows, profile = {}) {
  const s = { places: {}, details: {}, leaves: {}, deleted: {}, synced: {} };
  applyRows(s, rows, { force: true });
  s.name = profile.name ?? '';
  s.homeAddress = profile.home_address ?? '';
  return s;
}

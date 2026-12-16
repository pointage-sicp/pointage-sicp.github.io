// Recherche de ville instantanée : liste officielle des communes de Normandie (geo.api.gouv.fr),
// téléchargée une fois et gardée sur le téléphone. Le filtre tourne sur place, sans réseau.

export const DEPARTEMENTS = { 14: 'Calvados', 27: 'Eure', 50: 'Manche', 61: 'Orne', 76: 'Seine-Maritime' };
const STORE_KEY = 'pointage:communes-normandie'; // « pointage:communes » est déjà pris (villes choisies)
const STORE_VERSION = 1;
const MAX_AGE_MS = 90 * 24 * 3600 * 1000;

// « Saint-Lô » → « saint lo » ; « st lo » → « saint lo ».
export function normalizeName(s) {
  return String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[-'’]/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/(^| )ste( |$)/g, '$1sainte$2').replace(/(^| )st( |$)/g, '$1saint$2');
}

// 0 : le nom commence par la saisie ; 1 : un mot du nom commence par elle ; -1 : rien.
function rank(name, q) {
  if (name.startsWith(q)) return 0;
  return name.includes(` ${q}`) ? 1 : -1;
}

const KEYS = new WeakMap(); // nom normalisé, calculé une fois par commune
const gap = (c, home) => (c.lat - home.lat) ** 2 + ((c.lon - home.lon) * Math.cos((home.lat * Math.PI) / 180)) ** 2;
// Commune de la liste la plus proche d'une position (mairie à moins de 8 km), ou null. Sert hors ligne.
export function nearestLocal(list, lat, lon) {
  const here = { lat, lon };
  let best = null;
  for (const c of list) if (!best || gap(c, here) < gap(best, here)) best = c;
  return best && Math.sqrt(gap(best, here)) * 111 <= 8 ? best : null;
}

const metaOf = (c) => [c.cp.length > 1 ? `${c.cp[0]}…` : c.cp[0], DEPARTEMENTS[c.dep]].filter(Boolean).join(' · ');

// Suggestions pour la saisie `query` : lieux récents qui correspondent d'abord (tels qu'écrits),
// puis communes : début du nom, puis plus proche du domicile (sinon la plus peuplée).
export function suggestPlaces(list, query, { recent = [], home = null, limit = 6 } = {}) {
  const raw = String(query ?? '').trim();
  const q = normalizeName(raw);
  if (!q) return [];
  if (/^\d+$/.test(raw)) {
    return list.filter((c) => c.cp.some((p) => p.startsWith(raw))).slice(0, limit)
      .map((c) => ({ nom: c.nom, meta: metaOf(c), lat: c.lat, lon: c.lon, recent: false }));
  }
  const fromRecent = recent.filter((p) => rank(normalizeName(p), q) >= 0)
    .map((p) => ({ nom: p, meta: 'Récent', lat: null, lon: null, recent: true }));
  const found = [];
  for (const c of list) {
    let k = KEYS.get(c);
    if (k == null) KEYS.set(c, (k = normalizeName(c.nom)));
    const r = rank(k, q);
    if (r >= 0) found.push([r, c]);
  }
  const score = home ? (c) => gap(c, home) : (c) => -c.pop;
  found.sort(([ra, a], [rb, b]) => ra - rb || score(a) - score(b));
  const communes = found.map(([, c]) => ({ nom: c.nom, meta: metaOf(c), lat: c.lat, lon: c.lon, recent: false }));
  return [...fromRecent, ...communes].slice(0, limit);
}

// Forme compacte pour le stockage : [nom, codes postaux, département, lat, lon, population].
export const packCommunes = (list) => list.map((c) => [c.nom, c.cp.join(' '), c.dep, c.lat, c.lon, c.pop]);
export const unpackCommunes = (rows) => rows.map(([nom, cp, dep, lat, lon, pop]) => ({ nom, cp: cp ? cp.split(' ') : [], dep, lat, lon, pop }));

let cache = null;

// Liste gardée sur le téléphone ; rechargée en arrière-plan au bout de 90 jours.
// Renvoie [] tant qu'elle n'est pas là (1re ouverture hors ligne) : la recherche en ligne prend le relais.
export function communes() {
  if (cache) return cache;
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) ?? 'null');
    if (saved?.v === STORE_VERSION && Array.isArray(saved.list)) {
      cache = unpackCommunes(saved.list);
      if (Date.now() - saved.at > MAX_AGE_MS) loadCommunes(true);
      return cache;
    }
  } catch { /* stockage illisible : on retélécharge */ }
  return [];
}

let loading = null;
export function loadCommunes(force = false) {
  if (loading || (!force && communes().length)) return loading;
  loading = (async () => {
    try {
      const parts = await Promise.all(Object.keys(DEPARTEMENTS).map(async (d) => {
        const r = await fetch(`https://geo.api.gouv.fr/departements/${d}/communes?fields=nom,codesPostaux,mairie,centre,population`);
        if (!r.ok) throw new Error('communes indisponibles');
        return (await r.json()).map((c) => {
          const [lon, lat] = c.mairie?.coordinates ?? c.centre?.coordinates ?? [];
          return { nom: c.nom, cp: c.codesPostaux ?? [], dep: d, lat, lon, pop: c.population ?? 0 };
        }).filter((c) => Number.isFinite(c.lat));
      }));
      const list = parts.flat();
      localStorage.setItem(STORE_KEY, JSON.stringify({ v: STORE_VERSION, at: Date.now(), list: packCommunes(list) }));
      cache = list;
    } catch { /* hors ligne : on réessaiera à la prochaine ouverture */ }
    loading = null;
  })();
  return loading;
}

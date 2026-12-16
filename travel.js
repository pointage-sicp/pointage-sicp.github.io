// Indemnités de déplacement : barème SAS SICP, calculé sur l'aller-retour depuis le domicile.
// Le calcul se fait dans la page (sur le téléphone) : adresse de départ via OpenStreetMap, ville d'arrivée sur sa mairie
// (geo.api.gouv.fr) et itinéraire le plus court (Valhalla, OSRM en secours), comme la paie SICP.
// Les distances sont gardées sur le téléphone (pointage:routes), une seule fois par ville.

import { isOther } from './logic.js';

// Tranches appliquées au kilométrage aller-retour (en km entiers).
export const BAREME = [
  { max: 10, amount: 11.2, label: '0 à 10 km' },
  { max: 20, amount: 13.6, label: '11 à 20 km' },
  { max: 40, amount: 16.1, label: '21 à 40 km' },
  { max: 60, amount: 20.0, label: '41 à 60 km' },
  { max: 80, amount: 23.0, label: '61 à 80 km' },
  { max: 100, amount: 26.0, label: '81 à 100 km' },
  { max: 120, amount: 27.0, label: '101 à 120 km' },
  { max: 140, amount: 30.0, label: '121 à 140 km' },
  { max: 160, amount: 31.0, label: '141 à 160 km' },
  { max: 180, amount: 32.0, label: '161 à 180 km' },
  { max: 200, amount: 35.0, label: '181 à 200 km' },
  { max: 300, amount: 40.0, label: '201 à 300 km' },
  { max: 400, amount: 50.0, label: '301 à 400 km' },
  { max: Infinity, amount: 55.0, label: 'Au-dessus de 400 km (Paris et région parisienne)' },
];

// Montant pour un aller-retour de `km` kilomètres.
export function bandFor(km) {
  const k = Math.round(km);
  return BAREME.find((b) => k <= b.max);
}

export function amountFor(km) {
  return bandFor(km).amount;
}

// Un lieu qui est une position GPS brute (« 49.1823, -0.3712 ») n'a pas de ville : pas de calcul automatique.
export function isCoordinates(text) {
  return /^-?\d+(\.\d+)?,\s*-?\d+(\.\d+)?$/.test(String(text).trim());
}

// Clé de cache : la ville telle qu'on la saisit, sans casse ni accents parasites.
export function cityKey(text) {
  return String(text).trim().replace(/\s+/g, ' ').toLowerCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Aller-retour pour une distance aller simple (en km).
export function roundTrip(oneWayKm) {
  return Math.round(oneWayKm * 2);
}

// Tableau du mois : une ligne par jour travaillé où un lieu est noté.
// `routes` : cache city-key -> km aller simple (null si inconnu). Retourne aussi le total.
export function monthTravel(places, year, month, routes) {
  const prefix = `${year}-${String(month + 1).padStart(2, '0')}-`;
  const rows = [];
  let total = 0;
  for (const date of Object.keys(places).filter((d) => d.startsWith(prefix)).sort()) {
    const city = places[date];
    if (city.toUpperCase() === 'FERIE' || isOther(city)) continue;
    const key = cityKey(city);
    const oneWay = isCoordinates(city) ? null : routes?.[key] ?? null;
    if (oneWay == null) {
      rows.push({ date, city, km: null, amount: null });
      continue;
    }
    const km = roundTrip(oneWay);
    const amount = amountFor(km);
    total += amount;
    rows.push({ date, city, km, amount, band: bandFor(km).label });
  }
  return { rows, total: Math.round(total * 100) / 100 };
}

// Libellé de la tranche tel que sur la fiche de paie SICP (« DEPLT 80 - 100 KMS »).
function payslipLabel(i) {
  const b = BAREME[i];
  if (b.max === Infinity) return 'DEPLT + DE 400 KMS';
  const min = i === 0 ? 0 : i === 1 ? 11 : BAREME[i - 1].max;
  return `DEPLT ${min} - ${b.max} KMS`;
}

// Récapitulatif du mois façon fiche de paie : une ligne par tranche (nombre × taux = montant).
export function payslipLines(rows) {
  const byBand = new Map();
  for (const r of rows) {
    if (r.amount == null) continue;
    const i = BAREME.indexOf(bandFor(r.km));
    byBand.set(i, (byBand.get(i) ?? 0) + 1);
  }
  return [...byBand.entries()].sort(([a], [b]) => a - b).map(([i, count]) => ({
    label: payslipLabel(i),
    count,
    rate: BAREME[i].amount,
    amount: Math.round(count * BAREME[i].amount * 100) / 100,
  }));
}

// Trouve les coordonnées d'une adresse (OpenStreetMap, France).
export async function geocode(query, signal) {
  const url = `https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=fr&accept-language=fr&q=${encodeURIComponent(query)}`;
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error('géocodage indisponible');
  const j = await r.json();
  if (!j[0]) return null;
  return { lat: Number(j[0].lat), lon: Number(j[0].lon) };
}

// Méthode de la paie SICP (vérifiée le 12 déc. 2026 sur les fiches de paie et ViaMichelin) :
// ville d'arrivée placée sur sa mairie, itinéraire le plus court en distance.
// Changer ce numéro fait recalculer toutes les distances gardées sur les téléphones.
export const ROUTES_VERSION = 5;

// Point d'une commune (geo.api.gouv.fr) : la mairie, sinon le centre de la commune.
export function communePoint(c) {
  const [lon, lat] = c?.mairie?.coordinates ?? c?.centre?.coordinates ?? [];
  return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
}

// Parmi les itinéraires proposés ({ distance en m }), le plus court, en km.
export function pickRoute(list) {
  const ok = (list ?? []).map((r) => r.distance).filter(Number.isFinite);
  return ok.length ? Math.min(...ok) / 1000 : null;
}

// La commune trouvée porte-t-elle le nom saisi ? « Vire » → « Vire Normandie » oui (ville principale d'une
// commune nouvelle) ; « Saint-Martin-de-Tallevende » → « Vire Normandie » non (village rattaché : on garde le village).
export function sameTown(communeName, typed) {
  const c = cityKey(communeName);
  const t = cityKey(typed);
  return c === t || c.startsWith(`${t} `) || c.startsWith(`${t}-`);
}

// Plan B quand OpenStreetMap ne trouve pas la ville : commune de ce nom la plus proche du domicile.
export async function nearestCommune(name, home, signal) {
  const url = `https://geo.api.gouv.fr/communes?nom=${encodeURIComponent(name)}&fields=nom,mairie,centre&boost=population&limit=20`;
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error('communes indisponibles');
  const gap = (p) => (p.lat - home.lat) ** 2 + ((p.lon - home.lon) * Math.cos((home.lat * Math.PI) / 180)) ** 2;
  const points = (await r.json()).filter((c) => sameTown(c.nom, name)).map(communePoint).filter(Boolean);
  return points.length ? points.reduce((a, b) => (gap(b) < gap(a) ? b : a)) : null;
}

// Mairie de la commune où se trouve `point` (jamais une commune homonyme ailleurs en France).
// Sans commune au même nom à cet endroit, on garde `point`.
export async function mairieAt(point, typed, signal) {
  const url = `https://geo.api.gouv.fr/communes?lat=${point.lat}&lon=${point.lon}&fields=nom,mairie,centre`;
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error('communes indisponibles');
  const c = (await r.json())[0];
  return (c && sameTown(c.nom, typed) && communePoint(c)) || point;
}

// Distance par la route, en km : itinéraire le plus court (Valhalla), sinon le plus court des
// itinéraires OSRM si Valhalla ne répond pas.
export async function routeKm(from, to, signal) {
  try {
    const q = { locations: [from, to], costing: 'auto', costing_options: { auto: { shortest: true } }, units: 'kilometers' };
    const r = await fetch(`https://valhalla1.openstreetmap.de/route?json=${encodeURIComponent(JSON.stringify(q))}`, { signal });
    const km = r.ok ? (await r.json())?.trip?.summary?.length : null;
    if (Number.isFinite(km)) return km;
  } catch (e) {
    if (signal?.aborted) throw e;
  }
  const base = `https://router.project-osrm.org/route/v1/driving/${from.lon},${from.lat};${to.lon},${to.lat}?overview=false`;
  let r = await fetch(`${base}&alternatives=3`, { signal });
  if (!r.ok) r = await fetch(base, { signal }); // serveur qui refuse les variantes : itinéraire simple
  if (!r.ok) throw new Error('itinéraire indisponible');
  const j = await r.json();
  return pickRoute(j.routes);
}

// Suivi global : toutes les indemnités calculées, tous mois confondus.
export function totalTravel(places, routes) {
  const months = new Set(Object.keys(places).map((d) => d.slice(0, 7)));
  let total = 0;
  let days = 0;
  let pending = 0;
  for (const ym of months) {
    const t = monthTravel(places, Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, routes);
    total += t.total;
    days += t.rows.filter((r) => r.amount != null).length;
    pending += t.rows.filter((r) => r.amount == null).length;
  }
  return { total: Math.round(total * 100) / 100, days, pending };
}

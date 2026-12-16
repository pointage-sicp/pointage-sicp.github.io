// Logique pure du calendrier SICP : semaines Lundi-Samedi, jours fériés, heures dues.

export const WEEKDAYS = ['LUNDI', 'MARDI', 'MERCREDI', 'JEUDI', 'VENDREDI', 'SAMEDI'];
export const MONTH_NAMES = [
  'JANVIER', 'FÉVRIER', 'MARS', 'AVRIL', 'MAI', 'JUIN',
  'JUILLET', 'AOÛT', 'SEPTEMBRE', 'OCTOBRE', 'NOVEMBRE', 'DÉCEMBRE',
];

// « 7 h 75 / jours + 4 heures le vendredi » : lundi-jeudi 7,75 h, vendredi 4 h, samedi 0.
export const DAY_HOURS = [7.75, 7.75, 7.75, 7.75, 4, 0];

const DAY_MS = 86400000;

export function isoDate(date) {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, '0');
  const d = String(date.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function easterSunday(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

const holidayCache = new Map();

// Jours fériés en France métropolitaine pour une année.
export function holidaysFor(year) {
  if (holidayCache.has(year)) return holidayCache.get(year);
  const easter = easterSunday(year);
  const plus = (days) => isoDate(new Date(easter.getTime() + days * DAY_MS));
  const map = {
    [`${year}-01-01`]: 'Jour de l’An',
    [plus(1)]: 'Lundi de Pâques',
    [`${year}-05-01`]: 'Fête du Travail',
    [`${year}-05-08`]: 'Victoire 1945',
    [plus(39)]: 'Ascension',
    [plus(50)]: 'Lundi de Pentecôte',
    [`${year}-07-14`]: 'Fête nationale',
    [`${year}-08-15`]: 'Assomption',
    [`${year}-11-01`]: 'Toussaint',
    [`${year}-11-11`]: 'Armistice',
    [`${year}-12-25`]: 'Noël',
  };
  holidayCache.set(year, map);
  return map;
}

export function isoWeekNumber(date) {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  target.setUTCDate(target.getUTCDate() + 4 - (target.getUTCDay() || 7));
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  return Math.ceil(((target - yearStart) / DAY_MS + 1) / 7);
}

// Semaines (Lundi à Samedi) ayant au moins un jour dans le mois.
// Le dimanche n'existe pas sur la feuille ; un jour hors du mois vaut null (case grisée).
export function buildMonth(year, month) {
  const first = new Date(Date.UTC(year, month, 1));
  const last = new Date(Date.UTC(year, month + 1, 0));
  const start = new Date(first.getTime() - ((first.getUTCDay() + 6) % 7) * DAY_MS);
  const holidays = holidaysFor(year);

  const weeks = [];
  for (let monday = start; monday <= last; monday = new Date(monday.getTime() + 7 * DAY_MS)) {
    const days = [];
    for (let col = 0; col < 6; col++) {
      const d = new Date(monday.getTime() + col * DAY_MS);
      if (d.getUTCMonth() !== month || d.getUTCFullYear() !== year) {
        days.push(null);
        continue;
      }
      const date = isoDate(d);
      days.push({ date, day: d.getUTCDate(), weekday: WEEKDAYS[col], holiday: holidays[date] ?? null });
    }
    if (days.some(Boolean)) weeks.push({ number: isoWeekNumber(monday), days });
  }
  return { year, month, weeks };
}

// Heures dues sur une semaine : jours du mois uniquement, jours fériés et congés payés compris (comme sur la feuille).
// Un jour d'absence (leaves[date] === 'absence') ne compte pas.
export function weekHours(week, leaves = {}) {
  return week.days.reduce((sum, d, i) => sum + (d && leaves[d.date] !== 'absence' ? DAY_HOURS[i] : 0), 0);
}

export const LEAVE_LABELS = { absence: 'SANS SOLDE', cp: 'CONGÉ PAYÉ' };

// 7.75 -> « 07 H 75 », 147.75 -> « 147 H 75 » (centièmes d'heure, comme sur la feuille).
export function formatHours(hours) {
  const cents = Math.round(hours * 100);
  return `${String(Math.floor(cents / 100)).padStart(2, '0')} H ${String(cents % 100).padStart(2, '0')}`;
}

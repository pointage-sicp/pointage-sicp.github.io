// Logique de l'app sans DOM : jours travaillés, progression du mois, jours manquants.
import { holidaysFor } from './calendar.js';

export const REMINDER = '11:00'; // heure du rappel (notification), du lundi au vendredi hors fériés

export const pad = (n) => String(n).padStart(2, '0');

export function localISO(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function parseLocalISO(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d, 12);
}

export function holidayName(d) {
  return holidaysFor(d.getFullYear())[localISO(d)] ?? null;
}

// 'sunday' | 'holiday' | 'saturday' | 'work'
export function dayKind(d) {
  if (d.getDay() === 0) return 'sunday';
  if (holidayName(d)) return 'holiday';
  if (d.getDay() === 6) return 'saturday';
  return 'work';
}

// Jour travaillé : du lundi au vendredi, hors jours fériés.
export function isWorkday(d) {
  return dayKind(d) === 'work';
}

export function cleanPlace(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
}

// Motif libre posé sur un jour (« Atelier », « Arrêt maladie »…) : gardé comme lieu, avec ce préfixe.
// Affiché sur la feuille, jamais compté en déplacement.
export const OTHER_PREFIX = '* ';
export const isOther = (place) => String(place ?? '').startsWith(OTHER_PREFIX);
export const otherText = (place) => (isOther(place) ? String(place).slice(OTHER_PREFIX.length) : String(place ?? ''));
export const makeOther = (text) => OTHER_PREFIX + cleanPlace(text).slice(0, 40);
export const displayPlace = (place) => otherText(place);

// Lieux récents : chaque lieu une fois, du dernier noté au plus ancien.
export function recentPlaces(places, limit = 6) {
  const seen = new Set();
  for (const [, place] of Object.entries(places).sort(([a], [b]) => b.localeCompare(a))) {
    const key = cleanPlace(place);
    if (key && key.toUpperCase() !== 'FERIE' && !isOther(key)) seen.add(key);
    if (seen.size >= limit) break;
  }
  return [...seen];
}

// Motifs « Autre » déjà posés, du plus récent au plus ancien (sans le préfixe).
export function recentOthers(places, limit = 6) {
  const seen = new Set();
  for (const [, place] of Object.entries(places).sort(([a], [b]) => b.localeCompare(a))) {
    if (isOther(place)) seen.add(otherText(place));
    if (seen.size >= limit) break;
  }
  return [...seen];
}

// « Comme hier » : lieu, chantier et heures de la veille exacte (null si la veille est vide ou fériée).
export function yesterdayEntry(state, date) {
  const d = parseLocalISO(date);
  d.setDate(d.getDate() - 1);
  const key = localISO(d);
  const place = state.places?.[key];
  if (!place || place.toUpperCase() === 'FERIE') return null;
  const extra = state.details?.[key] ?? {};
  return { place, chantier: extra.chantier ?? '', heures: extra.heures ?? '' };
}

function workdaysOf(year, month) {
  const lastDay = new Date(year, month + 1, 0).getDate();
  const out = [];
  for (let day = 1; day <= lastDay; day++) {
    const d = new Date(year, month, day, 12);
    if (isWorkday(d)) out.push(localISO(d));
  }
  return out;
}

// Jours travaillés du mois : total, passés (aujourd'hui compris), remplis parmi les passés, remplis en tout.
export function monthProgress(places, year, month, now = new Date()) {
  const todayKey = localISO(now);
  const days = workdaysOf(year, month);
  const past = days.filter((k) => k <= todayKey);
  return {
    due: past.length,
    done: past.filter((k) => places[k]).length,
    total: days.length,
    filled: days.filter((k) => places[k]).length,
  };
}

export function minutesOf(hhmm) {
  const [h, m] = String(hhmm || REMINDER).split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

// Jours travaillés déjà dus restés sans lieu : les jours passés, et aujourd'hui une fois 11 h passées
// (sinon le dernier jour du mois ne serait jamais signalé).
export function missingDays(places, year, month, now = new Date(), hhmm = REMINDER) {
  const todayKey = localISO(now);
  const todayDue = now.getHours() * 60 + now.getMinutes() >= minutesOf(hhmm);
  return workdaysOf(year, month)
    .filter((k) => k < todayKey || (k === todayKey && todayDue))
    .filter((k) => !places[k]);
}

// Tous les jours travaillés du mois sans lieu, jours à venir compris : contrôle avant d'exporter le PDF.
export function emptyWorkdays(places, year, month) {
  return workdaysOf(year, month).filter((k) => !places[k]);
}

// Vrai entre l'heure du rappel et 21 h, un jour travaillé.
export function isReminderWindow(hhmm = REMINDER, now = new Date()) {
  const m = now.getHours() * 60 + now.getMinutes();
  return isWorkday(now) && m >= minutesOf(hhmm) && m < 21 * 60;
}

// Heure du rappel choisie par l'utilisateur : « HH:MM » valide, sinon 11:00.
export function cleanTime(v) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)/.exec(String(v ?? ''));
  return m ? `${m[1]}:${m[2]}` : REMINDER;
}

// « 11 h », « 8 h 30 »
export function hourLabel(hhmm) {
  const [h, m] = cleanTime(hhmm).split(':').map(Number);
  return m ? `${h} h ${pad(m)}` : `${h} h`;
}

// Lien « ajouter à Google Agenda » : rappel du lundi au vendredi à l'heure choisie, à partir du
// prochain jour travaillé, jours fériés exclus (EXDATE) sur 5 ans. L'utilisateur touche « Enregistrer ».
export function googleReminderUrl(hhmm, from = new Date()) {
  const t = cleanTime(hhmm).replace(':', '');
  const end = Math.min(minutesOf(cleanTime(hhmm)) + 5, 23 * 60 + 59);
  const tEnd = `${pad(Math.floor(end / 60))}${pad(end % 60)}`;
  const start = new Date(from.getFullYear(), from.getMonth(), from.getDate(), 12);
  while (!isWorkday(start)) start.setDate(start.getDate() + 1);
  const day = localISO(start).replaceAll('-', '');
  const exdates = [];
  for (let y = start.getFullYear(); y < start.getFullYear() + 5; y++) {
    for (const iso of Object.keys(holidaysFor(y)).sort()) {
      const d = parseLocalISO(iso);
      if (d >= start && d.getDay() >= 1 && d.getDay() <= 5) exdates.push(`${iso.replaceAll('-', '')}T${t}00`);
    }
  }
  const recur = `RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR\nEXDATE;TZID=Europe/Paris:${exdates.join(',')}`;
  const q = new URLSearchParams({
    action: 'TEMPLATE',
    text: 'Pointage : où es-tu ?',
    dates: `${day}T${t}00/${day}T${tEnd}00`,
    ctz: 'Europe/Paris',
    recur,
    details: 'Ouvre l’app Pointage et note ton lieu du jour.',
  });
  return `https://calendar.google.com/calendar/render?${q}`;
}

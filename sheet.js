// Reproduction vectorielle de la feuille de pointage SICP (A4 paysage, unités en mm).
// Mesures relevées sur les photos des feuilles de juin, juillet et novembre 2026.

import { buildMonth, weekHours, formatHours, MONTH_NAMES, WEEKDAYS, LEAVE_LABELS } from './calendar.js';
import { displayPlace, isOther } from './logic.js';

const COLORS = {
  ink: '#111111',
  dark: '#1f232a', // bandeaux « SEMAINE » et colonne des jours
  grey: '#bfc0bc', // jours hors du mois
  yellow: '#f4d93e', // jours fériés
  leave: '#f8d3cd', // absence ou congé payé : rouge léger
  value: '#111111', // lieu saisi dans l'app : noir, en gras
};
const SERIF = "'Times New Roman', Tinos, 'Liberation Serif', Times, serif";
const SANS = "Arial, Arimo, 'Liberation Sans', Helvetica, sans-serif";
const PT = 0.3528; // 1 point typographique en mm

const GEO = {
  width: 297,
  height: 210,
  left: 10,
  right: 287,
  titleBaseline: 11.5,
  top: 17,
  nameRow: 7,
  weekHead: 7.4,
  subHead: 4.9,
  band: 20.6,
  totalRow: 9.4,
  footer: 31.9,
  labelCol: 22.5,
  groupGap: 1.0,
  dateRatio: 0.305,
};

const fmt = (n) => +n.toFixed(2);

export function esc(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function text(x, y, pt, content, { weight = 700, family = SERIF, fill = COLORS.ink, anchor = 'start', extra = '' } = {}) {
  return `<text x="${fmt(x)}" y="${fmt(y)}" font-size="${fmt(pt * PT)}" font-weight="${weight}" font-family="${family}" fill="${fill}" text-anchor="${anchor}"${extra}>${content}</text>`;
}

function rect(x, y, w, h, { fill = 'none', stroke = COLORS.ink, sw = 0.35, extra = '' } = {}) {
  const strokeAttr = stroke ? ` stroke="${stroke}" stroke-width="${sw}"` : '';
  return `<rect x="${fmt(x)}" y="${fmt(y)}" width="${fmt(w)}" height="${fmt(h)}" fill="${fill}"${strokeAttr}${extra}/>`;
}

function line(x1, y1, x2, y2, sw = 0.3, extra = '') {
  return `<line x1="${fmt(x1)}" y1="${fmt(y1)}" x2="${fmt(x2)}" y2="${fmt(y2)}" stroke="${COLORS.ink}" stroke-width="${sw}"${extra}/>`;
}

function dotted(x1, x2, y) {
  return line(x1, y, x2, y, 0.3, ' stroke-linecap="round" stroke-dasharray="0.01 0.9"');
}

// Chasses de l'Arial gras en majuscules (en em), pour estimer la largeur d'un lieu.
const CAPS = { A: 0.72, B: 0.72, C: 0.72, D: 0.72, E: 0.67, F: 0.61, G: 0.78, H: 0.72, I: 0.28, J: 0.56, K: 0.72, L: 0.61, M: 0.83, N: 0.72, O: 0.78, P: 0.67, Q: 0.78, R: 0.72, S: 0.67, T: 0.61, U: 0.72, V: 0.67, W: 0.94, X: 0.67, Y: 0.67, Z: 0.61, Œ: 1.0 };

function emWidth(s) {
  let w = 0;
  for (const ch of s) {
    const base = ch.normalize('NFD')[0];
    if (ch === ' ') w += 0.28;
    else if ("-'’.,:;".includes(ch)) w += 0.3;
    else w += CAPS[base] ?? 0.58;
  }
  return w;
}

// Coupe en deux au séparateur (espace ou trait d'union) le plus proche du milieu.
function splitTwo(value) {
  const mid = value.length / 2;
  let best = -1;
  for (let i = 1; i < value.length - 1; i++) {
    if ((value[i] === ' ' || value[i] === '-') && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
  }
  if (best < 0) return null;
  const cut = value[best] === '-' ? best + 1 : best;
  return [value.slice(0, cut).trim(), value.slice(cut).trim()];
}

// Le lieu est toujours écrit en majuscules, en grand. Il tient toujours dans sa case : une ligne en grand
// si possible (réduite ou resserrée au besoin), sinon deux lignes, compressées à la largeur de la case s'il le faut.
function lieuText(raw, x, rowCenter, maxW) {
  const BIG = 4.5; // les libellés imprimés font 3,35 mm
  const MIN_ONE = 3.9;
  const TWO = 3.4;
  const value = raw.toLocaleUpperCase('fr-FR');
  const tag = (s, y, size) => {
    const fit = emWidth(s) * size > maxW ? ` textLength="${fmt(maxW)}" lengthAdjust="spacingAndGlyphs"` : '';
    return `<text class="lieu" x="${fmt(x)}" y="${fmt(y)}" font-size="${fmt(size)}" font-weight="700" font-family="${SANS}" fill="${COLORS.value}"${fit}>${esc(s)}</text>`;
  };
  const em = emWidth(value);
  const one = Math.min(BIG, maxW / em);
  if (one >= MIN_ONE) return tag(value, rowCenter + one * 0.36, one);
  const parts = splitTwo(value);
  // Sans séparateur (ou presque assez court) : une ligne, légèrement resserrée.
  if (!parts || em * MIN_ONE <= maxW / 0.82) return tag(value, rowCenter + MIN_ONE * 0.36, MIN_ONE);
  return tag(parts[0], rowCenter - 0.35, TWO) + tag(parts[1], rowCenter + 2.9, TWO);
}

/**
 * @param {{year:number, month:number, name?:string, places?:Record<string,string>,
 *   leaves?:Record<string,'absence'|'cp'>, selected?:string[], interactive?:boolean}} opts
 * @returns {string} balisage SVG de la feuille
 */
export function renderSheetSVG({ year, month, name = '', places = {}, details = {}, leaves = {}, selected = [], interactive = false }) {
  const g = GEO;
  const data = buildMonth(year, month);
  const n = data.weeks.length;
  const tableWidth = g.right - g.left;
  const groupW = (tableWidth - g.labelCol - (n - 1) * g.groupGap) / n;
  const dateW = groupW * g.dateRatio;
  const hrW = groupW - dateW;

  const yName = g.top;
  const yHead = yName + g.nameRow;
  const ySub = yHead + g.weekHead;
  const yBands = ySub + g.subHead;
  const yTotal = yBands + 6 * g.band;
  const yFooter = yTotal + g.totalRow;

  const out = [];

  // Titre
  out.push(text(g.left + 0.5, g.titleBaseline, 11, 'SICP'));
  out.push(text(g.left + 15.2, g.titleBaseline, 11, '(7 h 75 / jours + 4 heures le vendredi)'));
  out.push(text(g.left + 0.64 * tableWidth, g.titleBaseline, 11, 'FEUILLE DE POINTAGE'));

  // Ligne NOM Prénom + mois
  out.push(rect(g.left, yName, tableWidth, g.nameRow, { sw: 0.45 }));
  out.push(text(g.left + 2, yName + 4.9, 11, `NOM Prénom : ${esc(name)}`));
  out.push(text(g.left + 0.785 * tableWidth, yName + 4.9, 11, `${MONTH_NAMES[month]} ${year}`));

  // Case vide en haut à gauche
  out.push(rect(g.left, yHead, g.labelCol - 1, g.weekHead + g.subHead, { fill: '#fff', sw: 0.35 }));

  // Colonne des jours : un seul bloc foncé, les jours séparés par un fin trait gris
  out.push(rect(g.left, yBands, g.labelCol - 1, 6 * g.band, { fill: COLORS.dark, stroke: null, extra: ' class="colonne-jours"' }));
  WEEKDAYS.forEach((dayName, j) => {
    const by = yBands + j * g.band;
    if (j > 0) out.push(`<line class="sep-jour" x1="${fmt(g.left)}" y1="${fmt(by)}" x2="${fmt(g.left + g.labelCol - 1)}" y2="${fmt(by)}" stroke="#8a8d93" stroke-width="0.3"/>`);
    out.push(text(g.left + (g.labelCol - 1) / 2, by + g.band / 2 + 1.2, 9.5, dayName, { fill: '#ffffff', anchor: 'middle' }));
  });

  // TOTAL SEMAINE
  out.push(rect(g.left, yTotal, g.labelCol - 1, g.totalRow, { fill: '#fff', sw: 0.35 }));
  out.push(text(g.left + (g.labelCol - 1) / 2, yTotal + 4.0, 10, 'TOTAL', { anchor: 'middle' }));
  out.push(text(g.left + (g.labelCol - 1) / 2, yTotal + 8.0, 10, 'SEMAINE', { anchor: 'middle' }));

  let monthTotal = 0;
  data.weeks.forEach((week, i) => {
    const gx = g.left + g.labelCol + i * (groupW + g.groupGap);
    const dx = gx + hrW;

    // En-tête de semaine
    out.push(rect(gx, yHead, groupW, g.weekHead, { fill: COLORS.dark, stroke: null }));
    out.push(text(gx + groupW / 2, yHead + 4.9, 10, `SEMAINE ${week.number}`, {
      family: SANS, fill: '#ffffff', anchor: 'middle', extra: ' letter-spacing="0.25"',
    }));
    out.push(rect(gx, ySub, hrW, g.subHead, { fill: '#fff', sw: 0.3 }));
    out.push(rect(dx, ySub, dateW, g.subHead, { fill: '#fff', sw: 0.3 }));
    out.push(text(gx + hrW / 2, ySub + 3.5, 8.5, 'Heures Réalisées', { weight: 400, anchor: 'middle' }));
    out.push(text(dx + dateW / 2, ySub + 3.5, 8.5, 'Date', { weight: 400, anchor: 'middle' }));

    // Jours
    week.days.forEach((d, j) => {
      const by = yBands + j * g.band;
      const third = g.band / 3;
      if (!d) out.push(rect(gx, by, groupW, g.band, { fill: COLORS.grey, stroke: null, extra: ' class="hors-mois"' }));
      else if (leaves[d.date]) out.push(rect(gx, by, groupW, g.band, { fill: COLORS.leave, stroke: null, extra: ` class="conge ${leaves[d.date]}"` }));
      else if (isOther(places[d.date])) out.push(rect(gx, by, groupW, g.band, { fill: COLORS.leave, stroke: null, extra: ' class="conge autre"' }));
      else if (d.holiday) out.push(rect(gx, by, groupW, g.band, { fill: COLORS.yellow, stroke: null, extra: ' class="ferie"' }));

      out.push(line(gx, by + third, dx, by + third, 0.25));
      out.push(line(gx, by + 2 * third, dx, by + 2 * third, 0.25));
      out.push(line(dx, by, dx, by + g.band, 0.4));
      out.push(line(dx, by + g.band, gx + groupW, by, 0.45));
      out.push(line(gx, by + g.band, gx + groupW, by + g.band, 0.55));

      const suffix = d ? ' :' : '';
      const base = (k) => by + third * k + third / 2 + 1.2;
      out.push(text(gx + 1.2, base(0), 9.5, `Chantier${suffix}`));
      // Un jour férié affiche « FERIE » imprimé, sauf si un lieu a été noté ce jour-là (jour travaillé).
      const leave = d ? LEAVE_LABELS[leaves[d.date]] : null;
      const value = leave ?? (d && places[d.date] ? displayPlace(places[d.date]) : null);
      out.push(text(gx + 1.2, base(1), 9.5, d?.holiday && !value ? 'Lieu : FERIE' : `Lieu${suffix}`));
      out.push(text(gx + 1.2, base(2), 9.5, `Heures${suffix}`));

      if (d) {
        out.push(text(dx + 1.0, by + 3.7, 9, String(d.day).padStart(2, '0')));
        if (value) out.push(lieuText(value, gx + 10.9, by + third * 1.5, hrW - 12.2));
        const extra = leave ? {} : details[d.date] ?? {};
        if (extra.chantier) out.push(lieuText(extra.chantier, gx + 17.6, by + third * 0.5, hrW - 18.8));
        if (extra.heures) out.push(lieuText(extra.heures, gx + 13.9, by + third * 2.5, hrW - 15.1));
        if (interactive && selected.includes(d.date)) {
          out.push(rect(gx + 0.6, by + 0.6, groupW - 1.2, g.band - 1.2, { fill: 'rgba(155,74,60,0.12)', stroke: '#9b4a3c', sw: 0.9, extra: ' class="choisi"' }));
        }
        if (interactive) {
          out.push(`<rect class="hit" data-date="${d.date}" x="${fmt(gx)}" y="${fmt(by)}" width="${fmt(groupW)}" height="${fmt(g.band)}" fill="transparent"><title>${esc(d.weekday)} ${d.day}</title></rect>`);
        }
      }
    });

    // Total de la semaine
    const hours = weekHours(week, leaves);
    monthTotal += hours;
    out.push(line(dx, yTotal, dx, yFooter, 0.4));
    out.push(text(gx + hrW / 2, yTotal + 4.4, 10, formatHours(hours), { anchor: 'middle' }));
    if (i === n - 1) {
      const label = formatHours(monthTotal);
      const maxW = dateW - 1;
      const widthEstimate = label.length * 0.5 * 9 * PT;
      const fit = widthEstimate > maxW ? ` textLength="${fmt(maxW)}" lengthAdjust="spacingAndGlyphs"` : '';
      out.push(text(dx + dateW / 2, yTotal + 4.4, 9, label, { anchor: 'middle', extra: fit }));
    }

    // Cadre épais de la semaine : deux cadres voisins forment le double trait de la feuille
    out.push(rect(gx, yHead, groupW, yFooter - yHead, { sw: 0.6 }));
  });

  // Cadres du bas
  const split = g.left + 0.497 * tableWidth;
  out.push(rect(g.left, yFooter, tableWidth, g.footer, { sw: 0.45 }));
  out.push(line(split, yFooter, split, yFooter + g.footer, 0.45));
  out.push(text(g.left + 2, yFooter + 4.4, 10, 'Cadre réservé salarié : heures de route / voyage / rappel etc. …'));
  out.push(text(split + 2, yFooter + 4.4, 10, 'Cadre réservé direction'));
  for (let k = 0; k < 5; k++) out.push(dotted(g.left + 2, split - 3, yFooter + 8.6 + k * 4.2));
  out.push(dotted(g.left + 0.29 * tableWidth, g.left + 0.29 * tableWidth + 6, yFooter + 29.6));
  for (let k = 0; k < 6; k++) out.push(dotted(split + 2, g.right - 3, yFooter + 8.4 + k * 4.0));

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${g.width} ${g.height}" class="sheet-svg" style="stroke:none;color:#111111;color-scheme:light" role="img" aria-label="Feuille de pointage ${MONTH_NAMES[month]} ${year}">`
    + `<rect width="${g.width}" height="${g.height}" fill="#ffffff"/>`
    + out.join('')
    + '</svg>';
}

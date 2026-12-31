import { createDefaults } from './defaults.js';
import { weekday } from './dates.js';

const KEY = 'nachklang';
export const KINDS = ['impuls', 'echo', 'anker'];
export const TYPES = ['bool', 'level', 'scale', 'number', 'choice', 'time'];

/** Prüft und bereinigt geladene Daten. Wirft bei unbrauchbaren Dateien. */
export function normalize(raw) {
  const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
  if (!isObj(raw) || raw.version !== 1 || !Array.isArray(raw.stations) || !Array.isArray(raw.items) || !isObj(raw.days)) {
    throw new Error('Das ist keine Nachklang-Sicherung.');
  }
  const named = (x) => isObj(x) && typeof x.id === 'string' && typeof x.name === 'string';
  const stations = raw.stations.filter(named).map((s) => ({
    ...s,
    question: String(s.question || s.name),
    days: Array.isArray(s.days) ? s.days.filter((d) => Number.isInteger(d) && d >= 0 && d < 7) : [0, 1, 2, 3, 4, 5, 6],
  }));
  const ids = new Set(stations.map((s) => s.id));
  const items = raw.items.filter((i) => named(i) && KINDS.includes(i.kind)
    && (i.kind === 'anker' ? Array.isArray(i.echoes) : TYPES.includes(i.type) && ids.has(i.station))
    && (i.type !== 'choice' || Array.isArray(i.options)));
  if (!stations.length) throw new Error('Die Sicherung enthält keine Stationen.');
  const days = {};
  for (const [k, d] of Object.entries(raw.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k) || !isObj(d)) continue;
    days[k] = {
      answers: isObj(d.answers) ? d.answers : {},
      anker: isObj(d.anker) ? d.anker : {},
      done: isObj(d.done) ? d.done : {},
      note: typeof d.note === 'string' ? d.note : '',
    };
  }
  const s = isObj(raw.settings) ? raw.settings : {};
  const reminders = (Array.isArray(s.reminders) ? s.reminders : []).filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
  const data = { version: 1, flow: raw.flow, stations, items, days, settings: { reminders, lastExport: s.lastExport || null } };
  return data.flow === 2 ? data : migrate(data);
}

/** Stellt gespeicherte Daten einmalig auf den neuen Tagesablauf um; Eigenes und alte Einträge bleiben. */
function migrate(data) {
  const fresh = createDefaults();
  const find = (id) => data.items.find((i) => i.id === id);
  const kita = data.stations.find((s) => s.id === 'kita');
  if (kita) {
    const { name, question, days } = fresh.stations.find((s) => s.id === 'kita');
    Object.assign(kita, { name, question, days });
  }
  const added = new Set();
  fresh.items.forEach((item, index) => {
    if (find(item.id) || item.kind !== 'impuls' || !data.stations.some((s) => s.id === item.station)) return;
    // Vor die nächste schon vorhandene Frage der Reihenfolge setzen.
    const next = fresh.items.slice(index + 1).map((i) => data.items.findIndex((x) => x.id === i.id)).find((i) => i >= 0);
    data.items.splice(next ?? data.items.length, 0, item);
    added.add(item.id);
  });
  for (const item of fresh.items) {
    const old = find(item.id);
    if (!old || added.has(item.id)) continue;
    if (item.showIf && find(item.showIf)) Object.assign(old, { showIf: item.showIf, showWhen: item.showWhen, station: find(item.showIf).station });
    if (item.auto) Object.assign(old, { auto: true, question: item.question });
  }
  const arbeitsort = find('arbeitsort');
  if (arbeitsort?.options) arbeitsort.options = arbeitsort.options.filter((o) => o !== 'Frei');
  const gebracht = find('kitagebracht');
  if (gebracht) gebracht.archived = true;
  for (const { answers } of Object.values(data.days)) {
    if (answers.kitagebracht === true) Object.assign(answers, { kitatag: true, kitabringen: 'Ich' });
    const worked = ['Home Office', 'Büro'].includes(answers.arbeitsort) || answers.arbeitsstress !== undefined || answers.bildschirm !== undefined;
    if (answers.arbeitsort === 'Frei') answers.gearbeitet = false;
    else if (worked) answers.gearbeitet = true;
  }
  data.flow = 2;
  return data;
}

export function load() {
  const text = localStorage.getItem(KEY);
  return text ? normalize(JSON.parse(text)) : createDefaults();
}
export const save = (data) => localStorage.setItem(KEY, JSON.stringify(data));

const EMPTY = Object.freeze({ answers: {}, anker: {}, done: {}, note: '' });
export const getDay = (data, key) => data.days[key] || EMPTY;
export const editDay = (data, key) => (data.days[key] ||= { answers: {}, anker: {}, done: {}, note: '' });

export const active = (data, kind) => data.items.filter((i) => i.kind === kind && !i.archived);

const matches = (child, value) => (child.showWhen || [true]).includes(value);

function visible(data, answers, item) {
  if (!item.showIf) return true;
  const parent = data.items.find((i) => i.id === item.showIf);
  return !!parent && !parent.archived && matches(item, answers[parent.id]) && visible(data, answers, parent);
}

/** Fragen einer Station, die an diesem Tag sichtbar sind (Folgefragen nur nach passender Antwort). */
export function questions(data, key, stationId) {
  const { answers } = getDay(data, key);
  return data.items.filter((i) => i.kind !== 'anker' && !i.archived && !i.auto && i.station === stationId
    && visible(data, answers, i));
}

export function setAnswer(data, key, id, value) {
  const day = editDay(data, key);
  if (value === undefined) delete day.answers[id];
  else day.answers[id] = value;
  for (const child of data.items) {
    if (child.showIf === id && child.id in day.answers && !matches(child, value)) setAnswer(data, key, child.id, undefined);
  }
  if (!value) delete day.anker[id];
  if (id === 'eingeschlafen' || id === 'aufgewacht') setSleep(data, key);
}

/** Schlafdauer in Stunden (auf Viertel gerundet), auch über Mitternacht. */
function setSleep(data, key) {
  const { answers } = editDay(data, key);
  const minutes = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const { eingeschlafen: from, aufgewacht: to } = answers;
  const diff = from && to ? (minutes(to) - minutes(from) + 1440) % 1440 : 0;
  if (diff) answers.schlafdauer = Math.round(diff / 15) / 4;
  else delete answers.schlafdauer;
}

/** Beantwortet offene Ja/Nein- und Stärke-Fragen einer Station mit „Nein“. */
export function restIsNo(data, key, stationId) {
  for (const q of questions(data, key, stationId)) {
    if (getDay(data, key).answers[q.id] !== undefined) continue;
    if (q.type === 'bool') setAnswer(data, key, q.id, false);
    if (q.type === 'level') setAnswer(data, key, q.id, 0);
  }
}

export function stationStatus(data, key, station) {
  const day = getDay(data, key);
  const qs = questions(data, key, station.id);
  const answered = qs.filter((q) => day.answers[q.id] !== undefined).length;
  return { answered, total: qs.length, done: !!day.done[station.id] || (qs.length > 0 && answered === qs.length) };
}

/** Stationen, die an diesem Wochentag dran sind oder schon Antworten haben. */
export function stationsFor(data, key) {
  const wd = weekday(key);
  return data.stations.filter((s) => {
    const { answered, total } = stationStatus(data, key, s);
    return total > 0 && (s.days.includes(wd) || answered > 0);
  });
}

/** Erfolgsquote der Anker, optional nur für ein Echo; geglättet, damit ein einzelner Treffer nicht gewinnt. */
export function ankerStats(data, ankerId, echoId) {
  let used = 0, rated = 0, sum = 0;
  for (const day of Object.values(data.days)) {
    for (const [e, map] of Object.entries(day.anker)) {
      if (echoId && e !== echoId) continue;
      const entry = map?.[ankerId];
      if (!entry) continue;
      used++;
      if (typeof entry.helped === 'number') { rated++; sum += entry.helped; }
    }
  }
  return { used, rated, rate: rated ? sum / rated : null, score: (sum + 1) / (rated + 2) };
}

export const suggestions = (data, echoId) => active(data, 'anker')
  .filter((a) => a.echoes.includes(echoId))
  .map((a) => ({ anker: a, ...ankerStats(data, a.id, echoId) }))
  .sort((a, b) => b.score - a.score);

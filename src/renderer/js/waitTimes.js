// v0.0.26: when each patient arrived, and how long they have been waiting.
//
// The queues were listed A–Z and the board's time tags were painted once, so
// nobody could tell who had waited longest, or whether the top or the bottom
// of a list went next. Every waiting list now runs LONGEST WAIT FIRST — the
// top of the list goes next — with the arrival time and a wait timer that
// keeps counting on screen (startWaitTicker), between repaints.

import { el } from './dom.js';
import { byName } from './patientSort.js';

const ts = (iso) => {
  if (!iso) return NaN;
  const t = new Date(iso).getTime();
  return isNaN(t) ? NaN : t;
};

// When the patient was actually here. A walk-in: when they checked in. A
// patient who pre-registered online (often days before): when the front desk
// confirmed them ("They're here"), or else when their vitals were taken. Null
// while a pre-registered patient has not arrived yet.
export function arrivedAt(p) {
  if (!p) return null;
  if (p.preregistered) return p.arrived_at || p.vitals_at || null;
  return p.created_at || null;
}

// When the patient joined the line they are in now — the wait a station
// works down. Null when there is no clock to run (a pre-registered patient
// not here yet).
export function queueSince(p) {
  if (!p) return null;
  switch (p.status) {
    case 'dismissed': return p.dismissed_at || p.completed_at || p.routed_at || arrivedAt(p);
    case 'completed': return p.completed_at || p.routed_at || arrivedAt(p);
    case 'treatment_waiting': return p.treatment_waiting_at || p.routed_at || arrivedAt(p);
    case 'in_treatment': return (p.treatment_waiting_at || p.routed_at || arrivedAt(p));
    case 'triaged': return p.routed_at || p.vitals_at || arrivedAt(p);
    default: return arrivedAt(p); // checked in: waiting for Vitals
  }
}

// Longest wait first; those with no clock yet at the end, A–Z; a tie by name.
export function byWait(since = queueSince) {
  return (a, b) => {
    const ta = ts(since(a)), tb = ts(since(b));
    const na = isNaN(ta), nb = isNaN(tb);
    if (na !== nb) return na ? 1 : -1;
    if (!na && ta !== tb) return ta - tb;
    return byName(a, b);
  };
}
export const sortedByWait = (list, since = queueSince) => (list || []).slice().sort(byWait(since));

export function minsSince(iso, now = Date.now()) {
  const t = ts(iso);
  if (isNaN(t)) return null;
  return Math.max(0, Math.floor((now - t) / 60000));
}
export const waitLabel = (m) => (m == null ? '' : (m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`));

// "9:14 AM", with the day when it was not today.
export function clockText(iso, now = new Date()) {
  const t = ts(iso);
  if (isNaN(t)) return '';
  const d = new Date(t);
  const clock = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const same = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return same ? clock : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clock}`;
}

// A wait long enough to look at: amber from 30 minutes, red from an hour.
export function waitTone(m) {
  if (m == null) return '';
  return m >= 60 ? 'long' : m >= 30 ? 'warn' : '';
}

// A running timer: "23m", repainted by the ticker every 30 seconds.
export function waitTimer(sinceIso, { suffix = '', until = null, tone = true } = {}) {
  const span = el('span', { class: 'wait-timer' });
  if (!sinceIso) return span;
  span.dataset.since = sinceIso;
  if (suffix) span.dataset.suffix = suffix;
  if (until) span.dataset.until = until;
  // A clock that is not a wait (a patient already being seen) is never
  // coloured as a long one.
  if (!tone) span.dataset.notone = '1';
  paintTimer(span);
  return span;
}
function paintTimer(span, now = Date.now()) {
  const until = span.dataset.until ? ts(span.dataset.until) : NaN;
  const m = minsSince(span.dataset.since, isNaN(until) ? now : until);
  span.textContent = m == null ? '' : waitLabel(m) + (span.dataset.suffix || '');
  const toned = isNaN(until) && !span.dataset.notone;
  span.classList.toggle('wait-timer--warn', toned && waitTone(m) === 'warn');
  span.classList.toggle('wait-timer--long', toned && waitTone(m) === 'long');
}
export function repaintTimers(root = (typeof document !== 'undefined' ? document : null), now = Date.now()) {
  if (!root) return;
  root.querySelectorAll('.wait-timer[data-since]').forEach((s) => paintTimer(s, now));
}

let ticker = null;
export function startWaitTicker(ms = 30000) {
  if (ticker || typeof setInterval !== 'function') return;
  ticker = setInterval(() => repaintTimers(), ms);
  if (ticker && typeof ticker.unref === 'function') ticker.unref();
}

// A queue's "Waiting" cell: when they arrived, and how long they have been in
// this line, counting. `since` picks the line (queueSince by default).
// `timer: false` for a patient already being seen: when they arrived, and
// that they are being seen, with no wait running. `suffix` / `tone` go to the
// timer (an honest "since triage", uncoloured, where it is not a wait).
export function waitCell(p, { since = queueSince, timer = true, seen = 'Being seen', suffix = '', tone = true } = {}) {
  const arrived = arrivedAt(p);
  const from = since(p);
  if (!arrived && !from) return el('span', { class: 'wait-cell subtle small' }, ['Not here yet']);
  return el('span', { class: 'wait-cell' }, [
    !timer ? el('span', { class: 'wait-seen small' }, [seen])
      : from ? waitTimer(from, { suffix, tone }) : null,
    arrived ? el('span', { class: 'wait-arrived subtle small' }, [`Arrived ${clockText(arrived)}`]) : null,
  ]);
}

// Said above each such list, so nobody has to guess which end goes first.
export function waitOrderNote(text = 'Longest wait first — the top of the list goes next.') {
  return el('p', { class: 'wait-order-note subtle small' }, [text]);
}

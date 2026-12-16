// v0.0.27: one layout for every station's chart.
//
// A chart used to be one long column of cards of equal weight — the Dental
// Triage chart ran to some fifteen of them — with nothing saying where to
// start, what is optional, or how far there was still to go. Every station
// now lays its chart out the same way, without changing a single question:
//
//   chartSteps()  the chart as a few numbered phases (Review, Examine, …),
//                 each a heading and its cards, with a step bar kept at the
//                 top of the screen that says which phase is on screen and
//                 jumps to any of them;
//   foldCard()    an optional section, folded to one line that says what it
//                 holds ("None recorded", "2 recorded") until it is opened —
//                 open from the start when it already holds something;
//   glanceCard()  the patient's safety facts at a glance (allergies, blood
//                 thinner, conditions, medicines, consent) at the top.
//
// Everything is built from the cards the station already makes, so a card's
// title, fields and buttons are exactly what they were.

import { el } from '../dom.js';
import { icon } from '../icons.js';

/**
 * phases: [{ key, title, short?, hint?, kids: [node|null] }] (nulls skipped,
 * and a phase with nothing in it is left out).
 * Returns { node, nav, setState(key, { done?, count? }), goTo(key) }.
 */
export function chartSteps(phases, { label = 'Chart steps', who = '', id = null } = {}) {
  const list = (phases || []).filter((ph) => ph && (ph.kids || []).some(Boolean));
  // The same chart drawn again (after a save) keeps its place; a chart opened
  // from a list starts at the top — name and safety banners first — however
  // far down the list was scrolled.
  const key = id == null ? '' : String(id);
  const redraw = !!key && typeof document !== 'undefined'
    && Array.from(document.querySelectorAll('.chart-steps[data-chart-id]')).some((n) => n.dataset.chartId === key && n.isConnected);
  const links = new Map();
  const sections = new Map();
  list.forEach((ph, i) => {
    const n = String(i + 1);
    const section = el('section', { class: 'chart-phase', id: `chart-phase-${ph.key}`, dataset: { phase: ph.key } }, [
      el('header', { class: 'chart-phase-head' }, [
        el('span', { class: 'chart-phase-n', 'aria-hidden': 'true' }, [n]),
        el('div', { class: 'chart-phase-titles' }, [
          el('h2', { class: 'chart-phase-title' }, [ph.title]),
          ph.hint ? el('p', { class: 'chart-phase-hint' }, [ph.hint]) : null,
        ]),
      ]),
      el('div', { class: 'chart-phase-body' }, ph.kids.filter(Boolean)),
    ]);
    sections.set(ph.key, section);
    const badge = el('span', { class: 'chart-stepnav-badge' });
    const link = el('button', {
      type: 'button', class: 'chart-stepnav-link', dataset: { phase: ph.key },
      title: ph.title,
      onClick: () => goTo(ph.key),
    }, [
      el('span', { class: 'chart-stepnav-n' }, [n]),
      el('span', { class: 'chart-stepnav-label' }, [ph.short || ph.title]),
      badge,
    ]);
    link._badge = badge;
    links.set(ph.key, link);
  });
  // Whose chart this is, at the start of the step bar: once the bar sticks,
  // the name at the top of the chart has scrolled away.
  const nav = el('nav', { class: 'chart-stepnav', 'aria-label': label }, [
    who ? el('span', { class: 'chart-stepnav-who', title: who }, [who]) : null,
    ...links.values(),
  ]);
  const node = el('div', { class: 'chart-steps', dataset: key ? { chartId: key } : {} }, [nav, ...sections.values()]);

  function scroller() { return node.closest('.main-scroll') || null; }
  // Scrolls the chart's own screen, never the window (scrollIntoView moved the
  // whole app, top bar and all), and lands the phase just under the step bar.
  function goTo(key) {
    const s = sections.get(key);
    if (!s) return;
    const sc = scroller();
    if (sc && typeof sc.scrollTo === 'function') {
      const top = sc.scrollTop + s.getBoundingClientRect().top - sc.getBoundingClientRect().top - nav.offsetHeight - 12;
      sc.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
    }
    mark(key);
  }
  function mark(key) {
    links.forEach((l, k) => l.classList.toggle('is-current', k === key));
  }
  // Which phase is on screen: the last one whose heading has passed the
  // step bar. Follows the scroll of the screen the chart sits in.
  function spy() {
    const sc = scroller();
    if (!sc || !node.isConnected) return;
    const top = sc.getBoundingClientRect().top + nav.offsetHeight + 40;
    let current = list.length ? list[0].key : null;
    sections.forEach((s, k) => { if (s.getBoundingClientRect().top <= top) current = k; });
    // At the very bottom the last phase is the one being read.
    if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 4 && list.length) current = list[list.length - 1].key;
    mark(current);
  }
  let hooked = null;
  function hook() {
    const sc = scroller();
    if (!sc) { if (!node.isConnected && typeof requestAnimationFrame === 'function') requestAnimationFrame(hook); return; }
    if (hooked === sc) return;
    hooked = sc;
    if (!redraw) sc.scrollTop = 0;
    let queued = false;
    // Let go once the chart is gone, so a closed chart is not kept alive by
    // the screen it was drawn in.
    const onScroll = () => {
      if (!node.isConnected) { sc.removeEventListener('scroll', onScroll); return; }
      if (queued) return;
      queued = true;
      (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout)(() => { queued = false; spy(); });
    };
    sc.addEventListener('scroll', onScroll, { passive: true });
    spy();
  }
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(hook);
  if (list.length) mark(list[0].key);

  return {
    node, nav,
    goTo,
    // A tick, or a count, on a step: what is done, or how much is recorded.
    setState(key, { done, count } = {}) {
      const l = links.get(key);
      if (!l) return;
      l.classList.toggle('is-done', !!done);
      l._badge.textContent = count ? String(count) : '';
      l._badge.style.display = count ? '' : 'none';
    },
  };
}

/**
 * An optional section folded to one line. `summary` is what it holds, said in
 * a few words; `open` starts it open (pass true when it holds something).
 * The node is a .card whose .card-title starts with the title, like every
 * other card, and has setSummary(text).
 */
export function foldCard({ title, ic = 'plus', summary = '', open = false, className = '', kids = [] }) {
  const sum = el('span', { class: 'chart-fold-sum' }, [summary]);
  const node = el('details', { class: `card chart-fold ${className}`.trim() }, [
    el('summary', { class: 'card-title chart-fold-head' }, [
      icon(ic, { size: 15 }), title, sum,
      el('span', { class: 'chart-fold-chev', 'aria-hidden': 'true' }, [icon('chevron', { size: 14 })]),
    ]),
    el('div', { class: 'chart-fold-body' }, kids.filter(Boolean)),
  ]);
  node.open = !!open;
  node.setSummary = (text) => { sum.textContent = text || ''; };
  return node;
}

/**
 * The patient's safety facts, at a glance. `rows`: [{ label, value, tone? }]
 * where tone 'danger' | 'warn' | 'ok' colours the value. `extra` nodes go
 * underneath (the full history, folded).
 */
export function glanceCard({ title = 'Health at a glance', rows = [], extra = [], className = '' } = {}) {
  return el('div', { class: `card chart-glance ${className}`.trim() }, [
    el('div', { class: 'card-title' }, [icon('clipboard', { size: 15 }), title]),
    el('dl', { class: 'chart-glance-grid' }, rows.filter(Boolean).flatMap((r) => [
      el('dt', {}, [r.label]),
      el('dd', { class: r.tone ? `tone-${r.tone}` : '' }, [r.value == null || r.value === '' ? '—' : r.value]),
    ])),
    ...extra.filter(Boolean),
  ]);
}

// "None recorded" / "1 recorded" / "3 recorded".
export const recordedText = (n, none = 'None recorded') => (n ? `${n} recorded` : none);

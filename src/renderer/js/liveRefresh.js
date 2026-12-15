// v0.0.26: a calm live refresh.
//
// Queues used to repaint whenever anything synced in (a 4-second cycle) AND on
// each screen's own 15-second timer, so a busy clinic saw the list jump every
// 5 to 15 seconds, at no rhythm anyone could predict, and each repaint threw
// away a name half-typed into the scan box or the "choose one" list it had
// just offered. Now:
//   - at most one background repaint every LIVE_MIN_GAP_MS;
//   - never within LIVE_QUIET_MS of somebody touching the screen;
//   - never over a dialog, a field being typed in, a search typed and left,
//     or a pick list on screen (screenBusy) — it waits, and goes ahead once
//     nothing would be lost.
// A search left typed and walked away from holds the list for at most
// LIVE_HOLD_MS, so a station queue is never stale all afternoon.

export const LIVE_MIN_GAP_MS = 30000;
export const LIVE_QUIET_MS = 10000;
export const LIVE_RETRY_MS = 3000;
export const LIVE_HOLD_MS = 3 * 60000;

let lastInteraction = 0;
let installed = false;
// When anyone last pressed, typed, tapped or scrolled — anywhere in the window.
export function noteInteraction(at = Date.now()) { lastInteraction = at; }
export function lastInteractionAt() { return lastInteraction; }
export function installInteractionWatch(doc = (typeof document !== 'undefined' ? document : null)) {
  if (installed || !doc) return;
  installed = true;
  ['pointerdown', 'keydown', 'input', 'wheel', 'touchstart'].forEach((type) => {
    doc.addEventListener(type, () => noteInteraction(), { capture: true, passive: true });
  });
  // A choice made in a dropdown (a station, a filter) is something a repaint
  // would put back: marked, so it holds the repaint like typed text does.
  doc.addEventListener('change', (e) => {
    noteInteraction();
    const t = e.target;
    if (t && t.tagName === 'SELECT' && t.dataset) t.dataset.liveTouched = '1';
  }, { capture: true, passive: true });
}

const TEXTISH = 'input:not([type]), input[type="text"], input[type="search"], textarea';
// Windows that a repaint must never go on behind: dialogs, and the exit survey.
const DIALOGS = '.modal-overlay, .modal, .survey-overlay';

// Why a repaint now would lose something, or '' when it would not. `ignore`:
// fields the screen itself keeps across its repaints (the front desk's search;
// a field marked data-live-kept is one too).
// A dialog always holds the repaint. Anything else — a field being typed in,
// a search typed and left, names offered to choose from — holds it only while
// someone is about (LIVE_HOLD_MS), not for ever.
export function screenBusy(doc = document, now = Date.now(), { ignore = [] } = {}) {
  if (doc.querySelector(DIALOGS)) return 'dialog';
  if (now - lastInteraction >= LIVE_HOLD_MS) return '';
  const kept = (n) => ignore.includes(n) || !!(n && n.dataset && n.dataset.liveKept);
  const ae = doc.activeElement;
  if (ae && !kept(ae) && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && String(ae.value || '').trim() !== '') return 'typing';
  const picks = Array.from(doc.querySelectorAll('.scan-picks')).some((p) => p.style.display !== 'none' && p.children.length);
  if (picks) return 'choosing';
  const scope = doc.querySelector('.main-scroll') || doc.body;
  const typed = scope && Array.from(scope.querySelectorAll(TEXTISH)).some((i) => !kept(i) && !i.disabled && String(i.value || '').trim() !== '');
  if (typed) return 'search';
  const chosen = scope && Array.from(scope.querySelectorAll('select[data-live-touched]')).some((sel) => !kept(sel) && !sel.disabled);
  if (chosen) return 'choice';
  return '';
}

// How long to wait before a background repaint may run (0 = now).
export function liveWait(now, lastRepaint, lastTouch = lastInteraction) {
  return Math.max(0, lastRepaint + LIVE_MIN_GAP_MS - now, lastTouch + LIVE_QUIET_MS - now);
}

// A repaint rebuilds the screen, and the content arrives a moment later: put
// the scroll position back once there is enough of it to scroll to (or give
// up after a few seconds), so a list read half-way down is not thrown back to
// the top.
export function keepScroll(scroller, top) {
  if (!scroller || !top) return;
  const apply = () => { scroller.scrollTop = top; return Math.abs(scroller.scrollTop - top) < 2; };
  if (apply() || typeof MutationObserver === 'undefined') return;
  const mo = new MutationObserver(() => { if (apply()) mo.disconnect(); });
  mo.observe(scroller, { childList: true, subtree: true });
  const t = setTimeout(() => mo.disconnect(), 4000);
  if (t && typeof t.unref === 'function') t.unref();
}

// For a screen's own timer: whether a reload now would disturb nobody.
export function idleForRefresh(doc = document, now = Date.now(), opts = {}) {
  return now - lastInteraction >= LIVE_QUIET_MS && !screenBusy(doc, now, opts);
}

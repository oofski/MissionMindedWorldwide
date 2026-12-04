// v0.0.25: the registration switch — an administrator closes registration for
// a clinic (the kill switch), or reopens it. While it is closed no laptop
// takes a new check-in or starts a new visit (db.assertRegistrationOpen
// refuses them), and the online pre-registration form says so. A patient who
// pre-registered can still be confirmed in Arrivals.
//
// It is a record of its own (registration_switches, synced as 'reg_switch'):
// on this laptop it applies at once; the other laptops follow at their next
// sync, over the internet server or the clinic network alike; a laptop with
// no connection at all follows when it next connects.
import { el, toast, modal } from '../dom.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { icon } from '../icons.js';

export const regState = (ev) => (ev && ev.registration) || { closed: false, note: '', changed_by_name: '', changed_at: '' };
export const registrationClosed = (ev) => !!regState(ev).closed;

// "by Ana Admin at 2:14 PM" (with the day when it is not today).
export function regChangedText(st, now = new Date()) {
  const s = st || {};
  const parts = [];
  if (s.changed_by_name) parts.push('by ' + s.changed_by_name);
  const d = s.changed_at ? new Date(s.changed_at) : null;
  if (d && !isNaN(d)) {
    const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const sameDay = d.toDateString() === now.toDateString();
    parts.push('at ' + (sameDay ? time : d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' + time));
  }
  return parts.join(' ');
}

export const CLOSED_TOAST = 'Registration is closed for this clinic — no new check-ins or visits. An administrator can reopen it.';

// What closing does to the online pre-registration form, from where this
// laptop syncs: the form lives on the internet sync server (1.10.0 or later
// reads the switch); the clinic network has none, and a laptop with no
// server changes nothing online until it connects.
async function onlineFormText() {
  let st = null;
  try { st = await api.cloudStatus(); } catch (_) { st = null; }
  if (st && st.configured && st.kind === 'lan') {
    return 'This laptop is on the clinic network, which has no online form: the online pre-registration form (on the internet server, if the clinic has one) closes only when a laptop that has this switch syncs with it.';
  }
  if (st && st.configured) {
    return 'The online pre-registration form says registration is closed as soon as this reaches the sync server — a sync server at 1.10.0 or later (Admin → Cloud says if it needs updating).';
  }
  return 'This laptop is not connected to a sync server, so the online pre-registration form, if the clinic has one, is not closed from here.';
}

// Close registration for an event: asks first, with an optional message for
// patients (shown on the online form and the check-in kiosk). true when done.
export async function closeRegistration(ev) {
  if (!ev) return false;
  const note = el('input', { class: 'input reg-note', maxlength: '200', placeholder: 'e.g. We are full for today — thank you', autocomplete: 'off' });
  const online = await onlineFormText();
  const ok = await modal({
    title: `Close registration for “${ev.name}”?`,
    body: el('div', {}, [
      el('p', { style: 'margin:0 0 var(--space-3);' }, ['No new patients can be checked in, at the front desk or the kiosk, and no new visit can be started, on any laptop. Anyone in the middle of checking in cannot finish.']),
      el('p', { class: 'reg-online', style: 'margin:0 0 var(--space-3);' }, [online]),
      el('p', { style: 'margin:0 0 var(--space-3);' }, ['Patients already checked in carry on as usual, and patients who pre-registered online can still be confirmed in Arrivals.']),
      el('p', { class: 'subtle small', style: 'margin:0 0 var(--space-3);' }, ['It applies on this laptop now. Laptops on the internet server or the clinic network follow within seconds; one with no connection follows as soon as it connects.']),
      el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Message for patients (optional)']), note]),
    ]),
    confirmText: 'Close registration', cancelText: 'Cancel', danger: true,
  });
  if (!ok) return false;
  try {
    await api.setRegistration(ev.id, true, note.value.trim());
    toast(`Registration is closed for ${ev.name}. Reopen it from the banner, or Admin → Events.`, 'success');
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

export async function reopenRegistration(ev) {
  if (!ev) return false;
  const ok = await modal({
    title: `Reopen registration for “${ev.name}”?`,
    body: el('p', { style: 'margin:0;' }, ['New check-ins and visits are taken again on every laptop, and the online pre-registration form opens again (if the clinic is still on).']),
    confirmText: 'Reopen registration', cancelText: 'Cancel',
  });
  if (!ok) return false;
  try {
    await api.setRegistration(ev.id, false, '');
    toast(`Registration is open again for ${ev.name}.`, 'success');
    return true;
  } catch (e) { toast(e.message, 'error'); return false; }
}

const isAdmin = () => !!(store.user && store.user.role === 'admin');

// The banner on the check-in screens while registration is closed, with
// Reopen for an administrator. null while it is open.
export function regClosedBanner(ev, { onChanged } = {}) {
  if (!registrationClosed(ev)) return null;
  const st = regState(ev);
  const by = regChangedText(st);
  return el('div', { class: 'banner banner--alert reg-closed-banner', role: 'status', style: 'margin-bottom:var(--space-4);' }, [
    icon('lock', { size: 15 }),
    el('span', {}, [
      el('strong', {}, ['Registration is closed']),
      ` for ${ev.name}${by ? ' (' + by + ')' : ''}. No new check-ins or visits on any laptop; pre-registered patients can still be confirmed.`,
      st.note ? el('span', { class: 'reg-closed-note' }, [' Message for patients: “' + st.note + '”']) : '',
    ]),
    isAdmin() ? el('button', { class: 'btn btn--sm btn--primary reg-reopen', onClick: async () => { if (await reopenRegistration(ev) && onChanged) onChanged(); } }, [icon('unlock', { size: 14 }), 'Reopen registration']) : null,
  ]);
}

// "Start patient check-in": refused, saying why, while registration is closed.
export function checkinButton(ev, ctx, label) {
  const closed = registrationClosed(ev);
  return el('button', {
    class: 'btn btn--primary reg-checkin' + (closed ? ' is-closed' : ''),
    'aria-disabled': closed ? 'true' : 'false',
    title: closed ? 'Registration is closed for this clinic' : '',
    onClick: () => (closed ? toast(CLOSED_TOAST, 'error') : ctx.navigate('kiosk')),
  }, [icon(closed ? 'lock' : 'clipboard', { size: 16 }), closed ? 'Registration closed' : label]);
}

// For an administrator: the switch itself, next to the check-in button.
// closeOnly: where the closed banner already offers Reopen (the dashboard,
// Arrivals), only Close is shown here.
export function regSwitchButton(ev, { onChanged, closeOnly = false } = {}) {
  if (!isAdmin() || !ev) return null;
  const closed = registrationClosed(ev);
  if (closed && closeOnly) return null;
  return el('button', {
    class: 'btn btn--sm ' + (closed ? 'btn--ghost reg-reopen' : 'btn--ghost reg-close'),
    title: closed ? 'Take new check-ins again, on every laptop and online' : 'Stop new check-ins on every laptop and on the online form',
    onClick: async () => { if (await (closed ? reopenRegistration(ev) : closeRegistration(ev)) && onChanged) onChanged(); },
  }, [icon(closed ? 'unlock' : 'lock', { size: 14 }), closed ? 'Reopen registration' : 'Close registration']);
}

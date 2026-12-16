import { el, mount, clear } from '../dom.js';
import { api } from '../api.js';
import { icon } from '../icons.js';
import { store } from '../store.js';
import { idleForRefresh } from '../liveRefresh.js';
import { scanBox, printWristband } from '../components/wristband.js';
import { openPatientInfo } from '../components/patientHistory.js';
import { openDeskConsent } from '../components/consentForm.js';
import { checkinButton, regSwitchButton, regClosedBanner } from '../components/registrationSwitch.js';

// The front desk's arrival check. Everyone who has checked in — at the desk or
// online, sometimes days earlier — waits here until someone confirms they are
// physically present. Confirming is also the last checkpoint before clinical
// care: it refuses to pass a patient whose consents aren't signed, and it makes
// sure they leave with a station assigned.
const VISIT_LABEL = {
  extraction_pain: 'Extraction — in pain',
  extraction_no_pain: 'Extraction — no pain',
  filling: 'Filling',
  cleaning: 'Dental cleaning',
};
// The 'dentist' key is the Dental Triage station; the stored key never changed.
const STATION_LABEL = { dentist: 'Dental Triage', hygienist: 'Hygienist' };
// Why a scanned band is not on this screen. Everything past 'checked_in' has
// already been confirmed here and moved on, so the answer is never "no such
// patient" — it is "you are looking at the wrong screen", which is worth saying.
const PAST_ARRIVAL = {
  triaged: 'they are already through and waiting for their station',
  treatment_waiting: 'they are through Dental Triage and waiting for a treatment chair',
  in_treatment: 'they are already in treatment',
  completed: 'their visit is finished — they are waiting at check-out',
  dismissed: 'they have already been checked out',
};

// Find someone by what the desk actually has in front of them: a name said out
// loud, a phone number, or a date of birth off an ID.
function matches(p, q) {
  if (!q) return true;
  const hay = [p.first_name, p.last_name, p.dob, p.phone, VISIT_LABEL[p.visit_type], p.complaint]
    .filter(Boolean).join(' ').toLowerCase();
  // Every word must appear somewhere, so "ruiz car" finds Carmen Ruiz.
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w));
}

// Surname first, the way a desk list is read down.
const byName = (a, b) =>
  String(a.last_name || '').localeCompare(String(b.last_name || ''), undefined, { sensitivity: 'base' }) ||
  String(a.first_name || '').localeCompare(String(b.first_name || ''), undefined, { sensitivity: 'base' });

export function renderArrivals(ctx) {
  const root = el('div', { class: 'view' });
  let latest = { event: null, patients: [] };
  let query = '';
  // 'prereg' = registered online | 'walkin' = registered at the desk. Null until
  // the first paint picks whichever queue actually has people waiting, so the
  // desk never opens onto an empty tab; after that the user's choice sticks.
  let tab = null;
  // The patient a band was last scanned for, so their row can be marked and
  // brought into view on the repaint.
  let scannedId = null;

  // Built once and re-used across repaints, so a queue refresh mid-typing can't
  // wipe what the desk has entered.
  const search = el('input', {
    class: 'input',
    type: 'search',
    placeholder: 'Search name, phone, or date of birth…',
    onInput: (e) => { query = e.target.value.trim(); scannedId = null; paint(); },
  });

  // A band is the only thing in the room that identifies one person outright,
  // which is exactly what this screen lacks: half the queue shares three
  // surnames. A scan lands on that patient's own row rather than opening
  // another screen, because confirming them is a one-tap action on the row.
  function onScan(p) {
    const row = latest.patients.find((x) => x.id === p.id);
    if (!row || row.status !== 'checked_in') {
      const why = (row && PAST_ARRIVAL[row.status]) || 'they are not checked in to this event';
      ctx.toast(`${p.first_name} ${p.last_name} is not waiting to be confirmed — ${why}.`, 'error');
      return;
    }
    // The scan is the desk's answer to "who is this?", so it wins over whatever
    // is typed in the search — the scanned patient need not match it.
    tab = row.preregistered ? 'prereg' : 'walkin';
    query = '';
    search.value = '';
    scannedId = row.id;
    paint();
    if (row.arrived_at) ctx.toast(`${p.first_name} ${p.last_name} has already been confirmed here.`, 'info');
  }

  // A name typed into the scan box is a search of this list, in whichever tab
  // holds the patient — it used to be refused as an unknown wristband.
  function onName(text) {
    query = text;
    search.value = text;
    scannedId = null;
    const waitingIn = (pre) => latest.patients.some((p) => p.status === 'checked_in' && !!p.preregistered === pre && matches(p, text));
    if (tab && !waitingIn(tab === 'prereg') && waitingIn(tab !== 'prereg')) tab = tab === 'prereg' ? 'walkin' : 'prereg';
    paint();
  }

  // Built once too (v0.0.26): rebuilt on every repaint, it lost a name
  // half-typed into it, and the "choose one" list it had offered, every 15
  // seconds.
  const scan = scanBox({ onFound: onScan, onName });
  search.dataset.liveKept = '1';
  // The desk's Station choice on each row, kept across repaints (v0.0.26): a
  // refresh used to put it back to what the patient said, and "They're here"
  // then sent them there.
  const stationChoice = new Map();

  async function load() {
    const [event, patients] = await Promise.all([api.activeEvent(), api.listPatients({})]);
    store.setEvent(event);
    latest = { event, patients };
    paint();
  }

  function paint() {
    const { event, patients } = latest;

    // Anyone past check-in has obviously arrived, so this screen only concerns
    // the checked-in stage.
    const checkedIn = patients.filter((p) => p.status === 'checked_in');
    // Two very different queues: people who filled the form online and are being
    // met for the first time, and people registered at the desk just now.
    const tabCounts = {
      prereg: checkedIn.filter((p) => p.preregistered).length,
      walkin: checkedIn.filter((p) => !p.preregistered).length,
    };
    if (tab === null) {
      const waitingIn = (pre) => checkedIn.filter((p) => !!p.preregistered === pre && !p.arrived_at).length;
      tab = waitingIn(true) ? 'prereg' : (waitingIn(false) ? 'walkin' : 'prereg');
    }
    const inTab = checkedIn.filter((p) => (tab === 'prereg' ? p.preregistered : !p.preregistered));
    // v0.0.24: pre-registered patients who chose an arrival time come in
    // that order — the 8:00s first — then everyone else A–Z.
    const bySlot = (a, b) => (a.prereg_slot && b.prereg_slot ? a.prereg_slot.localeCompare(b.prereg_slot) : (a.prereg_slot ? -1 : b.prereg_slot ? 1 : 0)) || byName(a, b);
    const allWaiting = inTab.filter((p) => !p.arrived_at).sort(tab === 'prereg' ? bySlot : byName);
    const allHere = inTab.filter((p) => p.arrived_at).sort(byName);
    const waiting = allWaiting.filter((p) => matches(p, query));
    const here = allHere.filter((p) => matches(p, query));
    const hiddenBySearch = (allWaiting.length - waiting.length) + (allHere.length - here.length);

    function row(p, confirmed) {
      // Station comes from what the patient said they need; the desk can override.
      const stationSel = el('select', { class: 'input input--sm' }, [
        el('option', { value: '' }, ['— choose —']),
        el('option', { value: 'dentist', selected: p.route === 'dentist' }, ['Dental Triage']),
        el('option', { value: 'hygienist', selected: p.route === 'hygienist' }, ['Hygienist']),
      ]);
      if (p.route) stationSel.value = p.route;
      if (stationChoice.has(p.id)) stationSel.value = stationChoice.get(p.id);
      stationSel.dataset.liveKept = '1';
      stationSel.addEventListener('change', () => stationChoice.set(p.id, stationSel.value));

      const tags = [];
      if (p.preregistered) tags.push(el('span', { class: 'crm-chip crm-chip--prereg', title: 'Pre-registered online' }, ['Pre-reg']));
      if (p.prereg_slot) tags.push(el('span', { class: 'crm-chip crm-chip--slot', title: 'The arrival time chosen on the pre-registration form' }, [icon('calendar', { size: 10 }), slotText(p.prereg_slot)]));
      tags.push(p.consents_ok
        ? el('span', { class: 'crm-chip crm-chip--ok', title: 'Every consent this visit needs is signed' }, [icon('check', { size: 10 }), 'Consents signed'])
        : el('span', { class: 'crm-chip crm-chip--warn', title: 'A required consent is not signed yet' }, ['Consent missing']));
      if (p.on_thinner) tags.push(el('span', { class: 'crm-chip crm-chip--warn', title: 'On a blood thinner' }, ['Thinner']));

      const confirmBtn = el('button', {
        class: 'btn btn--primary btn--sm',
        onClick: async () => {
          confirmBtn.disabled = true;
          try {
            await api.confirmArrival(p.id, stationSel.value || undefined);
            stationChoice.delete(p.id);
            ctx.toast(`${p.first_name} ${p.last_name} is checked in and ready — sent to ${STATION_LABEL[stationSel.value || p.route] || 'their station'}.`, 'success');
            load();
          } catch (e) {
            ctx.toast(e.message, 'error');
            confirmBtn.disabled = false;
          }
        },
      }, [icon('checkCircle', { size: 15 }), 'They’re here — ready to go']);
      // "They're here" refuses an unsigned consent, so the desk has to be able
      // to take one: a patient who reached this list without it was otherwise
      // stuck here with nobody able to send them through.
      // The desk is where a patient is first banded — a kiosk or online
      // check-in leaves with no band — and where a torn one is replaced. The
      // list row lacks what the band prints, so the record is fetched first.
      const bandBtn = el('button', {
        class: 'btn btn--ghost btn--sm', type: 'button',
        onClick: async () => {
          try { printWristband(await api.getPatient(p.id)); } catch (e) { ctx.toast(e.message, 'error'); }
        },
      }, [icon('print', { size: 14 }), confirmed ? 'Reprint wristband' : 'Print wristband']);
      const signBtn = p.consents_ok ? null : el('button', {
        class: 'btn btn--soft btn--sm', type: 'button',
        onClick: () => openDeskConsent(p, p.consents_missing || ['general'], { onSigned: () => load().catch(() => {}) }),
      }, [icon('pen', { size: 15 }), 'Sign consent']);

      return el('div', { class: 'arrival-row' + (p.id === scannedId ? ' arrival-row--scanned' : '') }, [
        el('div', { class: 'arrival-who' }, [
          el('strong', {}, [`${p.last_name}, ${p.first_name}`]),
          el('div', { class: 'subtle small' }, [
            [p.age != null ? `${p.age} yrs` : null, VISIT_LABEL[p.visit_type] || p.complaint || null]
              .filter(Boolean).join(' · ') || '—',
          ]),
          el('div', { class: 'arrival-tags' }, tags),
          // The patient's record, to read and correct at the desk — a
          // misspelt name or a wrong phone number is best caught while the
          // patient is standing here. It opens over the page, so the list's
          // own refresh every 15 seconds cannot close it or lose an edit.
          el('button', {
            class: 'btn btn--ghost btn--sm arrival-info', type: 'button',
            onClick: () => openPatientInfo(p.id, { onChanged: () => load().catch(() => {}) }),
          }, [icon('eye', { size: 14 }), 'View / edit']),
        ]),
        confirmed
          ? el('div', { class: 'arrival-done' }, [
            el('span', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), 'Here']),
            el('div', { class: 'subtle small' }, [STATION_LABEL[p.route] ? `Going to: ${STATION_LABEL[p.route]}` : 'No station set']),
            bandBtn,
          ])
          : el('div', { class: 'arrival-actions' }, [
            el('label', { class: 'field field--inline' }, [
              el('span', { class: 'field-label' }, ['Station']),
              stationSel,
            ]),
            bandBtn,
            signBtn,
            confirmBtn,
          ]),
      ]);
    }

    const who = tab === 'prereg' ? 'pre-registered' : 'desk-registered';
    const emptyText = (confirmed) => (query
      ? 'No match here for “' + query + '”.'
      : (confirmed
        ? `No ${who} patients confirmed yet.`
        : `No ${who} patients waiting — everyone here has been confirmed.`));
    // v0.0.27: the two lists as two cards, the one to work down first and
    // marked as such; the count sits with its title.
    const section = (title, note, list, confirmed) => el('div', { class: `card arrivals-section arrivals-section--${confirmed ? 'here' : 'waiting'}` }, [
      el('div', { class: 'section-title-row' }, [
        el('h2', { class: 'section-title' }, [title]),
        el('span', { class: 'crm-col-count' }, [String(list.length)]),
      ]),
      el('p', { class: 'muted small', style: 'margin:0 0 var(--space-3)' }, [note]),
      list.length
        ? el('div', { class: 'arrival-list' }, list.map((p) => row(p, confirmed)))
        : el('p', { class: 'muted', style: 'margin:0' }, [emptyText(confirmed)]),
    ]);

    function searchCard() {
      return el('div', { class: 'card arrival-search' }, [
        el('label', { class: 'field', style: 'margin:0' }, [
          el('span', { class: 'field-label' }, ['Find a patient']),
          search,
        ]),
        query
          ? el('p', { class: 'muted small', style: 'margin:var(--space-2) 0 0' }, [
            `Showing ${waiting.length + here.length} of ${allWaiting.length + allHere.length}`,
            hiddenBySearch ? ` · ${hiddenBySearch} hidden by the search` : '',
            ' · ',
            el('a', { href: '#', onClick: (e) => { e.preventDefault(); query = ''; search.value = ''; paint(); search.focus(); } }, ['Clear']),
          ])
          : null,
      ]);
    }

    // Keep the caret where the user left it — paint() runs on every keystroke.
    const hadFocus = document.activeElement === search;
    const caret = hadFocus ? search.selectionStart : null;
    // The scan box is kept across repaints too, and so is its cursor.
    const scanHadFocus = !hadFocus && scan.contains(document.activeElement);

    mount(root,
      el('div', { class: 'view-head' }, [
        el('div', {}, [
          el('h1', {}, ['Arrivals']),
          el('p', { class: 'view-sub' }, [
            'Confirm each patient is here before they go through. ',
            el('strong', {}, [event ? event.name : 'No active event']),
            ' · listed A–Z by surname',
          ]),
        ]),
        el('div', { class: 'view-head-actions' }, [
          checkinButton(event, ctx, 'Start patient check-in'),
          regSwitchButton(event, { onChanged: load, closeOnly: true }),
          el('button', { class: 'btn btn--ghost btn--sm', onClick: load }, [icon('refresh', { size: 15 }), 'Refresh']),
        ]),
      ]),
      regClosedBanner(event, { onChanged: load }),
      // The scan box first (a band, or a name, found in whichever list holds
      // the patient); then which list; then the search of that list, under
      // the tabs, where it reads as what it is: a filter of the list below.
      el('div', { class: 'arrivals-find' }, [
        el('div', { class: 'arrivals-find-scan' }, [scan]),
      ]),
      el('div', { class: 'arrival-tabs' }, [
        ['prereg', 'Pre-registered online', 'People who filled the form in before they came'],
        ['walkin', 'Checked in here (kiosk or desk)', 'People who checked in at the clinic today — at the kiosk or with the front desk'],
      ].map(([key, label, hint]) => el('button', {
        class: 'arrival-tab' + (tab === key ? ' is-active' : ''),
        title: hint,
        onClick: () => { tab = key; paint(); },
      }, [
        el('span', { class: 'arrival-tab-label' }, [label]),
        el('span', { class: 'crm-col-count' }, [String(tabCounts[key])]),
      ]))),
      searchCard(),
      section('Waiting to be confirmed', 'Tap “They’re here” when the patient is in front of you. We check their consents and their station at the same time.', waiting, false),
      section('Confirmed here', 'These patients are present and waiting for vitals.', here, true),
    );

    if (hadFocus) { search.focus(); if (caret != null) try { search.setSelectionRange(caret, caret); } catch { /* not supported */ } }
    // The band scanner types into whatever has focus: the scan box takes it
    // back whenever nothing else holds it (the first paint, after a confirm).
    else if (scanHadFocus || !document.activeElement || document.activeElement === document.body) scan.focusInput();
    // Bring the scanned patient into view — on a long list their row is as
    // likely to be off-screen as the name the desk was hunting for.
    const scannedRow = scannedId != null ? root.querySelector('.arrival-row--scanned') : null;
    if (scannedRow) scannedRow.scrollIntoView({ block: 'center' });
  }

  load().catch((e) => ctx.toast(e.message, 'error'));
  // v0.0.26: every 30 seconds rather than 15, and never while the desk is
  // using the screen — typing, choosing a name, a dialog open, or within a few
  // seconds of a tap. The search box above survives a repaint, so a search
  // left in it does not hold the list.
  const timer = setInterval(() => {
    if (!root.isConnected) { clearInterval(timer); return; }
    if (!idleForRefresh(document, Date.now(), { ignore: [search] })) return;
    load().catch(() => {});
  }, 30000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return root;
}

// v0.0.24: "Arriving 9:00 AM" — with the day too when it is not today.
export function slotText(id) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})$/.exec(String(id || ''));
  if (!m) return '';
  const h = Number(m[2]);
  const clock = `${h % 12 || 12}:${m[3]} ${h < 12 ? 'AM' : 'PM'}`;
  const d = new Date(`${m[1]}T12:00:00`);
  const today = new Date();
  const same = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
  return same || isNaN(d) ? `Arriving ${clock}` : `Arriving ${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}, ${clock}`;
}

import { el, mount, modal, clear } from '../dom.js';
import { t } from '../i18n.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { icon } from '../icons.js';
import { STATUS_LABELS } from '../../i18n/dentalLists.js';
import { openPatientInfo } from '../components/patientHistory.js';
import { checkinButton, regSwitchButton, regClosedBanner, registrationClosed, CLOSED_TOAST } from '../components/registrationSwitch.js';
import { arrivedAt, byWait, clockText, waitTimer } from '../waitTimes.js';
import { idleForRefresh } from '../liveRefresh.js';

// The clinic pipeline as visual columns — where every patient physically is,
// live. Computed from each patient's status + route + whether vitals are in.
// 'dentist' is the Dental Triage station (the stored route key never changed).
// After Dental Triage a patient waits for a treatment chair and is then in
// treatment; both have their own column so the floor can see the queue for
// chairs, which is the number a fifteen-chair clinic runs on.
const STAGES = [
  { key: 'checkin', label: 'Checked in', color: 'var(--info)' },
  { key: 'vitals', label: 'Vitals', color: 'var(--accent)' },
  { key: 'hygienist', label: 'Hygienist', color: 'var(--warning)' },
  { key: 'dentist', label: 'Dental Triage', color: 'var(--warning)' },
  { key: 'waiting', label: STATUS_LABELS.treatment_waiting, color: 'var(--info)' },
  { key: 'treatment', label: STATUS_LABELS.in_treatment, color: 'var(--warning)' },
  { key: 'done', label: 'Checked out', color: 'var(--success)' },
];
function stageOf(p) {
  if (p.status === 'completed' || p.status === 'dismissed') return 'done';
  if (p.status === 'treatment_waiting') return p.route === 'hygienist' ? 'hygienist' : 'waiting';
  if (p.status === 'in_treatment') {
    if (p.route === 'hygienist') return 'hygienist';
    // Taken from Treatment Waiting into a chair, or still being examined.
    return p.treatment_waiting_at ? 'treatment' : 'dentist';
  }
  // Waiting for a station sits in that station's column (a "Waiting" chip on
  // the card), not in a "Waiting for provider" column of its own that left
  // the Dental Triage and Hygienist columns empty while both had a queue.
  if (p.status === 'triaged') return p.route === 'hygienist' ? 'hygienist' : 'dentist';
  return p.has_vitals ? 'vitals' : 'checkin'; // checked_in
}
// The KPI tile and journey step for status in_treatment (see statCards).
const WITH_PROVIDER = 'With a provider';
// When does a patient's clinic clock start? When they arrived (waitTimes.js):
// a walk-in at check-in; a patient who pre-registered online — often days
// ahead — when the front desk confirmed them, or else at Vitals. Null while a
// pre-registered patient has not arrived, which leaves the time tags off.
function clockStart(p) {
  return arrivedAt(p);
}
// Best-available timestamp for when the patient entered their CURRENT stage.
function stageEnteredAt(p) {
  const from = arrivedAt(p) || p.created_at;
  if (p.status === 'dismissed') return p.dismissed_at || p.routed_at || p.vitals_at || from;
  // Waiting for a chair, or taken into one from that wait: the clock for this
  // stage starts when Dental Triage handed them on.
  if (p.status === 'treatment_waiting' || (p.status === 'in_treatment' && p.treatment_waiting_at)) return p.treatment_waiting_at || p.routed_at || p.vitals_at || from;
  if (p.status === 'completed') return p.completed_at || p.routed_at || p.vitals_at || from;
  if (p.status === 'in_treatment' || p.status === 'triaged') return p.routed_at || p.vitals_at || from;
  if (!arrivedAt(p)) return null; // pre-reg not arrived — clock not started
  return p.has_vitals ? (p.vitals_at || arrivedAt(p)) : arrivedAt(p); // checked_in
}

// Where the board was scrolled to — sideways, and down each column — kept
// across its reloads and across a live repaint, which builds a new board
// (v0.0.26: each one snapped it back to the first column).
const boardScroll = { left: 0, tops: [] };

export function renderDashboard(ctx) {
  const root = el('div', { class: 'view' });

  async function load() {
    const [stats, event, patients] = await Promise.all([
      api.dashboard(), api.activeEvent(), api.listPatients({}),
    ]);
    store.setEvent(event);

    // Which view each KPI card opens, for the current role (null = not clickable).
    const can = (...r) => store.can(...r);
    function navFor(kind) {
      if (kind === 'vitals') return can('admin', 'emt', 'triage') ? 'emt' : null;
      if (kind === 'ready' || kind === 'waiting' || kind === 'treatment') {
        if (can('admin', 'doctor')) return 'provider';
        if (can('hygienist')) return 'hygienist';
        if (can('emt', 'triage')) return 'emt';
        return null;
      }
      if (kind === 'done') return can('admin', 'checkout') ? 'checkout' : (can('doctor') ? 'records' : null);
      // 'all' → the role's live patient list
      if (store.is('admin')) return 'management';
      if (can('emt', 'triage')) return 'emt';
      if (can('doctor')) return 'provider';
      if (can('hygienist')) return 'hygienist';
      if (can('checkout')) return 'checkout';
      return null;
    }

    // "Checked out" = the board's final column (completed + dismissed), so the
    // KPI tile and the board column always agree.
    const checkedOut = patients.filter((p) => p.status === 'completed' || p.status === 'dismissed').length;
    // Visits that finished: a patient checked out before theirs was (still
    // waiting for a chair, still being seen) left, and is not one of them.
    const finishedVisits = patients.filter((p) => (p.status === 'completed' || p.status === 'dismissed') && !p.left_early_reason).length;
    const statCards = [
      { label: t('dash.total'), value: stats.total, ic: 'users', kind: 'all' },
      { label: t('dash.waiting'), value: stats.waiting_triage, ic: 'syringe', warn: stats.waiting_triage > 0, kind: 'vitals' },
      { label: 'Waiting for a station', value: stats.triaged, ic: 'clipboard', kind: 'ready' },
      // A stats payload from before v0.0.15 has no such count; show 0, not NaN.
      { label: STATUS_LABELS.treatment_waiting, value: stats.treatment_waiting || 0, ic: 'calendar', kind: 'waiting' },
      // Every patient whose status is in_treatment: being examined at Dental
      // Triage, cleaned at the hygienist's chair, or treated after the wait. The
      // board splits those three across its Dental Triage, Hygienist and In
      // treatment columns, so this tile is named for what it counts rather
      // than after one column it would never agree with.
      { label: WITH_PROVIDER, value: stats.in_treatment, ic: 'tooth', kind: 'treatment' },
    ];

    /* ---- Patient journey ----
       Where everyone on the floor is RIGHT NOW, per station — the question a
       clinic lead asks all day and that five separate KPI tiles do not answer.
       Counts are the live occupancy of each stage, not a running total, so they
       sum to the patients currently in the clinic plus those already finished. */
    const journeySteps = [
      { name: 'Registered', n: stats.total, kind: 'all' },
      // The vitals station by the name the sidebar gives it ("Clearance" on
      // MMW's paper forms, which nothing else on screen called it).
      { name: t('nav.emt'), n: stats.waiting_triage, kind: 'vitals' },
      { name: 'Waiting for a station', n: stats.triaged, kind: 'ready' },
      { name: STATUS_LABELS.treatment_waiting, n: stats.treatment_waiting || 0, kind: 'waiting' },
      { name: WITH_PROVIDER, n: stats.in_treatment, kind: 'treatment' },
      { name: 'Checked out', n: checkedOut, kind: 'done' },
    ];
    // The furthest stage that actually has someone in it drives the fill; the
    // bar should reflect how far the clinic has got, not just be decorative.
    const lastActive = journeySteps.reduce((acc, st, i) => (st.n > 0 ? i : acc), 0);
    const fillPct = journeySteps.length > 1 ? (lastActive / (journeySteps.length - 1)) * 100 : 0;

    // The track runs from the centre of the first step to the centre of the
    // last, so its inset depends on how many steps there are.
    const edge = 50 / journeySteps.length;
    const journey = el('div', { class: 'journey' }, [
      el('div', { class: 'journey-title' }, ['Patient journey']),
      el('ol', { class: 'steps', style: `--steps-edge:${edge.toFixed(2)}%` }, [
        el('div', { class: 'steps-fill', style: `width:${(fillPct * (1 - 2 * edge / 100)).toFixed(1)}%` }),
        ...journeySteps.map((st, i) => {
          const cls = 'step'
            + (i < lastActive ? ' step--done' : '')
            + (i === lastActive ? ' step--now' : '')
            + (st.n === 0 ? ' step--empty' : '');
          const target = navFor(st.kind);
          const kids = [
            el('span', { class: 'step-dot' }),
            el('span', { class: 'step-name' }, [st.name]),
            el('span', { class: 'step-n' }, [String(st.n)]),
          ];
          return target
            ? el('li', { class: cls }, [el('button', {
                class: 'step-btn', title: `Open ${st.name}`, onClick: () => ctx.navigate(target),
              }, kids)])
            : el('li', { class: cls }, kids);
        }),
      ]),
    ]);

    /* ---- Completion ring ----
       Same number the "Visits finished" reporting uses, drawn rather than
       written: at a glance across a room it reads faster than a percentage. */
    const finishedPct = stats.total ? Math.round((finishedVisits / stats.total) * 100) : 0;
    const R = 19, CIRC = 2 * Math.PI * R;
    const ringSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    ringSvg.setAttribute('viewBox', '0 0 44 44');
    ringSvg.setAttribute('class', 'ring');
    ringSvg.setAttribute('aria-hidden', 'true');
    for (const [cls, pct] of [['ring-bg', 1], ['ring-fg', finishedPct / 100]]) {
      const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c.setAttribute('class', cls); c.setAttribute('cx', '22'); c.setAttribute('cy', '22'); c.setAttribute('r', String(R));
      if (cls === 'ring-fg') {
        c.setAttribute('stroke-dasharray', String(CIRC));
        c.setAttribute('stroke-dashoffset', String(CIRC * (1 - pct)));
      }
      ringSvg.append(c);
    }
    const ringKids = [
      el('div', { class: 'ring-text' }, [
        el('div', { class: 'stat-value' }, [`${finishedPct}%`]),
        el('div', { class: 'stat-label' }, ['Visits finished']),
      ]),
      el('div', { class: 'ring-wrap' }, [ringSvg, el('div', { class: 'ring-label' }, [String(finishedVisits)])]),
    ];
    const ringTarget = navFor('done');
    const ringCard = ringTarget
      ? el('button', { class: 'stat-card stat-card--ring stat-card--link', title: `${finishedVisits} of ${stats.total} visits finished`, onClick: () => ctx.navigate(ringTarget) }, ringKids)
      : el('div', { class: 'stat-card stat-card--ring', title: `${finishedVisits} of ${stats.total} visits finished` }, ringKids);

    // Route "open" to a view the current role may actually see.
    function openByStatus(p) {
      // The front desk has no station screen to open a record in, and a toast
      // saying where the patient is was all it used to get. It gets the
      // patient's own information to read and correct, as at Arrivals.
      if (store.is('registration')) { openPatientInfo(p.id); return; }
      const go = (view) => ctx.navigate(view, { id: p.id });
      const canEmt = store.can('admin', 'emt', 'triage');
      const canRecords = store.can('admin', 'doctor', 'checkout');
      if (p.status === 'checked_in') {
        if (canEmt) go('emt');
        else if (canRecords) go('records');
        else ctx.toast('This patient is waiting for vitals at the EMT station.', 'info');
      } else if (p.status === 'triaged' || p.status === 'treatment_waiting' || p.status === 'in_treatment') {
        // Still with a provider — including waiting for a treatment chair,
        // which must never open Check-Out.
        // v0.0.26: a patient sent to the hygienist opens on the Cleanings
        // screen, where a cleaning is finished. Opened at Dental Triage, the
        // chart's next step asked for a treatment the patient did not need.
        if (p.route === 'hygienist' && store.can('admin', 'hygienist')) go('hygienist');
        else if (store.can('admin', 'doctor')) go('provider');
        else if (store.can('admin', 'hygienist')) go('hygienist');
        else if (canEmt) go('emt');
        else if (canRecords) go('records');
        else ctx.toast('This patient is with a treatment provider.', 'info');
      } else {
        if (store.can('admin', 'checkout')) go('checkout');
        else if (canRecords) go('records');
        else if (store.can('admin', 'doctor')) go('provider');
        else ctx.toast('This visit is finished — check-out has the record.', 'info');
      }
    }

    // Returning patient: search anyone seen before and start a fresh visit that
    // carries over their details (no re-typing a whole new patient).
    function returningPatient() {
      return new Promise((resolve) => {
        const overlay = el('div', { class: 'modal-overlay' });
        const card = el('div', { class: 'modal-card' });
        const done = (v) => { overlay.remove(); resolve(v); };
        const input = el('input', { class: 'input', placeholder: 'Search name, phone, or date of birth…' });
        const results = el('div', { class: 'lookup-results' });
        let timer = null;
        async function search() {
          const term = input.value.trim();
          clear(results);
          if (term.length < 2) { results.append(el('p', { class: 'subtle small', style: 'margin:8px 0 0' }, ['Type at least 2 characters to search.'])); return; }
          let list = [];
          try { list = await api.searchAll(term); } catch (err) { results.append(el('p', { class: 'subtle small' }, [err.message])); return; }
          if (!list.length) { results.append(el('p', { class: 'subtle small', style: 'margin:8px 0 0' }, ['No match. Use “Start patient check-in” for a brand-new patient.'])); return; }
          list.slice(0, 12).forEach((p) => {
            results.append(el('div', { class: 'lookup-row' }, [
              el('div', { style: 'min-width:0' }, [
                el('strong', {}, [`${p.last_name}, ${p.first_name}`]),
                el('div', { class: 'subtle small' }, [`${p.dob ? 'DOB ' + p.dob + ' · ' : ''}${p.event_name || ''}`]),
              ]),
              el('button', { class: 'btn btn--primary btn--sm', onClick: async (ev) => {
                // Kept before the await: currentTarget is null once the event is over.
                const btn = ev.currentTarget;
                btn.disabled = true;
                try { const np = await api.newVisit(p.id); ctx.toast(`New visit started for ${np.first_name} ${np.last_name}`, 'success'); done(true); load(); }
                catch (err) { ctx.toast(err.message, 'error'); btn.disabled = false; }
              } }, ['Start new visit']),
            ]));
          });
        }
        input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(search, 250); });
        card.append(
          el('h3', { class: 'modal-title' }, ['Returning patient — look up']),
          el('div', { class: 'modal-body' }, [
            el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['Find someone seen before and start a fresh visit — their details carry over so you don’t re-type everything.']),
            input, results,
          ]),
          el('div', { class: 'modal-actions' }, [el('button', { class: 'btn btn--ghost', type: 'button', onClick: () => done(false) }, ['Close'])]),
        );
        overlay.append(card);
        overlay.addEventListener('click', (ev) => { if (ev.target === overlay) done(false); });
        document.body.append(overlay);
        setTimeout(() => input.focus(), 0);
      });
    }

    // ---- Live CRM board ----
    const groups = {}; STAGES.forEach((s) => { groups[s.key] = []; });
    patients.forEach((p) => { groups[stageOf(p)].push(p); });
    // v0.0.26: each column longest wait first — the top goes next — where it
    // was newest check-in first, and a new arrival pushed everyone down.
    // The last column: those still waiting for check-out first, the longest
    // wait at the top; then those who have left, the most recent first.
    STAGES.forEach((s) => {
      if (s.key === 'done') {
        const t = (p) => { const v = new Date(p.dismissed_at || p.completed_at || 0).getTime(); return isNaN(v) ? 0 : v; };
        const all = groups[s.key];
        groups[s.key] = [
          ...all.filter((p) => p.status === 'completed').sort(byWait(stageEnteredAt)),
          ...all.filter((p) => p.status !== 'completed').sort((a, b) => t(b) - t(a)),
        ];
      } else groups[s.key].sort(byWait(stageEnteredAt));
    });

    const crmCard = (p) => {
      const foot = [];
      if (p.preregistered) foot.push(el('span', { class: 'crm-chip crm-chip--prereg', title: 'Pre-registered online — confirm arrival' }, ['Pre-reg']));
      // Confirmed present by the front desk (Arrivals), so the floor can tell a
      // patient who is actually here from one who has only checked in on paper.
      if (p.status === 'checked_in' && p.arrived_at) foot.push(el('span', { class: 'crm-chip crm-chip--ok', title: 'Front desk confirmed this patient is here' }, [icon('check', { size: 10 }), 'Here']));
      if (p.status === 'dismissed' && p.left_early_reason) foot.push(el('span', { class: 'crm-chip crm-chip--warn', title: `Checked out before the visit was finished — ${p.left_early_reason}` }, [icon('alert', { size: 10 }), 'Left early']));
      else if (p.status === 'dismissed') foot.push(el('span', { class: 'crm-chip crm-chip--left', title: 'Checked out — the patient has left' }, [icon('check', { size: 10 }), 'Left']));
      // Two time tags: when they arrived with the total time since, and the
      // time at the current stage — both counting on screen (waitTimes.js).
      // A pre-registered patient's clock starts when they arrive, so both are
      // left off (clockStart/stageEnteredAt return null) until then.
      const endIso = p.status === 'dismissed' ? p.dismissed_at : null;
      const start = clockStart(p);
      const stageFrom = stageEnteredAt(p);
      if (start) {
        foot.push(el('span', { class: 'crm-chip crm-chip--arrived', title: `Arrived ${clockText(start)} — total time in the clinic` }, [
          icon('calendar', { size: 10 }), `${clockText(start)} · `, waitTimer(start, { suffix: ' total', until: endIso }),
        ]));
      }
      // Nothing records the moment a patient leaves Treatment Waiting for a
      // chair, so the In treatment column's clock runs from when Dental Triage
      // parked them — the wait included — and says so rather than "here".
      const sinceTriage = stageOf(p) === 'treatment';
      if (stageFrom) {
        foot.push(el('span', {
          class: 'crm-chip crm-chip--stage',
          title: sinceTriage ? 'Time since Dental Triage moved them to Treatment waiting, the wait for a chair included' : 'Time at this stage',
        }, [waitTimer(stageFrom, { suffix: sinceTriage ? ' since triage' : ' here', until: endIso })]));
      }
      if (p.on_thinner) foot.push(el('span', { class: 'crm-chip crm-chip--warn', title: 'On blood thinner — verify before extraction' }, ['Thinner']));
      if (p.unsigned) foot.push(el('span', { class: 'crm-chip crm-chip--warn', title: 'Completed without the provider\'s signature — sign it on the chart' }, [icon('pen', { size: 10 }), 'Not signed']));
      if (p.status === 'triaged') foot.unshift(el('span', { class: 'crm-chip crm-chip--wait', title: patientStatusLabel(p.status, p) }, ['Waiting']));
      return el('button', { class: 'crm-card', onClick: () => openByStatus(p) }, [
        el('div', { class: 'crm-card-top' }, [
          el('strong', { class: 'crm-card-name' }, [`${p.last_name}, ${p.first_name}`]),
          (p.flags && p.flags.length) ? el('span', { class: 'flag-dot', title: `${p.flags.length} medical flag(s)` }, [icon('flag', { size: 11 }), String(p.flags.length)]) : null,
        ]),
        el('div', { class: 'crm-card-meta' }, [`${p.age != null ? p.age + ' yrs' : ''}${p.complaint ? (p.age != null ? ' · ' : '') + p.complaint : ''}` || '—']),
        foot.length ? el('div', { class: 'crm-card-foot' }, foot) : null,
      ]);
    };
    const board = el('div', { class: 'crm-board' }, STAGES.map((s) => el('div', { class: 'crm-col' }, [
      el('div', { class: 'crm-col-head' }, [
        el('span', { class: 'crm-col-dot', style: `background:${s.color}` }),
        el('span', { class: 'crm-col-label' }, [s.label]),
        el('span', { class: 'crm-col-count' }, [String(groups[s.key].length)]),
      ]),
      el('div', { class: 'crm-col-body' }, groups[s.key].length ? groups[s.key].map(crmCard) : [el('div', { class: 'crm-empty' }, ['No patients here.'])]),
    ])));

    // The board scrolls sideways and each column down: kept across a reload,
    // which rebuilds them (v0.0.26 — it snapped back to the first column).
    const oldBoard = root.querySelector('.crm-board');
    if (oldBoard) {
      boardScroll.left = oldBoard.scrollLeft;
      boardScroll.tops = Array.from(oldBoard.querySelectorAll('.crm-col-body')).map((c) => c.scrollTop);
    }
    // mount() clears + skips null children.
    mount(root,
      el('div', { class: 'view-head' }, [
        el('div', {}, [
          el('div', {
            style: 'font-size:var(--fs-2xs); letter-spacing:var(--tracking-eyebrow); text-transform:uppercase; font-weight:var(--fw-semibold); color:var(--accent-text); margin-bottom:var(--space-1);',
          }, ['Mission Minded Worldwide']),
          el('h1', {}, [t('dash.title')]),
          el('p', { class: 'view-sub' }, [
            event ? `${t('dash.event')}: ` : '',
            el('strong', {}, [event ? event.name : t('dash.noEvent')]),
            event && event.location ? ` · ${event.location}` : '',
          ]),
        ]),
        el('div', { class: 'view-head-actions' }, [
          checkinButton(event, ctx, t('dash.startCheckin')),
          regSwitchButton(event, { onChanged: load, closeOnly: true }),
          can('admin', 'registration', 'triage', 'emt', 'doctor')
            ? el('button', { class: 'btn btn--ghost reg-returning', title: 'Look up a patient who has been seen before and start a new visit',
              // v0.0.25: no new visit while registration is closed — said here, not after the search.
              onClick: () => (registrationClosed(event) ? ctx.toast(CLOSED_TOAST, 'error') : returningPatient()) }, [icon('search', { size: 15 }), 'Returning patient']) : null,
          el('button', { class: 'btn btn--ghost btn--sm', onClick: load }, [icon('refresh', { size: 15 }), 'Refresh']),
        ]),
      ]),
      // v0.0.25: registration closed for this clinic, said at the top.
      regClosedBanner(event, { onChanged: load }),

      // Clickable KPI cards — each opens its stage's station.
      el('div', { class: 'stat-row' }, statCards.map((s) => {
        const target = navFor(s.kind);
        const kids = [
          el('div', { class: 'stat-head' }, [icon(s.ic, { size: 16 })]),
          el('div', { class: 'stat-value' + (s.warn ? ' stat-value--warn' : '') }, [String(s.value)]),
          el('div', { class: 'stat-label' }, [s.label]),
        ];
        return target
          ? el('button', { class: 'stat-card stat-card--link', title: `Open ${s.label}`, onClick: () => ctx.navigate(target) }, kids)
          : el('div', { class: 'stat-card' }, kids);
      }).concat([ringCard])),

      journey,

      el('div', { class: 'section-title-row' }, [
        el('h2', { class: 'section-title' }, ['Patient flow']),
        el('div', { class: 'board-head-right' }, [
          el('span', { class: 'subtle small board-order-note' }, ['Longest wait at the top of each column — the top goes next.']),
          el('span', { class: 'live-badge' }, [el('span', { class: 'dot' }), 'Live']),
        ]),
      ]),
      el('div', { class: 'card crm-card-wrap' }, [board]),
      !patients.length ? el('p', { class: 'muted', style: 'margin-top:10px' }, ['No patients checked in yet — tap “Start patient check-in” to begin.']) : null,
    );
    board.scrollLeft = boardScroll.left;
    board.addEventListener('scroll', () => { boardScroll.left = board.scrollLeft; }, { passive: true });
    board.querySelectorAll('.crm-col-body').forEach((c, i) => {
      if (boardScroll.tops[i]) c.scrollTop = boardScroll.tops[i];
      c.addEventListener('scroll', () => { boardScroll.tops[i] = c.scrollTop; }, { passive: true });
    });
  }

  load().catch((e) => ctx.toast(e.message, 'error'));
  // Live refresh so the board reflects where patients are without a manual reload.
  // unref() keeps this from holding the process open in the test harness.
  // v0.0.26: once a minute, and only when nobody is using the screen — a sync
  // from another station repaints it too (app.js), and the two together made
  // the board jump every few seconds. The time tags count on by themselves.
  const timer = setInterval(() => {
    if (!root.isConnected) { clearInterval(timer); return; }
    if (!idleForRefresh(document)) return;
    load().catch(() => {});
  }, 60000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return root;
}

// Labels come from the one status map every screen and export shares.
// Where the patient is, named by station. "Waiting for provider" covered both
// the Dental Triage queue and the hygienist's, so the board and the queues
// could not say which station a patient was waiting for. With the patient (a
// list row or a full record) the label names it; without, the status's own.
export function patientStatusLabel(status, p = null) {
  const route = p ? (p.route || (p.triage && p.triage.route) || null) : null;
  const waited = p ? (p.treatment_waiting_at || (p.triage && p.triage.treatment_waiting_at) || null) : null;
  if (status === 'triaged' && route) {
    return { dentist: 'Waiting for Dental Triage', hygienist: 'Waiting for the hygienist', both: 'Waiting for Dental Triage + hygienist' }[route] || STATUS_LABELS.triaged;
  }
  if (status === 'in_treatment' && route) {
    if (route === 'hygienist') return 'With the hygienist';
    return waited ? STATUS_LABELS.in_treatment : 'At Dental Triage';
  }
  return STATUS_LABELS[status] || status;
}

export function statusPill(status, p = null) {
  const cls = {
    checked_in: 'pill--info',
    triaged: 'pill--info',
    treatment_waiting: 'pill--purple',
    in_treatment: 'pill--warning',
    completed: 'pill--success',
    dismissed: 'pill--neutral',
  }[status] || 'pill--neutral';
  return el('span', { class: `pill ${cls}` }, [el('span', { class: 'pill-dot' }), patientStatusLabel(status, p)]);
}

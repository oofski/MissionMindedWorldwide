import { el, clear, mount, toast, modal } from '../dom.js';
import { t, ANESTHETICS } from '../i18n.js';
import { api } from '../api.js';
import { icon } from '../icons.js';
import { SignaturePad } from '../components/signature.js';
import { Odontogram } from '../components/odontogram.js';
import { patientInfoPanel, incompleteBanner, historyReviewText } from '../components/patientHistory.js';
import { lockBanner } from '../components/recordLock.js';
import { clinicalFlags, medicalDisplay } from '../medicalHistory.js';
import { sortedByWait, waitCell, waitOrderNote } from '../waitTimes.js';
import { store } from '../store.js';
import { statusPill } from './dashboard.js';
import { bloodThinnerStatus, bloodThinnerText, bpStatus } from '../medFlags.js';
import { scanBox } from '../components/wristband.js';
import { chartSteps, foldCard, recordedText } from '../components/chartLayout.js';
import { chipGrid } from '../forms.js';
import {
  SURFACES, LEGACY_SURFACE_COUNTS, surfaceList, toothList, ANES_SITES, DENTAL_REFERRAL_TO, REFERRAL_URGENCY,
  ROW_STATUS, isFutureRow, thisVisitRows,
} from '../../i18n/dentalLists.js';

// The largest X-ray image kept, as a data URL (see toJpegDataUrl).
const XRAY_MAX_CHARS = 1400000;

const QUADRANTS = [['UR', 'UR'], ['UL', 'UL'], ['LR', 'LR'], ['LL', 'LL']];
const fmtWhen = (ts) => { if (!ts) return ''; const d = new Date(ts); return isNaN(d) ? String(ts) : d.toLocaleString(); };

const EXTRACTION_TYPES = [
  ['simple', 'Simple'], ['impact_soft', 'Impact soft tissue'], ['impact_bony', 'Impact part bony'],
  ['surgical', 'Surgical'], ['root_tip', 'Root tip'],
];
const CLEANING_OPTS = [
  ['adult_prophy', 'Adult prophy'], ['adult_fluoride', 'Adult fluoride'], ['gross_debridement', 'Gross debridement'],
  ['quad_deep_scaling', 'Quadrant deep scaling'], ['sealant', 'Sealant'], ['ohi', 'Oral hygiene instruction'],
];

// v0.0.24: what a patient waiting for a chair needs this visit — from the
// fillings and extractions Dental Triage planned (rows for a future visit
// left out), so the floor lead can send patients to the right chair.
export function needsLabel(n) {
  if (!n) return '';
  const parts = [n.filling ? 'Filling' : null, n.extraction ? 'Extraction' : null].filter(Boolean);
  if (!parts.length && n.other) parts.push('Other procedure');
  return parts.join(' + ');
}
// The Treatment waiting filter: 'all', 'filling' or 'extraction'. A patient
// who needs both shows under each.
export function matchesNeed(p, filter) {
  if (!filter || filter === 'all') return true;
  return !!(p && p.needs && p.needs[filter]);
}
// First in, first out: the order patients were moved to Treatment Waiting.
export function byWaitingOrder(list) {
  const at = (p) => { const t = new Date(p.treatment_waiting_at || p.created_at || 0).getTime(); return isNaN(t) ? 0 : t; };
  return [...list].sort((a, b) => at(a) - at(b) || String(a.last_name || '').localeCompare(String(b.last_name || '')));
}
let waitFilter = 'all';

export function renderProvider(ctx, params = {}) {
  const root = el('div', { class: 'view' });
  if (params.id) detail(params.id); else queue();
  return root;

  async function queue() {
    ctx.setDetail && ctx.setDetail(false);
    const patients = await api.listPatients({});
    const ready = patients.filter((p) => ['triaged', 'treatment_waiting', 'in_treatment'].includes(p.status));
    // EMT routing: 'dentist' (the Dental Triage station — the stored key never
    // changed) and 'both' belong here; route null = legacy rows (pre-routing
    // data) which default to Dental Triage. Patients routed only to the
    // hygienist wait in a collapsed list below — they may come back later.
    const atDental = (p) => p.route === 'dentist' || p.route === 'both' || p.route == null;
    // Three stages at this station, each its own list so nobody is lost in a
    // long mixed one — v0.0.26: longest wait first, the top going next (they
    // were A–Z, and nobody could tell who had waited longest):
    //  - Dental Triage: signed off by Vitals and waiting to be examined, or
    //    being examined now (a progress save that was never parked);
    //  - Treatment waiting: examined and parked for a treatment chair;
    //  - In treatment: a treating dentist has taken them from that queue.
    // "Being examined" and "In treatment" are both status in_treatment; the
    // Treatment Waiting stamp is what tells the chair apart from triage.
    // Waiting to be examined first, longest wait at the top and numbered —
    // the next to call; then those being examined now, who are not waiting.
    const triageWaiting = sortedByWait(ready.filter((p) => atDental(p) && p.status === 'triaged'));
    const triageQueue = [...triageWaiting,
      ...sortedByWait(ready.filter((p) => atDental(p) && p.status === 'in_treatment' && !p.treatment_waiting_at))];
    // In the order they were moved there — the next patient for a chair is
    // the one at the top — not A–Z.
    const waitingQueue = byWaitingOrder(ready.filter((p) => atDental(p) && p.status === 'treatment_waiting'));
    const treatingQueue = sortedByWait(ready.filter((p) => atDental(p) && p.status === 'in_treatment' && p.treatment_waiting_at));
    const atHygienist = sortedByWait(ready.filter((p) => p.route === 'hygienist'));
    // The pill says where the patient is at this station. In the Dental Triage
    // list, in_treatment means being examined there; "In treatment" is what
    // the chair list says, and the same words in both lists read as the
    // patient being in two places. Only the label differs — the status is
    // the same in_treatment either way.
    const stagePill = (p, list) => (list === triageQueue && p.status === 'in_treatment'
      ? el('span', { class: 'pill pill--warning' }, [el('span', { class: 'pill-dot' }), 'Being examined'])
      : statusPill(p.status, p));
    const needsCell = (p) => {
      const label = needsLabel(p.needs);
      return el('td', { class: 'tx-needs' }, [label
        ? el('span', { class: 'pill ' + (p.needs.extraction ? 'pill--warning' : 'pill--info') }, [label])
        : el('span', { class: 'subtle small' }, ['Not planned'])]);
    };
    const row = (p, list, opts = {}) => el('tr', {}, [
      opts.order ? el('td', { class: 'num queue-pos' }, [opts.rank ? opts.rank(p) : String(list.indexOf(p) + 1)]) : null,
      el('td', {}, [el('strong', {}, [`${p.last_name}, ${p.first_name}`]),
        p.on_thinner ? el('span', { class: 'pill pill--danger', style: 'margin-left:8px' }, ['Blood thinner']) : null,
        (p.flags && p.flags.length) ? flagDot(p.flags.length) : null]),
      el('td', { class: 'num' }, [p.age != null ? String(p.age) : '—']),
      el('td', {}, [p.complaint || '—']),
      el('td', {}, [p.assigned_to || '—']),
      opts.needs ? needsCell(p) : null,
      // When they arrived, and how long they have waited in this line — for a
      // chair, the number the floor lead balances fifteen chairs against.
      el('td', { class: 'wait-col' }, [opts.wait ? opts.wait(p) : waitCell(p)]),
      el('td', {}, [stagePill(p, list)]),
      el('td', {}, [chevronBtn('Open', () => detail(p.id))]),
    ]);
    const table = (list, emptyMsg, opts = {}) => {
      const heads = [opts.order ? '#' : null, 'Patient', 'Age', 'Complaint', 'Chair', opts.needs ? 'Treatment' : null, 'Waiting', 'Status', ''].filter((h) => h !== null);
      const shown = opts.shown || list;
      return el('div', { class: 'data-table-wrap' }, [
        el('table', { class: 'data-table' }, [
          el('thead', {}, [el('tr', {}, heads.map((h) => el('th', {}, [h])))]),
          el('tbody', {}, shown.length ? shown.map((p) => row(p, list, opts)) : [el('tr', {}, [el('td', { colspan: heads.length, class: 'empty' }, [emptyMsg])])]),
        ]),
      ]);
    };
    const listCard = (ic, title, list, emptyMsg, opts = {}) => el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [icon(ic, { size: 15 }), `${title} (${list.length})`]),
      list.length > (opts.noteMin != null ? opts.noteMin : 1) && opts.note !== false ? waitOrderNote(opts.note) : null,
      table(list, emptyMsg, opts),
    ]);
    // Treatment waiting: numbered in arrival order, with what each patient
    // needs and a filter (e.g. only extractions, for an oral-surgery chair).
    // The number is the patient's place in the whole queue, filtered or not.
    const nNeed = (k) => waitingQueue.filter((p) => matchesNeed(p, k)).length;
    const filterChip = (key, label) => el('button', {
      type: 'button', class: 'chip-btn' + (waitFilter === key ? ' chip-btn--on' : ''), 'data-need-filter': key,
      'aria-pressed': String(waitFilter === key),
      onClick: () => { waitFilter = key; queue(); },
    }, [`${label} (${key === 'all' ? waitingQueue.length : nNeed(key)})`]);
    const waitingShown = waitingQueue.filter((p) => matchesNeed(p, waitFilter));
    const waitingCard = el('div', { class: 'card waiting-card' }, [
      el('div', { class: 'card-title' }, [icon('calendar', { size: 15 }), `Treatment waiting (${waitingQueue.length})`]),
      el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['In the order they were moved here — the next patient for a chair is number 1. Treatment is what Dental Triage planned for this visit.']),
      waitingQueue.length ? el('div', { class: 'chip-row need-filter', style: 'margin-bottom:10px' }, [
        filterChip('all', 'All'), filterChip('filling', 'Fillings'), filterChip('extraction', 'Extractions'),
      ]) : null,
      table(waitingQueue, waitingQueue.length
        ? `Nobody waiting needs ${waitFilter === 'filling' ? 'a filling' : 'an extraction'} — choose All to see everyone.`
        : 'Nobody is waiting for a treatment chair — Dental Triage moves patients here once they have been examined.',
      { order: true, needs: true, shown: waitingShown }),
    ]);
    mount(root,
      el('div', { class: 'view-head' }, [
        el('div', {}, [el('h1', {}, [t('nav.provider')]), el('p', { class: 'view-sub' }, [`${triageQueue.length} in the Dental Triage queue · ${waitingQueue.length} waiting for a treatment chair · ${treatingQueue.length} in treatment — patients arrive here once the EMT station records vitals and routes them`])]),
        ghostBtn('refresh', 'Refresh', queue),
      ]),
      el('div', { style: 'margin-bottom:var(--space-4)' }, [scanBox({ onFound: (pt) => detail(pt.id) })]),
      listCard('clipboard', 'Dental Triage', triageQueue, 'No patients in the Dental Triage queue yet — the EMT station sends patients here after vitals.', {
        order: true,
        note: triageWaiting.length > 1 ? undefined : false,
        rank: (p) => (p.status === 'triaged' ? String(triageWaiting.indexOf(p) + 1) : ''),
        wait: (p) => (p.status === 'triaged' ? waitCell(p) : waitCell(p, { timer: false, seen: 'Being examined' })),
      }),
      waitingCard,
      // Nothing records when a patient sits down in a chair: the clock runs
      // from when Dental Triage parked them, and says so (as the board does).
      listCard('tooth', 'In treatment', treatingQueue, 'Nobody is in a treatment chair yet.', {
        needs: true,
        noteMin: 0,
        note: 'Earliest moved from Dental Triage first. The time is since Dental Triage moved them to Treatment waiting.',
        wait: (p) => waitCell(p, { suffix: ' since triage', tone: false }),
      }),
      atHygienist.length ? el('details', { class: 'collapse' }, [
        el('summary', {}, [`At the hygienist (${atHygienist.length})`]),
        el('div', { class: 'collapse-body' }, [table(atHygienist, '')]),
      ]) : null,
    );
  }

  async function detail(id) {
    ctx.setDetail && ctx.setDetail(true);
    // Three independent reads that used to run back to back, so opening a chart
    // cost three round-trips before a single pixel was painted. They do not
    // depend on each other; the history is optional and must not block the rest.
    const [p, initialXrays, priorVisits] = await Promise.all([
      api.getPatient(id),
      api.listXrays(id),
      api.patientHistory(id).catch(() => []),
    ]);
    const tr = p.triage || {};
    const tx = p.treatment || {};
    const locked = tx.locked;
    // D2: shared tooth-number datalist so providers can quick-pick a tooth
    // (permanent 1–32 + primary A–T) instead of typing it.
    const TEETH_LIST_ID = 'tooth-quickpick-list';
    const teethDatalist = el('datalist', { id: TEETH_LIST_ID },
      [...Array.from({ length: 32 }, (_, i) => String(i + 1)), ...'ABCDEFGHIJKLMNOPQRST'.split('')]
        .map((n) => el('option', { value: n })));
    let xrays = initialXrays;

    // medical flags — one rule, shared with every other reader of the history
    // (medicalHistory.js): flagged conditions and "Unsure: …" ones, pregnancy,
    // every allergy including a typed-in one, and an allergy answer of Unsure.
    // Blood thinners get their own dedicated danger banner + vitals-strip line,
    // so that condition is left out here rather than said three ways.
    // Recomputed when the history is corrected from this chart (the patient
    // panel below), so the banner — and the flags saved with the chart — follow it.
    let flags = clinicalFlags(p.medical_history);
    // F12: blood-thinner detection — combine the EMT-confirmed triage answer
    // (triage.blood_thinner) with medication auto-detection so the danger banner
    // reflects both, not just the medication list (v1.2 bugfix).
    let thinnerStatus = bloodThinnerStatus(p);
    // An administrator unlocked this finished visit so it can be corrected: the
    // sign-off panel offers the amendment and the re-lock instead of the
    // usual "finish the visit" actions.
    const amending = !!(p.lock && p.lock.amending);
    // Where the patient is in the visit: at Dental Triage — waiting to be
    // examined, or being examined — and not yet handed to a treatment chair;
    // or at, or waiting for, a chair. It decides which action leads.
    const atTriage = p.status === 'triaged' || (p.status === 'in_treatment' && !tr.treatment_waiting_at);

    /* ---------- EMT vitals + routing strip (read-only) ---------- */
    // Compact one-line summary of what the EMT station recorded before sending
    // the patient here. Rendered only when vitals or a route exist.
    function vitalsStrip() {
      const hasVitals = tr.bp_systolic != null || tr.bp_diastolic != null || tr.heart_rate != null || tr.glucose != null || tr.respiration != null;
      if (!hasVitals && !tr.route) return null;
      // BP renders as its own element so a hypertensive-crisis reading (systolic
      // over 180 or diastolic over 100) shows RED here, same as the EMT screen.
      const bp = bpStatus(tr.bp_systolic, tr.bp_diastolic);
      const bpEl = (tr.bp_systolic != null || tr.bp_diastolic != null)
        ? el('span', { class: bp.high ? 'pill pill--danger' : 'small' }, [
            bp.high ? el('span', { class: 'pill-dot' }) : null,
            `BP ${tr.bp_systolic != null ? tr.bp_systolic : '—'}/${tr.bp_diastolic != null ? tr.bp_diastolic : '—'}${bp.high ? ' — HIGH' : ''}`,
          ])
        : null;
      // Any BP re-checks the EMT recorded (shown red if still high).
      const recheckEls = (Array.isArray(tr.bp_rechecks) ? tr.bp_rechecks : []).map((r) => {
        const st = bpStatus(r.bp_systolic, r.bp_diastolic);
        return el('span', { class: st.high ? 'pill pill--danger' : 'small' }, [
          st.high ? el('span', { class: 'pill-dot' }) : null,
          `re-check ${r.bp_systolic != null ? r.bp_systolic : '—'}/${r.bp_diastolic != null ? r.bp_diastolic : '—'}${st.high ? ' — HIGH' : ''}`,
        ]);
      });
      const rest = [];
      if (tr.heart_rate != null) rest.push(`HR ${tr.heart_rate}`);
      // Blood sugar and respiration, recorded at Vitals like the rest.
      if (tr.glucose != null) rest.push(`BS ${tr.glucose} mg/dL`);
      if (tr.respiration != null) rest.push(`RESP ${tr.respiration}/min`);
      if (p.vitals_by_name) rest.push(`recorded by ${p.vitals_by_name}`);
      // Blood-thinner wording comes from the ONE shared helper so it always
      // matches the danger banner and every other screen (no "No" vs "Yes" mismatch).
      const bt = bloodThinnerText(p);
      return el('div', { class: 'card', style: 'display:flex;flex-wrap:wrap;align-items:center;gap:var(--space-2) var(--space-3);padding:var(--space-3) var(--space-4)' }, [
        icon('syringe', { size: 14 }),
        bpEl,
        ...recheckEls,
        rest.length ? el('span', { class: 'small' }, [rest.join(' · ')]) : null,
        el('span', { class: bt.level === 'danger' ? 'pill pill--danger' : 'subtle small' }, [bt.text]),
        tr.route ? el('span', { class: 'subtle small' }, [p.routed_by_name ? `Sent here by ${p.routed_by_name}` : 'Routed by the EMT station']) : null,
      ]);
    }

    /* ---------- Visit row (paper: top of sheet) ---------- */
    const complaint = input(tr.complaint || p.dental_history.reason || '', 'Chief complaint', locked);
    const triageNotes = textarea(tr.notes || '', 'Triage notes', 2, locked);
    // Number of X-rays TAKEN, typed by the dentist. Not the images uploaded
    // (xray_count, recounted on every upload), which is shown beside it. It
    // replaces the old "X-ray station #": a station number recorded on older
    // visits is kept and shown read-only, never read as a count.
    const xraysTaken = el('input', {
      class: 'input input--sm num', type: 'number', min: '0', max: '99', step: '1', inputmode: 'numeric',
      placeholder: '0', value: tr.xrays_taken != null ? String(tr.xrays_taken) : '',
    });
    if (locked) xraysTaken.disabled = true;
    const xrayCountEl = el('span', { class: 'xray-count-badge' }, [icon('xray', { size: 16 }), el('span', {}, [String(xrays.length)])]);

    /* ---------- Odontogram (the mouth) — click a tooth to tag + note ---------- */
    const odo = Odontogram({
      mode: 'adult',
      teeth: initialTeeth(tx, tr),
      // Doctor's odontogram offers only the doctor's services; cleaning is the
      // hygienist's job (still available in the collapsed Cleaning panel).
      txOptions: ['filling', 'extraction'],
      onTag: (id, d) => { if (!locked) syncToothToRows(id, d); },
      // A tooth left for a future visit stays a tooth of concern while its row
      // is there (refreshMarks puts it back), as it is when the chart reopens.
      onUntag: (id) => { if (!locked) { removeAutoRows(id); refreshMarks(); } },
    });

    // When a tooth is tagged in the odontogram, fill the matching list row.
    function syncToothToRows(id, d) {
      removeAutoRows(id, d.tx);
      if (d.tx === 'filling') {
        const existing = findRow(fillingRows, id) || futureToToday(fillingRows, id);
        if (existing) { setRowNote(existing, d.note); } else { addFilling({ tooth: id, note: d.note }, true); }
      } else if (d.tx === 'extraction') {
        const existing = findRow(extractRows, id) || futureToToday(extractRows, id);
        if (existing) { setRowNote(existing, d.note); } else { addExtraction({ tooth: id, note: d.note }, true); }
      } else if (!d.tx) {
        // A tooth whose rows are left for a future visit: its note is theirs.
        futureRows(id).forEach((r) => setRowNote(r, d.note));
      } else if (d.tx === 'cleaning') {
        if (!cleanState.teeth) cleanState.teeth = [];
        if (!cleanState.teeth.includes(id)) { cleanState.teeth.push(id); renderCleanTeeth(); }
      }
      paintAddLabels();
    }
    function removeAutoRows(id, keepTx) {
      [['filling', fillingRows], ['extraction', extractRows]].forEach(([tx, rows]) => {
        if (keepTx === tx) return;
        const r = findRow(rows, id);
        // A row left for a future visit is the dentist's plan, never removed
        // by a tap on the mouth (the mouth does not show it as today's).
        if (r && r.dataset.auto === '1' && !isFutureRow(r._get())) r.remove();
      });
      if (keepTx !== 'cleaning' && cleanState.teeth) {
        const i = cleanState.teeth.indexOf(id);
        if (i >= 0) { cleanState.teeth.splice(i, 1); renderCleanTeeth(); }
      }
    }
    // This visit's row for the tooth — a future visit's is not today's work,
    // so tagging the tooth adds one for today beside it.
    function findRow(rowsEl, tooth) {
      return Array.from(rowsEl.children).find((r) => r._get && r._get().tooth === tooth && !isFutureRow(r._get()));
    }
    const futureRows = (tooth) => [...fillingRows.children, ...extractRows.children].filter((r) => r._get && r._get().tooth === tooth && isFutureRow(r._get()));
    // A tooth tapped for this visit whose row of that kind is left for a future
    // visit: that row is moved to this visit, surfaces and all — not a second,
    // empty one put beside it (and the plan offered again at the next clinic).
    function futureToToday(rowsEl, tooth) {
      const r = Array.from(rowsEl.children).find((x) => x._get && x._get().tooth === tooth && isFutureRow(x._get()));
      const btn = r && r.querySelector('.visit-seg-btn[data-visit="now"]');
      if (!btn || btn.disabled) return null;
      btn.click();
      return r;
    }
    function setRowNote(row, note) { if (row._setNote) row._setNote(note); }

    // D2: a compact tooth field — datalist autocomplete + tap-friendly +/- steppers,
    // with manual typing preserved. onChange fires on every value change.
    function toothField(value, onChange) {
      const cb = typeof onChange === 'function' ? onChange : () => {};
      const inp = el('input', { class: 'input input--sm num', list: TEETH_LIST_ID, inputmode: 'numeric', placeholder: 'Tooth #', value: value || '', onInput: () => { inp.classList.remove('input--invalid'); cb(); } });
      if (locked) { inp.disabled = true; return { node: inp, input: inp }; }
      const step = (delta) => {
        const cur = parseInt(inp.value, 10);
        let next = isNaN(cur) ? (delta > 0 ? 1 : 32) : cur + delta;
        next = Math.max(1, Math.min(32, next));
        inp.value = String(next);
        cb();
      };
      const stepBtn = (label, delta, title) => el('button', { type: 'button', class: 'btn btn--soft btn--sm', style: 'min-width:28px;padding:0', title, onClick: () => step(delta) }, [label]);
      const node = el('div', { style: 'display:flex;gap:4px;align-items:center' }, [inp, stepBtn('−', -1, 'Previous tooth'), stepBtn('+', 1, 'Next tooth')]);
      return { node, input: inp };
    }

    /* ---------- Fillings ---------- */
    const fillingRows = el('div', { class: 'tx-rows' });
    function addFilling(f = {}, auto = false) {
      const toothF = toothField(f.tooth, () => refreshMarks());
      const tooth = toothF.input;
      // M F L O B, in the order a note writes them. surfaceList also reads the
      // legacy shapes (a "1,2" string used to crash this row). A value that is
      // not one of the five — the old 1–4 surface COUNTS above all — has no
      // pill and cannot be turned into letters, so it is shown read-only as
      // what it was and saved back with the row, beside any letters ticked now.
      const surf = new Set(surfaceList(f.surfaces));
      const legacySurf = [...surf].filter((v) => !SURFACES.some((s) => s.key === v));
      const surfWrap = el('div', { class: 'surface-pills' }, [
        ...SURFACES.map(({ key, en }) =>
          el('button', { type: 'button', title: en, class: 'surf-chip' + (surf.has(key) ? ' surf-chip--on' : ''), onClick: (e) => { if (locked) return; if (surf.has(key)) surf.delete(key); else surf.add(key); e.currentTarget.classList.toggle('surf-chip--on'); } }, [key])),
        ...legacySurf.map((v) => el('span', {
          class: 'surf-chip surf-chip--legacy',
          title: LEGACY_SURFACE_COUNTS.includes(v)
            ? `Recorded before v0.0.15 as the number of surfaces (${v}) — kept as recorded`
            : `Recorded earlier as "${v}" — kept as recorded`,
        }, [LEGACY_SURFACE_COUNTS.includes(v) ? `${v}-surf` : v])),
      ]);
      let ant = !!f.ant, post = !!f.post;
      const antBtn = toggleChip('Ant', ant, (on) => { ant = on; }, locked);
      const postBtn = toggleChip('Post', post, (on) => { post = on; }, locked);
      // Whatever else an older build stored on the row — a single `position`
      // the printed record still reads when Ant/Post are unset, above all — is
      // saved back untouched rather than dropped by the next save.
      const keptF = legacyKeys(f, ['tooth', 'surfaces', 'ant', 'post', 'note', 'status']);
      const positionChip = f.position != null && String(f.position).trim()
        ? el('span', { class: 'surf-chip surf-chip--legacy', title: `Recorded earlier as "${f.position}" — kept as recorded` }, [String(f.position)])
        : null;
      const noteChip = el('span', { class: 'tx-note' + (f.note ? '' : ' hidden') }, [f.note || '']);
      const visitF = visitToggle(isFutureRow(f), locked, () => { row.classList.toggle('tx-row--future', visitF.future()); refreshMarks(); });
      const row = el('div', { class: 'filling-row' + (isFutureRow(f) ? ' tx-row--future' : ''), style: 'grid-template-columns:160px auto auto auto auto' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Tooth #']), toothF.node]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Surfaces']), surfWrap]),
        el('div', { class: 'antpost' }, [antBtn, postBtn, positionChip]),
        visitF.node,
        noteChip,
        locked ? el('span') : iconBtn('x', () => { row.remove(); refreshMarks(); }),
      ]);
      row.dataset.tooth = f.tooth || '';
      if (auto) row.dataset.auto = '1';
      row._get = () => ({ ...keptF, tooth: tooth.value.trim(), surfaces: Array.from(surf), ant, post, note: noteChip.textContent.trim(), ...(visitF.future() ? { status: 'future' } : {}) });
      row._tooth = tooth;
      row._setNote = (n) => { noteChip.textContent = n || ''; noteChip.classList.toggle('hidden', !n); };
      fillingRows.append(row);
    }
    (tx.fillings || []).forEach((f) => addFilling(f));
    if (!(tx.fillings || []).length && !locked) addFilling();

    // "Add" read as "save this": a second tap added an empty row and said
    // nothing. So the button says "another" once there is a row, an empty row
    // is filled in before another is added, and the row just finished is
    // named — noted on the chart, kept when the chart is saved.
    const rowSummary = (kind, x) => `${kind} #${x.tooth}${kind === 'Filling' && x.surfaces.length ? ' ' + x.surfaces.join('') : ''}${kind === 'Extraction' && x.types.length ? ' (' + x.types.map((k) => (EXTRACTION_TYPES.find(([key]) => key === k) || [k, k])[1].toLowerCase()).join(', ') + ')' : ''}`;
    function addAnother(kind, rowsEl, add) {
      const rows = Array.from(rowsEl.children);
      const last = rows[rows.length - 1];
      const lastX = last ? last._get() : null;
      if (last && !lastX.tooth) {
        last._tooth.focus();
        toast(`Enter the tooth # for this ${kind.toLowerCase()} first.`, 'info');
        return;
      }
      add();
      refreshMarks();
      paintAddLabels();
      if (lastX) toast(`${rowSummary(kind, lastX)} noted — enter the next one. Save to keep them.`, 'info');
      const fresh = rowsEl.lastElementChild;
      if (fresh && fresh._tooth) fresh._tooth.focus();
    }
    // Built once the extraction rows exist (below); until then a repaint is a no-op.
    let addFillingBtn = null;
    let addExtractionBtn = null;
    function paintAddLabels() {
      if (!addFillingBtn || !addExtractionBtn) return;
      // "another" once a row has a tooth — the empty row a new chart opens
      // with is not yet a filling.
      const label = (btn, rowsEl, noun) => btn.replaceChildren(icon('plus', { size: 15 }),
        Array.from(rowsEl.children).some((r) => r._get && r._get().tooth) ? `Add another ${noun}` : `Add ${noun}`);
      label(addFillingBtn, fillingRows, 'filling');
      label(addExtractionBtn, extractRows, 'extraction');
    }

    /* ---------- Extractions ---------- */
    const extractRows = el('div', { class: 'tx-rows' });
    function addExtraction(x = {}, auto = false) {
      const toothF = toothField(x.tooth, () => refreshMarks());
      const tooth = toothF.input;
      // An early build stored one type as `type`; it is the same choice, so it
      // is shown ticked and saved in `types` — the printed record already reads
      // it by name, and a re-save used to write it away as no type at all. A
      // key this build does not list is kept, shown as recorded.
      const types = new Set(Array.isArray(x.types) ? x.types : (x.type ? [x.type] : []));
      const typeChips = EXTRACTION_TYPES.map(([k, label]) =>
        toggleChip(label, types.has(k), (on) => { if (on) types.add(k); else types.delete(k); }, locked));
      const unknownTypes = [...types].filter((k) => !EXTRACTION_TYPES.some(([key]) => key === k))
        .map((k) => el('span', { class: 'surf-chip surf-chip--legacy', title: `Recorded earlier as "${k}" — kept as recorded` }, [`(recorded) ${k}`]));
      const keptX = legacyKeys(x, ['tooth', 'types', 'type', 'note', 'status']);
      const noteChip = el('span', { class: 'tx-note' + (x.note ? '' : ' hidden') }, [x.note || '']);
      const visitX = visitToggle(isFutureRow(x), locked, () => { row.classList.toggle('tx-row--future', visitX.future()); refreshMarks(); });
      const row = el('div', { class: 'ext-row' + (isFutureRow(x) ? ' tx-row--future' : '') }, [
        el('label', { class: 'field', style: 'margin:0' }, [el('span', { class: 'field-label' }, ['Tooth #']), toothF.node]),
        ...typeChips,
        ...unknownTypes,
        visitX.node,
        noteChip,
        locked ? el('span') : iconBtn('x', () => { row.remove(); refreshMarks(); }),
      ]);
      row.dataset.tooth = x.tooth || '';
      if (auto) row.dataset.auto = '1';
      row._get = () => ({ ...keptX, tooth: tooth.value.trim(), types: Array.from(types), note: noteChip.textContent.trim(), ...(visitX.future() ? { status: 'future' } : {}) });
      row._tooth = tooth;
      row._setNote = (n) => { noteChip.textContent = n || ''; noteChip.classList.toggle('hidden', !n); };
      extractRows.append(row);
    }
    (tx.extractions || []).filter((x) => !x.other).forEach((x) => addExtraction(x));
    addFillingBtn = softBtn('plus', 'Add filling', () => addAnother('Filling', fillingRows, () => addFilling()));
    addExtractionBtn = softBtn('plus', 'Add extraction', () => addAnother('Extraction', extractRows, () => addExtraction()));
    paintAddLabels();
    const otherExisting = (tx.extractions || []).find((x) => x.other) || {};
    const extOther = el('input', { class: 'input', placeholder: 'Other extraction (describe)', value: otherExisting.other || '', disabled: locked });
    const extOtherTooth = el('input', { class: 'input input--sm num', list: TEETH_LIST_ID, inputmode: 'numeric', placeholder: 'Tooth #', value: otherExisting.tooth || '', disabled: locked });

    /* ---------- Still to do from an earlier visit (v0.0.24) ---------- */
    // A filling or extraction an earlier visit marked "Future visit" is
    // offered here, so it is not forgotten at the next clinic. "Add to this
    // visit" puts it on today's chart; one already on today's chart (for
    // this visit or again for later) is not offered twice.
    const carrySlot = el('div', {});
    function paintCarry() {
      const onChart = new Set();
      Array.from(fillingRows.children).forEach((r) => { const x = r._get(); if (x.tooth) onChart.add('filling:' + x.tooth.toUpperCase()); });
      Array.from(extractRows.children).forEach((r) => { const x = r._get(); if (x.tooth) onChart.add('extraction:' + x.tooth.toUpperCase()); });
      const items = stillToDo(priorVisits).filter((f) => !onChart.has(`${f.kind}:${String(f.tooth).trim().toUpperCase()}`));
      if (!items.length) { carrySlot.replaceChildren(); return; }
      const describe = (f) => f.kind === 'filling'
        ? `Filling #${f.tooth}${surfaceList(f.surfaces).length ? ' ' + surfaceList(f.surfaces).join('') : ''}`
        : `Extraction #${f.tooth}${Array.isArray(f.types) && f.types.length ? ' (' + f.types.map((k) => (EXTRACTION_TYPES.find(([key]) => key === k) || [k, k])[1].toLowerCase()).join(', ') + ')' : ''}`;
      const when = (f) => [f.from, f.from_at ? new Date(f.from_at).toLocaleDateString() : ''].filter(Boolean).join(', ');
      const why = (f) => (f.unfinished ? `planned for that day at ${when(f)}, not done — the patient left before a chair` : `planned at ${when(f)}`);
      carrySlot.replaceChildren(el('div', { class: 'card carry-card' }, [
        el('div', { class: 'card-title' }, [icon('calendar', { size: 15 }), `Still to do from an earlier visit (${items.length})`]),
        el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['Marked "Future visit" at an earlier clinic, or planned and not done because the patient left before a chair — and not done since.']),
        el('div', { class: 'carry-rows' }, items.map((f) => el('div', { class: 'carry-row', 'data-carry': `${f.kind}:${f.tooth}` }, [
          el('strong', {}, [describe(f)]),
          when(f) ? el('span', { class: 'subtle small' }, [why(f)]) : null,
          f.note ? el('span', { class: 'tx-note' }, [f.note]) : null,
          locked ? null : softBtn('plus', 'Add to this visit', () => carryIn(f)),
        ]))),
      ]));
    }
    function carryIn(f) {
      const { kind, from, from_at, status, unfinished, ...row } = f;
      const rowsEl = kind === 'filling' ? fillingRows : extractRows;
      // The empty row a new chart opens with is filled in, not left above it.
      const last = rowsEl.lastElementChild;
      if (last && last._get) {
        const x = last._get();
        if (!x.tooth && !(x.surfaces || []).length && !(x.types || []).length && !x.ant && !x.post) last.remove();
      }
      if (kind === 'filling') addFilling(row); else addExtraction(row);
      refreshMarks();
      toast(`${kind === 'filling' ? 'Filling' : 'Extraction'} #${row.tooth} added to this visit — save to keep it.`, 'info');
    }

    /* ---------- Cleaning ---------- */
    const cleanState = { ...(tx.cleaning || {}) };
    // An older record's teeth as a string ("1,2") stopped this screen drawing.
    cleanState.teeth = toothList(cleanState.teeth);
    const quadDetail = el('input', { class: 'input input--sm', placeholder: 'Quadrant(s) e.g. UR, LL', value: cleanState.quad_detail || '', style: cleanState.quad_deep_scaling ? '' : 'display:none', disabled: locked });
    const cleanTeeth = el('div', { class: 'odo-selected-list', style: 'margin-top:8px' });
    function renderCleanTeeth() {
      clear(cleanTeeth);
      if (!cleanState.teeth.length) { cleanTeeth.style.display = 'none'; return; }
      cleanTeeth.style.display = '';
      cleanTeeth.append(el('span', {}, ['Teeth cleaned:']));
      cleanState.teeth.forEach((id) => cleanTeeth.append(el('span', { class: 'tooth-tag' }, [id])));
    }
    const cleaning = el('div', {}, [
      el('div', { class: 'chip-row' }, CLEANING_OPTS.map(([k, label]) =>
        toggleChip(label, !!cleanState[k], (on) => {
          cleanState[k] = on;
          if (k === 'quad_deep_scaling') quadDetail.style.display = on ? '' : 'none';
        }, locked))),
      el('div', { style: 'margin-top:8px;max-width:260px' }, [quadDetail]),
      cleanTeeth,
    ]);
    renderCleanTeeth();

    /* ---------- Anesthetic (D4): discrete per-tooth administrations ---------- */
    // Each administration records agent, carpules, location and a TOOTH NUMBER, so
    // multiple entries are captured (e.g. #14 1.5 carps buccal; #30 1 carp lingual).
    // Saved as an ARRAY (see collectTreatment); legacy object-keyed data is parsed
    // on load so prior records pre-fill correctly.
    // The clinic's own anaesthetic list, plus Other. When MMW's new list
    // arrives, an agent it drops is kept in ANESTHETICS with retired:true
    // rather than deleted: it is no longer offered for a new administration,
    // but a row that already records it still shows it and saves it back
    // unchanged — deleting it would rewrite every old record that used it.
    const AGENT_KEYS = [...ANESTHETICS.map((a) => a.key), 'other'];
    const DEFAULT_AGENT = (ANESTHETICS.find((a) => !a.retired) || { key: 'other' }).key;
    const agentOptions = (current) => [
      ...ANESTHETICS.filter((a) => !a.retired || a.key === current).map((a) => [a.key, a.en]),
      // A key this build does not know (an early build's "supplemental", or an
      // agent a newer laptop added) is shown and saved back as recorded.
      ...(current && !AGENT_KEYS.includes(current) ? [[current, `(recorded) ${current}`]] : []),
      ['other', 'Other'],
    ];
    const anesRows = el('div', { class: 'tx-rows' });
    function anesFromStored(stored) {
      // Legacy object shape keyed by agent: { lidocaine:{carps,location,tooth?}, other:{name,...} }.
      const rows = Array.isArray(stored) ? stored : Object.entries(stored || {}).map(([k, v]) => ({ ...(v || {}), agent: k }));
      return rows.filter(Boolean).map((a) => ({
        agent: a.agent || 'other',
        carps: a.carps != null ? String(a.carps) : '',
        location: a.location || '',
        location_other: a.location_other || '',
        tooth: a.tooth != null ? String(a.tooth) : '',
        name: a.name || '',
      }));
    }
    function addAnes(a = {}) {
      const agent = a.agent || DEFAULT_AGENT;
      const agentSel = el('select', { class: 'input input--sm' }, agentOptions(agent).map(([k, l]) =>
        el('option', { value: k, selected: k === agent }, [l])));
      const nameInput = el('input', { class: 'input input--sm', placeholder: 'Agent name', value: a.name || '', style: agent === 'other' ? '' : 'display:none' });
      agentSel.addEventListener('change', () => { nameInput.style.display = agentSel.value === 'other' ? '' : 'none'; });
      const carps = el('input', { class: 'input input--sm num', type: 'number', min: '0', step: '0.5', placeholder: 'Carps', value: a.carps || '' });
      const toothF = toothField(a.tooth, null);
      // Injection site: a dropdown now (PROVISIONAL list until MMW's arrives).
      // It starts blank, so the empty row offered on a new chart is not saved.
      // A site typed as free text before v0.0.15 ("buccal", "#14 lingual") is
      // offered as its own "(recorded)" choice, selected, so it reads as it was
      // written and survives a re-save instead of silently becoming blank. A
      // site retired from the list when MMW's own arrives is offered only on a
      // row that already records it, by its name, like a retired agent.
      const site = a.location || '';
      const knownSite = ANES_SITES.some((s) => s.key === site);
      const loc = el('select', { class: 'input input--sm' }, [
        el('option', { value: '' }, ['—']),
        site && !knownSite ? el('option', { value: site, selected: true }, [`(recorded) ${site}`]) : null,
        ...ANES_SITES.filter((s) => !s.retired || s.key === site)
          .map((s) => el('option', { value: s.key, selected: s.key === site }, [s.en])),
      ]);
      const locOther = el('input', { class: 'input input--sm', placeholder: 'Describe the site', value: a.location_other || '', style: site === 'other' ? '' : 'display:none' });
      loc.addEventListener('change', () => { locOther.style.display = loc.value === 'other' ? '' : 'none'; });
      if (locked) { agentSel.disabled = true; nameInput.disabled = true; carps.disabled = true; loc.disabled = true; locOther.disabled = true; }
      const fieldCol = (label, node) => el('label', { class: 'field', style: 'margin:0' }, [el('span', { class: 'field-label' }, [label]), node]);
      const row = el('div', { class: 'anes-admin-row', style: 'display:grid;grid-template-columns:1.2fr 76px 168px 1.4fr auto;gap:8px;align-items:end;padding:8px;border:var(--border-line);border-radius:var(--radius-sm);background:var(--surface);margin-bottom:7px' }, [
        el('label', { class: 'field', style: 'margin:0' }, [
          el('span', { class: 'field-label' }, ['Agent']),
          el('div', { style: 'display:flex;flex-direction:column;gap:4px' }, [agentSel, nameInput]),
        ]),
        fieldCol('Carps', carps),
        fieldCol('Tooth #', toothF.node),
        el('label', { class: 'field', style: 'margin:0' }, [
          el('span', { class: 'field-label' }, ['Injection site']),
          el('div', { style: 'display:flex;flex-direction:column;gap:4px' }, [loc, locOther]),
        ]),
        locked ? el('span') : iconBtn('x', () => { row.remove(); }),
      ]);
      row._get = () => {
        const ag = agentSel.value;
        return {
          agent: ag, carps: carps.value.trim(), location: loc.value,
          location_other: loc.value === 'other' ? locOther.value.trim() : '',
          tooth: toothF.input.value.trim(), name: ag === 'other' ? nameInput.value.trim() : '',
        };
      };
      anesRows.append(row);
    }
    anesFromStored(tx.anesthetic).forEach((a) => addAnes(a));
    if (!anesRows.children.length && !locked) addAnes({});

    /* ---------- Restorative ----------
       A block on the printed Patient Record that the app had no home for, so
       it used to be typed into "Other procedure" as prose and could not be
       counted in a report. Field names and options follow the form exactly, so
       a volunteer working from paper finds them where they expect. */
    const rst = tx.restorative || {};

    const chk = (on, label, onChange) => {
      const box = el('input', { type: 'checkbox', checked: !!on, disabled: locked });
      box.addEventListener('change', () => onChange(box.checked));
      return el('label', { class: 'form-check' }, [box, el('span', {}, [label])]);
    };
    const toothIn = (val, ph = 'Tooth #') =>
      el('input', { class: 'input input--sm tooth-in', value: val || '', placeholder: ph, disabled: locked, list: TEETH_LIST_ID });
    const pick = (val, opts, onChange) => {
      const row = el('div', { class: 'chip-row' });
      opts.forEach((o) => {
        const b = el('button', {
          type: 'button', class: 'chip-btn' + (val === o ? ' chip-btn--on' : ''), disabled: locked,
          onClick: () => {
            val = val === o ? '' : o;
            Array.from(row.children).forEach((c, i) => c.classList.toggle('chip-btn--on', opts[i] === val));
            onChange(val);
          },
        }, [o]);
        row.append(b);
      });
      return row;
    };

    const rState = {
      core_buildup: { on: !!(rst.core_buildup && rst.core_buildup.on), tooth: (rst.core_buildup || {}).tooth || '' },
      recement: { on: !!(rst.recement && rst.recement.on), tooth: (rst.recement || {}).tooth || '' },
      denture: { on: !!(rst.denture && rst.denture.on), kind: (rst.denture || {}).kind || '', action: (rst.denture || {}).action || '' },
      bridge: { on: !!(rst.bridge && rst.bridge.on), action: (rst.bridge || {}).action || '' },
    };

    const cbTooth = toothIn(rState.core_buildup.tooth);
    cbTooth.addEventListener('input', () => { rState.core_buildup.tooth = cbTooth.value.trim(); });
    const rcTooth = toothIn(rState.recement.tooth);
    rcTooth.addEventListener('input', () => { rState.recement.tooth = rcTooth.value.trim(); });

    const restorativeCount = () => ['core_buildup', 'recement', 'denture', 'bridge'].filter((k) => rState[k].on).length;
    const restorativeCard = foldCard({ title: 'Restorative', ic: 'tooth', open: restorativeCount() > 0, summary: recordedText(restorativeCount()), kids: [
      el('div', { class: 'proc-grid' }, [
        el('div', { class: 'proc-row' }, [
          chk(rState.core_buildup.on, 'Core build-up for crown', (v) => { rState.core_buildup.on = v; }), cbTooth,
        ]),
        el('div', { class: 'proc-row' }, [
          chk(rState.recement.on, 'Re-cement crown', (v) => { rState.recement.on = v; }), rcTooth,
        ]),
        el('div', { class: 'proc-row proc-row--wrap' }, [
          chk(rState.denture.on, 'Denture', (v) => { rState.denture.on = v; }),
          pick(rState.denture.kind, ['Partial', 'Full'], (v) => { rState.denture.kind = v.toLowerCase(); }),
          pick(rState.denture.action, ['Repair', 'Reline', 'New'], (v) => { rState.denture.action = v.toLowerCase(); }),
        ]),
        el('div', { class: 'proc-row proc-row--wrap' }, [
          chk(rState.bridge.on, 'Bridge', (v) => { rState.bridge.on = v; }),
          pick(rState.bridge.action, ['Repair', 'New'], (v) => { rState.bridge.action = v.toLowerCase(); }),
        ]),
      ]),
    ] });

    /* ---------- Referral (replaces the Services card, v0.0.15) ----------
       Where the dentist sends the patient for care this clinic cannot give.
       Stored as treatments.referral_out — never "referral", which has always
       meant how the patient heard about MMW. Several destinations can be
       ticked; urgency is a single choice. The Services counts (alveoplasty,
       IRM, buccal, pulpotomy) are no longer collected, but a record that has
       them keeps them: they are shown read-only here and saveTreatment leaves
       the stored values alone, because this screen no longer sends them. */
    const ro = tx.referral_out || {};
    const storedTo = Array.isArray(ro.to) ? ro.to : [];
    // The list is provisional. A destination retired from it is offered only on
    // a record that already names it, and a key this build does not know (one
    // a newer laptop added) is shown as recorded — both selected, so the
    // dentist can see them and untick them, rather than being saved back
    // unseen. "Other" stays last.
    const refItems = [
      ...DENTAL_REFERRAL_TO.filter((d) => d.key !== 'other' && (!d.retired || storedTo.includes(d.key))).map((d) => ({ key: d.key, label: d.en })),
      ...storedTo.filter((k) => !DENTAL_REFERRAL_TO.some((d) => d.key === k)).map((k) => ({ key: k, label: `(recorded) ${k}` })),
      ...DENTAL_REFERRAL_TO.filter((d) => d.key === 'other').map((d) => ({ key: d.key, label: d.en })),
    ];
    const refTo = chipGrid('Refer to', refItems, { selected: storedTo });
    const refOther = el('input', { class: 'input', placeholder: 'Name the clinic or provider', value: ro.to_other || '' });
    const refOtherField = el('label', { class: 'field', style: (ro.to || []).includes('other') ? '' : 'display:none' }, [
      el('span', { class: 'field-label' }, ['Other destination']), refOther,
    ]);
    // The chip grid toggles on its own click; this runs after it, on the bubble.
    refTo.node.addEventListener('click', () => { refOtherField.style.display = refTo.get().includes('other') ? '' : 'none'; });
    const refUrgency = el('select', { class: 'input select' }, [
      el('option', { value: '' }, ['—']),
      ...REFERRAL_URGENCY.map((u) => el('option', { value: u.key, selected: ro.urgency === u.key }, [u.en])),
    ]);
    const refTooth = el('input', { class: 'input input--sm tooth-in', list: TEETH_LIST_ID, inputmode: 'numeric', placeholder: 'Tooth #', value: ro.tooth || '' });
    const refReason = el('textarea', { class: 'input textarea', rows: 2, placeholder: 'Why the patient is being referred' }, [ro.reason || '']);
    if (locked) {
      refTo.node.querySelectorAll('button').forEach((b) => { b.disabled = true; });
      [refOther, refUrgency, refTooth, refReason].forEach((n) => { n.disabled = true; });
    }
    const svc = tx.services || {};
    const SERVICE_LABELS = [['alveoplasty', 'Alveoplasty'], ['irm', 'IRM'], ['buccal', 'Buccal'], ['pulpotomy', 'Pulpotomy']];
    const legacyServices = SERVICE_LABELS.filter(([k]) => Number(svc[k]) > 0).map(([k, label]) => `${label} × ${Number(svc[k])}`);
    const referralSummary = () => {
      const picked = refTo.get();
      if (!picked.length) {
        // Something typed with nowhere ticked is not a referral yet — said
        // here, so a folded card never reads "None" over a half-made one.
        return (refUrgency.value || refTooth.value.trim() || refReason.value.trim()) ? 'Not finished — choose where' : 'None';
      }
      return refItems.filter((r) => picked.includes(r.key)).map((r) => r.label).join(', ');
    };
    const referralHeld = storedTo.length > 0 || !!(ro.reason || ro.urgency || ro.tooth || ro.to_other) || legacyServices.length > 0 || !!(tr.checklist && tr.checklist.referral);
    const referralCard = foldCard({ title: 'Referral', ic: 'clipboard', open: referralHeld, summary: referralSummary(), kids: [
      el('p', { class: 'subtle small', style: 'margin:0 0 12px' }, ['Record where this patient is being sent for care this clinic cannot give today.']),
      refTo.node,
      refOtherField,
      el('div', { class: 'field-row' }, [
        el('label', { class: 'field', style: 'flex:1;margin:0' }, [el('span', { class: 'field-label' }, ['Urgency']), refUrgency]),
        el('label', { class: 'field', style: 'margin:0;max-width:120px' }, [el('span', { class: 'field-label' }, ['Tooth #']), refTooth]),
      ]),
      el('label', { class: 'field', style: 'margin-top:10px' }, [el('span', { class: 'field-label' }, ['Reason']), refReason]),
      // The retired triage-station checklist had a "referral" tick. It was a
      // plan, not a referral, so it is pointed out rather than converted.
      tr.checklist && tr.checklist.referral
        ? el('p', { class: 'subtle small', style: 'margin:8px 0 0' }, [icon('info', { size: 12 }), ' The earlier triage checklist marked this patient for referral (recorded before v0.0.15).'])
        : null,
      legacyServices.length
        ? el('p', { class: 'subtle small', style: 'margin:8px 0 0' }, [`Services recorded earlier (no longer collected): ${legacyServices.join(' · ')}`])
        : null,
    ] });

    /* ---------- Notes ---------- */
    const otherProc = textarea(tx.other_procedures || '', 'Other procedure', 2, locked);
    const dentalNotes = textarea(tx.clinical_notes || '', 'Dental notes', 4, locked);

    /* ---------- X-ray panel ---------- */
    const gallery = el('div', { class: 'xray-gallery' });
    const fileInput = el('input', { type: 'file', accept: 'image/*', multiple: true, style: 'display:none' });
    // Auto-name imported/attached x-rays after the patient: Lastname_Firstname,
    // with the quadrant/tooth appended when chosen (e.g. Smith_John_UR_14).
    const xrayBase = [(p.last_name || '').trim(), (p.first_name || '').trim()].filter(Boolean).join('_').replace(/\s+/g, '') || 'patient';

    // Re-encode any renderable image to a JPEG data URL (canvas). Already-JPEG
    // images pass through untouched; PNG/BMP and images extracted from a .dex are
    // converted so the chart always stores a .jpg, as requested.
    // v0.0.21: and no bigger than XRAY_MAX_CHARS. The clinic's sync server
    // (Cloudflare's database) holds a record of up to 2 MB: a larger image —
    // a panoramic film, a phone photo — never reached the other laptops. Only
    // an image over the limit is re-encoded: first at lower JPEG quality, then
    // smaller. A sensor's X-ray, a few hundred KB, is saved as it came.
    function toJpegDataUrl(dataUrl) {
      if (/^data:image\/jpe?g/i.test(dataUrl || '') && dataUrl.length <= XRAY_MAX_CHARS) return Promise.resolve(dataUrl);
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          try {
            const w = img.naturalWidth || img.width;
            const h = img.naturalHeight || img.height;
            if (!w || !h) { resolve(dataUrl); return; }
            const encode = (scale, quality) => {
              const c = document.createElement('canvas');
              c.width = Math.max(1, Math.round(w * scale)); c.height = Math.max(1, Math.round(h * scale));
              const cx = c.getContext('2d');
              cx.fillStyle = '#000'; cx.fillRect(0, 0, c.width, c.height);
              cx.drawImage(img, 0, 0, c.width, c.height);
              return c.toDataURL('image/jpeg', quality);
            };
            let out = encode(1, 0.92);
            for (const q of [0.85, 0.75]) { if (out.length <= XRAY_MAX_CHARS) break; out = encode(1, q); }
            for (let scale = 0.8; out.length > XRAY_MAX_CHARS && scale > 0.1; scale *= 0.8) out = encode(scale, 0.8);
            // A canvas too large for the browser draws nothing and encodes to
            // "data:,"; the image as it came is better than none.
            resolve(/^data:image\/jpeg;base64,./.test(out) ? out : dataUrl);
          } catch (_) { resolve(dataUrl); }
        };
        img.onerror = () => resolve(dataUrl);
        img.src = dataUrl;
      });
    }

    function renderGallery() {
      clear(gallery);
      xrays.forEach((x) => {
        const toothLabel = x.tooth ? `Tooth ${x.tooth}` : (locked ? (x.station ? `St ${x.station}` : '—') : 'Set tooth');
        const toothEl = locked
          ? el('span', {}, [toothLabel])
          : el('span', { class: 'xray-tooth-set' + (x.tooth ? '' : ' subtle'), style: 'cursor:pointer;text-decoration:underline', title: 'Assign this x-ray to a tooth', onClick: (e) => { e.stopPropagation(); setToothFor(x); } }, [toothLabel]);
        const card = el('div', { class: 'xray-card' }, [
          el('img', { src: x.image_png, alt: 'x-ray', title: x.note || 'View x-ray', onClick: () => viewXray(x) }),
          el('div', { class: 'xray-card-meta' }, [toothEl, el('span', {}, [`#${x.id}`])]),
          locked ? null : el('button', { class: 'xray-del', title: 'Delete x-ray', onClick: async (e) => { e.stopPropagation(); await delXray(x.id); } }, [icon('trash', { size: 14 })]),
        ]);
        gallery.append(card);
      });
      if (!locked) {
        gallery.append(el('div', { class: 'xray-add xray-add--primary', title: 'Upload an x-ray image (JPG) and label it', onClick: () => fileInput.click() }, [
          icon('upload', { size: 22 }),
          el('span', {}, ['Add X-ray']),
          el('span', { class: 'subtle', style: 'font-size:var(--fs-2xs);font-weight:var(--fw-medium)' }, ['upload a JPG — or drag it here']),
        ]));
      }
      if (!xrays.length && locked) gallery.append(el('span', { class: 'subtle' }, ['No x-rays on file.']));
      xrayCountEl.lastChild.textContent = String(xrays.length);
    }

    // Assign / change the tooth an x-ray belongs to.
    async function setToothFor(x) {
      const inp = el('input', { class: 'input', list: TEETH_LIST_ID, inputmode: 'numeric', placeholder: 'Tooth # (1–32 or A–T)', value: x.tooth || '' });
      const ok = await modal({ title: `Assign tooth — x-ray #${x.id}`, body: el('div', {}, [el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['Enter the tooth this x-ray shows (leave blank to clear).']), inp]), confirmText: 'Save', cancelText: 'Cancel' });
      if (!ok) return;
      try { await api.setXrayTooth(x.id, inp.value.trim()); xrays = await api.listXrays(id); renderGallery(); toast('Tooth assigned', 'success'); }
      catch (e) { toast(e.message, 'error'); }
    }

    // Upload an X-ray image (a JPG the doctor exported from DEXIS), then show a
    // clean centered form: is it a specific TOOTH (type the number), a QUADRANT,
    // or a GENERAL film? Save files it to the chart named
    // Lastname_Firstname_<answer>.jpg, then deletes the source file from the
    // computer's drive so the folder stays clean.
    const XRAY_AREAS = [['UR', 'Upper right (UR)'], ['UL', 'Upper left (UL)'], ['LR', 'Lower right (LR)'], ['LL', 'Lower left (LL)'], ['FM', 'Full mouth']];
    function presentXrayForm(dataUrl, srcPath, displayName) {
      return new Promise((resolve) => {
        const overlay = el('div', { class: 'modal-overlay' });
        const card = el('div', { class: 'modal-card xray-form-card' });
        const done = (v) => { overlay.remove(); resolve(v); };

        let mode = 'tooth';
        const toothInput = el('input', { class: 'input', list: TEETH_LIST_ID, inputmode: 'numeric', placeholder: 'Tooth # (1-32 or A-T)' });
        const areaSel = el('select', { class: 'input' }, XRAY_AREAS.map(([v, l]) => el('option', { value: v }, [l])));
        const extra = el('div', { class: 'xray-form-extra' });
        const nameEl = el('span', { class: 'xray-form-name' }, []);

        const label = () => {
          if (mode === 'tooth') { const tstr = toothInput.value.trim(); return xrayBase + '_T' + (tstr || '?'); }
          if (mode === 'quadrant') return xrayBase + '_' + areaSel.value;
          return xrayBase + '_General';
        };
        const refreshName = () => { nameEl.textContent = label() + '.jpg'; };

        const OPTS = [['tooth', 'Tooth', 'A specific tooth'], ['quadrant', 'Quadrant', 'An area of the mouth'], ['general', 'General', 'Full / other film']];
        const optBtns = {};
        const optRow = el('div', { class: 'xray-form-opts' });
        OPTS.forEach(([v, title, sub]) => {
          const b = el('button', { type: 'button', class: 'xray-opt' + (v === mode ? ' is-on' : ''), onClick: () => { mode = v; sync(); } }, [
            el('span', { class: 'xray-opt-title' }, [title]),
            el('span', { class: 'xray-opt-sub' }, [sub]),
          ]);
          optBtns[v] = b; optRow.append(b);
        });
        function sync() {
          Object.keys(optBtns).forEach((v) => optBtns[v].classList.toggle('is-on', v === mode));
          clear(extra);
          if (mode === 'tooth') extra.append(el('label', { class: 'field', style: 'margin:0' }, [el('span', { class: 'field-label' }, ['Tooth number']), toothInput]));
          else if (mode === 'quadrant') extra.append(el('label', { class: 'field', style: 'margin:0' }, [el('span', { class: 'field-label' }, ['Which quadrant?']), areaSel]));
          refreshName();
        }
        toothInput.addEventListener('input', refreshName);
        areaSel.addEventListener('change', refreshName);

        const saveBtn = el('button', { class: 'btn btn--primary', type: 'button' }, [icon('check', { size: 16 }), 'Save X-ray']);
        saveBtn.addEventListener('click', async () => {
          if (mode === 'tooth' && !toothInput.value.trim()) { toast('Enter the tooth number, or pick Quadrant / General.', 'error'); toothInput.focus(); return; }
          saveBtn.disabled = true;
          try {
            const jpeg = await toJpegDataUrl(dataUrl);
            const tooth = mode === 'tooth' ? toothInput.value.trim() : '';
            // No station: the old "X-ray station #" field is gone, and the new
            // count must never be read back as a station on the image caption.
            await api.addXray({ patientId: id, image_png: jpeg, note: label() + '.jpg', tooth, station: '' });
            xrays = await api.listXrays(id); renderGallery();
            let removed = false;
            if (srcPath) { try { await api.deleteDiskFile(srcPath); removed = true; } catch (_) { /* best-effort */ } }
            toast(removed ? 'X-ray saved - removed from the drive' : 'X-ray saved', 'success');
            done(true);
          } catch (e) { saveBtn.disabled = false; toast(e.message, 'error'); }
        });
        const cancelBtn = el('button', { class: 'btn btn--ghost', type: 'button', onClick: () => done(false) }, ['Cancel']);

        card.append(
          el('h3', { class: 'modal-title' }, ['Add X-ray']),
          el('div', { class: 'modal-body' }, [
            el('img', { class: 'xray-form-preview', src: dataUrl, alt: displayName || 'x-ray' }),
            el('p', { class: 'xray-form-q' }, ['What does this X-ray show?']),
            optRow,
            extra,
            el('div', { class: 'xray-form-nameline' }, ['Saves as ', nameEl]),
          ]),
          el('div', { class: 'modal-actions' }, [cancelBtn, saveBtn]),
        );
        overlay.append(card);
        overlay.addEventListener('click', (e) => { if (e.target === overlay) done(false); });
        document.body.append(overlay);
        sync();
      });
    }

    // File picker / drag-drop -> for each image, show the labelling form (which
    // files it to the chart and clears the source from the drive). Multiple
    // files are handled one at a time.
    async function addXrayFiles(fileList) {
      const files = Array.from(fileList || []).filter((f) => f && (!f.type || f.type.startsWith('image/')));
      if (!files.length) { toast('Please choose an image file (JPG / PNG).', 'info'); return; }
      for (const file of files) {
        const dataUrl = await new Promise((res) => {
          const reader = new FileReader();
          reader.onload = () => res(reader.result);
          reader.onerror = () => res(null);
          reader.readAsDataURL(file);
        });
        if (!dataUrl) { toast('Could not read that file.', 'error'); continue; }
        // Electron exposes the real on-disk path on File objects; we use it to
        // delete the source after it is filed to the chart.
        await presentXrayForm(dataUrl, file.path || '', file.name);
      }
    }
    fileInput.addEventListener('change', async () => { await addXrayFiles(fileInput.files); fileInput.value = ''; });
    // Drag-and-drop an image file straight onto the gallery.
    if (!locked) {
      const setDrag = (on) => { gallery.style.outline = on ? '2px dashed var(--accent)' : ''; gallery.style.outlineOffset = on ? '4px' : ''; };
      gallery.addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'; setDrag(true); });
      gallery.addEventListener('dragleave', (e) => { if (e.target === gallery) setDrag(false); });
      gallery.addEventListener('drop', async (e) => {
        e.preventDefault(); setDrag(false);
        const dropped = e.dataTransfer ? e.dataTransfer.files : null;
        if (dropped && dropped.length) await addXrayFiles(dropped);
      });
    }
    async function delXray(xid) {
      const ok = await modal({ title: 'Delete x-ray?', body: 'This permanently removes the image from the record.', confirmText: 'Delete', cancelText: 'Cancel', danger: true });
      if (!ok) return;
      try { await api.deleteXray(xid); xrays = await api.listXrays(id); renderGallery(); toast('X-ray deleted', 'success'); }
      catch (e) { toast(e.message, 'error'); }
    }
    function viewXray(x) {
      const img = el('img', { class: 'xray-viewer-img', src: x.image_png });
      modal({ title: `X-ray #${x.id}${x.station ? ' · Station ' + x.station : ''}`, body: img, confirmText: t('common.close') });
    }
    renderGallery();

    /* ---------- Sign-off ---------- */
    // Pre-filled from whoever is signed in, so requiring it costs a glance
    // rather than a re-type. Not from the name already on the chart: that is
    // whoever saved it last — Dental Triage's dentist for a patient taken from
    // Treatment Waiting into a chair, or the hygienist who cleaned them while
    // they waited — and the treating dentist completed the visit under it.
    // Correcting a finished record (amending) keeps the name it was signed
    // under.
    const storedProvider = tx.provider_name || '';
    const signedIn = (store.user && store.user.full_name) || '';
    const providerName = el('input', { class: 'input', placeholder: 'Printed name',
      value: (locked || amending) ? (storedProvider || signedIn) : (signedIn || storedProvider) });
    if (locked) providerName.disabled = true;
    const sigPad = SignaturePad();

    /* ---------- F10: oral-surgery consent tooth numbers ---------- */
    const surgeryConsent = (p.consents || []).find((c) => c.type === 'oral_surgery');
    function consentTeethPanel() {
      if (!surgeryConsent) return null;
      const teethInput = el('input', { class: 'input', placeholder: 'e.g. 18, 19', value: surgeryConsent.tooth_numbers || '' });
      if (locked) teethInput.disabled = true;
      const amended = el('div', { class: 'subtle small', style: 'margin-top:8px' });
      const renderAmended = () => {
        clear(amended);
        if (surgeryConsent.amended_by) {
          amended.append(icon('pen', { size: 12 }), ` Teeth set by ${surgeryConsent.amended_by}${surgeryConsent.amended_at ? ' on ' + fmtWhen(surgeryConsent.amended_at) : ''}`);
        }
      };
      renderAmended();
      const saveBtn = el('button', { class: 'btn btn--primary btn--sm', type: 'button', onClick: async () => {
        const val = teethInput.value.trim();
        try {
          // setConsentTeeth returns the full refreshed patient; read the authoritative consent back.
          const res = await api.setConsentTeeth(surgeryConsent.id, val);
          const updated = (res && res.consents || []).find((c) => c.id === surgeryConsent.id) || {};
          surgeryConsent.tooth_numbers = updated.tooth_numbers != null ? updated.tooth_numbers : val;
          surgeryConsent.amended_by = updated.amended_by || (store.user && store.user.full_name) || 'staff';
          surgeryConsent.amended_at = updated.amended_at || new Date().toISOString();
          teethInput.value = surgeryConsent.tooth_numbers;
          renderAmended();
          toast('Consent tooth number(s) saved', 'success');
        } catch (e) { toast(e.message, 'error'); }
      } }, [icon('save', { size: 15 }), 'Save teeth']);
      return panel('clipboard', 'Oral surgery consent — tooth number(s)',
        el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['Specify the tooth/teeth covered by the signed oral-surgery consent.']),
        el('div', { class: 'field-row' }, [
          el('label', { class: 'field', style: 'flex:1;margin:0' }, [el('span', { class: 'field-label' }, ['Tooth number(s)']), teethInput]),
          locked ? null : el('div', { style: 'display:flex;align-items:flex-end' }, [saveBtn]),
        ]),
        amended,
      );
    }

    /* ---------- The station's actions ---------- */
    // A visit completed to "sign later" is signed here without saving the
    // chart: a chart save would move the patient (back into treatment, or
    // back into the check-out queue with a new completion time).
    async function signVisit() {
      const name = providerName.value.trim();
      const sig = sigPad.getDataUrl();
      if (!name) { toast('Enter the dentist’s printed name — a treatment note has to say who provided the care.', 'error'); providerName.focus(); return; }
      if (!sig) { toast('Sign in the signature box under Provider sign-off first.', 'error'); if (sigPad.node.scrollIntoView) sigPad.node.scrollIntoView({ block: 'center' }); return; }
      try {
        await api.signTreatment(id, { provider_name: name, provider_signature: sig });
        toast('Visit signed', 'success');
        detail(id);
      } catch (e) { toast(e.message, 'error'); }
    }
    function actionBar() {
      const btn = (cls, ic, label, onClick) => el('button', { class: `btn ${cls}`, type: 'button', onClick }, [icon(ic, { size: 16 }), label]);
      const finished = p.status === 'completed' || p.status === 'dismissed';
      const unsigned = finished && !amending && !tx.provider_signature;
      let kids;
      if (amending) {
        kids = [btn('btn--ghost', 'save', 'Save amendment', () => save(false)), btn('btn--primary', 'lock', 'Re-sign & lock', () => save('lock'))];
      } else if (p.status === 'dismissed') {
        // Checked out: nothing here may pull the patient back into the clinic.
        kids = unsigned
          ? [btn('btn--primary', 'pen', 'Sign the visit', signVisit)]
          : [el('span', { class: 'subtle small' }, ['Checked out — this visit is finished. An administrator can unlock the record to correct it.'])];
      } else if (unsigned) {
        kids = [btn('btn--ghost', 'save', 'Save progress', () => save(false)), btn('btn--primary', 'pen', 'Sign the visit', signVisit)];
      } else {
        kids = [
          btn('btn--ghost', 'save', 'Save progress', () => save(false)),
          // A cleaning is the hygienist's: in reach here, not under More options.
          atTriage ? btn('btn--ghost chart-to-hygienist', 'sparkle', 'Send to the hygienist', transferToHygienist) : null,
          atTriage
            ? btn('btn--primary', 'calendar', 'Move Patient to Treatment Waiting', () => save('waiting'))
            : btn('btn--primary', 'checkCircle', 'Mark visit complete', () => save('complete')),
        ].filter(Boolean);
      }
      return el('div', { class: 'chart-actions-bar' }, kids);
    }

    /* ---------- Chairside consent capture ---------- */
    // Sometimes a patient wanted a filling but the dentist recommends an extraction,
    // so the oral-surgery consent wasn't signed at check-in. The dentist can have the
    // patient complete it here — with the tooth number(s) — before treating. Also
    // used to capture a general consent the intake missed (gates treatment below).
    async function captureConsent(type) {
      const isSurgery = type === 'oral_surgery';
      const paras = isSurgery ? t('consent.oralSurgeryFull') : t('consent.generalFull');
      const list = Array.isArray(paras) ? paras : [paras];
      const textBox = el('div', { style: 'max-height:40vh;overflow:auto;border:var(--border-line);border-radius:var(--radius-sm);padding:var(--space-3);background:var(--surface);margin-bottom:var(--space-3)' },
        list.map((para, i) => el('p', { style: 'margin:0 0 var(--space-2);font-size:var(--fs-sm)' }, [isSurgery ? para : `${i + 1}. ${para}`])));
      const agree = el('input', { type: 'checkbox', class: 'big-check' });
      const signer = el('input', { class: 'input', placeholder: 'Patient / guardian name', value: `${p.first_name || ''} ${p.last_name || ''}`.trim() });
      const teeth = isSurgery ? el('input', { class: 'input', placeholder: 'e.g. 18, 19', value: '' }) : null;
      const sig = SignaturePad();
      const body = el('div', {}, [
        textBox,
        isSurgery ? el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Tooth number(s) for this consent']), teeth]) : null,
        el('label', { class: 'agree-row' }, [agree, el('span', {}, [t('consent.agree')])]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Patient / guardian name']), signer]),
        el('div', { class: 'field' }, [el('span', { class: 'field-label' }, ['Signature']), sig.node]),
        el('p', { class: 'field-hint' }, ['Signature optional — the patient may sign on the screen or leave it blank.']),
      ]);
      const ok = await modal({ title: isSurgery ? t('consent.surgeryTitle') : t('consent.generalTitle'), body, confirmText: 'Save consent', cancelText: 'Cancel' });
      if (!ok) return;
      if (!agree.checked) { toast('Please check the agreement box to record consent.', 'error'); return; }
      if (!signer.value.trim()) { toast('Enter the patient / guardian name.', 'error'); return; }
      try {
        await api.addConsent(id, {
          type, language: 'en',
          signer_name: signer.value.trim(),
          signature_png: sig.isEmpty() ? null : sig.getDataUrl(),
          // Chairside signing is the canvas pad. Saying so explicitly stops NULL
          // from meaning both "signed at the chair" and "row predates the field".
          signature_method: sig.isEmpty() ? null : 'draw',
          tooth_numbers: isSurgery ? teeth.value.trim() : undefined,
        });
        toast('Consent recorded', 'success');
        detail(id);
      } catch (e) { toast(e.message, 'error'); }
    }

    // Consent status + "complete it here" actions, shown right under patient history.
    function consentsPanel() {
      const general = (p.consents || []).find((c) => c.type === 'general');
      const surgery = (p.consents || []).find((c) => c.type === 'oral_surgery');
      const row = (label, c, type) => el('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:var(--space-3);flex-wrap:wrap;padding:var(--space-2) 0' }, [
        el('div', {}, [
          el('strong', {}, [label]),
          c
            ? el('div', { class: 'subtle small' }, [`Signed${c.signer_name ? ' by ' + c.signer_name : ''}${type === 'oral_surgery' && c.tooth_numbers ? ' · teeth ' + c.tooth_numbers : ''}`])
            : el('div', { class: 'subtle small' }, ['Not on file']),
        ]),
        c
          ? el('span', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), 'Signed'])
          : (locked ? el('span', { class: 'pill pill--neutral' }, ['—'])
            : el('button', { class: 'btn btn--primary btn--sm', type: 'button', onClick: () => captureConsent(type) }, [icon('pen', { size: 14 }), 'Complete now'])),
      ]);
      return el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, [icon('pen', { size: 15 }), 'Consents']),
        el('p', { class: 'subtle small', style: 'margin:0' }, ['Have the patient complete any missing consent at the chair. Oral surgery captures the tooth number(s) and signature.']),
        row('General consent', general, 'general'),
        row('Oral surgery consent', surgery, 'oral_surgery'),
      ]);
    }

    /* ---------- F13: quadrant zoom buttons (focus the odontogram on a quadrant) ---------- */
    function quadZoomBar() {
      const mk = (q, label) => el('button', { class: 'btn btn--soft btn--sm', type: 'button', onClick: () => odo.setQuadrant(q) }, [label]);
      return el('div', { class: 'chip-row', style: 'margin-bottom:8px;align-items:center' }, [
        el('span', { class: 'field-label', style: 'margin-right:4px' }, ['Zoom']),
        ...QUADRANTS.map(([q, l]) => mk(q, l)),
        mk('all', 'All'),
      ]);
    }

    /* ---------- F14: bulk-clean a whole quadrant (hygienist) ---------- */
    function bulkCleanControl() {
      if (locked) return null;
      let quad = 'UR';
      const quadSel = el('select', { class: 'input input--sm', style: 'max-width:120px', onChange: (e) => { quad = e.target.value; } },
        QUADRANTS.map(([q, l]) => el('option', { value: q }, [l])));
      const markQuad = el('button', { class: 'btn btn--soft btn--sm', type: 'button', onClick: () => {
        const ids = odo.quadrantIds(quad);
        if (!ids.length) { toast('No teeth in that quadrant for this dentition.', 'info'); return; }
        odo.bulkTag(ids, 'cleaning');
        toast(`${ids.length} tooth/teeth marked cleaned (${quad})`, 'success');
      } }, [icon('checkCircle', { size: 15 }), 'Mark quadrant cleaned']);
      const markAll = el('button', { class: 'btn btn--soft btn--sm', type: 'button', onClick: () => {
        const ids = ['UR', 'UL', 'LR', 'LL'].flatMap((q) => odo.quadrantIds(q));
        if (!ids.length) { toast('No teeth visible to mark.', 'info'); return; }
        odo.bulkTag(ids, 'cleaning');
        toast(`${ids.length} tooth/teeth marked cleaned (all)`, 'success');
      } }, [icon('checkCircle', { size: 15 }), 'Mark all visible cleaned']);
      return el('div', { class: 'chip-row', style: 'margin-bottom:10px;align-items:center' }, [
        el('span', { class: 'field-label', style: 'margin-right:4px' }, ['Bulk cleaning']),
        quadSel, markQuad, markAll,
      ]);
    }

    /* ---------- helpers to collect + mark ---------- */
    function computeMarksLive() {
      const m = {};
      // v0.0.24: only this visit's work is drawn on the mouth — a tooth left
      // for a future visit is listed below, not shown as today's.
      Array.from(fillingRows.children).forEach((r) => { const f = r._get(); if (f.tooth && !isFutureRow(f)) m[f.tooth] = 'filling'; });
      Array.from(extractRows.children).forEach((r) => { const x = r._get(); if (x.tooth && !isFutureRow(x)) m[x.tooth] = 'extraction'; });
      // ...it stays a tooth of concern (selected, no procedure), so the
      // printed "Teeth of concern" keeps it.
      [...fillingRows.children, ...extractRows.children].forEach((r) => { const y = r._get(); if (y.tooth && isFutureRow(y) && !(y.tooth in m)) m[y.tooth] = null; });
      (cleanState.teeth || []).forEach((id) => { if (!m[id]) m[id] = 'cleaning'; });
      return m;
    }
    // Manual row edits reflect back onto the mouth (silent — no onTag loop).
    // The teeth the rows marked last time with no procedure (future-visit rows)
    // go when no row marks them any more.
    let rowConcern = [];
    function refreshMarks() {
      const m = computeMarksLive();
      odo.setMarks(m, rowConcern.filter((id) => !(id in m)));
      rowConcern = Object.keys(m).filter((id) => m[id] === null);
      paintAddLabels(); paintCarry();
    }

    function collectTreatment() {
      const extractions = Array.from(extractRows.children).map((r) => r._get()).filter((x) => x.tooth);
      if (extOther.value.trim() || extOtherTooth.value.trim()) extractions.push({ tooth: extOtherTooth.value.trim(), types: [], other: extOther.value.trim() });
      // D4: anesthetic saved as an ARRAY of per-administration entries.
      const anesthetic = Array.from(anesRows.children)
        .map((r) => r._get())
        .filter((a) => a.carps || a.location || a.tooth || a.name)
        .map((a) => ({
          agent: a.agent, carps: a.carps, location: a.location, tooth: a.tooth,
          ...(a.location_other ? { location_other: a.location_other } : {}),
          ...(a.name ? { name: a.name } : {}),
        }));
      const refDest = refTo.get();
      return {
        fillings: Array.from(fillingRows.children).map((r) => r._get()).filter((x) => x.tooth),
        extractions,
        cleaning: { ...cleanState, quad_detail: quadDetail.value.trim() },
        anesthetic,
        restorative: rState,
        // services is deliberately not sent: the card is retired, and a key
        // left out is kept as stored (see saveTreatment).
        referral_out: {
          to: refDest,
          to_other: refDest.includes('other') ? refOther.value.trim() : '',
          urgency: refUrgency.value,
          tooth: refTooth.value.trim(),
          reason: refReason.value.trim(),
        },
        other_procedures: otherProc.get(),
        clinical_notes: dentalNotes.get(),
        provider_name: providerName.value.trim(),
        // A signature on file stays only with the name it was given under, so
        // one person's signature is never kept under another's name.
        provider_signature: sigPad.getDataUrl()
          || (providerName.value.trim() === storedProvider ? tx.provider_signature : null) || null,
      };
    }
    function collectTriage() {
      return {
        complaint: complaint.get(),
        flags,
        // Checklist chips are gone from the UI (planning now happens here at the
        // dentist), but legacy stored checklists must round-trip untouched.
        checklist: tr.checklist || {},
        teeth: odo.getSelected(),
        teeth_notes: odo.getNotes(),
        notes: triageNotes.get(),
        xray_count: xrays.length,
        xrays_taken: xraysTaken.value.trim(),
        // Legacy only: carried through untouched so a re-save of an older visit
        // does not blank the station it recorded (saveTriage writes every column).
        xray_station: tr.xray_station || null,
        assigned_to: tr.assigned_to || null,
        status: (p.triage && p.triage.status) || 'ready',
        triage_signature: tr.triage_signature || null,
        triage_signer_name: tr.triage_signer_name || null,
      };
    }

    // v1.2.1: mode is false (save progress), 'complete' (mark the visit done and
    // send the patient onward — record STAYS editable), or 'lock' (optional
    // finalize that locks the record read-only). Nobody has to lock to move a
    // patient through to check-out. v0.0.15: 'waiting' saves the same way and
    // parks the patient in Treatment Waiting for a treatment chair.
    // A procedure row is kept by its tooth: one without a tooth number is
    // dropped by the save, and an extraction dropped that way also lost the
    // patient their extraction after-care sheet — with "Moved" shown as if all
    // was well. An extraction row always needs its tooth; a filling row once
    // anything is marked on it (the empty one the chart opens with is not a
    // filling).
    function rowWithoutTooth(mode) {
      const ext = Array.from(extractRows.children);
      for (let i = 0; i < ext.length; i++) {
        const x = ext[i]._get();
        if (!x.tooth) return { msg: `Extraction ${i + 1}: enter the tooth #, or remove the row with ✕.`, input: ext[i]._tooth };
        // Finishing the visit prints the after-care, and a surgical extraction
        // has instructions of its own — so by then each one needs its type.
        // (At Dental Triage, planning, it may not be known yet; and an
        // administrator correcting an older record is not made to invent a
        // type that was never recorded.)
        if ((mode === 'complete' || mode === 'lock') && !amending && !x.types.length) {
          return { msg: `Extraction #${x.tooth}: choose its type (Simple, Surgical…) — the after-care sheet depends on it.`, input: ext[i].querySelector('.chip-btn') };
        }
      }
      const fil = Array.from(fillingRows.children);
      for (let i = 0; i < fil.length; i++) {
        const f = fil[i]._get();
        if (!f.tooth && (f.surfaces.length || f.ant || f.post)) return { msg: `Filling ${i + 1}: enter the tooth #, or remove the row with ✕.`, input: fil[i]._tooth };
      }
      return null;
    }

    async function save(mode) {
      // Gate: the dentist can't document treatment until the general consent is on
      // file. Every kiosk check-in already captures it; if it's somehow missing,
      // the Consents panel above lets the patient complete it right here first.
      if (!(p.consents || []).some((c) => c.type === 'general')) {
        toast('The general consent must be completed before documenting treatment — use the Consents panel above.', 'error');
        return;
      }
      const noTooth = rowWithoutTooth(mode);
      if (noTooth) {
        toast(noTooth.msg, 'error');
        if (noTooth.input) {
          // A tooth box is marked itself; a missing type marks its row.
          if (noTooth.input.classList.contains('input')) noTooth.input.classList.add('input--invalid');
          else {
            const row = noTooth.input.closest('.ext-row');
            if (row) { row.classList.add('is-missing'); row.addEventListener('click', () => row.classList.remove('is-missing'), { once: true }); }
          }
          noTooth.input.focus();
        }
        return;
      }
      // Checked here so the dentist is told at once, rather than by a refusal
      // after the rest of the chart has been sent.
      const taken = xraysTaken.value.trim();
      if (taken && !(/^\d+$/.test(taken) && Number(taken) <= 99)) {
        toast('Number of X-rays taken must be a whole number from 0 to 99.', 'error');
        xraysTaken.focus();
        return;
      }
      // A referral is where the patient is sent. Urgency, a tooth or a reason
      // with nowhere ticked is not one — no count, list or printed record would
      // show it — so the dentist is asked where, rather than it being kept out
      // of sight.
      const refDest = refTo.get();
      if (!refDest.length && (refUrgency.value || refTooth.value.trim() || refReason.value.trim())) {
        toast(t('common.required') + ': Refer to', 'error');
        referralCard.open = true;
        const firstChip = refTo.node.querySelector('button');
        if (firstChip) firstChip.focus();
        return;
      }
      // "Other" is a destination only once it is named: ticked alone and left
      // blank it counted as a referral and printed as "Referred to: Other".
      if (refDest.includes('other') && !refOther.value.trim()) {
        toast(t('common.required') + ': Other destination', 'error');
        referralCard.open = true;
        refOther.focus();
        return;
      }
      const payload = collectTreatment();
      // v0.0.24: the Treatment waiting list says what each patient needs at a
      // chair (Filling / Extraction), so the dentist decides here — there is
      // no "undecided". Work marked for a future visit is not this visit's.
      // v0.0.26: nothing for a chair is not a dead end. A cleaning goes to
      // the hygienist; a visit that needs nothing more is finished here; or
      // the dentist goes back and adds the treatment. (Refusing with a toast
      // left hygiene patients stuck at Dental Triage.)
      if (mode === 'waiting' && !plannedForThisVisit(payload)) {
        const future = [...(payload.fillings || []), ...(payload.extractions || [])].some(isFutureRow);
        const next = await nothingForAChair(cleaningPlanned(payload), future);
        if (next === 'hygienist') return save('hygienist');
        if (next === 'complete') return save('complete');
        const firstTooth = (fillingRows.firstElementChild && fillingRows.firstElementChild._tooth) || (extractRows.firstElementChild && extractRows.firstElementChild._tooth);
        if (firstTooth && firstTooth.focus) firstTooth.focus();
        return;
      }
      // Every treatment note has to say who performed it — a record that leaves
      // this station unattributed is not a clinical record. Required whenever the
      // visit is finished or locked; a mid-treatment progress save is not blocked.
      if ((mode === 'complete' || mode === 'lock') && !payload.provider_name) {
        toast('Enter the dentist’s printed name — a treatment note has to say who provided the care.', 'error');
        if (providerName.scrollIntoView) providerName.scrollIntoView({ block: 'center' });
        providerName.focus();
        return;
      }
      // Completing a visit unsigned is a choice made on purpose, not by a tap
      // that skipped the pad: check-out and the Dashboard say it is unsigned
      // until someone signs it.
      if (mode === 'complete' && !payload.provider_signature) {
        const ok = await modal({
          title: 'Complete without a signature?',
          body: 'Nobody has signed this visit off. Go back and sign under Provider sign-off, or complete it now and sign later — check-out and the Dashboard will show it as not signed until someone does.',
          confirmText: 'Complete — sign later', cancelText: 'Go back and sign',
        });
        if (!ok) { sigPad.node.scrollIntoView && sigPad.node.scrollIntoView({ block: 'center' }); return; }
      }
      if (mode === 'lock') {
        // Re-signing an amended record is a new signature for what the record
        // now says: the one on file signed the record before the correction,
        // and falling back to it let "Re-sign & lock" lock with nobody signing.
        if (amending && !sigPad.getDataUrl()) { toast('Sign again to re-sign the corrected record — the signature on file was given before the amendment.', 'error'); return; }
        if (!payload.provider_signature) { toast('Provider signature is required to lock the record.', 'error'); return; }
        const ok = await modal({ title: 'Lock this record?', body: 'Locking finalizes this record so it can no longer be edited. This is optional — the patient moves to check-out without it. Continue?', confirmText: 'Sign off & lock', cancelText: 'Cancel' });
        if (!ok) return;
      }
      if (mode === 'hygienist') {
        // Sent on for a cleaning from Dental Triage: what the dentist charted
        // here (the note, the cleaning ticked) is saved first — the transfer
        // used to route the patient and leave it all behind — then the
        // patient goes to the hygienist's queue, where the cleaning is
        // completed. A patient waiting for (or at) a treatment chair, or whose
        // visit is finished, is only re-routed, as before: a save here would
        // take them out of the queue for a chair, or back into the clinic.
        try {
          if (atTriage) {
            await api.saveTriage(id, collectTriage());
            await api.saveTreatment(id, payload, false);
          }
          await api.routePatient(id, 'hygienist');
          toast('Sent to the hygienist — the cleaning is completed at the hygiene station', 'success');
          ctx.navigate('provider');
        } catch (e) { toast(e.message, 'error'); }
        return;
      }
      try {
        // Order matters: the treatment save is what sets the patient's status
        // (in treatment, waiting for a chair, completed), so it runs last.
        await api.saveTriage(id, collectTriage());
        await api.saveTreatment(id, payload, mode);
        toast(mode === 'lock' ? 'Record signed off and locked'
          : mode === 'complete' ? 'Visit complete — sent to check-out'
            : mode === 'waiting' ? 'Moved to Treatment Waiting — the patient is in the queue for a treatment chair'
              : amending ? 'Amendment saved — lock the record again when it is correct'
                : 'Progress saved', 'success');
        if (mode) ctx.navigate('provider'); else detail(id);
      } catch (e) { toast(e.message, 'error'); }
    }

    // B3: a patient sent to the dentist who only needs a cleaning can be handed
    // to the hygienist queue without leaving this screen.
    async function transferToHygienist() {
      // Treatment planned for this visit goes with a chair, not the hygienist:
      // sent there alone, the patient leaves the Dental Triage lists and the
      // cleaning can finish the visit without it — so that is said first.
      let planned = false;
      try { planned = plannedForThisVisit(collectTreatment()); } catch (_) { planned = false; }
      const ok = await modal({
        title: 'Send to the hygienist?',
        body: planned
          ? 'This chart has a filling, an extraction or other treatment planned for this visit. Sent to the hygienist, the patient leaves the Dental Triage lists, and the hygienist can finish the visit without that treatment. To keep them in the queue for a treatment chair, use Move Patient to Treatment Waiting instead.'
          : 'This saves the chart and moves the patient to the hygienist’s queue for a cleaning. Continue?',
        confirmText: planned ? 'Send to the hygienist anyway' : 'Send to the hygienist', cancelText: 'Cancel', danger: planned,
      });
      if (!ok) return;
      return save('hygienist');
    }
    // Move Patient to Treatment Waiting with nothing for a treatment chair:
    // what next? 'hygienist', 'complete' or null (back to the chart).
    function nothingForAChair(cleaning, future = false) {
      return new Promise((resolve) => {
        const overlay = el('div', { class: 'modal-overlay chair-choice' });
        const done = (v) => { overlay.remove(); resolve(v); };
        const choice = (cls, ic, label, v) => el('button', { class: `btn ${cls} btn--block`, type: 'button', 'data-choice': v || 'back', onClick: () => done(v) }, [icon(ic, { size: 16 }), label]);
        overlay.append(el('div', { class: 'modal-card' }, [
          el('h3', { class: 'modal-title' }, [cleaning ? 'A cleaning only — send to the hygienist?' : 'Nothing planned for a treatment chair']),
          el('div', { class: 'modal-body' }, [
            el('p', { style: 'margin:0 0 var(--space-3)' }, [cleaning
              ? 'This chart has a cleaning and no filling or extraction for this visit, so the patient does not wait for a treatment chair. Send them to the hygienist for the cleaning — or finish the visit here.'
              : 'Treatment Waiting is for a filling, an extraction or other work at a treatment chair. For a cleaning, send the patient to the hygienist. If nothing more is needed today, finish the visit here. Or go back and add the treatment.']),
            future ? el('p', { class: 'subtle small', style: 'margin:0 0 var(--space-3)' }, ['Work marked Future visit is for a later visit, not this one — tap This visit on a row to do it today.']) : null,
            el('div', { class: 'action-stack' }, [
              choice(cleaning ? 'btn--primary' : 'btn--soft', 'sparkle', 'Send to the hygienist for a cleaning', 'hygienist'),
              choice('btn--ghost', 'checkCircle', 'Finish the visit here — no treatment needed', 'complete'),
              choice(cleaning ? 'btn--ghost' : 'btn--primary', 'back', 'Go back to the chart', null),
            ]),
          ]),
        ]));
        overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
        document.body.append(overlay);
      });
    }

    /* ---------- render ---------- */
    const alertsSlot = el('div', { class: 'provider-alerts' });
    function paintAlerts() {
      alertsSlot.replaceChildren(...[
        // F12: blood thinners get their own prominent danger banner above other
        // flags. Driven by the EMT-confirmed answer combined with medication
        // detection (bloodThinnerStatus), not the medication list alone.
        thinnerStatus.onThinner ? el('div', { class: 'banner banner--alert' }, [
          icon('alert', { size: 16 }),
          el('div', {}, [
            el('strong', {}, ['BLOOD THINNER — confirm before extraction']),
            thinnerStatus.names.length ? el('div', { class: 'chip-row', style: 'margin-top:6px' }, thinnerStatus.names.map((n) =>
              el('span', { class: 'pill pill--danger' }, [icon('alert', { size: 12 }), n]))) : null,
          ]),
        ]) : null,
        // EMT station handoff — vitals, blood-thinner answer, who routed the patient.
        vitalsStrip(),
        flags.length ? el('div', { class: 'banner banner--alert' }, [icon('flag', { size: 16 }), 'Medical flags: ' + flags.join(' · ')]) : null,
      ].filter(Boolean));
    }
    paintAlerts();
    // A section of the intake corrected from this chart: the record the chart
    // reads follows it, and so do the flags, the banner and the summary.
    function historySaved(np) {
      ['medical_history', 'dental_history', 'demographics', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'age']
        .forEach((k) => { p[k] = np[k]; });
      if (np.triage) Object.assign(tr, { history_reviewed_at: np.triage.history_reviewed_at, history_reviewed_by_name: np.triage.history_reviewed_by_name });
      flags = clinicalFlags(p.medical_history);
      thinnerStatus = bloodThinnerStatus(p);
      paintAlerts();
      summarySlot.replaceChildren(...miniHist());
    }
    const summarySlot = el('div', { class: 'mini-hist', style: 'padding:0 var(--space-4) var(--space-4)' });
    function miniHist() {
      return [
        ...((md) => [
          el('div', {}, [el('b', {}, ['Allergies: ']), md.allergySummary]),
          // The one shared blood-thinner line, as the Cleanings chart reads it.
          ((bt) => el('div', { class: bt.level === 'danger' ? 'tone-danger' : '' }, [el('b', {}, ['Blood thinners: ']), bt.text.replace(/^Blood thinners:\s*/, '')]))(bloodThinnerText(p)),
          el('div', {}, [el('b', {}, ['Conditions: ']), md.yes.map((c) => c.label).join(', ') || (md.conditionsNone ? 'None (reviewed)' : 'None reported')]),
          md.unsure.length ? el('div', {}, [el('b', {}, ['Unsure: ']), md.unsure.map((c) => c.label).join(', ')]) : null,
          el('div', {}, [el('b', {}, ['Medications: ']), md.meds.map((m) => m.name).join(', ') || (md.medsNone ? 'None (reviewed)' : 'None reported')]),
        ])(medicalDisplay(p.medical_history, 'en')),
        el('div', {}, [el('b', {}, ['Consent: ']), (p.consents || []).some((c) => c.type === 'general') ? 'Signed' : 'Missing']),
      ].filter(Boolean);
    }
    summarySlot.replaceChildren(...miniHist());

    const panel = (ic, title, ...kids) => el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [icon(ic, { size: 15 }), title]), ...kids,
    ]);

    // v0.0.27: the chart as five phases under a step bar (chartLayout.js) —
    // Review, Examine, Treatment, Referral & notes, Sign off — in place of one
    // long column of cards of equal weight. Every card, field and button is
    // the one it always was; the optional ones are folded to a line that says
    // what they hold, open from the start when they hold something.

    // Health at a glance: the allergies, conditions, medicines and consent
    // first, with the full history (and its Edit) folded underneath.
    const historyPanel = patientInfoPanel(p, {
      priorVisits,
      title: `Full patient history${priorVisits.length ? ` · ${priorVisits.length} prior visit(s)` : ''}`,
      onSaved: historySaved,
    });
    const glance = el('div', { class: 'card chart-glance' }, [
      el('div', { class: 'card-title' }, [icon('clipboard', { size: 15 }), 'Health at a glance']),
      summarySlot,
      historyPanel,
    ]);
    summarySlot.style.padding = '0';

    const anesCount = () => Array.from(anesRows.children).map((r) => (r._get ? r._get() : {})).filter((a) => a.carps || a.location || a.tooth || a.name).length;
    const anesCard = foldCard({
      // Open from the start: most fillings and extractions record one.
      title: 'Anesthetic administered', ic: 'syringe', open: true, summary: recordedText(anesCount()),
      kids: [
        el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['Record each administration — agent, carpules, tooth and injection site. Add a row per site (e.g. #14 buccal infiltration, #30 IANB).']),
        anesRows,
        locked ? null : softBtn('plus', 'Add anesthetic', () => addAnes({})),
      ],
    });
    // Cleaning belongs to the hygienist: folded, so it never competes with
    // the dentist's fillings and extractions. Still fully usable, opened.
    const cleanCount = () => CLEANING_OPTS.filter(([k]) => cleanState[k]).length + (cleanState.teeth || []).length;
    const cleanCard = foldCard({
      title: 'Cleaning (usually done by the hygienist)', ic: 'checkCircle', open: false,
      summary: cleanCount() ? recordedText(cleanCount()) : 'Usually the hygienist',
      kids: [bulkCleanControl(), cleaning],
    });

    const steps = chartSteps([
      { key: 'review', title: 'Review', hint: 'Who the patient is, what to watch for, and the consents.', kids: [
        el('div', { class: 'chart-duo' }, [glance, consentsPanel()]),
        // Who saw the patient, and when: reference, folded to a line.
        (() => {
          const acc = accountabilityCard(p, tr, tx);
          if (!acc) return null;
          // Open on a record that has been signed off, or unlocked: who locked
          // it, and who unlocked it and why, is said only here.
          const lk = p.lock || {};
          return foldCard({ title: 'Accountability', ic: 'clipboard', summary: 'Who saw the patient, and when',
            open: !!(lk.locked || lk.unlocked_at),
            kids: Array.from(acc.children).filter((c) => !c.classList.contains('card-title')) });
        })(),
      ] },
      { key: 'examine', title: 'Examine', hint: 'The complaint, the X-rays taken, and the teeth of concern.', kids: [
        panel('clipboard', 'Visit',
          el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Chief complaint']), complaint.node]),
          el('div', { class: 'field-row', style: 'margin-bottom:10px' }, [
            el('label', { class: 'field', style: 'margin:0;max-width:190px' }, [el('span', { class: 'field-label' }, ['Number of X-rays taken']), xraysTaken]),
            el('div', {}, [el('span', { class: 'field-label' }, ['Images uploaded']), el('div', { style: 'padding-top:6px' }, [xrayCountEl])]),
            tr.xray_station ? el('div', {}, [el('span', { class: 'field-label' }, ['X-ray station (recorded earlier)']), el('div', { style: 'padding-top:6px' }, [String(tr.xray_station)])]) : null,
          ]),
          el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Triage notes']), triageNotes.node]),
        ),
        // The mouth — with F13 quadrant zoom buttons above the chart.
        panel('tooth', 'Odontogram — tap teeth of concern', quadZoomBar(), odo.node),
        // F10: oral-surgery consent tooth numbers (only when such a consent exists).
        consentTeethPanel(),
      ] },
      { key: 'treatment', title: 'Treatment', hint: 'What is done at this visit — or left for a future one. Optional sections open with a tap.', kids: [
        carrySlot,
        panel('pen', 'Fillings',
          fillingRows,
          locked ? null : addFillingBtn),
        panel('tooth', 'Extractions',
          extractRows,
          locked ? null : addExtractionBtn,
          el('div', { class: 'field-row', style: 'margin-top:10px' }, [
            el('label', { class: 'field', style: 'flex:1;margin:0' }, [el('span', { class: 'field-label' }, ['Other']), extOther]),
            el('label', { class: 'field', style: 'margin:0;max-width:90px' }, [el('span', { class: 'field-label' }, ['Tooth #']), extOtherTooth]),
          ])),
        restorativeCard,
        anesCard,
        cleanCard,
      ] },
      { key: 'notes', title: 'Referral, X-rays & notes', short: 'Referral & notes', hint: 'Anything the clinic cannot do today, the images, and your notes.', kids: [
        referralCard,
        // X-rays — E1/E2: a capture target with click OR drag-and-drop;
        // attachments show at once and print on the summary PDF.
        panel('xray', 'X-rays',
          el('p', { class: 'subtle small', style: 'margin:0 0 8px' }, ['Export the x-ray from DEXIS as a JPG, then tap Add X-ray to upload it — a quick form asks whether it’s a tooth, a quadrant, or general, names it, and files it to the chart. You can also drag an image straight onto the gallery. X-rays print on the summary PDF and sync to every laptop.']),
          gallery, fileInput),
        panel('clipboard', 'Notes',
          el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Other procedure']), otherProc.node]),
          el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Dental notes']), dentalNotes.node])),
      ] },
      { key: 'signoff', title: 'Sign off', hint: locked ? 'The record as it was signed off.' : 'Your printed name and signature — then the next step, in the bar at the foot of the screen.', kids: [
        panel('pen', 'Provider sign-off',
          el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Printed name']), providerName]),
          locked
            ? (tx.provider_signature ? el('img', { class: 'sig-locked', src: tx.provider_signature }) : el('span', { class: 'subtle' }, ['—']))
            : sigPad.node,
          locked
            ? exportButtons(ctx, id)
            // Correcting a finished visit an administrator unlocked: its "Save
            // amendment" and "Re-sign & lock" are in the bar at the foot.
            : amending ? null
            : el('div', { class: 'action-stack', style: 'margin-top:12px' }, [
                // Less-common actions tucked away so the screen isn't a wall of
                // buttons; the station's own actions are in the bar at the foot.
                el('details', { class: 'collapse', style: 'margin-top:8px' }, [
                  el('summary', { style: 'font-size:var(--fs-base)' }, ['More options']),
                  el('div', { class: 'collapse-body action-stack' }, [
                    // At Dental Triage, finishing the visit here (nothing that
                    // needs a treatment chair) is the exception, not the default.
                    atTriage ? el('button', { class: 'btn btn--ghost btn--block', type: 'button', onClick: () => save('complete') }, [icon('checkCircle', { size: 16 }), 'Mark visit complete — no treatment chair needed']) : null,
                    // Taken into a chair from Treatment Waiting and not treated
                    // after all: back in the queue for a chair.
                    p.status === 'in_treatment' && tr.treatment_waiting_at
                      ? el('button', { class: 'btn btn--ghost btn--block', type: 'button', onClick: () => save('waiting') }, [icon('calendar', { size: 16 }), 'Move back to Treatment Waiting']) : null,
                    el('button', { class: 'btn btn--ghost btn--block', type: 'button', onClick: transferToHygienist }, [icon('sparkle', { size: 16 }), 'Transfer to hygienist']),
                    el('button', { class: 'btn btn--ghost btn--block', type: 'button', onClick: () => save('lock') }, [icon('lock', { size: 16 }), 'Sign off & lock (make record read-only)']),
                    store.can('admin', 'doctor')
                      ? el('button', { class: 'btn btn--ghost btn--block', type: 'button', onClick: async () => {
                          try { const r = await api.pdfGenerate(id, 'summary'); if (r && r.saved) toast(`Saved: ${r.path}`, 'success'); }
                          catch (e) { toast(e.message, 'error'); }
                        } }, [icon('user', { size: 16 }), 'Patient summary PDF'])
                      : null,
                  ]),
                ]),
              ])),
      ] },
    ], { label: 'Dental Triage chart steps', id, who: `${p.first_name || ''} ${p.last_name || ''}`.trim() });

    // What each step holds, kept up to date as the chart is filled in: the
    // count of this visit's fillings and extractions on Treatment, and the
    // one-line summaries of the folded sections.
    function refreshSteps() {
      const nTx = Array.from(fillingRows.children).concat(Array.from(extractRows.children))
        .map((r) => (r._get ? r._get() : {})).filter((x) => x.tooth && !isFutureRow(x)).length;
      steps.setState('treatment', { count: nTx });
      // Ticked as at the other stations: Sign off once there is a printed
      // name and a signature (one on file counts only under its own name).
      const signed = !!providerName.value.trim() && !!(sigPad.getDataUrl() || (providerName.value.trim() === storedProvider && tx.provider_signature));
      steps.setState('signoff', { done: !locked && !amending && signed });
      restorativeCard.setSummary(recordedText(restorativeCount()));
      anesCard.setSummary(recordedText(anesCount()));
      cleanCard.setSummary(cleanCount() ? recordedText(cleanCount()) : 'Usually the hygienist');
      referralCard.setSummary(referralSummary());
    }
    let stepsQueued = false;
    const queueSteps = () => { if (stepsQueued) return; stepsQueued = true; setTimeout(() => { stepsQueued = false; refreshSteps(); }, 0); };
    ['input', 'change', 'click', 'pointerup'].forEach((type) => steps.node.addEventListener(type, queueSteps));
    refreshSteps();

    // mount() clears and appends while skipping nulls from the conditional
    // sections below (banners, consent panel, vitals strip).
    mount(root,
      el('div', { class: 'view-head chart-head' }, [
        el('div', {}, [
          backBtn(() => ctx.navigate('provider')),
          el('h1', {}, [`${p.first_name} ${p.last_name}`]),
          // Joined from what is known, so a blank gender is not a stray "· ·".
          el('p', { class: 'view-sub' }, [[p.age != null ? p.age + ' yrs' : null, p.gender || null, p.language === 'es' ? 'Español' : 'English',
            `Complaint: ${(tr.complaint) || p.dental_history.reason || '—'}`].filter(Boolean).join(' · ')]),
        ]),
        el('div', { style: 'display:flex;align-items:center;gap:var(--space-3)' }, [
          locked ? el('span', { class: 'pill pill--neutral' }, [icon('lock', { size: 12 }), 'Locked']) : statusPill(p.status, p),
        ]),
      ]),

      incompleteBanner(p, {
        isAdmin: store.is('admin'),
        // Deleting reaches every station and the cloud, so it asks first — the
        // same confirmation the Records screen has always used.
        onDelete: async () => {
          const ok = await modal({
            title: 'Delete this empty record?',
            body: 'This record has no name and no intake data. Deleting it removes it from this computer, the clinic cloud and every other station. This cannot be undone.',
            confirmText: 'Delete record', cancelText: 'Cancel', danger: true,
          });
          if (!ok) return;
          try { await api.deletePatient(id); toast('Empty record deleted', 'success'); ctx.navigate('provider'); } catch (e) { toast(e.message, 'error'); }
        },
        onNewCheckin: () => ctx.navigate('kiosk'),
      }),
      // The blood-thinner banner, the Vitals handoff and the medical flags, in
      // one slot that is repainted when the history is corrected from this
      // chart — without re-rendering the chart and losing what is typed in it.
      // Above the steps: what to watch for is never scrolled past.
      alertsSlot,
      // Signed off and locked (who, when; Unlock for an administrator), or
      // unlocked by an administrator to be amended (who, when, why).
      lockBanner(p, { onChanged: () => detail(id), lockedText: 'This record is signed off and locked. View or export below.' }),
      // v0.0.26: sent to the hygienist for a cleaning, and opened here (from
      // the board, or "At the hygienist"): the cleaning is finished at the
      // hygiene station, which this says — with the way there.
      !locked && tr.route === 'hygienist' && ['triaged', 'in_treatment'].includes(p.status)
        ? el('div', { class: 'banner banner--info at-hygienist-banner' }, [icon('sparkle', { size: 16 }),
          el('span', {}, ['This patient is booked for a cleaning with the hygienist. The cleaning is charted and finished on the Cleanings screen.']),
          store.can('admin', 'hygienist') ? el('button', { class: 'btn btn--sm btn--soft', type: 'button', onClick: () => ctx.navigate('hygienist', { id }) }, ['Open in Cleanings']) : null])
        : null,
      // Parked for a treatment chair. Said plainly, because the next save here
      // is what takes the patient out of that queue and into treatment.
      !locked && p.status === 'treatment_waiting' ? el('div', { class: 'banner banner--info' }, [icon('calendar', { size: 16 }),
        `Treatment waiting — examined at Dental Triage${p.treatment_waiting_by_name ? ' by ' + p.treatment_waiting_by_name : ''}${tr.treatment_waiting_at ? ' · ' + fmtWhen(tr.treatment_waiting_at) : ''}. Saving here takes the patient into treatment.`]) : null,

      // D2: shared tooth-number quick-pick source (invisible; referenced by inputs).
      teethDatalist,

      steps.node,

      // The station's actions, kept at the foot of the screen: the chart is
      // several screens tall, and they used to be at the very bottom of it.
      // Which one leads follows where the patient is. At Dental Triage the
      // next step is a treatment chair, so "Move to Treatment Waiting" leads
      // and completing the visit is under More options — it used to be the
      // most prominent button, and sent untreated patients to check-out.
      locked ? null : actionBar(),
    );
    refreshMarks();
  }
}

/* ---------------- F20: accountability card ---------------- */
// Who took vitals / triaged / signed off, with timestamps. Also surfaces the
// authoritative vitals (staff triage columns preferred, intake self-report as fallback).
function accountabilityCard(p, tr, tx) {
  tr = tr || {};
  tx = tx || {};
  const lines = [];
  const line = (ic, label, name, when) => {
    if (!name && !when) return;
    lines.push(el('div', { class: 'kv' }, [
      el('span', { class: 'kv-k' }, [icon(ic, { size: 13 }), ' ', label]),
      el('span', { class: 'kv-v' }, [`${name || '—'}${when ? ' · ' + fmtWhen(when) : ''}`]),
    ]));
  };
  // Vitals reader: prefer authoritative triage vitals, else intake self-report.
  const mh = p.medical_history || {};
  const sys = tr.bp_systolic != null ? tr.bp_systolic : mh.bp_systolic;
  const dia = tr.bp_diastolic != null ? tr.bp_diastolic : mh.bp_diastolic;
  const hr = tr.heart_rate != null ? tr.heart_rate : mh.heart_rate;
  const fromTriage = tr.bp_systolic != null || tr.bp_diastolic != null || tr.heart_rate != null;
  const bp = bpStatus(sys, dia); // red when systolic > 180 or diastolic > 100
  const vitalsStr = [];
  if (sys != null || dia != null) vitalsStr.push(`BP ${sys != null ? sys : '—'}/${dia != null ? dia : '—'}${bp.high ? ' — HIGH' : ''}`);
  if (hr != null) vitalsStr.push(`HR ${hr}`);
  if (tr.glucose != null) vitalsStr.push(`BS ${tr.glucose}`);
  if (tr.respiration != null) vitalsStr.push(`RESP ${tr.respiration}`);

  const lk = p.lock || {};
  line('user', 'Triaged by', p.triaged_by_name, tr.triaged_at);
  line('syringe', 'Vitals by', p.vitals_by_name, tr.vitals_at);
  // Who went through the medical history with the patient at this visit.
  if (historyReviewText(p)) line('clipboard', 'History reviewed by', tr.history_reviewed_by_name, tr.history_reviewed_at);
  line('calendar', 'Moved to Treatment Waiting by', p.treatment_waiting_by_name, tr.treatment_waiting_at);
  // "Signed off" means locked. A visit marked complete without the lock
  // (optional since v1.2.1) was completed, not signed off, and says so.
  line('pen', 'Completed by', p.completed_by_name, tx.completed_at);
  if (lk.locked) line('lock', 'Signed off & locked by', lk.locked_by_name, lk.locked_at);
  if (lk.unlocked_at) {
    lines.push(el('div', { class: 'kv' }, [
      el('span', { class: 'kv-k' }, [icon('unlock', { size: 13 }), ' ', 'Unlocked by']),
      el('span', { class: 'kv-v' }, [`${lk.unlocked_by_name || '—'} · ${fmtWhen(lk.unlocked_at)}${lk.unlock_reason ? ' — ' + lk.unlock_reason : ''}`]),
    ]));
  }
  if (p.dismissed_by_name || p.dismissed_at) line('checkCircle', 'Checked out by', p.dismissed_by_name, p.dismissed_at);

  if (!lines.length && !vitalsStr.length) return null;
  return el('div', { class: 'card' }, [
    el('div', { class: 'card-title' }, [icon('clipboard', { size: 15 }), 'Accountability']),
    vitalsStr.length ? el('div', { class: 'chip-row', style: 'margin-bottom:10px' }, [
      el('span', { class: bp.high ? 'pill pill--danger' : 'pill pill--info' }, [icon('syringe', { size: 12 }), `${t('intake.vitalsTitle')}: ${vitalsStr.join(' · ')}`]),
      el('span', { class: 'subtle small' }, [fromTriage ? '(staff-measured)' : '(patient self-report)']),
    ]) : null,
    lines.length ? el('div', { class: 'kv-grid' }, lines) : null,
  ]);
}

/* ---------------- small UI helpers ---------------- */
function input(value, placeholder, disabled, cls = '') {
  const i = el('input', { class: 'input ' + cls, value, placeholder });
  if (disabled) i.disabled = true;
  return { node: i, input: i, get: () => i.value.trim() };
}
function textarea(value, placeholder, rows, disabled) {
  const ta = el('textarea', { class: 'input textarea', rows: rows || 3, placeholder }, [value || '']);
  if (disabled) ta.disabled = true;
  return { node: ta, get: () => ta.value.trim() };
}
function toggleChip(label, on, cb, disabled) {
  const b = el('button', { type: 'button', class: 'chip-btn' + (on ? ' chip-btn--on' : '') }, [label]);
  if (disabled) b.disabled = true;
  else b.addEventListener('click', () => { const now = !b.classList.contains('chip-btn--on'); b.classList.toggle('chip-btn--on', now); cb(now); });
  return b;
}
// What earlier visits left "for a future visit" and no later visit has done,
// oldest visit first. priorVisits is db.patientHistory (newest first); each
// carries `future` rows and the `done` teeth it treated. One item per kind
// and tooth — the latest plan for that tooth wins.
export function stillToDo(priorVisits) {
  const open = new Map();
  const key = (kind, tooth) => `${kind}:${String(tooth || '').trim().toUpperCase()}`;
  [...(Array.isArray(priorVisits) ? priorVisits : [])].reverse().forEach((v) => {
    // Done: that item — and, for a tooth taken out, anything else planned
    // for it (a filling on a tooth that is gone is never still to do).
    (v.done || []).forEach((d) => {
      open.delete(key(d.kind, d.tooth));
      if (d.kind === 'extraction') open.delete(key('filling', d.tooth));
    });
    // A filling left for later on a tooth this same visit took out is stale.
    // (Not a later filling beside today's — a temporary one now, a permanent
    // one later — nor a later extraction: a root left for surgery.)
    const gone = new Set((v.done || []).filter((d) => d.kind === 'extraction').map((d) => key('filling', d.tooth)));
    (v.future || []).forEach((f) => {
      if (!String(f.tooth || '').trim()) return;
      if (gone.has(key(f.kind, f.tooth))) return;
      open.delete(key(f.kind, f.tooth));
      open.set(key(f.kind, f.tooth), { ...f, from: v.event_name || '', from_at: v.created_at || '' });
    });
  });
  return [...open.values()];
}
// v0.0.26: a cleaning on the chart — a cleaning box ticked, or teeth tagged
// for it — which is the hygienist's work, not a treatment chair's.
export function cleaningPlanned(payload) {
  const c = (payload && payload.cleaning) || {};
  return Object.entries(c).some(([k, v]) => (k === 'teeth' ? Array.isArray(v) && v.length > 0 : k !== 'quad_detail' && v === true));
}
// Is anything planned for a treatment chair at this visit? The rule the
// Treatment waiting list's Treatment column reads (db.treatmentNeeds).
export function plannedForThisVisit(payload) {
  if (!payload) return false;
  const has = (r) => !!(String(r.tooth || '').trim() || (typeof r.other === 'string' && r.other.trim()));
  if (thisVisitRows(payload.fillings).some(has) || thisVisitRows(payload.extractions).some(has)) return true;
  if (String(payload.other_procedures || '').trim()) return true;
  // Not a cleaning: the hygienist and the dentist tick the same boxes, so a
  // cleaning already done would read as work still waiting for a chair. A
  // cleaning-only patient goes to the hygienist (Transfer to hygienist).
  return Object.values(payload.restorative || {}).some((v) => v && typeof v === 'object' && v.on);
}
// v0.0.24: This visit | Future visit, on each filling and extraction row. A
// row for a future visit stays on the chart (and is offered again at the
// patient's next visit) but is not counted, printed or given after-care as
// work done today. Words from ROW_STATUS, shared with the printed record.
function visitToggle(future, disabled, onChange) {
  let fut = !!future;
  const mk = (val, label) => {
    const b = el('button', { type: 'button', class: 'visit-seg-btn', 'data-visit': val, 'aria-pressed': String((val === 'future') === fut) }, [label]);
    if (disabled) b.disabled = true;
    else b.addEventListener('click', () => { fut = val === 'future'; paint(); onChange && onChange(fut); });
    return b;
  };
  const now = mk('now', ROW_STATUS.now);
  const later = mk('future', ROW_STATUS.future);
  const node = el('div', { class: 'visit-seg', role: 'group', title: 'Is this done at this visit, or left for a future visit?' }, [now, later]);
  function paint() {
    now.classList.toggle('on', !fut); later.classList.toggle('on', fut);
    now.setAttribute('aria-pressed', String(!fut)); later.setAttribute('aria-pressed', String(fut));
  }
  paint();
  return { node, future: () => fut };
}
// The keys of a stored row this screen does not edit, to be saved back as they
// were (a shape an older or newer build wrote), minus the ones it rebuilds.
function legacyKeys(row, rebuilt) {
  const out = {};
  Object.keys(row || {}).forEach((k) => { if (!rebuilt.includes(k) && row[k] !== undefined) out[k] = row[k]; });
  return out;
}
function iconBtn(name, onClick) { return el('button', { class: 'btn btn--ghost btn--sm btn--icon', type: 'button', onClick }, [icon(name, { size: 15 })]); }
function ghostBtn(name, label, onClick) { return el('button', { class: 'btn btn--ghost btn--sm', onClick }, [icon(name, { size: 15 }), label]); }
function softBtn(name, label, onClick) { return el('button', { class: 'btn btn--soft btn--sm', type: 'button', onClick }, [icon(name, { size: 15 }), label]); }
function backBtn(onClick) { return el('button', { class: 'btn btn--ghost btn--sm', onClick }, [icon('back', { size: 15 }), t('common.back')]); }
function chevronBtn(label, onClick) { return el('button', { class: 'btn btn--primary btn--sm', onClick }, [label, icon('chevron', { size: 15 })]); }
function flagDot(n) { return el('span', { class: 'flag-dot' }, [icon('flag', { size: 13 }), String(n)]); }

// Seed the odontogram from existing treatment + triage so the mouth reflects
// prior work and per-tooth notes round-trip.
function initialTeeth(tx, tr) {
  const data = {};
  // v0.0.24: a tooth left for a future visit is a tooth of concern, not
  // today's filling or extraction.
  (tx.fillings || []).forEach((f) => { if (f.tooth) data[f.tooth] = { tx: isFutureRow(f) ? null : 'filling', note: f.note || '' }; });
  (tx.extractions || []).forEach((x) => { if (x.tooth && !x.other) data[x.tooth] = { tx: isFutureRow(x) ? (data[x.tooth] ? data[x.tooth].tx : null) : 'extraction', note: x.note || (data[x.tooth] && data[x.tooth].note) || '' }; });
  toothList(tx.cleaning && tx.cleaning.teeth).forEach((id) => { if (!data[id]) data[id] = { tx: 'cleaning', note: '' }; });
  (tr.teeth || []).forEach((id) => { if (!data[id]) data[id] = { tx: null, note: (tr.teeth_notes && tr.teeth_notes[id]) || '' }; });
  Object.entries(tr.teeth_notes || {}).forEach(([id, note]) => { if (data[id] && !data[id].note) data[id].note = note; });
  return data;
}

export function exportButtons(ctx, id) {
  // Export/print/PDF are admin+doctor only — keep the shared component safe to
  // reuse in any view (defensive; matches the IPC permission).
  if (!store.can('admin', 'doctor')) return el('span', { class: 'subtle small' }, ['Export requires a doctor or admin account.']);
  const run = async (fn) => {
    try { const r = await fn(); if (r && r.saved) ctx.toast(`Saved: ${r.path}`, 'success'); else if (r && r.printed) ctx.toast('Sent to printer', 'success'); }
    catch (e) { ctx.toast(e.message, 'error'); }
  };
  // Streamlined: ONE clear primary (the full record) with the other formats
  // tucked under "More formats" so the screen isn't a wall of buttons.
  return el('div', { class: 'action-stack', style: 'margin-top:12px' }, [
    el('button', { class: 'btn btn--primary btn--block', onClick: () => run(() => api.pdfGenerate(id, 'full')) }, [icon('save', { size: 16 }), 'Save record PDF']),
    el('details', { class: 'collapse', style: 'margin-top:4px' }, [
      el('summary', { style: 'font-size:var(--fs-base)' }, ['More formats']),
      el('div', { class: 'collapse-body action-stack' }, [
        el('button', { class: 'btn btn--ghost btn--block', onClick: () => run(() => api.pdfGenerate(id, 'progress')) }, [icon('clipboard', { size: 16 }), 'Progress note PDF']),
        el('button', { class: 'btn btn--ghost btn--block', onClick: () => run(() => api.pdfGenerate(id, 'summary')) }, [icon('user', { size: 16 }), 'Patient summary PDF']),
        el('button', { class: 'btn btn--ghost btn--block', onClick: () => run(() => api.pdfPrint(id, 'full')) }, [icon('print', { size: 16 }), 'Print']),
        el('button', { class: 'btn btn--ghost btn--block', onClick: () => run(() => api.exportRecordUsb(id)) }, [icon('upload', { size: 16 }), 'Save to patient USB']),
      ]),
    ]),
  ]);
}

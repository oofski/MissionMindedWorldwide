import { el, clear, mount, toast, modal } from '../dom.js';
import { t } from '../i18n.js';
import { api } from '../api.js';
import { icon } from '../icons.js';
import { SignaturePad } from '../components/signature.js';
import { Odontogram } from '../components/odontogram.js';
import { patientInfoPanel, historyAnswer } from '../components/patientHistory.js';
import { lockBanner } from '../components/recordLock.js';
import { bloodThinnerText, bpStatus } from '../medFlags.js';
import { medicalDisplay } from '../medicalHistory.js';
import { store } from '../store.js';
import { statusPill } from './dashboard.js';
import { scanBox } from '../components/wristband.js';
import { chartSteps, glanceCard } from '../components/chartLayout.js';
import { sortedByWait, waitCell, waitOrderNote, arrivedAt } from '../waitTimes.js';
import { toothList } from '../../i18n/dentalLists.js';

// Cleaning options a hygienist performs (mirrors the provider's cleaning set).
const CLEANING_OPTS = [
  ['adult_prophy', 'Adult prophy'], ['adult_fluoride', 'Adult fluoride'], ['gross_debridement', 'Gross debridement'],
  ['quad_deep_scaling', 'Quadrant deep scaling'], ['sealant', 'Sealant'], ['ohi', 'Oral hygiene instruction'],
];
const QUADRANTS = [['UR', 'UR'], ['UL', 'UL'], ['LR', 'LR'], ['LL', 'LL']];
const fmtWhen = (ts) => { if (!ts) return ''; const d = new Date(ts); return isNaN(d) ? String(ts) : d.toLocaleString(); };
const routedToHygienist = (p) => p.route === 'hygienist' || p.route === 'both';
const needsDoctor = (cl = {}) => !!(cl.extraction || cl.filling);

// Hygienist view: a focused cleaning station. Patients the EMT station routes
// to the hygienist land here; the doctor's extraction/filling work stays on
// the Provider screen. This screen changes only the cleaning and its sign-off;
// the rest of the chart is sent back as it was opened, and a save is refused
// if another station has changed the chart since (see `opened` below), so the
// two roles can work the same chart without overwriting each other.
export function renderHygienist(ctx, params = {}) {
  const root = el('div', { class: 'view' });
  if (params.id) detail(params.id); else queue();
  return root;

  async function queue() {
    ctx.setDetail && ctx.setDetail(false);
    const patients = await api.listPatients({});
    const live = patients.filter((p) => p.status !== 'dismissed');
    // B1/B2 QUEUE GATE: a patient only belongs in the cleaning queue once the EMT
    // has signed them off into a clinical queue (status 'triaged'/'in_treatment',
    // or 'treatment_waiting' — examined at Dental Triage and waiting for a
    // chair, which a 'both' patient can be while still due a cleaning) AND they
    // were routed to the hygienist. Checked-in patients stay with the EMT.
    // v0.0.26: longest wait first — from when they were sent for the cleaning
    // — the top going next (it was A–Z).
    const sentAt = (p) => p.routed_at || p.vitals_at || arrivedAt(p);
    // Still waiting for their cleaning first (the next to call at the top);
    // then those being seen — on this chair, or a dentist's — or whose
    // cleaning is already on the chart while they wait for a treatment chair.
    const routed = live.filter((p) => routedToHygienist(p) && ['triaged', 'treatment_waiting', 'in_treatment'].includes(p.status));
    const waitingForCleaning = (p) => p.status === 'triaged' || (p.status === 'treatment_waiting' && !p.cleaning_on_chart);
    const forCleaning = [...sortedByWait(routed.filter(waitingForCleaning), sentAt), ...sortedByWait(routed.filter((p) => !waitingForCleaning(p)), sentAt)];
    const nWaitingClean = routed.filter(waitingForCleaning).length;
    // A patient waiting for a treatment chair stays in this list after their
    // cleaning is saved — the visit is not over until the dentist's treatment
    // — so the row says a cleaning is on the chart, or it could be done twice.
    // It says no more than that: Dental Triage charts cleanings too, and the
    // row cannot tell one this station did from one only planned there
    // (listPatients cleaning_on_chart). So the cleaning stays due (the teal
    // pill) and the mark asks for a look at the chart, never "done".
    const cleaningOnChart = (p) => p.status === 'treatment_waiting' && p.cleaning_on_chart;
    const rows = forCleaning.map((p) => el('tr', { style: 'cursor:pointer', onClick: () => detail(p.id) }, [
      el('td', {}, [el('strong', {}, [`${p.last_name}, ${p.first_name}`])]),
      el('td', { class: 'num' }, [p.age != null ? String(p.age) : '—']),
      el('td', {}, [p.complaint || '—']),
      el('td', {}, [
        routedToHygienist(p) ? el('span', { class: 'pill pill--teal' }, [icon('sparkle', { size: 12 }), 'Cleaning']) : el('span', { class: 'subtle small' }, ['—']),
        cleaningOnChart(p) ? el('span', { class: 'pill pill--warning', style: 'margin-left:6px' }, [icon('alert', { size: 12 }), 'Cleaning on chart — check before starting']) : null,
      ]),
      el('td', { class: 'wait-col' }, [waitingForCleaning(p)
        ? waitCell(p, { since: sentAt })
        : waitCell(p, { since: sentAt, timer: false, seen: p.status === 'in_treatment' ? 'Being seen' : 'Cleaning on chart' })]),
      el('td', {}, [statusPill(p.status, p)]),
      el('td', {}, [el('button', { class: 'btn btn--primary btn--sm', onClick: (e) => { e.stopPropagation(); detail(p.id); } }, ['Open', icon('chevron', { size: 15 })])]),
    ]));
    clear(root);
    root.append(
      el('div', { class: 'view-head' }, [
        el('div', {}, [el('h1', {}, ['Cleanings']), el('p', { class: 'view-sub' }, [`${forCleaning.length} routed for cleaning · ${live.length} patient(s) in clinic`])]),
        el('button', { class: 'btn btn--ghost btn--sm', onClick: queue }, [icon('refresh', { size: 15 }), 'Refresh']),
      ]),
      el('div', { style: 'margin-bottom:var(--space-4)' }, [scanBox({ onFound: (pt) => detail(pt.id) })]),
      el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, [icon('sparkle', { size: 15 }), 'Routed for cleaning']),
        nWaitingClean > 1 ? waitOrderNote('Longest wait first — the top of the list goes next. Patients already being seen follow.') : null,
        el('div', { class: 'data-table-wrap' }, [
          el('table', { class: 'data-table' }, [
            el('thead', {}, [el('tr', {}, ['Patient', 'Age', 'Complaint', 'Cleaning', 'Waiting', 'Status', ''].map((h) => el('th', {}, [h])))]),
            el('tbody', {}, rows.length ? rows : [el('tr', {}, [el('td', { colspan: 7, class: 'empty' }, ["No patients sent to the hygienist yet — they'll appear here once the EMT signs them off."])])]),
          ]),
        ]),
      ]),
    );
  }

  async function detail(id) {
    ctx.setDetail && ctx.setDetail(true);
    let p = await api.getPatient(id);
    // The hygienist needs the medical history as much as the dentist does — they
    // decide whether it is safe to scale someone on a blood thinner, and they are
    // the ones who spot an extraction and transfer it on. Load their prior visits
    // too, so the panel shows the same picture the dentist gets.
    const priorVisits = await api.patientHistory(id).catch(() => []);
    const tx = p.treatment || {};
    const tr = p.triage || {};
    const cl = tr.checklist || {};
    const locked = !!tx.locked;
    // Unlocked by an administrator after the visit was finished, to correct it.
    const amending = !!(p.lock && p.lock.amending);
    const alsoDoctor = (p.triage && p.triage.route === 'both') || needsDoctor(cl);
    // Examined at Dental Triage and waiting for a treatment chair when the
    // chart was opened: the station saves the cleaning and leaves them waiting,
    // and the data layer refuses a sign-off from here (db.hygienistFinalize),
    // so the buttons say that rather than offering what cannot happen. That
    // button sends its own intent ('cleaning_waiting'), which never completes
    // the visit.
    const waitingForChair = p.status === 'treatment_waiting';
    const me = store.user || null;
    // The chart does not refresh while it is open, and every save below
    // carries the whole chart — the dentist's extractions, anesthetic, notes
    // and signature as they were when it was opened. So each save says what
    // was opened, taken now (the patient panel below replaces p when the
    // history is corrected), and the data layer refuses it, writing nothing,
    // if another station has changed the chart or moved the patient since
    // (db.saveTreatment's data.opened).
    const opened = { status: p.status, chart_rev: tx.chart_rev || null };

    // Cleaning state — preserved from any prior save; teeth tracked as a Set.
    const cleanState = { ...(tx.cleaning || {}) };
    // An older record's teeth as a string ("1,2") used to become a set of
    // characters here, and was saved back with the comma as a tooth.
    const teeth = new Set(toothList(cleanState.teeth));

    const odo = Odontogram({
      mode: 'adult',
      txOptions: ['cleaning'],
      teeth: Object.fromEntries([...teeth].map((tid) => [tid, { tx: 'cleaning', note: '' }])),
      onTag: (tid) => { if (!locked) teeth.add(tid); },
      onUntag: (tid) => { if (!locked) teeth.delete(tid); },
    });

    // Bulk-clean a whole quadrant at once (F14) — the odontogram already renders
    // its own quadrant-zoom control and tagged-teeth list, so we only add this.
    const quadDetail = el('input', { class: 'input input--sm', placeholder: 'Quadrant(s) e.g. UR, LL', value: cleanState.quad_detail || '', style: cleanState.quad_deep_scaling ? '' : 'display:none' });
    const bulkSel = el('select', { class: 'input input--sm', style: 'max-width:120px' },
      QUADRANTS.map(([q, l]) => el('option', { value: q }, [l])));
    // Above the chart, not under it: marking a whole quadrant is the quick way,
    // and it used to sit below a chart a screen tall.
    const bulkClean = el('div', { class: 'inline-row hyg-bulk' }, [
      el('span', { class: 'field-label' }, ['Bulk clean quadrant']),
      bulkSel,
      el('button', { class: 'btn btn--soft btn--sm', type: 'button', disabled: locked ? 'disabled' : null, onClick: () => {
        const ids = odo.quadrantIds(bulkSel.value);
        if (!ids.length) { toast('No teeth in that quadrant.', 'info'); return; }
        odo.bulkTag(ids, 'cleaning'); ids.forEach((tid) => teeth.add(tid));
      } }, [icon('checkCircle', { size: 14 }), 'Mark all cleaned']),
    ]);

    // Cleaning option chips.
    const chipRow = el('div', { class: 'chip-row' }, CLEANING_OPTS.map(([k, label]) => {
      const b = el('button', { type: 'button', class: 'chip-btn' + (cleanState[k] ? ' chip-btn--on' : '') }, [label]);
      b.addEventListener('click', () => {
        if (locked) return;
        cleanState[k] = !cleanState[k]; b.classList.toggle('chip-btn--on');
        if (k === 'quad_deep_scaling') quadDetail.style.display = cleanState[k] ? '' : 'none';
      });
      return b;
    }));

    const notes = el('textarea', { class: 'input textarea', rows: 2, placeholder: 'Cleaning notes (optional)', disabled: locked ? 'disabled' : null }, [tx.clinical_notes || '']);
    // The printed name is the person saving here — whoever is signed in. It
    // used to open with the name already on the chart, which for a patient
    // Dental Triage parked, or one a dentist has in a chair, is the dentist's:
    // the cleaning was saved, and printed, as the dentist's. Correcting a
    // finished record (amending) keeps the name it was signed under.
    const storedName = tx.provider_name || '';
    const hygName = el('input', { class: 'input', placeholder: 'Printed name',
      value: ((locked || amending) ? (storedName || (me ? me.full_name : '')) : ((me && me.full_name) || storedName)),
      disabled: locked ? 'disabled' : null });
    // A signature drawn or cleared ticks the Sign off step (set up below).
    let onSigChange = () => {};
    const sigPad = SignaturePad({ onChange: () => onSigChange() });

    // Build a full treatment payload that PRESERVES the doctor's fillings/
    // extractions/anesthetic and only rewrites the cleaning + sign-off fields.
    // Restorative, Services and the dentist's Referral are carried through too:
    // leaving them out used to wipe the dentist's denture and pulpotomy entries
    // on every save here.
    function buildPayload() {
      const name = hygName.value.trim() || storedName || null;
      return {
        fillings: tx.fillings || [],
        extractions: tx.extractions || [],
        anesthetic: tx.anesthetic || [],
        restorative: tx.restorative || {},
        services: tx.services || {},
        referral_out: tx.referral_out || null,
        other_procedures: tx.other_procedures || null,
        cleaning: { ...cleanState, teeth: [...teeth], quad_detail: quadDetail.value.trim() },
        clinical_notes: notes.value.trim() || tx.clinical_notes || null,
        provider_name: name,
        // A signature on file stays only with the name it was given under: the
        // dentist's signature is not kept under the hygienist's name.
        provider_signature: sigPad.getDataUrl() || (name === (storedName || null) ? tx.provider_signature : null) || null,
        opened,
      };
    }

    // v1.2.1: mode is false (save), 'complete' (mark the cleaning done and send
    // the patient onward — stays editable), 'lock' (optional read-only
    // finalize), or 'waiting' (the finished cleaning of a patient waiting for a
    // treatment chair). Every save goes to the data layer as this station's
    // own mode ('cleaning', 'cleaning_complete', 'cleaning_lock',
    // 'cleaning_waiting'): the station saying what it is doing, so a patient
    // waiting for a treatment chair keeps their place whoever is signed in here
    // (an administrator can work this screen). For them a finished cleaning is
    // not a finished visit — the dentist's treatment is still to come — so it
    // is saved and they stay in the queue for their chair, and the sign-off
    // waits for the dentist.
    async function save(mode) {
      const payload = buildPayload();
      // Same rule as the dentist: a cleaning record has to name the hygienist
      // who did it, not just when the record is locked. The name typed here —
      // the one already on the chart may be another station's.
      if ((mode === 'complete' || mode === 'lock' || mode === 'waiting') && !hygName.value.trim()) {
        toast('Enter the hygienist’s printed name — a treatment note has to say who provided the care.', 'error');
        hygName.focus();
        return;
      }
      // As at the dentist's chart: completing unsigned is a deliberate "sign
      // later", and check-out and the Dashboard show it as unsigned.
      if (mode === 'complete' && !payload.provider_signature) {
        const ok = await modal({
          title: 'Complete without a signature?',
          body: 'Nobody has signed this cleaning off. Go back and sign, or complete it now and sign later — check-out and the Dashboard will show it as not signed until someone does.',
          confirmText: 'Complete — sign later', cancelText: 'Go back and sign',
        });
        if (!ok) { sigPad.node.scrollIntoView && sigPad.node.scrollIntoView({ block: 'center' }); return; }
      }
      if (mode === 'lock') {
        // A re-sign after an amendment is a new signature, never the one on
        // file from before the correction (see the Dental Triage screen).
        if (amending && !sigPad.getDataUrl()) { toast('Sign again to re-sign the corrected record — the signature on file was given before the amendment.', 'error'); return; }
        if (!payload.provider_signature) { toast('Signature is required to lock the record.', 'error'); return; }
        const ok = await modal({ title: 'Lock this record?', body: 'Locking finalizes the record so it can no longer be edited. Optional — the patient moves to check-out without it. Continue?', confirmText: 'Sign off & lock', cancelText: 'Cancel' });
        if (!ok) return;
      }
      try {
        const saved = await api.saveTreatment(id, payload, { complete: 'cleaning_complete', lock: 'cleaning_lock', waiting: 'cleaning_waiting' }[mode] || 'cleaning');
        const stillWaiting = (mode === 'complete' || mode === 'waiting') && !!saved && saved.status === 'treatment_waiting';
        toast(stillWaiting ? 'Cleaning saved — the patient is still waiting for a treatment chair at Dental Triage, where the visit is completed'
          : mode === 'lock' ? 'Cleaning signed off and locked' : mode === 'complete' ? 'Cleaning complete — sent to check-out'
          : amending ? 'Amendment saved — lock the record again when it is correct' : 'Cleaning saved', 'success');
        if (mode) queue(); else detail(id);
      } catch (e) { toast(e.message, 'error'); }
    }

    // B3: hand a patient off to Dental Triage when they actually need
    // restorative work (extraction/filling). Confirms, routes, then refreshes back
    // to the queue (the patient leaves the cleaning list once routed there). The
    // route key stays 'dentist'; only the station's name changed.
    async function transferToDentist() {
      const ok = await modal({
        title: 'Transfer to Dental Triage?',
        body: 'Send this patient to Dental Triage for restorative work (extraction/filling). They will leave the cleaning queue. Continue?',
        confirmText: 'Transfer to Dental Triage', cancelText: 'Cancel',
      });
      if (!ok) return;
      try {
        await api.routePatient(id, 'dentist');
        toast('Patient transferred to Dental Triage', 'success');
        queue();
      } catch (e) { toast(e.message, 'error'); }
    }

    // A cleaning completed to "sign later" is signed without a chart save,
    // which would move the patient (or, once they are checked out, be
    // refused): its signature and nothing else.
    async function signCleaning() {
      const name = hygName.value.trim();
      const sig = sigPad.getDataUrl();
      if (!name) { toast('Enter the hygienist’s printed name — a treatment note has to say who provided the care.', 'error'); hygName.focus(); return; }
      if (!sig) { toast('Sign in the box above first.', 'error'); return; }
      try { await api.signTreatment(id, { provider_name: name, provider_signature: sig }); toast('Cleaning signed', 'success'); detail(id); }
      catch (e) { toast(e.message, 'error'); }
    }

    /* ---------- render ----------
       v0.0.27: the chart as four steps under a step bar (chartLayout.js) —
       Review, Cleaning performed, Teeth cleaned, Sign off — in place of a
       chart a screen tall at the top, the cleaning under it, the whole history
       open below that and the sign-off off to one side. Every field and
       button is the one it was; the station's buttons are in the bar at the
       foot of the screen, where they stay while the chart scrolls. */

    // The blood-thinner alert (reconciled the SAME way as EMT/dentist/PDF) —
    // the hygienist can transfer to the dentist for an extraction, so surface
    // it. Above the steps, so it is never scrolled past. Repainted when the
    // history is corrected from the patient panel.
    const thinnerSlot = el('div', { class: 'hyg-alerts' });
    function paintThinner() {
      const bt = bloodThinnerText(p);
      thinnerSlot.replaceChildren(...(bt.level === 'danger'
        ? [el('div', { class: 'banner banner--alert' }, [icon('alert', { size: 16 }), el('span', {}, [bt.text])])]
        : []));
    }
    paintThinner();

    // Health at a glance: what to watch for before scaling, read from the
    // record (the same readings every station uses), the full history folded
    // underneath it. A red value is a flag on the record or a Yes to look
    // into; amber, an answer the patient was unsure of. The history's other
    // answers — under a doctor's care, major surgery, smoking, an older
    // record's pregnancy and hospital questions — are added here whenever
    // they say anything but No, so nothing the patient answered Yes or Unsure
    // to sits only in the fold.
    const upFirst = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
    const unsureTone = (v) => (v === 'unsure' ? 'warn' : null);
    // Answered, and not No (nor the pregnancy row's "Not applicable").
    const tells = (v) => v != null && v !== '' && v !== 'no' && v !== 'na';
    // A medicine as the history's table has it: its dose and what it is for
    // ride with the name when the record has them.
    const medText = (m) => [m.name, m.dose].filter(Boolean).join(' ') + (m.reason ? ` (${m.reason})` : '');
    function healthGlance() {
      const md = medicalDisplay(p.medical_history, 'en');
      const bt = bloodThinnerText(p);
      const consented = (p.consents || []).some((c) => c.type === 'general');
      return glanceCard({
        className: 'hyg-glance',
        rows: [
          { label: 'Allergies', value: md.allergySummary,
            tone: md.allergies.length || md.allergyStatus === 'yes' ? 'danger' : md.allergyStatus === 'unsure' ? 'warn' : null },
          // The one shared blood-thinner line, without its "Blood thinners:" label.
          { label: 'Blood thinners', value: upFirst(bt.text.replace(/^Blood thinners:\s*/, '')),
            tone: bt.level === 'danger' ? 'danger' : bt.level === 'ok' ? 'ok' : null },
          { label: 'Conditions', value: md.yes.map((c) => c.label).join(', ') || (md.conditionsNone ? 'None (reviewed)' : 'None reported'),
            tone: md.yes.some((c) => c.flag) ? 'danger' : null },
          md.unsure.length ? { label: 'Unsure', value: md.unsure.map((c) => c.label).join(', '), tone: 'warn' } : null,
          tells(md.underTreatment) ? { label: 'Under doctor\u2019s care', value: historyAnswer(md.underTreatment),
            tone: md.underTreatment === 'yes' ? 'danger' : unsureTone(md.underTreatment) } : null,
          md.surgery === 'yes' ? { label: 'Major surgery (6 mo)', value: md.surgerySites.length ? `Yes — ${md.surgerySites.join(', ')}` : 'Yes' } : null,
          tells(md.smoke) ? { label: 'Smokes / tobacco', value: historyAnswer(md.smoke), tone: unsureTone(md.smoke) } : null,
          // An older record's retired questions, named as the history names them.
          ...md.legacyRows.filter((r) => tells(r.value)).map((r) => ({
            label: md.version === 2 ? r.label + ' (earlier form)' : r.label, value: String(historyAnswer(r.value)),
            tone: r.key === 'pregnancy' && r.value === 'yes' ? 'danger' : unsureTone(r.value),
          })),
          { label: 'Medications', value: md.meds.map(medText).join(', ') || (md.medsNone ? 'None (reviewed)' : 'None reported') },
          { label: 'Consent', value: consented ? 'Signed' : 'Missing', tone: consented ? null : 'warn' },
        ],
      });
    }
    let glanceNode = healthGlance();
    function paintGlance() { const next = healthGlance(); glanceNode.replaceWith(next); glanceNode = next; }

    // The vitals taken at Vitals, beside it: a blood pressure over the
    // hypertensive-crisis line shows red, as on every other screen (bpStatus).
    function vitalsGlance() {
      const has = (v) => v != null && v !== '';
      const reading = (s, d) => {
        const high = bpStatus(s, d).high;
        return `${has(s) ? s : '—'}/${has(d) ? d : '—'}${high ? ' — HIGH' : ''}`;
      };
      const hasBp = has(tr.bp_systolic) || has(tr.bp_diastolic);
      const rechecks = Array.isArray(tr.bp_rechecks) ? tr.bp_rechecks : [];
      const card = glanceCard({
        title: 'Vitals',
        className: 'hyg-vitals',
        rows: [
          { label: 'Blood pressure', value: hasBp ? reading(tr.bp_systolic, tr.bp_diastolic) : '',
            tone: bpStatus(tr.bp_systolic, tr.bp_diastolic).high ? 'danger' : null },
          rechecks.length ? { label: 'Re-checks', value: rechecks.map((r) => reading(r.bp_systolic, r.bp_diastolic)).join(', '),
            tone: rechecks.some((r) => bpStatus(r.bp_systolic, r.bp_diastolic).high) ? 'danger' : null } : null,
          { label: 'Heart rate', value: has(tr.heart_rate) ? String(tr.heart_rate) : '' },
          has(tr.glucose) ? { label: 'Blood sugar', value: `${tr.glucose} mg/dL` } : null,
          has(tr.respiration) ? { label: 'Respiration', value: `${tr.respiration}/min` } : null,
          p.vitals_by_name ? { label: 'Recorded by', value: p.vitals_by_name } : null,
        ],
      });
      const title = card.querySelector('.card-title');
      if (title && title.firstChild) title.replaceChild(icon('syringe', { size: 15 }), title.firstChild);
      return card;
    }

    // The patient panel: the whole history under the glance — open, as the
    // cleaning station has always had it (v1.5.26: not hidden behind a
    // toggle), with the dental answers and consents the glance leaves out.
    // Read it, and correct it (the hygienist is often the one the patient
    // tells about a new medication). It saves in place; the cleaning is not
    // re-rendered, and the glance and the alert follow the correction.
    const historyPanel = patientInfoPanel(p, {
      open: true,
      priorVisits,
      title: `Patient health history${priorVisits.length ? ` · ${priorVisits.length} prior visit(s)` : ''}`,
      onSaved: (np) => { p = np; paintThinner(); paintGlance(); },
    });

    const cleaningCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [icon('sparkle', { size: 15 }), 'Cleaning performed']),
      chipRow,
      el('div', { class: 'hyg-quad-detail' }, [quadDetail]),
      el('label', { class: 'field hyg-notes' }, [el('span', { class: 'field-label' }, ['Notes']), notes]),
    ]);

    // The odontogram in its own full-width card (D7), so the .odo-arch SVG
    // (min-width 680px) has room to render at full size.
    const teethCard = el('div', { class: 'card' }, [
      el('div', { class: 'card-title' }, [icon('tooth', { size: 15 }), 'Odontogram — tap teeth cleaned']),
      bulkClean,
      odo.node,
    ]);

    const finished = p.status === 'completed' || p.status === 'dismissed';
    // Completed to "sign later" and still unsigned: only its signature is asked for.
    const signLater = !locked && !amending && finished && !tx.provider_signature;
    const signoffCard = el('div', { class: 'card hyg-signoff' }, [
      el('div', { class: 'card-title' }, [icon('pen', { size: 15 }), 'Sign off']),
      el('div', { class: 'hyg-signoff-grid' }, [
        el('div', { class: 'hyg-signoff-who' }, [
          el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Hygienist (printed name)']), hygName]),
          tx.completed_at ? el('p', { class: 'subtle small' }, [`Completed by ${p.completed_by_name || tx.provider_name || '—'} · ${fmtWhen(tx.completed_at)}`]) : null,
          !locked && !amending && !signLater && waitingForChair
            ? el('p', { class: 'subtle small hyg-signoff-note' }, ['Waiting for a treatment chair — the treating dentist signs off and locks the record once their treatment is done.'])
            : null,
        ]),
        el('div', { class: 'hyg-signoff-sig' }, [
          // Locked: the signature it was signed off with, not an empty pad.
          locked ? el('div', { class: 'sigpad-hint' }, ['Signature']) : null,
          locked
            ? (tx.provider_signature ? el('img', { class: 'sig-locked', src: tx.provider_signature, alt: 'Signature on file' }) : el('span', { class: 'subtle' }, ['—']))
            : sigPad.node,
        ]),
      ]),
    ]);

    // The station's actions, in the bar at the foot of the screen. Which one
    // leads follows where the patient is: a patient waiting for a treatment
    // chair has their cleaning saved and keeps their place (the data layer
    // refuses a sign-off from here, so none is offered); everyone else is
    // marked complete, with the optional lock beside it. (Sending the patient
    // to Dental Triage instead is not the next step of the cleaning: it stays
    // in the header, by the status, where it always was — and the bar fits
    // on one line on a small laptop.)
    function actionBar() {
      if (locked) return null;
      const btn = (cls, ic, label, onClick, title) => el('button', { class: `btn ${cls}`, type: 'button', title: title || null, onClick }, [icon(ic, { size: 16 }), label]);
      let kids;
      if (signLater) {
        kids = [
          el('span', { class: 'subtle small' }, ['Completed without a signature — sign above, then:']),
          btn('btn--primary', 'pen', 'Sign the cleaning', signCleaning),
        ];
      } else if (amending) {
        // Correcting a finished visit: save the correction (the patient
        // stays where they are), then sign it off and lock it again.
        kids = [
          btn('btn--ghost', 'save', 'Save amendment', () => save(false)),
          btn('btn--primary', 'lock', 'Re-sign & lock', () => save('lock')),
        ];
      } else {
        kids = [
          btn('btn--ghost', 'save', 'Save cleaning', () => save(false)),
          waitingForChair ? null : btn('btn--ghost', 'lock', 'Sign off & lock (optional)', () => save('lock')),
          waitingForChair
            ? btn('btn--primary', 'checkCircle', 'Save cleaning — patient still waiting for a chair', () => save('waiting'))
            : btn('btn--primary', 'checkCircle', 'Mark cleaning complete', () => save('complete'), alsoDoctor ? 'Doctor work is pending — normally the provider finishes' : ''),
        ];
      }
      return el('div', { class: 'chart-actions-bar hyg-actions' }, kids);
    }

    const signoffHint = locked ? 'The record as it was signed off.'
      : amending ? 'Correcting a signed-off record: sign again, then save or re-sign in the bar at the foot of the screen.'
      : signLater ? 'Completed without a signature — sign here, then Sign the cleaning in the bar at the foot of the screen.'
      : 'Your printed name and signature — then the next step, in the bar at the foot of the screen.';
    const steps = chartSteps([
      { key: 'review', title: 'Review', hint: 'What to watch for before you start. The full history opens below.', kids: [
        el('div', { class: 'chart-duo hyg-review' }, [glanceNode, vitalsGlance()]),
        historyPanel,
      ] },
      { key: 'cleaning', title: 'Cleaning performed', short: 'Cleaning',
        hint: locked ? 'What was done at this visit.' : 'Tap each one done at this visit, and add any notes.', kids: [cleaningCard] },
      { key: 'teeth', title: 'Teeth cleaned', short: 'Teeth',
        hint: locked ? 'The teeth cleaned at this visit.' : 'Tap each tooth cleaned, or mark a whole quadrant at once.', kids: [teethCard] },
      { key: 'signoff', title: 'Sign off', hint: signoffHint, kids: [signoffCard] },
    ], { label: 'Cleaning chart steps', id, who: `${p.first_name || ''} ${p.last_name || ''}`.trim() });

    // What each step holds, kept up to date as the chart is filled in: the
    // cleanings ticked, the teeth tagged, and whether it is signed.
    // (The signature on file counts as long as the printed name is the one it
    // was given under — as the save sees it — except on a corrected record,
    // which is re-signed afresh.)
    const keepsStoredSig = () => !amending && !!tx.provider_signature && (hygName.value.trim() || storedName || null) === (storedName || null);
    function refreshSteps() {
      const nClean = CLEANING_OPTS.filter(([k]) => cleanState[k]).length;
      steps.setState('cleaning', { done: nClean > 0, count: nClean });
      steps.setState('teeth', { done: teeth.size > 0, count: teeth.size });
      steps.setState('signoff', { done: locked || !sigPad.isEmpty() || keepsStoredSig() });
    }
    let stepsQueued = false;
    const queueSteps = () => { if (stepsQueued) return; stepsQueued = true; setTimeout(() => { stepsQueued = false; refreshSteps(); }, 0); };
    ['input', 'change', 'click'].forEach((type) => steps.node.addEventListener(type, queueSteps));
    onSigChange = queueSteps;
    refreshSteps();

    // mount() clears and skips null children — the conditional banners below
    // would otherwise render as literal "null" text via native append().
    mount(root,
      el('div', { class: 'view-head chart-head' }, [
        el('div', {}, [
          el('button', { class: 'btn btn--ghost btn--sm', onClick: () => queue() }, [icon('back', { size: 15 }), t('common.back')]),
          el('h1', {}, [`${p.first_name} ${p.last_name}`]),
          // Joined from what is known, so a blank gender is not a stray "·".
          el('p', { class: 'view-sub' }, [[p.age != null ? p.age + ' yrs' : null, p.gender || null].filter(Boolean).join(' · ')]),
        ]),
        el('div', { class: 'inline-row', style: 'align-items:center;gap:8px;margin-top:0' }, [
          // Not while the record is locked, or unlocked only to correct a
          // finished visit — neither is a patient waiting to be moved on.
          locked || amending ? null : el('button', { class: 'btn btn--soft btn--sm hyg-transfer', type: 'button', onClick: transferToDentist, title: 'Send to Dental Triage for restorative work' }, [icon('tooth', { size: 15 }), 'Transfer to Dental Triage']),
          statusPill(p.status, p),
        ]),
      ]),

      // Signed off and locked (who, when; Unlock for an administrator), or
      // unlocked by an administrator to be amended (who, when, why).
      lockBanner(p, { onChanged: () => detail(id) }),
      alsoDoctor && !locked ? el('div', { class: 'banner banner--info' }, [icon('tooth', { size: 16 }), 'This patient is also flagged for the doctor (extraction/filling). Save your cleaning and leave sign-off to the provider.']) : null,
      thinnerSlot,

      steps.node,

      actionBar(),
    );
  }
}

import { el, clear, toast, modal } from '../dom.js';
import { t } from '../i18n.js';
import { api } from '../api.js';
import { icon } from '../icons.js';
import { patientInfoPanel, openSectionEditor } from '../components/patientHistory.js';
import { lockBanner } from '../components/recordLock.js';
import { store } from '../store.js';
import { bloodThinnerStatus, bloodThinnerText, bpStatus, BP_SYS_MAX, BP_DIA_MAX } from '../medFlags.js';
import { statusPill } from './dashboard.js';
import { sortedByName } from '../patientSort.js';
import { sortedByWait, waitCell, waitOrderNote, arrivedAt, clockText } from '../waitTimes.js';
import { scanBox, wristbandLabel, printWristband } from '../components/wristband.js';
import { VITAL_LIMITS, vitalsProblems } from '../vitalsRange.js';
import { chartSteps } from '../components/chartLayout.js';

// Before a reading is saved: one that cannot be real is refused, naming it,
// and one that is possible but unusual is put to the EMT to re-check first.
// `inputs` (key → input) marks the impossible fields on screen. Resolves true
// when the readings may be saved.
async function readingsOk(v, inputs = {}) {
  const sets = [vitalsProblems(v), ...((v.bp_rechecks || []).map((r, i) => vitalsProblems(r, `Re-check #${i + 1}: `)))];
  const impossible = sets.flatMap((x) => x.impossible);
  const unusual = sets.flatMap((x) => x.unusual);
  Object.values(inputs).forEach((inp) => inp && inp.classList.remove('input--invalid'));
  if (impossible.length) {
    impossible.forEach((x) => { if (inputs[x.key] && !/^Re-check/.test(x.msg)) inputs[x.key].classList.add('input--invalid'); });
    toast(impossible[0].msg + (impossible.length > 1 ? ` (and ${impossible.length - 1} more)` : ''), 'error');
    return false;
  }
  if (!unusual.length) return true;
  return modal({
    title: 'Check these readings',
    body: el('div', {}, [
      el('p', { style: 'margin:0 0 var(--space-2)' }, ['Please re-take or re-check before saving:']),
      el('ul', { style: 'margin:0;padding-left:18px' }, unusual.map((x) => el('li', {}, [x.msg]))),
    ]),
    confirmText: 'Readings are correct — save', cancelText: 'Re-enter',
  });
}

// Route metadata shared by the queue pills, the next-step card and the toasts.
// 'both' is retained only so legacy records still render a sensible label — the
// EMT no longer routes to both (check-in is either/or), so it is never offered.
// The 'dentist' key is the Dental Triage station; the stored key never changed.
const ROUTES = {
  dentist: {
    label: 'Dental Triage',
    choice: 'Dental Triage (fillings / extractions)',
    pill: 'pill--info',
    ic: 'tooth',
    toast: 'Signed off — sent to the Dental Triage queue',
  },
  hygienist: {
    label: 'Hygienist',
    choice: 'Hygienist (cleaning)',
    pill: 'pill--purple',
    ic: 'sparkle',
    toast: 'Signed off — sent to the hygienist queue',
  },
  both: {
    label: 'Dental Triage + Hygienist',
    choice: 'Both — Dental Triage + hygienist',
    pill: 'pill--warning',
    ic: 'checkCircle',
    toast: 'Sent to the Dental Triage and hygienist queues',
  },
};

// The "other" provider for a one-tap transfer. 'both' has no single opposite.
const OTHER = { dentist: 'hygienist', hygienist: 'dentist' };

function routePill(route, prefix = '') {
  const r = ROUTES[route];
  if (!r) return el('span', { class: 'subtle small' }, ['—']);
  return el('span', { class: `pill ${r.pill}` }, [el('span', { class: 'pill-dot' }), `${prefix}${r.label}`]);
}

function fmtWhen(w) {
  if (!w) return '';
  const d = new Date(w);
  return isNaN(d.getTime()) ? String(w) : d.toLocaleString();
}

// EMT / Nurse view (F11): record vitals, confirm blood thinners, go through the
// patient's medical history with them (and correct it), then sign the patient
// off to the Dental Triage or hygienist queue. v0.0.15: the four-question "EMT
// review" card is gone — the whole history is reviewed and edited here with
// the check-in form itself; what those four questions recorded on older visits
// is still shown, with the history, as the earlier EMT confirmations.
export function renderEmt(ctx, params = {}) {
  const root = el('div', { class: 'view' });
  if (params.id) detail(params.id); else queue();
  return root;

  async function queue() {
    ctx.setDetail && ctx.setDetail(false);
    const patients = await api.listPatients({});
    // v0.0.26: the patients waiting for Vitals first, longest wait at the
    // top — the top goes next — then everyone already sent on, A–Z. (All of
    // it was A–Z, and nobody could tell who had waited longest.)
    const notDismissed = patients.filter((p) => p.status !== 'dismissed');
    const atVitals = sortedByWait(notDismissed.filter((p) => p.status === 'checked_in'));
    const sentOn = sortedByName(notDismissed.filter((p) => p.status !== 'checked_in'));
    const live = [...atVitals, ...sentOn];
    const canExport = store.can('admin', 'doctor', 'checkout');
    // A rule between the two: the ones still to see above it, the ones
    // already sent on (looked up, not worked down) below.
    const firstSent = atVitals.length ? sentOn[0] : null;
    const rows = live.map((p) => el('tr', {
      class: p === firstSent ? 'emt-row--first-sent' : null,
      style: 'cursor:pointer',
      onClick: () => openChart(p.id),
    }, [
      el('td', {}, [el('strong', {}, [`${p.last_name}, ${p.first_name}`]),
        (p.flags && p.flags.length) ? el('span', { class: 'flag-dot' }, [icon('flag', { size: 13 }), String(p.flags.length)]) : null,
        // Pre-registered online — flag it at the FIRST station so staff confirm arrival.
        p.preregistered ? el('span', { class: 'pill pill--info', style: 'margin-left:6px', title: 'Pre-registered online — confirm arrival' }, ['Pre-reg']) : null,
        // v0.0.26: registered at the desk with the basics only — the health
        // questions are asked here.
        p.health_pending ? el('span', { class: 'pill pill--warning health-qs-pill', style: 'margin-left:6px', title: 'Registered at the desk — ask the medical and dental questions at this station' }, ['Health Qs']) : null]),
      el('td', { class: 'num' }, [p.age != null ? String(p.age) : '—']),
      el('td', {}, [p.complaint || '—']),
      // Waiting here: since they arrived, counting. Already sent on: when
      // they arrived.
      el('td', { class: 'wait-col' }, [p.status === 'checked_in'
        ? waitCell(p)
        : el('span', { class: 'subtle small' }, [arrivedAt(p) ? `Arrived ${clockText(arrivedAt(p))}` : '—'])]),
      el('td', {}, [p.has_vitals
        ? el('span', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), 'Vitals done'])
        : el('span', { class: 'subtle small' }, ['Needs vitals'])]),
      el('td', {}, [routePill(p.route)]),
      el('td', {}, [statusPill(p.status, p)]),
      el('td', {}, [el('div', { style: 'display:flex;gap:var(--space-1);justify-content:flex-end;align-items:center' }, [
        // C3: export a summary PDF straight from the list, without opening the
        // row — offered only to the roles allowed to export (pdf:generate), so
        // an EMT is never handed a button that can only answer "no permission".
        canExport ? el('button', {
          class: 'btn btn--ghost btn--sm',
          title: 'Patient summary PDF',
          onClick: (e) => { e.stopPropagation(); exportSummary(p.id); },
        }, [icon('records', { size: 15 })]) : null,
        el('button', {
          class: 'btn btn--primary btn--sm',
          onClick: (e) => { e.stopPropagation(); openChart(p.id); },
        }, ['Open', icon('chevron', { size: 15 })]),
      ])]),
    ]));
    clear(root);
    root.append(
      el('div', { class: 'view-head' }, [
        el('div', {}, [
          el('h1', {}, ['Vitals & Routing']),
          el('p', { class: 'view-sub' }, [
            `Station 2 — record vitals, then sign each patient off to Dental Triage or the hygienist · ${live.length} patient(s)`,
          ]),
        ]),
        el('button', { class: 'btn btn--ghost btn--sm', onClick: queue }, [icon('refresh', { size: 15 }), 'Refresh']),
      ]),
      // Scanning the band is the intended way in: it beats hunting a name in a
      // queue of fifty, and it is the step the paper flow already assumes.
      el('div', { style: 'margin-bottom:var(--space-4)' }, [
        scanBox({ onFound: (p) => openChart(p.id) }),
      ]),
      el('div', { class: 'card' }, [
        atVitals.length > 1 ? waitOrderNote(`Waiting for Vitals (${atVitals.length}) first, longest wait at the top — the top of the list goes next. Patients already sent on follow, A–Z.`) : null,
        el('div', { class: 'data-table-wrap' }, [
          el('table', { class: 'data-table' }, [
            el('thead', {}, [el('tr', {}, ['Patient', 'Age', 'Complaint', 'Arrived / waiting', 'Vitals', 'Next', 'Status', ''].map((h) => el('th', {}, [h])))]),
            el('tbody', {}, rows.length ? rows : [el('tr', {}, [el('td', { colspan: 8, class: 'empty' }, ['No patients.'])])]),
          ]),
        ]),
      ]),
    );
  }

  // A chart opened from the queue starts at its first step: the screen kept
  // the queue's scroll, and a patient picked from far down the list opened
  // part-way down the health history. (A repaint of the chart itself, after
  // a save, stays where it was.)
  async function openChart(id) {
    const sc = root.closest('.main-scroll');
    await detail(id);
    if (sc && root.isConnected) sc.scrollTop = 0;
  }

  // C3: generate a summary PDF for a patient (used from the list rows).
  async function exportSummary(id) {
    try {
      const res = await api.pdfGenerate(id, 'summary');
      if (res && res.saved) toast(`Saved: ${res.path}`, 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
  }

  // Sign-off: route the patient to a clinical queue, toast, then re-render.
  // v1.5.24: vitals are a hard gate, so save whatever is typed in the vitals
  // fields BEFORE routing — otherwise a reading the nurse has just entered but
  // not saved would be refused by the guard, which would read as a bug.
  async function doRoute(id, route, pendingVitals) {
    try {
      if (pendingVitals && (pendingVitals.bp_systolic || pendingVitals.heart_rate || pendingVitals.glucose || pendingVitals.respiration)) {
        if (!(await readingsOk(pendingVitals))) return;
        await api.saveVitals(id, pendingVitals);
      }
      await api.routePatient(id, route);
      toast((ROUTES[route] && ROUTES[route].toast) || 'Patient routed', 'success');
    } catch (e) {
      toast(e.message, 'error');
    }
    detail(id);
  }

  async function detail(id) {
    ctx.setDetail && ctx.setDetail(true);
    // `p` follows the record as the history is edited on this screen, so the
    // blood-thinner prompt and banner read the medications as they now stand.
    let p = await api.getPatient(id);
    const tr = p.triage || {};
    const m = p.medical_history || {};
    // A signed-off, locked record is read here, not changed: the data layer
    // refuses vitals and routing on it for everyone but an administrator.
    const readOnly = !!(p.treatment && p.treatment.locked) && !store.is('admin');
    // The step bar (built at the foot of this function) and its ticks: the
    // readings saved, the health questions asked and the history reviewed,
    // the patient signed off.
    let steps = null;
    function refreshSteps() {
      if (!steps) return;
      const tri = p.triage || {};
      steps.setState('vitals', { done: tri.bp_systolic != null || tri.heart_rate != null });
      steps.setState('history', { done: !p.health_pending && !!tri.history_reviewed_at });
      steps.setState('signoff', { done: !!tri.emt_signed_off });
    }

    const lim = (k) => ({ min: String(VITAL_LIMITS[k].min), max: String(VITAL_LIMITS[k].max) });
    const sys = el('input', { class: 'input', type: 'number', ...lim('bp_systolic'), placeholder: t('intake.bpSys'), value: tr.bp_systolic != null ? tr.bp_systolic : (m.bp_systolic || '') });
    const dia = el('input', { class: 'input', type: 'number', ...lim('bp_diastolic'), placeholder: t('intake.bpDia'), value: tr.bp_diastolic != null ? tr.bp_diastolic : (m.bp_diastolic || '') });
    const hr = el('input', { class: 'input', type: 'number', ...lim('heart_rate'), placeholder: t('intake.hr'), value: tr.heart_rate != null ? tr.heart_rate : (m.heart_rate || '') });
    // MMW Clearance also records blood sugar and respiration — the printed
    // record's band is BP / BS / PULSE / RESP.
    const glu = el('input', { class: 'input', type: 'number', ...lim('glucose'), placeholder: 'mg/dL', value: tr.glucose != null ? tr.glucose : '' });
    const resp = el('input', { class: 'input', type: 'number', ...lim('respiration'), placeholder: '/min', value: tr.respiration != null ? tr.respiration : '' });

    // Turn the blood-pressure reading RED when it hits hypertensive-crisis levels
    // (systolic over 180 or diastolic over 100). The offending field(s) go red as
    // the EMT types, and a red warning line appears below the vitals.
    const bpWarn = el('div', { class: 'banner banner--alert', style: 'margin-top:var(--space-2);display:none' }, [
      icon('alert', { size: 16 }), el('span', {}, ['']),
    ]);
    function refreshBpHighlight() {
      const st = bpStatus(sys.value, dia.value);
      const paint = (inp, hi) => {
        inp.style.borderColor = hi ? 'var(--danger, #c0392b)' : '';
        inp.style.color = hi ? 'var(--danger, #c0392b)' : '';
        inp.style.fontWeight = hi ? '700' : '';
      };
      paint(sys, st.sysHigh);
      paint(dia, st.diaHigh);
      if (st.high) {
        const parts = [];
        if (st.sysHigh) parts.push(`systolic ${st.sys} (> ${BP_SYS_MAX})`);
        if (st.diaHigh) parts.push(`diastolic ${st.dia} (> ${BP_DIA_MAX})`);
        bpWarn.querySelector('span').textContent = `High blood pressure — ${parts.join(', ')}. Recheck and flag before treatment.`;
        bpWarn.style.display = '';
      } else {
        bpWarn.style.display = 'none';
      }
      updateRecheckAffordance();
    }
    sys.addEventListener('input', refreshBpHighlight);
    dia.addEventListener('input', refreshBpHighlight);
    [sys, dia, hr, glu, resp].forEach((inp) => inp.addEventListener('input', () => inp.classList.remove('input--invalid')));

    // BP re-checks: when the primary reading is high, the EMT may record up to TWO
    // additional readings. Each row highlights red the same way as the primary.
    const recheckRows = el('div', {});
    function makeRecheck(r = {}) {
      if (recheckRows.children.length >= 2) return;
      const rs = el('input', { class: 'input', type: 'number', ...lim('bp_systolic'), placeholder: t('intake.bpSys'), value: r.bp_systolic != null ? r.bp_systolic : '' });
      const rd = el('input', { class: 'input', type: 'number', ...lim('bp_diastolic'), placeholder: t('intake.bpDia'), value: r.bp_diastolic != null ? r.bp_diastolic : '' });
      const rh = el('input', { class: 'input', type: 'number', ...lim('heart_rate'), placeholder: t('intake.hr'), value: r.heart_rate != null ? r.heart_rate : '' });
      const paintRow = () => {
        const st = bpStatus(rs.value, rd.value);
        const c = (inp, hi) => { inp.style.borderColor = hi ? 'var(--danger, #c0392b)' : ''; inp.style.color = hi ? 'var(--danger, #c0392b)' : ''; inp.style.fontWeight = hi ? '700' : ''; };
        c(rs, st.sysHigh); c(rd, st.diaHigh);
      };
      rs.addEventListener('input', paintRow); rd.addEventListener('input', paintRow);
      // On the same columns as the first reading, so each number sits under
      // its own: systolic under systolic, pulse under pulse.
      const row = el('div', { class: 'field emt-recheck-row' }, [
        el('span', { class: 'field-label' }, [`Re-check #${recheckRows.children.length + 1}`]),
        el('div', { class: 'vitals-grid emt-vitals-grid' }, [rs, rd, rh]),
      ]);
      row._get = () => ({ bp_systolic: rs.value.trim(), bp_diastolic: rd.value.trim(), heart_rate: rh.value.trim() });
      recheckRows.append(row);
      paintRow();
      updateRecheckAffordance();
    }
    const addRecheckBtn = el('button', { class: 'btn btn--ghost btn--sm', type: 'button', style: 'margin-top:var(--space-2)', onClick: () => makeRecheck() }, [icon('plus', { size: 15 }), 'Add another BP reading']);
    const recheckSection = el('div', { class: 'emt-recheck', style: 'margin-top:var(--space-2);display:none' }, [
      el('p', { class: 'subtle small', style: 'margin:0' }, ['Blood pressure is high — you may record up to two more readings.']),
      recheckRows,
      addRecheckBtn,
    ]);
    function updateRecheckAffordance() {
      const high = bpStatus(sys.value, dia.value).high;
      recheckSection.style.display = (high || recheckRows.children.length) ? '' : 'none';
      addRecheckBtn.style.display = (!readOnly && high && recheckRows.children.length < 2) ? '' : 'none';
    }
    (tr.bp_rechecks || []).slice(0, 2).forEach((r) => makeRecheck(r));

    // Current vitals to carry through to secondary saves (avoids clobbering). The
    // re-checks travel with every save so a blood-thinner save preserves them.
    function currentVitals() {
      return {
        bp_systolic: sys.value.trim(), bp_diastolic: dia.value.trim(), heart_rate: hr.value.trim(),
        glucose: glu.value.trim(), respiration: resp.value.trim(),
        bp_rechecks: Array.from(recheckRows.children).map((row) => row._get()).filter((r) => r.bp_systolic || r.bp_diastolic || r.heart_rate),
      };
    }

    // After vitals save, ask the patient about blood thinners and persist the
    // answer, then re-render so the sign-off action reflects the update.
    async function askBloodThinner() {
      const yes = await modal({
        title: 'Blood thinners?',
        body: 'Is the patient currently taking any blood thinners? (e.g. Eliquis, Warfarin, Plavix, aspirin)',
        confirmText: 'Yes',
        cancelText: 'No',
      });
      try {
        if (yes) {
          const askDetail = el('input', {
            class: 'input',
            type: 'text',
            placeholder: 'e.g. Eliquis, Warfarin, Plavix, aspirin',
            value: (() => { const flag = bloodThinnerStatus(p); return flag.confirmed === 'yes' ? (flag.names || []).join(', ') : ''; })(),
          });
          await modal({
            title: 'Which blood thinner(s)?',
            body: el('div', {}, [
              el('p', {}, ['Enter the medication name(s) the patient is taking.']),
              el('div', { style: 'display:flex;flex-direction:column;gap:var(--space-2);margin-top:var(--space-2)' }, [
                el('span', { class: 'field-label' }, ['Medication name(s)']),
                askDetail,
              ]),
            ]),
            confirmText: 'Save',
          });
          await api.saveVitals(id, {
            ...currentVitals(),
            blood_thinner: 'yes',
            blood_thinner_detail: askDetail.value.trim(),
          });
        } else {
          await api.saveVitals(id, { ...currentVitals(), blood_thinner: 'no' });
        }
      } catch (e) {
        toast(e.message, 'error');
        return;
      }
      detail(id);
    }

    async function save() {
      const v = currentVitals();
      if (!(await readingsOk(v, { bp_systolic: sys, bp_diastolic: dia, heart_rate: hr, glucose: glu, respiration: resp }))) return;
      try {
        await api.saveVitals(id, v);
        toast('Vitals recorded', 'success');
        // Asked once: a re-save (a corrected number, a BP re-check) keeps the
        // answer, which "Change" beside it re-opens.
        if (tr.blood_thinner === 'yes' || tr.blood_thinner === 'no') detail(id);
        else await askBloodThinner();
      } catch (e) { toast(e.message, 'error'); }
    }

    // The blood-thinner banner and status line follow the history: a thinner
    // added while going through it with the patient shows here at once.
    const thinnerSlot = el('div', {});
    function paintThinnerBanner() {
      const flag = bloodThinnerStatus(p);
      thinnerSlot.replaceChildren(...(flag.onThinner
        ? [el('div', { class: 'banner banner--alert' }, [
            icon('alert', { size: 16 }),
            `BLOOD THINNER${flag.names.length ? ' — ' + flag.names.join(', ') : ''} — critical before any extraction`,
          ])]
        : []));
    }
    paintThinnerBanner();

    const lastRecorded = tr.vitals_at
      ? el('p', { class: 'subtle small' }, [`Last recorded by ${p.vitals_by_name || '—'} · ${new Date(tr.vitals_at).toLocaleString()}`])
      : null;

    // Canonical blood-thinner status line (shared helper) — same wording every
    // screen shows. The dedicated Yes/No modal is the single source of truth.
    const bloodThinnerLine = el('p', { class: 'emt-thinner-line' });
    function paintThinnerLine() {
      const bt = bloodThinnerText(p);
      const answered = tr.blood_thinner === 'yes' || tr.blood_thinner === 'no';
      // replaceChildren() would write a null as the text "null", so the
      // Change button is only passed when there is one.
      bloodThinnerLine.replaceChildren(...[bt.level === 'danger'
        ? el('span', { class: 'pill pill--danger' }, [el('span', { class: 'pill-dot' }), bt.text])
        : el('span', { class: 'subtle small' }, [bt.text]),
      answered && !readOnly ? el('button', { class: 'btn btn--ghost btn--sm', type: 'button', style: 'margin-left:var(--space-2)', onClick: () => askBloodThinner() }, ['Change']) : null].filter(Boolean));
    }
    paintThinnerLine();

    // The patient's health history, where the EMT review card used to be: the
    // whole history as the patient gave it, reviewed with them here — "Reviewed
    // with patient — no changes", or Edit with the check-in form itself. Open,
    // because going through it is part of this station's job. It saves in
    // place, so vitals typed above and not yet saved are kept.
    // A dental edit that changes the visit type re-routes a patient the EMT
    // has not signed off yet (updatePatientSection), so the Next step card is
    // repainted from the saved record: left as it was, its "Sign off & send
    // to …" still named the old station, and the next tap sent the patient
    // there, overwriting the route the edit had just derived.
    const historySlot = el('div', {});
    let historyPanel = null;
    function afterHistorySaved(np) {
      p = np; paintThinnerBanner(); paintThinnerLine(); paintNextStep(); paintHealth(); refreshSteps();
    }
    function paintHistory(open) {
      historyPanel = patientInfoPanel(p, {
        open: true,
        review: true,
        onSaved: (np) => {
          afterHistorySaved(np);
          // Gone through with the patient: folded away, so sign-off is in reach.
          if ((np.triage || {}).history_reviewed_at) historyPanel.open = false;
        },
      });
      historyPanel.open = open;
      historySlot.replaceChildren(historyPanel);
    }
    // Open until it has been reviewed at this visit; folded once it has.
    paintHistory(!tr.history_reviewed_at);

    // v0.0.26: a walk-in registered at the desk gave only the basics there;
    // the nurse asks the medical and dental questions here, with the
    // check-in form itself, before signing the patient off.
    const healthSlot = el('div', {});
    function paintHealth() {
      if (!p.health_at_vitals || readOnly || p.status !== 'checked_in') { healthSlot.replaceChildren(); return; }
      const gap = p.health_pending;
      const parts = p.health_parts || {};
      const medDone = parts.medical != null ? !!parts.medical : gap !== 'medical';
      const dentalDone = parts.dental != null ? !!parts.dental : !gap;
      const row = (section, label, done) => el('div', { class: 'health-q-row', dataset: { section } }, [
        done
          ? el('span', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), `${label} — done`])
          : el('span', { class: 'pill pill--warning' }, [el('span', { class: 'pill-dot' }), `${label} — not asked yet`]),
        el('button', {
          class: 'btn btn--sm ' + (done ? 'btn--ghost' : 'btn--primary') + ' health-q-ask',
          type: 'button',
          onClick: () => openSectionEditor(p, section, {
            onSaved: (np) => { afterHistorySaved(np); paintHistory(!!np.health_pending); },
          }),
        }, [icon('pen', { size: 14 }), done ? 'Review' : 'Ask now']),
      ]);
      healthSlot.replaceChildren(el('div', { class: 'card health-qs-card' + (gap ? ' health-qs-card--todo' : '') }, [
        el('div', { class: 'card-title' }, [icon('clipboard', { size: 15 }), 'Health questions — ask the patient']),
        el('p', { class: 'subtle small', style: 'margin:0 0 var(--space-3)' }, [
          gap
            ? 'Registered at the check-in desk with the basics only. Go through the medical and dental questions with the patient here, then sign them off.'
            : 'Asked and saved. The dentist and hygienist will see these answers.',
        ]),
        el('div', { class: 'health-q-rows' }, [
          row('medical_history', 'Medical history', medDone),
          row('dental_history', 'Dental history', dentalDone),
        ]),
      ]));
    }

    // Whatever is typed in the vitals fields right now — routing saves this
    // first so the vitals gate sees the reading the nurse just took.
    const pendingVitals = () => ({ bp_systolic: sys.value, bp_diastolic: dia.value, heart_rate: hr.value, glucose: glu.value, respiration: resp.value });
    const vitalsOnFile = tr.bp_systolic != null || tr.heart_rate != null;

    // The sign-off buttons wait for a blood pressure or pulse — on file, or
    // typed above (routing saves it first). They used to look ready and then
    // refuse with a 30-word toast; now they are plainly not ready, with the
    // reason beside them, until there is a reading.
    const routeBtns = [];
    const vitalsGateNote = el('p', {
      class: 'subtle small emt-gate-note',
      style: 'color:var(--warning)',
    }, ['Enter a blood pressure or pulse above to sign off.']);
    function gateRouteBtns() {
      const vitalsReady = vitalsOnFile || !!sys.value.trim() || !!hr.value.trim();
      // v0.0.26: and the health questions asked, for a desk walk-in.
      const healthReady = !p.health_pending;
      const ready = vitalsReady && healthReady;
      routeBtns.forEach((b) => { b.disabled = !ready; });
      vitalsGateNote.textContent = !vitalsReady && !healthReady
        ? 'Enter a blood pressure or pulse above to sign off, and ask the health questions.'
        : !healthReady ? 'Ask the patient the health questions above (Ask now) to sign off.'
          : 'Enter a blood pressure or pulse above to sign off.';
      vitalsGateNote.style.display = ready ? 'none' : '';
    }
    const routeBtn = (attrs, kids) => { const b = el('button', attrs, kids); routeBtns.push(b); return b; };

    // Next-step card (B2): sign-off defaults to the provider the patient picked
    // at check-in (tr.route). Routing is the sign-off — it moves them onward.
    const inlineRouteBtn = (route) => routeBtn({
      class: 'btn btn--primary',
      type: 'button',
      onClick: () => doRoute(id, route, pendingVitals()),
    }, [icon(ROUTES[route].ic, { size: 16 }), ROUTES[route].choice]);
    const INSTEAD = { dentist: 'Send to Dental Triage instead', hygienist: 'Send to the hygienist instead' };

    // v0.0.27: the bar is one line — where the patient goes (and what sign-off
    // still waits for) on the left, the buttons on the right, the one that
    // signs off last — so it no longer covers a third of a laptop's screen.
    const nextRow = (info, actions) => el('div', { class: 'emt-next' }, [
      el('div', { class: 'emt-next-info' }, info),
      actions.some(Boolean) ? el('div', { class: 'emt-next-actions' }, actions) : null,
    ]);

    // Built from the record as it now stands (`p`), so a re-route by an edit on
    // this screen shows at once.
    function nextStepBodyFor() {
      const tr = p.triage || {};
      routeBtns.length = 0;
      let nextStepBody;
      if (tr.emt_signed_off && tr.route && ROUTES[tr.route]) {
        const other = OTHER[tr.route];
        nextStepBody = nextRow([
          el('div', { class: 'emt-next-route' }, [
            icon('checkCircle', { size: 16 }),
            el('strong', {}, [`Signed off · sent to ${ROUTES[tr.route].label}`]),
          ]),
          el('p', { class: 'subtle small' }, [
            `by ${p.routed_by_name || '—'}${tr.routed_at ? ' · ' + fmtWhen(tr.routed_at) : ''}`,
          ]),
        ], [
          other ? el('button', {
            class: 'btn btn--ghost',
            type: 'button',
            onClick: () => doRoute(id, other, pendingVitals()),
          }, [icon(ROUTES[other].ic, { size: 16 }), `Transfer to ${ROUTES[other].label} instead`]) : null,
        ]);
      } else if (tr.route && ROUTES[tr.route]) {
        const other = OTHER[tr.route];
        nextStepBody = nextRow([
          el('div', { class: 'emt-next-route' }, [
            el('span', { class: 'subtle small' }, ['Routed automatically to:']),
            routePill(tr.route),
          ]),
          vitalsGateNote,
        ], [
          other ? routeBtn({
            class: 'btn btn--ghost',
            type: 'button',
            onClick: () => doRoute(id, other, pendingVitals()),
          }, [INSTEAD[other]]) : null,
          routeBtn({
            class: 'btn btn--primary emt-sign-off',
            type: 'button',
            onClick: () => doRoute(id, tr.route, pendingVitals()),
          }, [icon(ROUTES[tr.route].ic, { size: 16 }), `Sign off & send to ${ROUTES[tr.route].label}`]),
        ]);
      } else {
        nextStepBody = nextRow([
          // Nothing to derive a station from: a returning patient starting a
          // fresh visit has no visit type yet. Better to ask than to guess and
          // silently put a cleaning in the Dental Triage queue.
          el('p', { class: 'subtle small' }, ['Nothing recorded to route from — choose a station:']),
          vitalsGateNote,
        ], [
          inlineRouteBtn('dentist'),
          inlineRouteBtn('hygienist'),
        ]);
      }

      // A locked record is not re-routed from here (the data layer refuses it);
      // where the patient has been sent is still shown.
      if (readOnly) {
        nextStepBody = el('p', { class: 'subtle small' }, [
          tr.route && ROUTES[tr.route] ? `Sent to ${ROUTES[tr.route].label}${p.routed_by_name ? ' by ' + p.routed_by_name : ''}. ` : '',
          'The record is signed off and locked, so the patient is not re-routed from this station.',
        ]);
      }
      return nextStepBody;
    }
    const nextStepSlot = el('div', { class: 'emt-next-slot' });
    function paintNextStep() { nextStepSlot.replaceChildren(nextStepBodyFor()); gateRouteBtns(); }
    paintNextStep();
    paintHealth();
    [sys, hr].forEach((inp) => inp.addEventListener('input', gateRouteBtns));
    // Kept in reach at the foot of the screen: sign-off used to sit some
    // 1,700px down, past the whole health history.
    const nextStep = el('div', { class: 'card next-step-bar' }, [
      el('div', { class: 'card-title' }, [icon('checkCircle', { size: 15 }), 'Next step']),
      nextStepSlot,
    ]);
    if (readOnly) [sys, dia, hr, glu, resp, ...recheckRows.querySelectorAll('input')].forEach((inp) => { inp.disabled = true; });

    // v0.0.27: the screen as three numbered steps under a step bar
    // (chartLayout.js) — Vitals, Health history, Sign off — in place of a
    // column of panels of equal weight. Every field, question and button is
    // the one it was; only where it sits has changed.

    // The band, with a reprint: a torn or missing band otherwise strands the
    // patient at every later station, which all key off the scan. A small
    // chip beside the status now, opening over the page, rather than a
    // full-width panel ahead of the vitals.
    const band = el('details', { class: 'collapse emt-band' }, [
      el('summary', {}, [
        el('span', { class: 'emt-band-name' }, [icon('scan', { size: 15 }), ' Wristband']),
        el('span', { class: 'mono subtle' }, [p.patient_code || '—']),
        el('span', { class: 'emt-band-chev', 'aria-hidden': 'true' }, [icon('chevron', { size: 13 })]),
      ]),
      el('div', { class: 'collapse-body' }, [
        wristbandLabel(p),
        el('button', { class: 'btn btn--ghost btn--sm', type: 'button', style: 'margin-top:var(--space-3)', onClick: () => printWristband(p) },
          [icon('print', { size: 15 }), 'Print wristband']),
      ]),
    ]);
    band.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && band.open) { band.open = false; band.querySelector('summary').focus(); }
    });

    // Step 1: the readings, with what they lead to (the high-BP warning and
    // its re-checks) under them, and their status and Save at the foot.
    const vitalsCard = el('div', { class: 'card emt-vitals-card' }, [
      el('div', { class: 'card-title' }, [icon('syringe', { size: 15 }), t('intake.vitalsTitle')]),
      el('div', { class: 'vitals-grid emt-vitals-grid' }, [
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, [t('intake.bpSys')]), sys]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, [t('intake.bpDia')]), dia]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, [t('intake.hr')]), hr]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Blood sugar']), glu]),
        el('label', { class: 'field' }, [el('span', { class: 'field-label' }, ['Respiration']), resp]),
      ]),
      bpWarn,
      recheckSection,
      el('div', { class: 'emt-vitals-foot' }, [
        el('div', { class: 'emt-vitals-status' }, [lastRecorded, bloodThinnerLine]),
        readOnly ? null : el('button', { class: 'btn btn--soft emt-save-vitals', type: 'button', onClick: save }, [icon('save', { size: 16 }), 'Save vitals']),
      ]),
    ]);

    // A desk walk-in is asked the health questions here (step 2's first card).
    const walkIn = !!(p.health_at_vitals && !readOnly && p.status === 'checked_in');
    const signedOff = !!(tr.emt_signed_off && tr.route && ROUTES[tr.route]);
    // What sign-off still waits for (the same gate as the bar's note), said
    // only while it is so.
    const signNeeds = [!vitalsOnFile ? 'a blood pressure or pulse' : null, p.health_pending ? 'the health questions asked' : null].filter(Boolean);
    steps = chartSteps([
      { key: 'vitals', title: 'Vitals',
        hint: readOnly ? 'The readings recorded at this visit.' : 'Enter the readings, then save them — saving asks about blood thinners if that has not been answered yet.',
        kids: [vitalsCard] },
      { key: 'history', title: walkIn ? 'Health questions & history' : 'Health history', short: walkIn ? 'Health questions' : 'Health history',
        hint: readOnly ? 'The patient’s health history.'
          : walkIn ? 'Ask the medical and dental questions, then go through the history with the patient.'
            : 'Go through the history with the patient — mark it reviewed, or correct it with Edit.',
        kids: [healthSlot, historySlot] },
      { key: 'signoff', title: 'Sign off',
        hint: readOnly || signedOff ? 'Where the patient was sent.'
          : !(tr.route && ROUTES[tr.route]) ? 'Choose the station the patient goes to next — choosing it signs them off.'
            : `Check where the patient goes next, then sign off.${signNeeds.length ? ` Sign-off needs ${signNeeds.join(', and ')}.` : ''}`,
        kids: [nextStep] },
    ], { label: 'Vitals steps' });
    // The bar is the chart's last child rather than inside its step: a sticky
    // bar only sticks within its parent, and this one stays at the foot of the
    // screen all the way down — and at the end of the chart it sits right
    // under the Sign off heading, as that step's content.
    steps.node.append(nextStep);
    refreshSteps();

    const page = el('div', { class: 'emt-chart' }, [
      el('div', { class: 'view-head chart-head' }, [
        el('div', {}, [
          el('button', { class: 'btn btn--ghost btn--sm', onClick: () => queue() }, [icon('back', { size: 15 }), t('common.back')]),
          el('h1', {}, [`${p.first_name || ''} ${p.last_name || ''}`.trim() || '—']),
          el('p', { class: 'view-sub' }, [
            [p.age != null ? `${p.age} yrs` : null, p.gender || null].filter(Boolean).join(' · ') || '—',
          ]),
        ]),
        el('div', { class: 'emt-head-side' }, [statusPill(p.status, p), band]),
      ]),

      // Above the steps: what to watch for is never scrolled past.
      thinnerSlot,

      // Signed off and locked: said at the top, with who locked it; an
      // administrator can unlock it from here.
      lockBanner(p, { onChanged: () => detail(id) }),

      steps.node,
    ]);
    // The band's label closes again on a tap anywhere else on the screen.
    page.addEventListener('click', (e) => { if (band.open && !band.contains(e.target)) band.open = false; });

    clear(root);
    root.append(page);
    refreshBpHighlight(); // paint a stored high reading red on open
  }
}

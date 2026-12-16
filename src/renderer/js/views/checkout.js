import { el, clear, mount, toast, modal } from '../dom.js';
import { t, languageList } from '../i18n.js';
import { api } from '../api.js';
import { icon } from '../icons.js';
import { statusPill } from './dashboard.js';
import { sortedByName } from '../patientSort.js';
import { sortedByWait, waitCell, waitOrderNote, clockText } from '../waitTimes.js';
import { openExitSurvey, surveyStatus } from '../components/exitSurvey.js';
import { QUESTIONS as SURVEY_QUESTIONS } from '../../i18n/exitSurvey.js';
import { scanBox } from '../components/wristband.js';
import { patientInfoPanel } from '../components/patientHistory.js';
import { lockBanner, adminLockButtons } from '../components/recordLock.js';
import { chartSteps, glanceCard } from '../components/chartLayout.js';

const fmtWhen = (ts) => { if (!ts) return '—'; const d = new Date(ts); return isNaN(d) ? String(ts) : d.toLocaleString(); };

// Check-Out view (F16): verify the provider finished their notes before
// dismissing the patient; upload/clear the USB drive at checkout (F19).
export function renderCheckout(ctx, params = {}) {
  const root = el('div', { class: 'view' });
  if (params.id) detail(params.id); else queue();
  return root;

  async function usbBar() {
    return el('div', { class: 'inline-row' }, [
      el('button', { class: 'btn btn--ghost btn--sm', onClick: async () => {
        try {
          const r = await api.usbUploadCheckout();
          // A file older than the record here (signed off or unlocked since)
          // is left out, and said so — not counted among the uploads.
          if (r.uploaded != null) {
            toast(`Uploaded ${r.uploaded} patient file(s) from USB${r.skipped ? ` · ${r.skipped} skipped — the record here was signed off or unlocked after the file was written` : ''}`, r.skipped ? 'info' : 'success');
          }
          queue();
        } catch (e) { toast(e.message, 'error'); }
      } }, [icon('usb', { size: 15 }), 'Upload USB to database']),
      el('button', { class: 'btn btn--ghost btn--sm', onClick: async () => {
        const ok = await modal({ title: 'Clear USB drive?', body: 'This deletes the Mission Minded patient folder(s) on the chosen drive so it can be reused.', confirmText: 'Clear drive', cancelText: 'Cancel', danger: true });
        if (!ok) return;
        try { const r = await api.usbClear(); toast(`Cleared ${r.cleared} folder(s)`, 'success'); } catch (e) { toast(e.message, 'error'); }
      } }, [icon('trash', { size: 15 }), 'Clear USB']),
    ]);
  }

  async function queue() {
    ctx.setDetail && ctx.setDetail(false);
    // listPatients returns the queue rows; the survey lives on the full record,
    // so fetch it for the ones that can still be checked out. Done together
    // rather than one at a time, so a queue of thirty is one round trip's worth
    // of waiting rather than thirty.
    const patients = await api.listPatients({});
    // v0.0.26: the longest wait since the visit was finished first — the top
    // goes next. (Checked out stays A–Z: it is looked things up in.)
    const ready = sortedByWait(patients.filter((p) => p.status === 'completed'));
    const done = sortedByName(patients.filter((p) => p.status === 'dismissed'));
    (await Promise.all(ready.map((p) => api.getPatient(p.id).catch(() => null))))
      .forEach((full, i) => { if (full) ready[i].exit_survey = full.exit_survey; });
    const rowFor = (p) => {
      const isDone = p.status === 'dismissed';
      // One-tap tick: check a patient out straight from the list. Opening the
      // record to review first is still there, but a desk working through a
      // queue of finished patients shouldn't have to open each one.
      // The one-tap tick opens the survey first when it has not been taken,
      // rather than being disabled — the desk's next action is the same either
      // way, and a dead button with no explanation is how this gets worked
      // around instead of used.
      const needsSurvey = !(p.exit_survey && p.exit_survey.exit_status);
      const tickBtn = el('button', {
        class: 'btn btn--sm tick-btn ' + (needsSurvey ? 'btn--primary' : 'btn--success'),
        title: needsSurvey ? `Exit survey for ${p.first_name}` : `Check ${p.first_name} out`,
        onClick: async (e) => {
          e.stopPropagation();
          if (needsSurvey) { const r = await takeSurvey(p); if (!r) return; }
          await dismiss(p);
        },
      }, [icon(needsSurvey ? 'clipboard' : 'checkCircle', { size: 15 }), needsSurvey ? 'Exit survey' : 'Check out']);
      return el('tr', { class: isDone ? 'row--done' : '', style: 'cursor:pointer', onClick: () => detail(p.id) }, [
        el('td', {}, [
          isDone ? el('span', { class: 'tick-done', title: 'Checked out' }, [icon('checkCircle', { size: 16 })]) : null,
          el('strong', {}, [`${p.last_name}, ${p.first_name}`]),
        ]),
        el('td', { class: 'num' }, [p.age != null ? String(p.age) : '—']),
        el('td', {}, [p.complaint || '—']),
        el('td', { class: 'wait-col' }, [isDone
          ? el('span', { class: 'subtle small' }, [p.dismissed_at ? `Left ${clockText(p.dismissed_at)}` : ''])
          : waitCell(p)]),
        el('td', {}, [statusPill(p.status, p),
          p.unsigned ? el('span', { class: 'pill pill--warning', style: 'margin-left:6px', title: 'Completed without the provider\'s signature' }, [el('span', { class: 'pill-dot' }), 'Not signed']) : null,
          // Green "Left" tag once the patient has actually been checked out.
          isDone && p.left_early_reason
            ? el('span', { class: 'pill pill--warning', style: 'margin-left:6px', title: `Checked out before the visit was finished — ${p.left_early_reason}` }, [el('span', { class: 'pill-dot' }), 'Left early'])
            : isDone ? el('span', { class: 'pill pill--success', style: 'margin-left:6px', title: 'Checked out — the patient has left' }, [el('span', { class: 'pill-dot' }), 'Left']) : null]),
        el('td', {}, [el('div', { class: 'inline-row', style: 'margin:0; justify-content:flex-end' }, [
          isDone ? null : tickBtn,
          el('button', { class: 'btn btn--ghost btn--sm', onClick: (e) => { e.stopPropagation(); detail(p.id); } }, ['Open', icon('chevron', { size: 15 })]),
        ])]),
      ]);
    };
    clear(root);
    mount(root,
      el('div', { class: 'view-head' }, [
        el('div', {}, [el('h1', {}, ['Check-Out']), el('p', { class: 'view-sub' }, [`${ready.length} ready to check out · ${done.length} checked out`])]),
        el('div', { class: 'view-head-actions' }, [el('button', { class: 'btn btn--ghost btn--sm', onClick: queue }, [icon('refresh', { size: 15 }), 'Refresh'])]),
      ]),
      // Scanning the band is the intended way in, the same as the station
      // screens: the patient is standing there holding it, and the queue at the
      // end of the day is the longest one in the building.
      el('div', { style: 'margin-bottom:var(--space-4)' }, [scanBox({ onFound: (pt) => onScan(pt) })]),
      el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, [icon('checkCircle', { size: 15 }), 'Ready to check out']),
        ready.length > 1 ? waitOrderNote() : null,
        el('div', { class: 'data-table-wrap' }, [el('table', { class: 'data-table' }, [
          el('thead', {}, [el('tr', {}, ['Patient', 'Age', 'Complaint', 'Waiting', 'Status', ''].map((h) => el('th', {}, [h])))]),
          el('tbody', {}, ready.length ? ready.map(rowFor) : [el('tr', {}, [el('td', { colspan: 6, class: 'empty' }, ['No patients waiting for check-out.'])])]),
        ])]),
      ]),
      done.length ? el('div', { class: 'card' }, [
        el('div', { class: 'card-title' }, ['Checked out today']),
        el('div', { class: 'data-table-wrap' }, [el('table', { class: 'data-table data-table--mini' }, [
          el('tbody', {}, done.map(rowFor)),
        ])]),
      ]) : null,
      // USB tools live below the queue so the dismiss list leads. Collapsed by
      // default to declutter; upload/clear stay fully available inside.
      el('details', { class: 'collapse' }, [
        el('summary', {}, [el('span', { style: 'display:flex; align-items:center; gap:9px;' }, [icon('usb', { size: 15 }), 'USB tools'])]),
        el('div', { class: 'collapse-body' }, [await usbBar()]),
      ]),
    );
  }

  // A scanned band opens that patient's check-out record. The lists above only
  // hold patients whose visit is over, so a band belonging to someone still in
  // the clinic would otherwise scan to nothing at all — the record opens either
  // way, and the toast says which case it is rather than leaving the desk to
  // work it out from a greyed-out button.
  function onScan(p) {
    if (p.status === 'dismissed') {
      toast(`${p.first_name} ${p.last_name} has already been checked out.`, 'info');
    } else if (p.status === 'checked_in') {
      toast(`${p.first_name} ${p.last_name} has not been through the clinic yet — they cannot be checked out.`, 'error');
    } else if (!finishedVisit(p)) {
      toast(`${p.first_name} ${p.last_name}: ${notFinishedText(p)}`, 'error');
    }
    detail(p.id);
  }

  // Whether the visit is finished — marked complete at a chair, or signed
  // off and locked — and, when not, where the patient is in it, in words the
  // desk can say to them.
  function finishedVisit(p) {
    return p.status === 'completed' || !!(p.treatment && p.treatment.locked) || !!(p.lock && p.lock.locked);
  }
  function notFinishedText(p) {
    const route = (p.triage && p.triage.route) || p.route;
    if (p.status === 'treatment_waiting') return 'still waiting for a treatment chair — not treated yet.';
    if (p.status === 'in_treatment') {
      if (route === 'hygienist') return 'still with the hygienist — the cleaning is not finished.';
      const waited = (p.triage && p.triage.treatment_waiting_at) || p.treatment_waiting_at;
      return waited ? 'still at a treatment chair — the treatment is not finished.' : 'still being examined at Dental Triage — not treated yet.';
    }
    if (p.status === 'triaged') return `waiting for ${route === 'hygienist' ? 'the hygienist' : 'Dental Triage'} — not seen yet.`;
    return 'the visit is not finished yet.';
  }

  // `at`: a step to bring into view once the record is drawn — after the
  // survey, the record comes back at the step that follows it.
  async function detail(id, { at } = {}) {
    ctx.setDetail && ctx.setDetail(true);
    const p = await api.getPatient(id);
    const tx = p.treatment || {};
    // v1.2.1: locking is optional now — a patient can be checked out once their
    // visit is complete (or even in progress), no forced sign-off/lock required.
    const locked = !!tx.locked;
    const visitComplete = p.status === 'completed' || locked;
    const sv = p.exit_survey;
    const st = surveyStatus(sv);
    // The survey is asked before the patient leaves — once they are out of the
    // door there is no second chance, which is exactly why it has never been
    // collected reliably on paper. Answered or explicitly declined both count;
    // what is blocked is dismissing someone who was never asked.
    const surveyDone = st.key !== 'none';
    const canDismiss = p.status !== 'dismissed' && p.status !== 'checked_in' && surveyDone;
    // Said on the screen, not only in a hover title: a touch screen has none.
    const whyNot = p.status === 'dismissed' ? null
      : p.status === 'checked_in' ? 'This patient has not been through the clinic yet — there is nothing to check them out of.'
        : surveyDone ? null : 'Take the exit survey first — the patient may decline it.';
    // One after-care lookup for the whole screen: the block lists it, and the
    // summary button and the email say they carry it only when the summary
    // does (a patient checked out before a chair, or with nothing recorded,
    // gets a summary with no after-care page).
    const acParts = aftercareParts(p);
    const summaryLabel = document.createTextNode('Visit summary PDF');
    acParts.result.then((ac) => { if (ac && ac.appendToRecord) summaryLabel.textContent = 'Visit summary + after-care PDF'; });

    // v0.0.27: the record as a walk-through, in the order the desk works —
    // review the visit, hand over the survey, the after-care, check out — in
    // place of one "Actions" card that held all of it at once. Every card,
    // label, button and message is the one it was; "Verify & dismiss" waits
    // for the survey (or its decline) exactly as before, and lives in the bar
    // at the foot of the screen, always in reach.
    const dismissed = p.status === 'dismissed';
    // One rule for the whole record: a patient checked out left early only
    // when the record keeps why (the desk must give a reason to check out an
    // unfinished visit) — as the queue's "Left" / "Left early" tag, the
    // Dashboard and the clinic's totals read it. Checked out after a finished
    // visit, the visit reads as finished, not as left early.
    const leftEarly = dismissed && !!p.left_early_reason;
    const visitDone = visitComplete || (dismissed && !leftEarly);
    const unsigned = visitDone && !tx.provider_signature;
    const panels = recordPanels(p, id);

    // 1. The visit, as the chair left it — and, for an administrator, the
    // lock for a finished visit that was never locked, at the card's foot.
    const reviewCard = el('div', { class: `card co-review ${visitDone ? '' : 'card--alert'}`.trim() }, [
      el('div', { class: 'card-title' }, [icon('clipboard', { size: 15 }), 'Visit review']),
      locked
        ? el('div', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), 'Provider signed off — record locked'])
        : visitDone
          ? el('div', { class: 'pill pill--success' }, [el('span', { class: 'pill-dot' }), 'Visit marked complete'])
          : dismissed
            ? el('div', { class: 'banner banner--alert' }, [icon('alert', { size: 16 }), ` Left before the visit was finished${p.left_early_reason ? ' — ' + p.left_early_reason : ''}.`])
            : el('div', { class: 'banner banner--alert' }, [icon('alert', { size: 16 }),
              ` Not finished: ${notFinishedText(p)} If they are leaving now, check them out and say why.`]),
      el('div', { class: 'kv-grid', style: 'margin-top:12px' }, [
        kv('Provider', tx.provider_name), kv('Completed', tx.completed_at ? fmtWhen(tx.completed_at) : '—'),
        kv('Completed by', p.completed_by_name), kv('Dental notes', tx.clinical_notes ? 'Present' : '—'),
      ]),
      tx.clinical_notes ? el('div', { class: 'box', style: 'margin-top:8px' }, [el('span', { class: 'field-label' }, ['Dental notes']), el('p', {}, [tx.clinical_notes])]) : null,
      tx.provider_signature ? el('img', { class: 'sig-locked', src: tx.provider_signature })
        : visitDone ? el('div', { class: 'pill pill--warning', style: 'margin-top:8px' }, [el('span', { class: 'pill-dot' }), 'Not signed by the provider yet — completed to sign later']) : null,
      panels.lockCtl ? el('div', { class: 'inline-row co-review-foot' }, [panels.lockCtl]) : null,
    ]);

    // 2. The survey: the one thing here that cannot be done after the
    // patient leaves. Where it stands and its button on one line.
    const surveyCard = el('div', { class: `card co-survey${surveyDone ? '' : ' co-survey--todo'}` }, [
      el('div', { class: 'co-survey-row' }, [
        el('div', { class: 'co-survey-info' }, [
          el('div', { class: `pill ${st.pill}` }, [el('span', { class: 'pill-dot' }), st.label]),
          // v0.0.24: answered anonymously, it cannot be reopened —
          // its answers are not on this record.
          st.anonymous ? el('p', { class: 'view-sub survey-anon-note' }, [icon('lock', { size: 13 }), ' The answers were added to the clinic’s totals, apart from this record, so they cannot be opened or changed.']) : null,
          // The count comes from the survey itself, so this line cannot
          // go stale again the way "12 questions" did when the survey
          // moved back to check-out in one piece.
          surveyDone ? null : el('p', { class: 'view-sub' }, [`${SURVEY_QUESTIONS.length} questions for MMW’s grant reporting. It is anonymous: the answers are only added to the clinic’s totals, never saved with the patient’s name or record. The patient can decline inside.`]),
        ]),
        // From the record, the record comes back once the survey is saved
        // (the queue's one-tap tick goes on to the queue, as before).
        st.anonymous ? null : el('button', {
          class: 'btn btn--lg ' + (surveyDone ? 'btn--ghost' : 'btn--primary'),
          onClick: () => takeSurvey(p, { stay: true }),
        }, [icon('clipboard', { size: 16 }), surveyDone ? 'Exit survey — review or change answers' : 'Exit survey — hand the tablet to the patient']),
      ]),
    ]);

    // 3. What the patient takes home, side by side on a wide screen: the
    // after-care sheet, and the optional summary. Neither holds up check-out.
    const summaryCard = el('div', { class: 'card co-summary' }, [
      el('div', { class: 'card-title' }, [icon('save', { size: 15 }), 'Before dismissing (optional)']),
      el('div', { class: 'action-stack' }, [
        // The summary ends with the after-care page once there is care
        // to describe (appendToRecord), so saving or emailing it then
        // hands the patient their instructions too — and the button
        // says so only then.
        el('button', { class: 'btn btn--ghost btn--block', onClick: async () => { try { const r = await api.pdfGenerate(id, 'summary'); if (r && r.saved) toast('Saved: ' + r.path, 'success'); } catch (e) { toast(e.message, 'error'); } } }, [icon('save', { size: 16 }), summaryLabel]),
        p.email
          ? el('button', { class: 'btn btn--ghost btn--block', onClick: () => emailSummary(p, acParts.result) }, [icon('mail', { size: 16 }), 'Email summary to patient'])
          : el('div', {}, [
              el('button', { class: 'btn btn--ghost btn--block', disabled: 'disabled' }, [icon('mail', { size: 16 }), 'Email summary to patient']),
              el('p', { class: 'view-sub', style: 'margin-top:6px' }, ['No email on file.']),
            ]),
      ]),
    ]);

    // 4. Where things stand, in the words used above, just before the
    // button: what is done and what is still to do.
    const mark = (ic, text) => el('span', { class: 'co-ready-val' }, [icon(ic, { size: 15 }), text]);
    const visitRow = locked ? { value: mark('checkCircle', 'Provider signed off — record locked'), tone: 'ok' }
      : visitDone ? { value: mark(unsigned ? 'alert' : 'checkCircle', unsigned ? 'Visit marked complete · not signed by the provider yet' : 'Visit marked complete'), tone: unsigned ? 'warn' : 'ok' }
        // Checked out early: as the visit review above reads it, by the
        // same rule, so the two never disagree on the same screen.
        : dismissed ? { value: mark('alert', 'Left before the visit was finished'), tone: 'warn' }
          : { value: mark('alert', p.status === 'checked_in' ? 'Not finished' : 'Not finished — if they are leaving now, check them out and say why'), tone: 'danger' };
    const readyCard = glanceCard({
      title: 'Ready to check out?',
      className: 'co-ready',
      rows: [
        { label: 'Visit', ...visitRow },
        { label: 'Exit survey', value: mark(surveyDone ? 'checkCircle' : 'alert', st.label), tone: st.key === 'none' ? 'warn' : st.key === 'done' ? 'ok' : null },
        { label: 'After-care', value: mark('info', 'Optional') },
      ],
    });

    const steps = chartSteps([
      { key: 'review', title: 'Review the visit', short: 'Review',
        hint: 'Check the visit is finished and the provider’s notes are in. The patient’s information is folded underneath.',
        kids: [reviewCard, panels.info] },
      { key: 'survey', title: 'Exit survey',
        hint: 'Hand the tablet to the patient before they leave. Answered or declined, either one lets you check them out.',
        kids: [surveyCard] },
      { key: 'aftercare', title: 'After-care & visit summary', short: 'After-care',
        hint: 'Optional: print the instructions, save or email the summary. Check-out does not wait for either.',
        kids: [el('div', { class: 'chart-duo' }, [aftercareBlock(p, acParts), summaryCard])] },
      { key: 'checkout', title: 'Check out',
        hint: dismissed ? 'This patient has been checked out.'
          : p.status === 'checked_in' ? 'This patient has not been through the clinic yet.'
            : 'Verify and dismiss the patient with the button at the foot of the screen.',
        kids: [readyCard] },
    ], { label: 'Check-out steps', id, who: `${p.first_name || ''} ${p.last_name || ''}`.trim() });
    steps.node.classList.add('co-steps');
    steps.setState('review', { done: visitDone });
    steps.setState('survey', { done: surveyDone });
    steps.setState('checkout', { done: dismissed });

    // When it is the survey that holds the button, the reason is also the way
    // there: the survey sits below the visit review, out of sight on a small
    // screen when the record opens. One tap brings step 2 up under the step
    // bar, puts the keyboard on its button and marks the card for a moment.
    const surveyHolds = !!whyNot && !surveyDone && p.status !== 'checked_in';
    const toSurvey = () => {
      steps.goTo('survey');
      const b = surveyCard.querySelector('button');
      if (b && typeof b.focus === 'function') b.focus({ preventScroll: true });
      surveyCard.classList.remove('co-flash');
      void surveyCard.offsetWidth; // restart the mark if tapped twice
      surveyCard.classList.add('co-flash');
      setTimeout(() => surveyCard.classList.remove('co-flash'), 1600);
    };

    // The station's one action, kept at the foot of the screen — the climax:
    // last, prominent, on its own — with why it is waiting, when it is.
    const actionBar = el('div', { class: 'chart-actions-bar co-actions-bar' }, dismissed
      ? [el('div', { class: 'pill pill--neutral' }, [`Dismissed by ${p.dismissed_by_name || '—'} · ${fmtWhen(p.dismissed_at)}`])]
      : [
        surveyHolds
          ? el('button', { class: 'co-bar-why co-bar-why--link', type: 'button', onClick: toSurvey }, [icon('alert', { size: 14 }), el('span', {}, [whyNot])])
          : whyNot ? el('p', { class: 'view-sub co-bar-why' }, [icon('alert', { size: 14 }), el('span', {}, [whyNot])]) : null,
        el('button', { class: 'btn btn--primary', type: 'button', disabled: canDismiss ? null : 'disabled', title: whyNot, onClick: () => dismiss(p) }, [icon('checkCircle', { size: 16 }), 'Verify & dismiss patient']),
      ]);

    mount(root,
      el('div', { class: 'view-head chart-head' }, [
        el('div', {}, [
          el('button', { class: 'btn btn--ghost btn--sm', onClick: () => queue() }, [icon('back', { size: 15 }), t('common.back')]),
          el('h1', {}, [`${p.first_name} ${p.last_name}`]),
          el('p', { class: 'view-sub' }, [p.event ? p.event.name : '']),
        ]),
        statusPill(p.status, p),
      ]),
      // Locked (who locked it), or being corrected: said above the steps.
      panels.banner,
      steps.node,
      actionBar,
    );
    if (at) whenLaidOut(root, () => steps.goTo(at));
  }

  // Once the record's images (the provider's signature) have their height,
  // so a step brought into view lands where it will stay.
  function whenLaidOut(node, fn) {
    const imgs = Array.from(node.querySelectorAll('img')).filter((i) => !i.complete && typeof i.decode === 'function');
    Promise.all(imgs.map((i) => i.decode().catch(() => {})))
      .then(() => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => fn()) : fn()));
  }

  // After-care: the instructions the patient takes home, chosen from what was
  // done at the chair (src/main/aftercare.js), printed in the patient's own
  // language when there is a version in it. Printing is optional and never
  // stands between the desk and "Verify & dismiss": the survey already holds
  // the desk, and a printer out of paper must not hold a patient.
  //
  // The list of sections is fetched after the card is drawn and a failure only
  // says so, so a slow or refused lookup can never blank the check-out screen.
  // Shared by the Actions card and the dismiss confirmation, so the one-tap
  // tick in the queue shows the desk the same instructions the record does.
  function aftercareParts(p) {
    const lang = p.language || 'en';
    const langName = (code) => ((languageList().find((l) => l.code === code) || {}).label || code);
    const chips = el('div', { class: 'chip-row aftercare-chips' }, [el('span', { class: 'view-sub' }, ['Checking what was done…'])]);
    const note = el('p', { class: 'view-sub aftercare-note', style: 'margin-top:2px' });
    const printBtn = el('button', { class: 'btn btn--ghost btn--block', type: 'button', onClick: () => printAftercare(p, lang) }, [icon('print', { size: 16 }), 'Print after-care']);
    // Offered only when the sheet would otherwise print in another language —
    // for a patient whose language has no version yet it prints in English
    // anyway, and a second button doing the same would only confuse.
    const englishBtn = el('button', { class: 'btn btn--ghost btn--block', type: 'button', style: lang === 'en' ? 'display:none' : null, onClick: () => printAftercare(p, 'en') }, [icon('print', { size: 16 }), 'Print in English']);
    // `result` is the after-care as looked up (null if the lookup failed), for
    // anything else on the screen that has to say whether it carries it.
    const result = api.aftercareGet(p.id, lang).then((ac) => {
      chips.replaceChildren(...ac.sections.map((x) => el('span', { class: 'pill pill--info', dataset: { key: x.key } }, [x.title_en])));
      note.textContent = [
        stageNote(p, ac),
        ac.fellBack ? `Prints in English: there is no ${langName(ac.requested)} version yet.` : ac.lang !== 'en' ? `Prints in ${langName(ac.lang)}, the patient’s language.` : '',
        // Which template version printed is for the record (it is on the
        // sheet's footer and in the export), not for the desk.
      ].filter(Boolean).join(' ');
      englishBtn.style.display = ac.lang !== 'en' ? '' : 'none';
      return ac;
    }).catch(() => {
      chips.replaceChildren(el('span', { class: 'view-sub' }, ['Could not list the instructions here — Preview shows the sheet.']));
      return null;
    });
    return { lang, chips, note, printBtn, englishBtn, result };
  }

  // Why the list is what it is. A patient examined at Dental Triage and parked
  // for a chair has a chart the sheet leaves out; a patient still at a chair
  // has what is charted so far. For one checked out without the visit being
  // completed at a chair, the note says only what the record knows: the chart
  // is not confirmed as done (aftercare.careStage leans to "not treated" — a
  // cleaning the hygienist did while they waited, or care given before an
  // administrator sent them back, reads the same), never that nothing was done.
  function stageNote(p, ac) {
    if (ac.stage === 'not_treated') {
      if (p.status === 'treatment_waiting') return 'Examined at Dental Triage and still waiting for a treatment chair — the treatment is not done yet, so only the general advice will print.';
      if (p.status === 'dismissed') return 'Checked out without the visit being completed at a treatment chair — nothing charted is confirmed as done, so the sheet carries only the general advice.';
      return 'Not yet at a treatment chair, so only the general advice will print.';
    }
    if (!ac.keys.length) return 'No procedure is recorded for this visit, so the sheet carries only the general advice.';
    if (ac.stage === 'in_progress') return 'Visit still in progress: these are the procedures charted so far — check with the dentist that they were done before printing.';
    return '';
  }

  // The record's after-care card: what applies, then its three buttons on
  // one row (one under another on a narrow screen).
  function aftercareBlock(p, a) {
    return el('div', { class: 'card co-aftercare' }, [
      el('div', { class: 'card-title' }, [icon('print', { size: 15 }), 'After-care instructions']),
      el('div', { class: 'action-stack' }, [
        a.chips,
        a.note,
        el('div', { class: 'co-btn-row' }, [
          a.printBtn,
          a.englishBtn,
          el('button', { class: 'btn btn--ghost btn--block', onClick: () => previewAftercare(p, a.lang) }, [icon('eye', { size: 16 }), 'Preview']),
        ]),
      ]),
    ]);
  }

  async function printAftercare(p, lang) {
    try { const r = await api.pdfPrint(p.id, 'aftercare', lang); if (r && r.printed) toast('After-care sent to the printer', 'success'); }
    catch (e) { toast(e.message, 'error'); }
  }

  async function previewAftercare(p, lang) {
    try {
      const dataUrl = await api.pdfPreview(p.id, 'aftercare', lang);
      await modal({ title: 'After-care instructions', body: el('iframe', { class: 'pdf-frame', src: dataUrl }), confirmText: t('common.close') });
    } catch (e) { toast(e.message, 'error'); }
  }

  // Hand the device over. Resolves to the saved survey, or null if it was
  // closed without finishing — in which case nothing was written and the desk
  // can try again.
  // `stay`: taken from the record (opened from a queue row or a band scan as
  // much as by link), so the record comes back, at the step after the survey,
  // rather than the queue — the desk is part-way through checking this
  // patient out. The queue's one-tap tick goes back to the queue, as before.
  async function takeSurvey(p, { stay = false } = {}) {
    const full = p.exit_survey !== undefined ? p : await api.getPatient(p.id);
    const saved = await openExitSurvey(full, {
      // Open in the language the patient registered in, so the common case
      // needs no switching; the patient can still change it themselves.
      lang: full.language === 'es' ? 'es' : 'en',
      existing: full.exit_survey,
      stage: 'exit',
    });
    if (saved) {
      if (stay) detail(p.id, { at: 'aftercare' });
      else if (params.id) detail(p.id);
      else queue();
    }
    return saved;
  }

  // The last moment before the patient leaves — and, from the one-tap tick in
  // the queue, the only one: that path never opens the record. So the
  // confirmation lists the after-care that applies and offers to print it,
  // without waiting on it: confirming dismisses whether or not anything was
  // printed. Built from text nodes, never markup, since it carries the name.
  async function dismiss(p) {
    if (!finishedVisit(p)) { leavingEarly(p); return; }
    const a = aftercareParts(p);
    const body = el('div', { class: 'dismiss-confirm' }, [
      el('p', {}, [`Confirm that ${p.first_name} ${p.last_name}’s treatment and notes are complete, and dismiss them.`]),
      el('div', { class: 'action-stack', style: 'margin-top:12px' }, [
        el('span', { class: 'field-label' }, ['After-care instructions (optional)']),
        a.chips,
        a.note,
        a.printBtn,
        a.englishBtn,
      ]),
    ]);
    const ok = await modal({ title: 'Dismiss patient?', body, confirmText: 'Verify & dismiss', cancelText: 'Cancel' });
    if (!ok) return;
    try { await api.dismissPatient(p.id); toast('Patient dismissed', 'success'); queue(); } catch (e) { toast(e.message, 'error'); }
  }

  // A patient leaving before their visit is finished. The ordinary
  // confirmation said their "treatment and notes are complete"; this one says
  // where they are in the visit, and the desk records why they are leaving —
  // required, and kept on the record, so the Dashboard and the clinic's
  // totals count a visit that did not finish as one.
  function leavingEarly(p) {
    const a = aftercareParts(p);
    const why = el('textarea', { class: 'input', rows: 2, placeholder: 'Why are they leaving?', style: 'height:auto' });
    const REASONS = ['Could not wait any longer', 'Felt unwell', 'Decided not to have treatment', 'Will come back another day'];
    const overlay = el('div', { class: 'modal-overlay leave-early-overlay' });
    const close = () => overlay.remove();
    const go = el('button', { class: 'btn btn--danger', type: 'button' }, [icon('checkCircle', { size: 15 }), 'Check out — leaving early']);
    go.addEventListener('click', async () => {
      const reason = why.value.trim();
      if (!reason) { toast('Required: why the patient is leaving before the visit is finished.', 'error'); why.focus(); return; }
      go.disabled = true;
      try {
        await api.dismissPatient(p.id, { reason });
        close();
        toast(`${p.first_name} ${p.last_name} checked out — left before the visit was finished`, 'success');
        queue();
      } catch (e) { toast(e.message, 'error'); go.disabled = false; }
    });
    overlay.append(el('div', { class: 'modal-card' }, [
      el('h3', { class: 'modal-title' }, [`${p.first_name} ${p.last_name} is leaving before the visit is finished`]),
      el('div', { class: 'modal-body dismiss-confirm' }, [
        el('div', { class: 'banner banner--alert' }, [icon('alert', { size: 16 }), ` ${p.first_name} is ${notFinishedText(p)}`]),
        el('label', { class: 'field', style: 'margin-top:12px' }, [el('span', { class: 'field-label' }, ['Why are they leaving?', el('em', { class: 'req' }, [' *'])]), why]),
        el('div', { class: 'chip-row' }, REASONS.map((r) => el('button', { class: 'chip-btn', type: 'button', onClick: () => { why.value = r; } }, [r]))),
        el('div', { class: 'action-stack', style: 'margin-top:12px' }, [
          el('span', { class: 'field-label' }, ['After-care instructions (optional)']),
          a.chips,
          a.note,
          a.printBtn,
          a.englishBtn,
        ]),
      ]),
      el('div', { class: 'modal-actions' }, [
        el('button', { class: 'btn btn--ghost', type: 'button', onClick: close }, ['Cancel']),
        go,
      ]),
    ]));
    document.body.append(overlay);
    return overlay;
  }

  // Email the visit summary to the patient. mailto cannot auto-attach a file
  // cross-platform, so we save the summary PDF first and the user attaches it in
  // their email program — same offline flow as records.js emailRecord.
  async function emailSummary(p, acResult) {
    if (!p.email) return;
    const ok = await modal({
      title: 'Email summary to patient', cancelText: 'Cancel', confirmText: 'Open email',
      body: `This saves the summary PDF and opens your email program addressed to <b>${p.email}</b>. Attach the saved PDF before sending.`,
    });
    if (!ok) return;
    // The message goes to the patient, so it is in their language where the
    // after-care sheet is (the same rule as the survey); the PDF carries the
    // instructions themselves — when it does. The summary has an after-care
    // page only once there is care to describe (appendToRecord), so the
    // message promises one only then.
    const ac = acResult ? await acResult.catch(() => null) : null;
    const withCare = !!(ac && ac.appendToRecord);
    const es = p.language === 'es';
    const subject = es ? 'Su resumen de la visita a Mission Minded' : 'Your Mission Minded visit summary';
    const body = es
      ? `Adjunto está el resumen de su visita a Mission Minded Worldwide${withCare ? ', con sus instrucciones de cuidado' : ''}.`
      : `Your visit summary from Mission Minded Worldwide is attached${withCare ? ', with your after-care instructions' : ''}.`;
    try {
      const r = await api.pdfGenerate(p.id, 'summary');
      if (r && r.saved) {
        await api.openExternal(`mailto:${encodeURIComponent(p.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`);
        toast('Summary saved — attach it in your email program.', 'success');
      }
    } catch (e) { toast(e.message, 'error'); }
  }

  // v0.0.15 — the record itself, below the visit review: its lock (who locked
  // it; an administrator can unlock it to amend, or lock a finished visit that
  // was never locked) and the patient's information, where check-out can
  // correct contact details for follow-up. Check-out and the exit survey stay
  // open on a locked record: locking is about the clinical record, not about
  // letting the patient leave.
  // v0.0.27: handed back as parts, for the screen to place: the banner above
  // the steps, the lock button at the foot of the visit review, the
  // information panel (folded) under it.
  function recordPanels(p, id) {
    const again = () => detail(id);
    const lockCtl = p.lock && (p.lock.locked || p.lock.amending) ? null : adminLockButtons(p, { onChanged: again });
    return {
      banner: lockBanner(p, { onChanged: again, brief: true }),
      lockCtl,
      info: patientInfoPanel(p, { title: 'Patient information & history', hideEmpty: true }),
    };
  }

  function kv(label, val) { return el('div', { class: 'kv' }, [el('span', { class: 'kv-label' }, [label]), el('span', { class: 'kv-val' }, [val || '—'])]); }
}

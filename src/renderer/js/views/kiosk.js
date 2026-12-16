import { el, clear, toast } from '../dom.js';
import { icon } from '../icons.js';
import { t, tRaw, getLang, setLang, languageList, visitTypeLabel, speak, stopSpeaking, priorDentistLabel, routeForVisitType, answerLabel, medChecklist } from '../i18n.js';
import { textField } from '../forms.js';
import { SignatureField } from '../components/signatureField.js';
import { SIGN_HELP, SIGN_REQUIRED, DEEMED_NOTICE, DEEMED_REQUIRED, consentVersion } from '../components/consentForm.js';
import { demographicsSection, medicalHistorySection, dentalHistorySection, visitTypeSection, eventCities, eventState, matchCity, refuseGaps, clearMarksOnAnswer } from '../components/intakeSections.js';
import { medicalDisplay } from '../medicalHistory.js';
import { api } from '../api.js';
import { store } from '../store.js';
import { printWristband } from '../components/wristband.js';

export function renderKiosk(ctx) {
  // Where check-in returns to. Patient self-service is launched from the sign-in
  // screen (nobody signed in) → lock back to sign-in. A staff member running a
  // registration desk stays signed in → drop them back on the dashboard so they
  // can start the next check-in without re-entering their password.
  const backTo = () => { setLang('en'); ctx.navigate(store.user ? 'dashboard' : 'login'); };
  const data = {
    language: 'en',
    demographics: {}, medical_history: {}, dental_history: {}, consents: [],
  };
  const root = el('div', { class: 'kiosk' });
  let started = false;
  let eventLangs = null; // CSV of language codes enabled for the active event
  let eventCityList = []; // the active event's City dropdown; empty = a text box
  let eventStateCode = ''; // the state the event is held in, which State starts on
  let closedNote = null; // v0.0.25: registration closed (the administrator's message, or '')
  // v0.0.26: who asks a walk-in the health questions — the nurse at Vitals
  // (the default), or the patient here ('checkin', the event's setting).
  // Settled when the patient starts, so it cannot change under them.
  let healthAtVitals = true;
  const readHealthMode = (ev) => { if (ev) healthAtVitals = ev.walkin_health !== 'checkin'; };

  // Step builders return { title, node, collect } — collect() validates and
  // writes into `data`, returning false to block navigation.
  let steps = [];
  let idx = 0;
  let current = null; // the step object built for the CURRENTLY displayed inputs
  // What is on each consent step as the patient leaves it, by consent type, so
  // returning to it — Back from Review to change an answer, then forward
  // again — finds it as they left it: ticked, answered, signed. A step is
  // rebuilt every time it is shown, and it used to come back blank.
  // The question steps keep one too (by step), for a patient who steps back
  // — with Back or the step bar — before tapping Next: the answers on screen,
  // unchecked, until Next checks and keeps them in `data` as it always has.
  const drafts = {};
  // A question step's own stash and its starting answers: what the patient
  // left on it, or else what Next last kept.
  const draftOf = (key, sec) => () => { drafts[key] = sec.draft(); };
  const startOf = (key, kept) => drafts[key] || kept;

  function computeSteps() {
    // Health questions at Vitals: only the basics here, and what the patient
    // needs today (it decides the station and the oral surgery consent).
    const list = healthAtVitals
      ? [stepDemographics, stepVisit, stepGeneralConsent]
      : [stepDemographics, stepMedical, stepDental, stepGeneralConsent];
    if (data.dental_history.may_need_extraction === 'yes') list.push(stepSurgeryConsent);
    // No longer an extraction: the surgery consent is not submitted with a
    // cleaning. Its draft stays, should the patient change their mind again.
    else data.consents = data.consents.filter((c) => c.type !== 'oral_surgery');
    // No "who would you like to see?" step any more: the answer is already
    // implied by what the patient said they need on the dental step, and asking
    // twice let the two disagree — a patient could ask for a cleaning and then
    // pick the dentist, and the queue believed the second answer.
    //
    // And no survey step (v0.0.15, "Step 5 — remove entire step"): the whole
    // grant survey is asked at check-out now, in one sitting.
    list.push(stepReview);
    return list;
  }

  // Localised string helper: pick the current language, fall back to English.
  const L = (map) => map[getLang()] || map.en;

  // v0.0.27: each step's name, for the step bar across the top as well as its
  // own heading — the titles the steps always had.
  const VISIT_TITLE = { en: 'Your visit today', es: 'Su visita de hoy', ru: 'Ваш визит сегодня' };
  function titleOf(fn) {
    if (fn === stepDemographics) return t('intake.s_demographics');
    if (fn === stepMedical) return t('intake.s_medical');
    if (fn === stepDental) return t('intake.s_dental');
    if (fn === stepVisit) return L(VISIT_TITLE);
    if (fn === stepGeneralConsent) return t('intake.s_consent');
    if (fn === stepSurgeryConsent) return t('intake.s_surgery');
    return t('intake.s_review');
  }
  // The consent pages in three parts: read it, answer, agree and sign.
  const PART = {
    read: { en: 'Please read', es: 'Por favor, lea', ru: 'Пожалуйста, прочитайте' },
    answer: { en: 'Your answer', es: 'Su respuesta', ru: 'Ваш ответ' },
    sign: { en: 'Agree and sign', es: 'Acepte y firme', ru: 'Подтвердите и подпишите' },
  };
  function part(title, ic, kids) {
    return el('section', { class: 'kiosk-part' }, [
      el('h2', { class: 'kiosk-part-title' }, [icon(ic, { size: 16 }), title]),
      ...kids.filter(Boolean),
    ]);
  }

  // Pre-start language gate: the patient picks a language BEFORE any form chrome
  // renders, so the whole wizard appears in their language (no English flash).
  function renderGate() {
    stopSpeaking();
    clear(root);
    root.append(
      el('div', { class: 'kiosk-gate' }, [
        el('img', { class: 'kiosk-gate-logo', src: '../../assets/mmw-logo.png', alt: 'Mission Minded Free Clinics' }),
        el('div', { class: 'kiosk-welcome' }, [t('intake.welcome')]),
        el('div', { class: 'kiosk-choose' }, [t('intake.chooseLanguage')]),
        el('div', { class: 'lang-grid' }, languageList(eventLangs).map((l) =>
          el('button', { class: 'lang-card', onClick: () => chooseLanguage(l.code) }, [
            el('span', { class: 'lang-native' }, [l.native]),
            el('span', { class: 'lang-en' }, [l.label]),
          ])
        )),
        el('button', { class: 'btn btn--ghost btn--sm kiosk-gate-exit', onClick: backTo }, [icon('x', { size: 16 }), t('common.cancel')]),
      ])
    );
  }

  // v0.0.25: registration is closed for this clinic — said in each of the
  // event's languages (the patient has not chosen one yet), with the
  // administrator's message, and nothing to fill in.
  const CLOSED_TEXT = {
    en: ['Registration is closed', 'We are not taking new patients right now. Please see the front desk.'],
    es: ['El registro está cerrado', 'En este momento no estamos recibiendo pacientes nuevos. Por favor, acuda a la recepción.'],
    ru: ['Регистрация закрыта', 'Сейчас мы не принимаем новых пациентов. Пожалуйста, подойдите к стойке регистрации.'],
  };
  function renderClosed(note) {
    stopSpeaking();
    clear(root);
    const enabled = String(eventLangs || 'en,es').split(',').map((c) => c.trim()).filter((c) => CLOSED_TEXT[c]);
    const langs = ['en', ...enabled.filter((c) => c !== 'en')];
    root.append(el('div', { class: 'kiosk-gate kiosk-closed' }, [
      el('img', { class: 'kiosk-gate-logo', src: '../../assets/mmw-logo.png', alt: 'Mission Minded Free Clinics' }),
      ...langs.map((c) => el('div', { class: 'kiosk-closed-lang', lang: c }, [
        el('div', { class: 'kiosk-welcome' }, [CLOSED_TEXT[c][0]]),
        el('p', { class: 'kiosk-closed-sub' }, [CLOSED_TEXT[c][1]]),
      ])),
      note ? el('p', { class: 'kiosk-closed-note' }, [note]) : null,
      el('button', { class: 'btn btn--primary btn--lg kiosk-closed-done', onClick: backTo }, ['OK']),
    ]));
  }

  function chooseLanguage(code) {
    if (closedNote !== null) { renderClosed(closedNote); return; }
    data.language = code;
    setLang(code);
    started = true;
    // Closed since this screen opened — here, or on another laptop and synced
    // in? Asked again now, before the patient fills anything in.
    const stillOpen = api.activeEvent().then((ev) => {
      readHealthMode(ev);
      if (ev && ev.registration && ev.registration.closed) { closedNote = ev.registration.note || ''; return false; }
      return true;
    }).catch(() => true);
    // The first step needs the event's city list. It has normally long
    // arrived by the time a patient taps a language; waiting for it (briefly)
    // keeps step 1 from being built as a text box and then becoming a dropdown.
    Promise.all([eventLoaded, stillOpen]).then(([, open]) => {
      if (!open) { renderClosed(closedNote); return; }
      steps = computeSteps();
      idx = 0;
      paint();
    });
  }

  function go(n) {
    stopSpeaking();
    if (current && current.stash) current.stash();
    if (n > idx) {
      // Collect from the inputs currently on screen (not a fresh rebuild).
      const ok = current && current.collect ? current.collect() : true;
      if (ok === false) return;
      steps = computeSteps(); // surgery step may appear/disappear
    }
    idx = Math.max(0, Math.min(steps.length - 1, n));
    paint();
  }

  function paint() {
    const step = steps[idx]();
    current = step;
    const total = steps.length;
    clear(root);

    // v0.0.27: the steps by name across the top — "About You · Your visit
    // today · Consent · Review & Submit" — where four bare dashes used to be,
    // each ticked off once done. A step already done is a way back to it,
    // exactly as Back is (nothing is checked going back, and every answer
    // stays), so a patient on Review can go straight to the one to change.
    const stepper = el('ol', { class: 'kiosk-steps', 'aria-label': L({ en: 'Check-in steps', es: 'Pasos del registro', ru: 'Шаги регистрации' }) },
      steps.map((fn, i) => {
        const state = i < idx ? 'done' : (i === idx ? 'current' : 'todo');
        const kids = [
          el('span', { class: 'kiosk-steps-n', 'aria-hidden': 'true' }, [i < idx ? icon('check', { size: 14, stroke: 2.4 }) : String(i + 1)]),
          el('span', { class: 'kiosk-steps-label' }, [titleOf(fn)]),
        ];
        return el('li', { class: `kiosk-steps-item is-${state}`, 'aria-current': i === idx ? 'step' : null }, [
          i < idx
            ? el('button', { type: 'button', class: 'kiosk-steps-btn', title: titleOf(fn), onClick: () => go(i) }, kids)
            : el('span', { class: 'kiosk-steps-btn' }, kids),
        ]);
      }));

    const header = el('div', { class: 'kiosk-header' }, [
      el('img', { class: 'kiosk-logo', src: '../../assets/mmw-logo.png', alt: 'Mission Minded Free Clinics' }),
      stepper,
      el('button', { class: 'btn btn--ghost btn--sm btn--icon kiosk-exit', onClick: backTo, 'aria-label': t('common.cancel') }, [icon('x', { size: 16 })]),
    ]);

    // The step's own heading — "Step 1 of 4 · About You", as it always read —
    // and a line saying what the step is about.
    const intro = el('div', { class: 'kiosk-intro' }, [
      el('h1', { class: 'kiosk-step-label' }, [
        el('span', { class: 'kiosk-step-count' }, [`${t('intake.step')} ${idx + 1} ${t('intake.of')} ${total}`]),
        el('span', { class: 'kiosk-step-sep', 'aria-hidden': 'true' }, [' · ']),
        el('span', { class: 'kiosk-step-title' }, [step.title]),
      ]),
      step.hint ? el('p', { class: 'kiosk-step-hint' }, [step.hint]) : null,
    ]);
    const body = el('div', { class: 'kiosk-body' }, [el('div', { class: 'kiosk-body-inner' }, [intro, step.node])]);

    // Back and Next at the foot, as before, with the name of the next step
    // between them so where Next goes is never a surprise.
    const nav = el('div', { class: 'kiosk-nav' }, [
      idx > 0 ? el('button', { class: 'btn btn--ghost btn--lg', onClick: () => go(idx - 1) }, [icon('back', { size: 18 }), t('common.back')]) : el('span'),
      idx < total - 1
        ? el('span', { class: 'kiosk-nav-next' }, [
          L({ en: 'Up next', es: 'A continuación', ru: 'Следующий шаг' }) + ': ',
          el('strong', {}, [titleOf(steps[idx + 1])]),
        ])
        : el('span'),
      idx < total - 1
        ? el('button', { class: 'btn btn--primary btn--lg', onClick: () => go(idx + 1) }, [t('common.next'), icon('chevron', { size: 18 })])
        : el('button', { class: 'btn btn--primary btn--lg', onClick: submit }, [icon('check', { size: 18 }), t('common.submit')]),
    ]);

    root.append(header, body, nav);
    fitSteps();
  }

  // Every step's name fits across the top of a laptop screen — but six steps
  // in a longer language may not, and then only the step on screen keeps its
  // name (the others keep their number or tick, and their name as a tooltip)
  // rather than every name being cut short.
  function fitSteps() {
    const later = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (f) => setTimeout(f, 0);
    later(() => {
      const ol = root.querySelector('.kiosk-steps');
      if (!ol || !ol.isConnected) return;
      ol.classList.remove('is-compact');
      if (ol.scrollWidth > ol.clientWidth + 1) ol.classList.add('is-compact');
    });
  }
  if (typeof window !== 'undefined' && window.addEventListener) {
    const onResize = () => { if (!root.isConnected) { window.removeEventListener('resize', onResize); return; } fitSteps(); };
    window.addEventListener('resize', onResize);
  }

  /* ---------------- Steps ---------------- */

  // The three question steps are the shared intake builders — the same ones a
  // station mounts to correct an answer later — so the kiosk only decides
  // where each answer lands in `data`.
  function stepDemographics() {
    const sec = demographicsSection(startOf('demographics', {
      first_name: data.first_name, last_name: data.last_name, dob: data.dob, gender: data.gender,
      phone: data.phone, email: data.email, demographics: data.demographics,
    }), { cities: eventCityList, defaultState: eventStateCode });
    return {
      title: titleOf(stepDemographics),
      hint: L({ en: 'Who you are and how to reach you.', es: 'Quién es usted y cómo comunicarnos con usted.', ru: 'Кто вы и как с вами связаться.' }),
      node: sec.node,
      stash: draftOf('demographics', sec),
      collect: () => {
        const out = sec.collect();
        if (!out) return false;
        delete drafts.demographics;
        ['first_name', 'last_name', 'dob', 'gender', 'phone', 'email'].forEach((k) => { data[k] = out[k]; });
        // A slow start can build this step before the event's list arrives
        // (a text box); a town typed there is still stored in the listed
        // spelling, so it lands in the same report row as everyone else's.
        data.demographics = { ...out.demographics, city: matchCity(out.demographics.city, eventCityList) || out.demographics.city };
        return true;
      },
    };
  }

  function stepMedical() {
    // A2: vitals are no longer collected at check-in — the EMT records them.
    const sec = medicalHistorySection(startOf('medical', data.medical_history));
    return {
      title: titleOf(stepMedical),
      hint: L({ en: 'Your health, your medicines and any allergies.', es: 'Su salud, sus medicamentos y sus alergias.', ru: 'Ваше здоровье, лекарства и аллергии.' }),
      node: sec.node,
      stash: draftOf('medical', sec),
      collect: () => {
        const out = sec.collect();
        if (!out) return false;
        delete drafts.medical;
        data.medical_history = out;
        return true;
      },
    };
  }

  function stepDental() {
    const sec = dentalHistorySection(startOf('dental', data.dental_history), { includeVisitType: true });
    return {
      title: titleOf(stepDental),
      hint: L({ en: 'Your teeth, and what you need today.', es: 'Sus dientes y lo que necesita hoy.', ru: 'Ваши зубы и что вам нужно сегодня.' }),
      node: sec.node,
      stash: draftOf('dental', sec),
      collect: () => {
        const out = sec.collect();
        if (!out) return false;
        delete drafts.dental;
        data.dental_history = out;
        return true;
      },
    };
  }

  // v0.0.26: the walk-in's one dental question at check-in.
  function stepVisit() {
    const sec = visitTypeSection(startOf('visit', data.dental_history));
    return {
      title: titleOf(stepVisit),
      node: el('div', { class: 'kiosk-visit' }, [
        sec.node,
        el('p', { class: 'muted kiosk-health-later' }, [icon('info', { size: 18 }), L({
          en: 'A nurse will ask you about your health and your teeth at the next station.',
          es: 'Una enfermera le hará preguntas sobre su salud y sus dientes en la siguiente estación.',
          ru: 'Медсестра задаст вам вопросы о здоровье и зубах на следующем этапе.',
        })]),
      ]),
      stash: draftOf('visit', sec),
      collect: () => {
        const out = sec.collect();
        if (!out) return false;
        delete drafts.visit;
        data.dental_history = { ...data.dental_history, ...out };
        return true;
      },
    };
  }

  function age() {
    if (!data.dob) return null;
    const d = new Date(data.dob);
    if (isNaN(d)) return null;
    return Math.floor((Date.now() - d.getTime()) / (365.25 * 24 * 3600 * 1000));
  }

  // Shared consent-section builder with per-section read-aloud. `paras` renders as
  // plain paragraphs (unnumbered), `clauses` as a numbered list.
  function consentSection({ title, intro, paras, clauses, extra }) {
    const wrap = el('div', { class: 'consent-block' });
    const fullText = [title, intro, ...(paras || []), ...(clauses || []), ...(extra ? [extra] : [])].filter(Boolean).join('. ');
    const readLabel = el('span', {}, [t('common.readAloud')]);
    const readBtn = el('button', { class: 'btn btn--read', type: 'button' }, [icon('speaker', { size: 16 }), readLabel]);
    let reading = false;
    const setReading = (on) => { reading = on; readLabel.textContent = on ? t('common.stopReading') : t('common.readAloud'); };
    readBtn.addEventListener('click', () => {
      if (reading) { stopSpeaking(); setReading(false); return; }
      setReading(true);
      speak(fullText, () => setReading(false));
    });
    wrap.append(el('div', { class: 'consent-head' }, [el('h3', {}, [title]), readBtn]));
    if (intro) wrap.append(el('p', { class: 'consent-intro' }, [intro]));
    if (paras) paras.forEach((p) => wrap.append(el('p', { class: 'consent-intro' }, [p])));
    if (clauses) wrap.append(el('ol', { class: 'consent-list' }, clauses.map((c) => el('li', {}, [c]))));
    if (extra) wrap.append(el('p', { class: 'consent-extra' }, [extra]));
    return wrap;
  }

  function stepGeneralConsent() {
    const minor = age() != null && age() < 18;
    const was = drafts.general || {};
    const agree = el('input', { class: 'big-check', type: 'checkbox' });
    agree.checked = !!was.agree;
    const signer = textField(t('intake.signerName'), { value: was.signer || '', required: true });
    const rel = textField(t('intake.relationship'), { value: was.rel || '' });
    const sigPad = SignatureField({ getName: () => signer.get(), initial: was.sig });
    // Typing the name is what Type and Generate render from, so the preview has
    // to follow the field rather than only refresh when the tab is switched.
    signer.input.addEventListener('input', () => sigPad.refresh());

    // Render the complete general-consent wording. English shows the full
    // numbered clauses (consent.generalFull); other languages keep their existing
    // translated paragraph (consent.oregon) — tRaw returns the full list only when
    // the CURRENT language defines it, so no locale falls back to English legalese.
    const generalFull = tRaw('consent.generalFull');
    const sections = el('div', {}, [
      consentSection({
        title: t('consent.generalTitle'),
        intro: generalFull ? '' : t('consent.oregon'),
        clauses: generalFull || null,
      }),
    ]);

    const sigHelp = L(SIGN_HELP);

    /* The MMW consent carries an explicit YES/NO the patient must answer before
       signing — highlighted on the paper form. Ticking "I agree" is not the same
       answer, so it is asked separately and is required. */
    let deemed = was.deemed || '';
    const deemedBtns = ['yes', 'no'].map((v) => el('button', {
      type: 'button', class: 'chip-btn' + (v === deemed ? ' chip-btn--on' : ''), 'aria-pressed': String(v === deemed),
      onClick: () => {
        deemed = v;
        deemedRow.querySelectorAll('.chip-btn').forEach((b, i) => {
          const on = ['yes', 'no'][i] === deemed;
          b.classList.toggle('chip-btn--on', on);
          b.setAttribute('aria-pressed', String(on));
        });
      },
    }, [v === 'yes' ? t('common.yes') : t('common.no')]));
    const deemedRow = el('div', { class: 'chip-row' }, deemedBtns);
    const deemedField = el('div', { class: 'deemed-field' }, [
      el('span', { class: 'field-label' }, [L(DEEMED_NOTICE)]),
      deemedRow,
    ]);

    const agreeRow = el('label', { class: 'agree-row' }, [agree, el('span', {}, [t('consent.agree')])]);
    // v0.0.27: the same pieces in the same order, in three parts — read it,
    // answer the question it asks, agree and sign — so the long page says
    // what is still to do.
    const node = el('div', { class: 'consent-screen' }, [
      minor ? el('div', { class: 'minor-banner' }, [icon('alert', { size: 16 }), ' ' + t('intake.minorNotice')]) : null,
      part(L(PART.read), 'eye', [sections]),
      part(L(PART.answer), 'checkCircle', [deemedField]),
      part(L(PART.sign), 'pen', [
        agreeRow,
        el('div', { class: 'form-grid' }, [signer.node, rel.node]),
        sigPad.node,
        el('p', { class: 'field-hint' }, [sigHelp]),
      ]),
    ]);
    clearMarksOnAnswer(node);
    sigPad.node.addEventListener('pointerup', () => sigPad.node.classList.remove('is-missing'));

    return {
      title: titleOf(stepGeneralConsent),
      hint: L({
        en: 'Read the consent, answer its question, then agree and sign.',
        es: 'Lea el consentimiento, responda su pregunta y luego acepte y firme.',
        ru: 'Прочитайте согласие, ответьте на вопрос, затем подтвердите и подпишите.',
      }),
      node,
      stash: () => { drafts.general = { agree: agree.checked, deemed, signer: signer.get(), rel: rel.get(), sig: sigPad.snapshot() }; },
      collect: () => {
        // Every gap at once, in the order the step asks them. The front desk
        // will not send a patient through on an unsigned consent, so the
        // kiosk must not let one leave unsigned; typing the name ("Type my
        // name") is a signature, for a laptop with no touch.
        const gaps = [];
        if (!deemed) gaps.push({ msg: L(DEEMED_REQUIRED), node: deemedField });
        if (!agree.checked) gaps.push({ msg: tickToContinue(), node: agreeRow });
        if (!signer.get()) gaps.push({ msg: t('common.required') + ': ' + t('intake.signerName'), node: signer.node });
        if (sigPad.isEmpty()) gaps.push({ msg: L(SIGN_REQUIRED), node: sigPad.node });
        if (!refuseGaps(node, gaps)) return false;
        upsertConsent('general', {
          signer_name: signer.get(), relationship: rel.get(),
          signature_png: sigPad.getDataUrl(),
          signature_method: sigPad.getMethod(),
          deemed_consent: deemed,
          version: consentVersion('general', getLang()),
        });
        return true;
      },
    };
  }

  function stepSurgeryConsent() {
    const was = drafts.oral_surgery || {};
    const agree = el('input', { class: 'big-check', type: 'checkbox' });
    agree.checked = !!was.agree;
    const signer = textField(t('intake.signerName'), { value: was.signer || signerFromGeneral() });
    const sigPad = SignatureField({ getName: () => signer.get(), initial: was.sig });
    signer.input.addEventListener('input', () => sigPad.refresh());

    // F10: tooth numbers are NOT collected from the patient — the provider
    // records them chairside. Show a read-only note instead of an input.
    const toothNote = {
      es: 'Número(s) de diente: lo completará el proveedor en el sillón dental.',
      ru: 'Номер(а) зуба: заполняется врачом у кресла.',
    }[getLang()] || 'Tooth number(s): to be completed at chairside by the provider.';

    const sigHelp = L(SIGN_HELP);

    // English shows the complete oral-surgery wording (consent.oralSurgeryFull,
    // rendered as paragraphs — it already includes the post-op / emergency call
    // instructions and hold-harmless). Other languages keep their existing sections.
    const surgeryFull = tRaw('consent.oralSurgeryFull');
    const surgerySections = surgeryFull
      ? [consentSection({ title: t('consent.surgeryTitle'), paras: surgeryFull })]
      : [
          consentSection({ title: t('consent.surgeryTitle'), intro: t('consent.surgeryIntro'), clauses: t('consent.surgeryClauses') }),
          consentSection({ title: t('consent.postOpTitle'), clauses: [t('consent.postOp')], extra: t('consent.emergency') }),
        ];
    const agreeRow = el('label', { class: 'agree-row' }, [agree, el('span', {}, [t('consent.agree')])]);
    const node = el('div', { class: 'consent-screen' }, [
      // Why there is one more step than before: the step count goes up by one
      // the moment an extraction is chosen, and nothing used to say why.
      el('div', { class: 'banner banner--info' }, [icon('alert', { size: 16 }), ' ' + L({
        en: 'You chose an extraction, so there is one more consent to read and sign: the Oral Surgery consent.',
        es: 'Eligió una extracción, así que hay un consentimiento más que leer y firmar: el de Cirugía Oral.',
        ru: 'Вы выбрали удаление, поэтому нужно прочитать и подписать ещё одно согласие — на хирургическое вмешательство.',
      })]),
      // v0.0.27: in two parts, as the general consent is in three.
      part(L(PART.read), 'eye', [
        ...surgerySections,
        el('div', { class: 'banner banner--info' }, [icon('flag', { size: 16 }), ' ' + toothNote]),
      ]),
      part(L(PART.sign), 'pen', [
        agreeRow,
        signer.node,
        sigPad.node,
        el('p', { class: 'field-hint' }, [sigHelp]),
      ]),
    ]);
    clearMarksOnAnswer(node);
    sigPad.node.addEventListener('pointerup', () => sigPad.node.classList.remove('is-missing'));

    return {
      title: titleOf(stepSurgeryConsent),
      hint: L({
        en: 'Read the Oral Surgery consent, then agree and sign.',
        es: 'Lea el consentimiento de Cirugía Oral y luego acepte y firme.',
        ru: 'Прочитайте согласие на операцию, затем подтвердите и подпишите.',
      }),
      node,
      stash: () => { drafts.oral_surgery = { agree: agree.checked, signer: signer.get(), sig: sigPad.snapshot() }; },
      collect: () => {
        const gaps = [];
        if (!agree.checked) gaps.push({ msg: tickToContinue(), node: agreeRow });
        if (sigPad.isEmpty()) gaps.push({ msg: L(SIGN_REQUIRED), node: sigPad.node });
        if (!refuseGaps(node, gaps)) return false;
        upsertConsent('oral_surgery', {
          signer_name: signer.get() || signerFromGeneral(),
          signature_png: sigPad.getDataUrl(),
          signature_method: sigPad.getMethod(),
          // Which text was signed (consentForm.consentVersion: one rule for
          // the kiosk, the desk and, mirrored, the online form).
          version: consentVersion('oral_surgery', getLang()),
        });
        return true;
      },
    };
  }

  function stepReview() {
    const dh = data.dental_history;
    // What the patient told us, read back in their language before they sign:
    // the allergy answer (with anything typed), the conditions answered Yes and
    // those they were unsure of, and every medication — the things a dentist
    // acts on, so the things worth a second look.
    const md = medicalDisplay(data.medical_history, getLang());
    // A checklist medication is STORED under its canonical English name (the
    // blood-thinner rules read it), but the patient ticked it in their own
    // language and confirms it in that language; a typed one reads as typed.
    const medLabel = new Map(medChecklist().map((x) => [x.key, x.label]));
    const allergyText = md.allergyStatus === 'nkda' ? t('intake.nkda')
      : md.allergyStatus === 'unsure' ? t('intake.unsure')
        : md.allergies.map((a) => a.label).join(', ');
    const row = (label, val) => el('div', { class: 'review-row' }, [
      el('span', { class: 'review-label' }, [label]), el('span', { class: 'review-val' }, [val || '—']),
    ]);
    // v0.0.27: the same rows in the same order, in a card per step, each with
    // a way back to the step that asked them (as the step bar and Back are).
    const card = (title, stepFn, rows) => el('section', { class: 'review-card' }, [
      el('div', { class: 'review-card-head' }, [
        el('h4', { class: 'review-card-title' }, [title]),
        stepFn && steps.includes(stepFn)
          ? el('button', { type: 'button', class: 'btn btn--ghost btn--sm review-change', onClick: () => go(steps.indexOf(stepFn)) },
            [icon('pen', { size: 14 }), L({ en: 'Change', es: 'Cambiar', ru: 'Изменить' })])
          : null,
      ]),
      ...rows.filter(Boolean),
    ]);
    const node = el('div', { class: 'review' }, [
      el('h3', {}, [t('intake.reviewTitle')]),
      el('p', { class: 'muted' }, [t('intake.reviewHint')]),
      card(t('intake.s_demographics'), stepDemographics, [
        row(t('intake.firstName') + ' / ' + t('intake.lastName'), `${data.first_name} ${data.last_name}`),
        row(t('intake.dob'), data.dob),
        row(t('intake.phone'), data.phone),
        row(t('intake.city'), [data.demographics.city, data.demographics.state].filter(Boolean).join(', ')),
      ]),
      card(healthAtVitals ? L({ en: 'Your health', es: 'Su salud', ru: 'Ваше здоровье' }) : t('intake.s_medical'), healthAtVitals ? null : stepMedical, healthAtVitals ? [
        row(L({ en: 'Health questions', es: 'Preguntas de salud', ru: 'Вопросы о здоровье' }),
          L({ en: 'A nurse asks them at the next station', es: 'Una enfermera se las hará en la siguiente estación', ru: 'Их задаст медсестра на следующем этапе' })),
      ] : [
        row(t('intake.allergiesTitle'), allergyText),
        row(t('intake.conditionsTitle'), md.yes.map((c) => c.label).join(', ') || (md.conditionsNone ? t('common.none') : '')),
        md.unsure.length ? row(t('intake.unsure'), md.unsure.map((c) => c.label).join(', ')) : null,
        row(t('intake.medsTitle'), md.medsNone ? t('intake.noMeds') : md.meds.map((x) => medLabel.get(x.key) || x.name).join(', ')),
        row(t('intake.majorSurgery'), md.surgery === 'yes' && md.surgerySites.length
          ? `${answerLabel('yes')} — ${md.surgerySites.join(', ')}` : answerLabel(md.surgery)),
        row(t('intake.tobacco'), answerLabel(md.smoke)),
      ]),
      card(L(VISIT_TITLE), healthAtVitals ? stepVisit : stepDental, [
        row(L({ en: 'What you need today', es: 'Qué necesita hoy', ru: 'Что вам нужно сегодня' }), visitTypeLabel(dh.visit_type)),
        healthAtVitals ? null : row(t('intake.priorDentist'), priorDentistLabel(dh.prior_dentist)),
        row(
          L({ en: 'Who you will see', es: 'A quién verá', ru: 'К кому вы обратитесь' }),
          routeForVisitType(dh.visit_type) === 'hygienist' ? L({ en: 'Hygienist', es: 'Higienista', ru: 'Гигиенист' })
            : routeForVisitType(dh.visit_type) === 'dentist' ? L({ en: 'Dentist', es: 'Dentista', ru: 'Стоматолог' })
            : ''
        ),
      ]),
      card(t('intake.s_consent'), stepGeneralConsent, [
        row(t('intake.s_consent'), data.consents.map((c) => (c.type === 'general'
          ? L({ en: 'General — signed', es: 'General — firmado', ru: 'Общее — подписано' })
          : L({ en: 'Oral Surgery — signed', es: 'Cirugía oral — firmado', ru: 'Операция — подписано' }))).join(' · ')),
      ]),
    ]);
    return { title: titleOf(stepReview), node, collect: () => true };
  }

  /* ---------------- helpers ---------------- */

  // The refusal for an unticked "I agree": an instruction, where it used to
  // repeat the box's own sentence and read like a statement.
  function tickToContinue() {
    return L({ en: 'Please tick “{a}” to continue.', es: 'Marque «{a}» para continuar.', ru: 'Отметьте «{a}», чтобы продолжить.' })
      .replace('{a}', t('consent.agree'));
  }

  function upsertConsent(type, fields) {
    const now = new Date().toISOString();
    const existing = data.consents.find((c) => c.type === type);
    const base = { type, language: getLang(), signed_at: now, relationship: '', ...fields };
    if (existing) Object.assign(existing, base);
    else data.consents.push(base);
  }
  function signerFromGeneral() {
    const g = data.consents.find((c) => c.type === 'general');
    return g ? g.signer_name : `${data.first_name} ${data.last_name}`.trim();
  }

  // One check-in per Submit: a second tap while the first is still saving
  // (a slow laptop, an impatient finger) used to make the patient twice.
  let submitting = false;
  async function submit() {
    if (submitting) return;
    // Capture the step the patient is sitting on before submitting (the final
    // "Submit" tap bypasses forward-nav collect()).
    const ok = current && current.collect ? current.collect() : true;
    if (ok === false) return;
    submitting = true;
    // v0.0.26: the basics only — marked so Vitals asks the health questions
    // and will not sign the patient off until they are asked.
    const payload = healthAtVitals
      ? {
          ...data,
          demographics: { ...data.demographics, health_questions: 'vitals' },
          medical_history: {},
          dental_history: { visit_type: data.dental_history.visit_type, may_need_extraction: data.dental_history.may_need_extraction },
        }
      : data;
    try {
      const patient = await api.createPatient(payload);
      showThankYou(patient);
    } catch (e) {
      submitting = false;
      // Closed while the patient was filling it in (here or on another laptop).
      if (/^Registration is closed/.test(e.message)) {
        const ev = await api.activeEvent().catch(() => null);
        closedNote = (ev && ev.registration && ev.registration.note) || '';
        renderClosed(closedNote);
        return;
      }
      toast(e.message, 'error');
    }
  }

  function showThankYou(patient) {
    stopSpeaking();
    clear(root);

    // F19: optional offline transfer of this check-in to a USB drive. Does not
    // block the thank-you flow — the patient can simply tap Done.
    const usbLabel = { es: 'Guardar en unidad USB', ru: 'Сохранить на USB-накопитель' }[getLang()] || 'Save to USB drive';
    const usbBtn = el('button', { class: 'btn btn--soft btn--lg', type: 'button' }, [icon('usb', { size: 18 }), usbLabel]);
    usbBtn.addEventListener('click', async () => {
      usbBtn.disabled = true;
      try {
        const res = await api.usbWriteCheckin(patient.id);
        toast((res && res.message) || (typeof res === 'string' ? res : t('common.saved')), 'success');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        usbBtn.disabled = false;
      }
    });

    root.append(el('div', { class: 'kiosk-thanks' }, [
      el('div', { class: 'thanks-check' }, [icon('check', { size: 44, stroke: 2.2 })]),
      el('h1', {}, [t('intake.thanks')]),
      el('p', {}, [t('intake.thanksSub')]),
      el('div', { class: 'thanks-name' }, [`${patient.first_name} ${patient.last_name}`]),
      patient.patient_code ? el('div', { class: 'thanks-code mono' }, [`${L({ en: 'Wristband ID', es: 'ID de pulsera', ru: 'Номер браслета' })}: ${patient.patient_code}`]) : null,
      el('div', { class: 'thanks-actions' }, [
        // Staff running the check-in band the patient here; a patient on the
        // self-service kiosk gets theirs at the front desk.
        store.user && patient.patient_code
          ? el('button', { class: 'btn btn--soft btn--lg', type: 'button', onClick: () => printWristband(patient) },
            [icon('print', { size: 18 }), L({ en: 'Print wristband', es: 'Imprimir pulsera', ru: 'Печать браслета' })])
          : null,
        usbBtn,
        el('button', { class: 'btn btn--primary btn--lg', onClick: backTo }, [t('intake.done')]),
      ]),
    ]));
  }

  // Boot: show the language gate, then refine it with the active event's
  // enabled language packs (and its City list) once they load. Never waits more
  // than a moment: a patient must not be stranded on the gate because the
  // event could not be read — the City box simply stays a text box.
  setLang('en');
  renderGate();
  const eventLoaded = Promise.race([
    api.activeEvent().then((ev) => {
      if (!started) readHealthMode(ev);
      eventCityList = eventCities(ev);
      eventStateCode = eventState(ev);
      if (ev && ev.languages) { eventLangs = ev.languages; if (!started) renderGate(); }
      if (ev && ev.registration && ev.registration.closed) {
        closedNote = ev.registration.note || '';
        if (!started) renderClosed(closedNote);
      }
    }).catch(() => {}),
    new Promise((resolve) => setTimeout(resolve, 1500)),
  ]);
  return root;
}

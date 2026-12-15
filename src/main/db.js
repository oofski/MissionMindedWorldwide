'use strict';

/**
 * Mission Minded Worldwide — local-first data layer.
 *
 * A single embedded SQLite database holds every clinic record. No network
 * calls are ever made from this module; all data lives on the device and is
 * only ever copied out by an explicit export/backup action.
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const DLabels = require('./dentalLabels');

let db = null;

/* ------------------------------------------------------------------ */
/*  Connection & schema                                                */
/* ------------------------------------------------------------------ */

function init(userDataDir) {
  const dir = userDataDir;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'mission-minded.db');

  db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  // v0.0.24: what is deleted or overwritten is zeroed on disk, not left in
  // the free space of a page — so an earlier copy of the survey totals (or a
  // deleted patient) cannot be read back from the file.
  db.pragma('secure_delete = ON');
  _colMeta = new Map(); // column facts belong to the database just opened
  _lastStamp = null;    // and so does the last sync stamp it handed out

  migrate();
  seed();
  classifyReceivedTombstones();
  return dbPath;
}

function migrate() {
  // users.username carries no UNIQUE of its own since v0.0.16: usernames are
  // unique per event (idx_users_username_event, see scopeUsernamesToEvent).
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      username     TEXT NOT NULL,
      full_name    TEXT NOT NULL,
      role         TEXT NOT NULL CHECK (role IN ('admin','doctor','triage','emt','checkout','hygienist')),
      salt         TEXT NOT NULL,
      hash         TEXT NOT NULL,
      active       INTEGER NOT NULL DEFAULT 1,
      created_at   TEXT NOT NULL
    );

    -- Clinic supplies. Two tables on purpose: WHAT the clinic stocks, and every
    -- MOVEMENT of it. On-hand is the sum of the movements rather than a column
    -- somebody edits, so a wrong count is corrected by recording the correction
    -- — the history of how the number got there is never overwritten, and "where
    -- did 200 gloves go" is answerable.
    CREATE TABLE IF NOT EXISTS inventory_items (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      name        TEXT NOT NULL,
      category    TEXT,
      unit        TEXT,              -- what one counts: box, carpule, each
      par_level   INTEGER NOT NULL DEFAULT 0,   -- reorder at or below this
      active      INTEGER NOT NULL DEFAULT 1,
      notes       TEXT,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS inventory_moves (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id         INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
      -- Event-scoped so "what did this clinic use" is a query, not a guess.
      -- NULL for stock received back at base between clinics.
      event_id        INTEGER REFERENCES events(id),
      delta           INTEGER NOT NULL,          -- + received, - used
      reason          TEXT NOT NULL,             -- received | used | wasted | adjusted
      note            TEXT,
      created_by      INTEGER REFERENCES users(id),
      created_by_name TEXT,
      created_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS exit_surveys (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id        INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      version           TEXT NOT NULL,
      language          TEXT,
      answers           TEXT NOT NULL DEFAULT '{}',
      declined          INTEGER NOT NULL DEFAULT 0,
      completed_at      TEXT,
      completed_by      INTEGER REFERENCES users(id),
      completed_by_name TEXT,
      created_at        TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      name         TEXT NOT NULL,
      location     TEXT,
      start_date   TEXT,
      end_date     TEXT,
      languages    TEXT NOT NULL DEFAULT 'en,es',
      active       INTEGER NOT NULL DEFAULT 1,
      created_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS patients (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id        INTEGER NOT NULL REFERENCES events(id),
      language        TEXT NOT NULL DEFAULT 'en',
      first_name      TEXT NOT NULL,
      last_name       TEXT NOT NULL,
      dob             TEXT,
      gender          TEXT,
      phone           TEXT,
      email           TEXT,
      demographics    TEXT NOT NULL DEFAULT '{}',   -- JSON: address, contacts, etc.
      medical_history TEXT NOT NULL DEFAULT '{}',   -- JSON
      dental_history  TEXT NOT NULL DEFAULT '{}',   -- JSON
      status          TEXT NOT NULL DEFAULT 'checked_in',
      created_at      TEXT NOT NULL,
      updated_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS consents (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id    INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      type          TEXT NOT NULL,                  -- 'general' | 'oral_surgery'
      version       TEXT NOT NULL,                  -- consent text version + language
      language      TEXT NOT NULL,
      signer_name   TEXT NOT NULL,
      relationship  TEXT,
      signature_png TEXT NOT NULL,                  -- data URL
      signed_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS triage (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id       INTEGER NOT NULL UNIQUE REFERENCES patients(id) ON DELETE CASCADE,
      complaint        TEXT,
      flags            TEXT NOT NULL DEFAULT '[]',  -- JSON array of flag keys
      checklist        TEXT NOT NULL DEFAULT '{}',  -- JSON: cleaning/extraction/filling/none/referral
      teeth            TEXT NOT NULL DEFAULT '[]',  -- JSON array of tooth ids
      notes            TEXT,
      xray_count       INTEGER NOT NULL DEFAULT 0,
      xray_station     TEXT,
      assigned_to      TEXT,                        -- provider/station name
      status           TEXT NOT NULL DEFAULT 'waiting',
      triaged_by       INTEGER REFERENCES users(id),
      triaged_at       TEXT
    );

    CREATE TABLE IF NOT EXISTS treatments (
      id                 INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id         INTEGER NOT NULL UNIQUE REFERENCES patients(id) ON DELETE CASCADE,
      fillings           TEXT NOT NULL DEFAULT '[]',  -- JSON
      extractions        TEXT NOT NULL DEFAULT '[]',  -- JSON
      cleaning           TEXT NOT NULL DEFAULT '{}',  -- JSON
      anesthetic         TEXT NOT NULL DEFAULT '[]',  -- JSON
      other_procedures   TEXT,
      clinical_notes     TEXT,
      provider_name      TEXT,
      provider_signature TEXT,                        -- data URL
      locked             INTEGER NOT NULL DEFAULT 0,
      completed_by       INTEGER REFERENCES users(id),
      completed_at       TEXT
    );

    CREATE TABLE IF NOT EXISTS xrays (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      patient_id  INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
      station     TEXT,
      image_png   TEXT NOT NULL,                      -- data URL
      note        TEXT,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id     INTEGER REFERENCES users(id),
      user_name   TEXT,
      action      TEXT NOT NULL,
      entity      TEXT,
      entity_id   INTEGER,
      detail      TEXT,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_patients_event ON patients(event_id);
    CREATE INDEX IF NOT EXISTS idx_patients_name  ON patients(last_name, first_name);
    CREATE INDEX IF NOT EXISTS idx_consents_pt    ON consents(patient_id);
    CREATE INDEX IF NOT EXISTS idx_xrays_pt       ON xrays(patient_id);
  `);

  // Widen the users.role CHECK to include the new roles (must run before seed).
  recreateUsersRoleCheck();

  // Additive column migrations (safe to run on existing databases).
  addColumn('triage', 'triage_signature', 'TEXT');
  addColumn('triage', 'triage_signer_name', 'TEXT');
  addColumn('triage', 'teeth_notes', "TEXT NOT NULL DEFAULT '{}'");
  // v1.0.6: staff-measured vitals (with accountability) on the triage row.
  addColumn('triage', 'bp_systolic', 'INTEGER');
  addColumn('triage', 'bp_diastolic', 'INTEGER');
  addColumn('triage', 'heart_rate', 'INTEGER');
  addColumn('triage', 'vitals_by', 'INTEGER');
  addColumn('triage', 'vitals_at', 'TEXT');
  // v1.0.6: oral-surgery consent tooth numbers the doctor fills in later.
  // The MMW consent form carries an explicit YES/NO the patient must answer:
  // "The deemed notice for HIV, Covid-19, Hepatitis B and C exposure has been
  // explained to me and I understand it." The app recorded the wording but never
  // the answer, so a signed consent could not evidence what was agreed.
  addColumn('consents', 'deemed_consent', 'TEXT');   // 'yes' | 'no' | null
  // How the patient signed: 'draw' | 'type' | 'generate'. Recorded because a
  // name rendered in a script hand must never be mistaken for one the patient
  // drew — the printed consent and the chart both state which it was.
  addColumn('consents', 'signature_method', 'TEXT');
  // Each stage records its own outcome: 'completed' | 'declined' | absent (not
  // asked). From v0.0.10 to v0.0.14 the survey was split over two sittings, the
  // household half at registration; since v0.0.15 all of it is asked at
  // check-out, and registration_status is written only by rows from those
  // builds (or an online form not yet re-deployed). Both columns stay: those
  // rows still sync, and one 'declined' flag could not describe them.
  addColumn('exit_surveys', 'registration_status', 'TEXT');
  addColumn('exit_surveys', 'exit_status', 'TEXT');
  addColumn('consents', 'tooth_numbers', 'TEXT');
  addColumn('consents', 'amended_by', 'TEXT');
  addColumn('consents', 'amended_at', 'TEXT');
  // v1.0.6: checkout dismissal.
  addColumn('patients', 'dismissed_by', 'INTEGER');
  addColumn('patients', 'dismissed_at', 'TEXT');
  addColumn('xrays', 'updated_at', 'TEXT');
  // v1.5.0: an x-ray can be assigned to a specific tooth (e.g. imported from DEXIS).
  addColumn('xrays', 'tooth', 'TEXT');
  // v1.0.7: event-scoped staff. NULL = global (e.g. administrators) so they
  // survive every event. Existing rows default to NULL and stay global.
  addColumn('users', 'event_id', 'INTEGER');
  // v1.0.8: EMT confirms blood-thinner use with the patient after vitals.
  // MMW Clearance records four vitals, not three: the printed record's band is
  // BP / BS / PULSE / RESP. Blood sugar and respiration had no column.
  // The Dental half of the printed Patient Record has two blocks the app had no
  // home for, so they were being lost to a free-text "other procedure" box:
  // RESTORATIVE (core build-up, re-cement crown, denture, bridge) and
  // SERVICES (alveoplasty, buccal, IRM, pulpotomy).
  addColumn('treatments', 'restorative', "TEXT NOT NULL DEFAULT '{}'");
  addColumn('treatments', 'services', "TEXT NOT NULL DEFAULT '{}'");
  addColumn('triage', 'glucose', 'INTEGER');        // BS, mg/dL
  addColumn('triage', 'respiration', 'INTEGER');    // breaths per minute
  addColumn('triage', 'blood_thinner', 'TEXT');          // 'yes' | 'no' | null (unasked)
  addColumn('triage', 'blood_thinner_detail', 'TEXT');   // which thinner(s), when known
  // v1.0.9: the EMT station routes each patient after vitals — to the dentist
  // (fillings/extractions + treatment planning), the hygienist (cleaning), or
  // both. Replaces the separate triage station.
  addColumn('triage', 'route', 'TEXT');                  // 'dentist' | 'hygienist' | 'both' | null
  addColumn('triage', 'routed_by', 'INTEGER');
  addColumn('triage', 'routed_at', 'TEXT');
  // v1.2.0: the EMT's yes/no medical confirmations (JSON), and whether the EMT
  // has signed the patient off from the vitals station into a clinical queue.
  addColumn('triage', 'emt_review', "TEXT NOT NULL DEFAULT '{}'");
  addColumn('triage', 'emt_signed_off', 'INTEGER NOT NULL DEFAULT 0');
  // v1.4.7: when a reading is high, the EMT may record up to 2 additional BP
  // readings (re-checks). Stored as a small JSON array on the triage row.
  addColumn('triage', 'bp_rechecks', "TEXT NOT NULL DEFAULT '[]'");

  // v1.1.0: cloud sync. Each syncable row carries a stable uid (cloud identity),
  // an updated_at revision, and synced_rev (the revision last pushed/applied —
  // a row is "dirty" when updated_at != synced_rev). Denormalized *_by_name
  // columns let accountability survive across devices without syncing accounts.
  // v1.4.4: staff accounts sync too, so a team created on one laptop appears on
  // every laptop. The users table gets the same sync bookkeeping columns.
  for (const tbl of ['events', 'patients', 'triage', 'treatments', 'consents', 'xrays', 'users', 'exit_surveys',
                     'inventory_items', 'inventory_moves']) {
    addColumn(tbl, 'uid', 'TEXT');
    addColumn(tbl, 'updated_at', 'TEXT');
    addColumn(tbl, 'synced_rev', 'TEXT');   // sig last confirmed synced (== sig means clean)
    addColumn(tbl, 'content_rev', 'TEXT');  // sig that updated_at currently corresponds to
  }
  // v0.0.16: the same person can be set up for one event and again for the
  // next, so usernames are unique per event instead of across the database.
  // After the columns above, because the index is on event_id.
  scopeUsernamesToEvent();
  // v1.4.6: which event the clinic is CURRENTLY on is synced across laptops via a
  // globally-ordered "selected_at" stamp (the event with the greatest one, that is
  // still turned on, is the active event everywhere). Before this, "Set active" was
  // a local-only setting, so laptops could sit on different events and split the queue.
  addColumn('events', 'selected_at', 'TEXT');
  // v0.0.15: the towns this event offers in the check-in City dropdown, as a
  // JSON array of names. NULL (every existing event) means no list, and City
  // stays the free-text box it has always been.
  addColumn('events', 'cities', 'TEXT');
  // v0.0.24: pre-registration time slots — { start, end, per_hour } as JSON,
  // or NULL for none (the online form then asks no arrival time).
  addColumn('events', 'slots', 'TEXT');
  // v0.0.26: who asks a walk-in the health questions. NULL or 'vitals' (the
  // default): the check-in screen takes only the basics and the nurse asks the
  // medical and dental questions at Vitals. 'checkin': the whole questionnaire
  // at check-in, as before (a self-service kiosk). Pre-registered patients
  // always answer it themselves on the online form.
  addColumn('events', 'walkin_health', 'TEXT');
  addColumn('patients', 'dismissed_by_name', 'TEXT');
  // v1.5.24: the front desk confirms the patient is physically here and ready to
  // be seen (consents checked, station assigned). Pre-registered patients can sit
  // in the queue for days before they walk in, so "checked in" alone can't mean
  // "present".
  // MMW: the short, scannable patient ID printed on the wristband. Kept
  // unique across the whole table rather than per-event, so a band scanned at
  // any station resolves to exactly one person even after an event rolls over.
  addColumn('patients', 'patient_code', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_patients_code ON patients(patient_code) WHERE patient_code IS NOT NULL');

  addColumn('patients', 'arrived_at', 'TEXT');

  // Give any pre-existing patient a wristband ID so every record is scannable.
  for (const row of db.prepare('SELECT id FROM patients WHERE patient_code IS NULL').all()) {
    let assigned = null;
    for (let attempt = 0; attempt < 100 && !assigned; attempt++) {
      const candidate = String(crypto.randomInt(100000, 1000000));
      if (!db.prepare('SELECT 1 FROM patients WHERE patient_code = ?').get(candidate)) assigned = candidate;
    }
    if (assigned) db.prepare('UPDATE patients SET patient_code = ? WHERE id = ?').run(assigned, row.id);
  }
  addColumn('patients', 'arrived_by_name', 'TEXT');
  // v0.0.19: why a patient was checked out before their visit was finished
  // (still waiting for a chair, still being seen). NULL for a finished visit.
  addColumn('patients', 'left_early_reason', 'TEXT');
  // v1.6.0: deleting a record locally used to be undone by the next sync — the
  // row was simply pulled back from the cloud. A tombstone is the record OF a
  // deletion: it carries the uid and nothing else (no patient data), is pushed
  // like any other row, and tells every other station and the cloud to drop it.
  // Rows a restore is deliberately bringing back from the dead. Consumed once,
  // when the row is next pushed, so the cloud lets it past a sticky deletion.
  db.exec('CREATE TABLE IF NOT EXISTS undeletes (uid TEXT PRIMARY KEY, created_at TEXT NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS tombstones (
    uid TEXT PRIMARY KEY, entity TEXT NOT NULL, event_uid TEXT,
    updated_at TEXT NOT NULL, synced_rev TEXT, created_at TEXT NOT NULL)`);
  // v0.0.16: an account's deletion that came from another laptop saying it was
  // carried out there (USER_DELETION_DONE) keeps saying so when this laptop
  // sends it on — to a new server, after a change of server. Local only.
  addColumn('tombstones', 'carried_out', 'INTEGER');
  // v1.6.0: what a finished clinic leaves behind — counts only, no patients.
  db.exec(`CREATE TABLE IF NOT EXISTS event_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, event_id INTEGER,
    summary TEXT NOT NULL, patients_seen INTEGER, finished_at TEXT,
    finished_by_name TEXT, created_at TEXT, updated_at TEXT,
    synced_rev TEXT, content_rev TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_reports_event ON event_reports(event_id)');
  // One report per event. Without this two stations finishing offline each
  // create a row, the roll-up double-counts, and refreshing only updates one.
  try {
    db.exec(`DELETE FROM event_reports WHERE id NOT IN
             (SELECT MAX(id) FROM event_reports GROUP BY event_id)`);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_event_unique ON event_reports(event_id)');
  } catch (_e) { /* index already present */ }
  // v0.0.24: the exit survey's answers, kept apart from the patient — as
  // TOTALS, never one row per patient. Each laptop keeps one running tally
  // for each clinic event (how many answered, and how many chose each
  // answer, in the survey's own order — canonicalCounts), so no stored copy —
  // here, on the server, in a backup — holds a patient's answers apart from
  // the others' to be matched to the patient row's time. (A laptop that has
  // taken one survey for an event holds a total of one: totals, like any
  // report, say little for a handful of people.)
  // The patient's own survey row (exit_surveys) says only that it was
  // answered or declined, which is what check-out needs. Synced as
  // 'survey_tally', event-scoped like a report; only the laptop it belongs to
  // ever writes it.
  db.exec(`CREATE TABLE IF NOT EXISTS survey_tallies (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
    device TEXT, responses INTEGER NOT NULL DEFAULT 0, counts TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT, synced_rev TEXT, content_rev TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_survey_tallies_event ON survey_tallies(event_id, device)');
  // v0.0.24: who is signed in where — one row per laptop and account, kept
  // fresh while the account is signed in there (notePresence), so signing in
  // with an account already in use on another laptop can say so. Synced as
  // 'presence'; it carries the computer's name and times, nothing clinical.
  db.exec(`CREATE TABLE IF NOT EXISTS user_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, user_uid TEXT, device TEXT, computer TEXT,
    signed_in_at TEXT, last_seen TEXT, signed_out_at TEXT,
    updated_at TEXT, synced_rev TEXT, content_rev TEXT)`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_user_sessions_uid ON user_sessions(uid)');
  // v0.0.25: the registration switch — an administrator closes (or reopens)
  // registration for a clinic, on every laptop and on the online
  // pre-registration form. One row per event, its own record and its own
  // stamp, so an edit to the event made elsewhere (its name, its date) can
  // never reopen registration by being the newer copy of the event. Its uid
  // is the event's ('regswitch:' + event uid), so a switch thrown on any
  // laptop is the same record everywhere — the latest decision standing,
  // except that a reopen never undoes a close it did not know of (see
  // applyRemoteRows). Synced as 'reg_switch'; the server reads it to close
  // the online form.
  db.exec(`CREATE TABLE IF NOT EXISTS registration_switches (
    id INTEGER PRIMARY KEY AUTOINCREMENT, uid TEXT, event_id INTEGER REFERENCES events(id) ON DELETE CASCADE,
    closed INTEGER NOT NULL DEFAULT 0, note TEXT, changed_by_name TEXT, changed_at TEXT,
    updated_at TEXT, synced_rev TEXT, content_rev TEXT)`);
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_registration_switches_uid ON registration_switches(uid)');
  // Which decision this is (its stamp), and — for a reopen — which close it
  // undid: what tells a reopen that knew of a close from one that did not.
  addColumn('registration_switches', 'decided_at', 'TEXT');
  addColumn('registration_switches', 'reopens', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_registration_switches_event ON registration_switches(event_id)');
  addColumn('triage', 'triaged_by_name', 'TEXT');
  addColumn('triage', 'vitals_by_name', 'TEXT');
  addColumn('triage', 'routed_by_name', 'TEXT');
  addColumn('treatments', 'completed_by_name', 'TEXT');
  // v0.0.15 Dental Triage. Every one of these is NULLABLE on purpose: a row from
  // a laptop that has not been upgraded yet carries none of them, and a NOT NULL
  // column would turn that row into a failed write instead of "not recorded".
  //   xrays_taken — how many x-rays the dentist TOOK, typed at the chair. Not
  //     xray_count, which is the number of images uploaded and is recounted
  //     from the xrays table on every upload, so a typed number stored there
  //     would be silently overwritten.
  //   treatment_waiting_* — when, and by whom, Dental Triage parked the patient
  //     in the Treatment Waiting queue for a treatment chair.
  //   referral_out — JSON {to:[keys], to_other, urgency, tooth, reason}: where
  //     the dentist sent the patient for care this clinic cannot give. Never
  //     "referral", which has always meant how the patient heard about MMW.
  addColumn('triage', 'xrays_taken', 'INTEGER');
  addColumn('triage', 'treatment_waiting_at', 'TEXT');
  addColumn('triage', 'treatment_waiting_by', 'INTEGER');
  addColumn('triage', 'treatment_waiting_by_name', 'TEXT');
  addColumn('treatments', 'referral_out', 'TEXT');
  // v0.0.15 Vitals: who went through the medical history with the patient at
  // THIS visit, and when. On the triage row rather than inside the history, so
  // a returning patient's new visit (which copies the history) starts out
  // honestly "not yet reviewed". The name is stored as written — the reviewer
  // at another station has no local user id here to resolve it from.
  addColumn('triage', 'history_reviewed_at', 'TEXT');
  addColumn('triage', 'history_reviewed_by_name', 'TEXT');
  // v0.0.15 record lock accountability. `locked` has only ever said THAT a
  // record is locked; these say who locked it, who unlocked it to amend it and
  // why. lock_history is the whole trail as JSON [{action, at, by, reason?}]
  // and is synced, because audit_log never leaves the laptop it was written on.
  // All nullable: a row from a laptop not yet upgraded carries none of them,
  // and a record locked before this release has only completed_at / by, which
  // the readers fall back to.
  addColumn('treatments', 'locked_at', 'TEXT');
  addColumn('treatments', 'locked_by_name', 'TEXT');
  addColumn('treatments', 'unlocked_at', 'TEXT');
  addColumn('treatments', 'unlocked_by_name', 'TEXT');
  addColumn('treatments', 'unlock_reason', 'TEXT');
  addColumn('treatments', 'lock_history', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sync_patients ON patients(uid)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_sync_events ON events(uid)');
  // v1.5.21 ONE-TIME HEAL. Until now the pull cursor was a timestamp high-water
  // mark, so any row that reached the cloud with an older stamp — a check-in made
  // while this station was offline, or anything written by a laptop whose clock
  // was behind — fell below the mark and was never handed to this station again.
  // Patients really were missing on one laptop and present on another. Clearing
  // the cursor once makes this station re-read the whole clinic and pick up
  // everyone it skipped; applying rows is idempotent, so it is safe to repeat.
  if (getSetting('cloud_cursor_heal') !== 'v1') {
    setSetting('cloud_cursor', '');
    setSetting('cloud_pending', '[]');
    setSetting('cloud_cursor_heal', 'v1');
  }
  // v0.0.25: a build that does not know a kind of synced record skips every
  // one it pulls, and its cursor goes past them — so a laptop that synced on
  // 0.0.24 after registration was closed, then updated, never heard of the
  // switch and kept taking check-ins. When this build knows kinds of record
  // the laptop's last build did not, it reads the clinic again, once (applying
  // rows is idempotent). A laptop that has never synced has nothing to re-read.
  {
    const known = Object.keys(ENTITY_TABLE).sort().join(',');
    if (getSetting('sync_entities_seen') !== known) {
      if ((getSetting('cloud_cursor') || '') !== '') {
        setSetting('cloud_cursor', '');
        setSetting('cloud_pending', '[]');
      }
      setSetting('sync_entities_seen', known);
    }
  }

  // ONE-TIME SEVERING (v0.0.3). Until now this app shipped a hard-coded sync
  // server and bearer key belonging to the organisation it was forked from, and
  // connected to it at boot with no user action. Any install that ran a v0.0.x
  // build therefore holds records pulled from that clinic — patients, and staff
  // accounts complete with password hashes — and pushed its own up in return.
  //
  // None of that data is this clinic's to keep, and a synced-in account is a
  // live credential, so the whole local database is reset and the machine
  // returns to first-run setup. It runs before cloud.start(), so nothing is
  // re-pulled afterwards. Marked done so a clinic that has since set itself up
  // is never wiped a second time.
  if (getSetting('cloud_severed_v1') !== 'done') {
    const hadInheritedCloud =
      // Ran with the baked-in default (nothing saved), or saved it explicitly.
      !(getSetting('cloud_url') || '').trim() ||
      (getSetting('cloud_url') || '').includes('little-block-222a.randy-982.workers.dev');
    const hasAnyData =
      db.prepare('SELECT COUNT(*) AS n FROM patients').get().n > 0 ||
      db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
    // A clinic that had pointed itself at its OWN server is left alone — it was
    // never coupled to the other organisation, so there is nothing to sever.
    if (hadInheritedCloud) {
      if (hasAnyData) resetClinicData();   // also clears the cloud settings
      else disconnectCloud();              // nothing to erase; just unhook it
    }
    setSetting('cloud_severed_v1', 'done');
  }

  // Last, once every column exists: a release that syncs more columns must not
  // make every row look freshly edited (see rebaselineSyncColumns).
  rebaselineSyncColumns();
}


/**
 * Erase every clinic record on this machine and return it to first-run setup.
 *
 * Used by the one-time severing migration below and by Admin -> Reset this
 * computer. Deliberately NOT built out of deletePatient/purgeEventPatients/
 * deleteEvent: those record tombstones, which are themselves synced rows, so a
 * reset built on them would broadcast "delete all of this" to whatever server
 * the station is pointed at — including, historically, another organisation's.
 * Direct SQL only, and the tombstone table is emptied rather than added to.
 *
 * Order follows the foreign keys (patients.event_id -> events(id) has no
 * cascade). PRAGMA foreign_keys is toggled OUTSIDE the transaction because
 * SQLite silently ignores it inside one.
 */
function resetClinicData() {
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      // Sync bookkeeping first, so nothing here can resurrect a record later.
      // A leftover tombstone also blocks a legitimate re-import of the same uid.
      for (const t of ['undeletes', 'tombstones', 'event_reports', 'survey_tallies', 'user_sessions', 'registration_switches',
                       'inventory_moves', 'inventory_items',
                       'xrays', 'consents', 'treatments', 'triage', 'exit_surveys', 'patients',
                       'audit_log',   // detail carries patient names
                       'users', 'events']) {
        db.prepare(`DELETE FROM ${t}`).run();
      }
      // Named keys only. A bare DELETE FROM settings would be worse than doing
      // nothing: with cloud_mode absent the old code read that as "online".
      for (const k of ['active_event_id',
                       'cloud_url', 'cloud_key', 'cloud_cursor', 'cloud_pending',
                       'cloud_device_id', 'cloud_last_push', 'cloud_last_ok', 'cloud_last_error', 'cloud_accounts_before',
                       'cloud_last_url',
                       // v0.0.17: the clinic network host this laptop was joined to.
                       'cloud_lan_pin', 'cloud_lan_host', 'cloud_lan_name', 'cloud_last_pin',
                       'xray_import_dir', 'xray_folder_locked', 'xray_clear_after_import']) {
        db.prepare('DELETE FROM settings WHERE key = ?').run(k);
      }
      // Written, never deleted — absent must not mean online.
      setSetting('cloud_mode', 'offline');
      // cloud_cursor_heal stays at 'v1': clearing it re-fires the one-time heal
      // on the next boot, which blanks the cursor and forces a full re-read.
      // cloud_last_stamp stays too — it is the monotonic clock guarding against
      // a wall-clock rewind, and rewinding it would make future local edits lose
      // last-write-wins against older rows.
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  // Reclaim the pages so purged records are not recoverable from free space.
  try { db.exec('VACUUM'); } catch (_) { /* non-fatal */ }
  return { ok: true };
}

const ROLES = ['admin', 'doctor', 'triage', 'emt', 'checkout', 'hygienist', 'registration'];
// Roles that do their clinical work on real patients (used for event-scoped
// staff clearing — administrators are global and never swept). 'registration'
// is a front-desk role scoped to the event, so it clears with the rest.
const EVENT_STAFF_ROLES = ['doctor', 'triage', 'emt', 'checkout', 'hygienist', 'registration'];

// SQLite can't ALTER a CHECK constraint, so recreate the users table whenever a
// role in ROLES is missing from the stored CHECK. This is how new roles ship
// (emt/checkout in v1.0.6, hygienist in v1.0.7) WITHOUT ever disabling, dropping
// or resetting existing accounts — every row is copied verbatim, active flag and
// all. Idempotent: no-op once the stored SQL already allows every current role.
function recreateUsersRoleCheck() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (!row) return;
  const missingRole = ROLES.some((r) => !new RegExp(`'${r}'`).test(row.sql));
  if (!missingRole) return;
  rebuildUsersTable();
}

// Usernames are unique PER EVENT (v0.0.16). A staff account belongs to one
// event, and the person who worked the Oct 18 clinic is set up again for the
// Oct 25 one: "ana" twice, two accounts, each with its own password. Until now
// the column itself was UNIQUE, so the second "ana" was refused outright with
// "That username already exists." Administrators (event_id NULL) count as one
// more event of their own, so no two of them share a username; that staff
// never take an administrator's username is createUser's to refuse, because
// an index cannot say it.
const USERNAME_INDEX_SQL = 'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_event ON users(username, IFNULL(event_id, 0))';
// The column-level UNIQUE every database made before v0.0.16 has
// ("username TEXT UNIQUE NOT NULL").
const USERNAME_COLUMN_UNIQUE = /\busername\b[^,]*\bUNIQUE\b/i;
// Takes the column UNIQUE out once — read from the stored table definition, so
// a database already rebuilt is never rebuilt again — and makes sure the
// per-event index is there.
function scopeUsernamesToEvent() {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'").get();
  if (!row) return;
  if (USERNAME_COLUMN_UNIQUE.test(row.sql)) rebuildUsersTable();
  db.exec(USERNAME_INDEX_SQL);
}

// The users table as this release defines it. ONE definition, used by every
// rebuild: when the role rebuild kept a copy of its own, a later role would
// have quietly put the global username UNIQUE back — and failed outright on a
// database already holding two events' "ana".
const USER_COLUMN_DEFS = () => [
  ['id', 'INTEGER PRIMARY KEY AUTOINCREMENT'],
  ['username', 'TEXT NOT NULL'],
  ['full_name', 'TEXT NOT NULL'],
  ['role', `TEXT NOT NULL CHECK (role IN (${ROLES.map((r) => `'${r}'`).join(',')}))`],
  ['salt', 'TEXT NOT NULL'],
  ['hash', 'TEXT NOT NULL'],
  ['active', 'INTEGER NOT NULL DEFAULT 1'],
  ['created_at', 'TEXT NOT NULL'],
  ['event_id', 'INTEGER'],
  ['uid', 'TEXT'],
  ['updated_at', 'TEXT'],
  ['synced_rev', 'TEXT'],
  ['content_rev', 'TEXT'],
];

// Recreate the users table in that shape, every account copied verbatim.
//  - Every column that exists is carried, the sync bookkeeping included
//    (uid/updated_at/synced_rev/content_rev): an account that lost its uid
//    would be duplicated by the next sync, and one whose stamps changed would
//    be pushed again as if just edited. A column some later release adds and
//    this list does not know is carried with its declared type.
//  - ids are kept: triage, treatments, consents, supplies, surveys and the
//    audit log point at users(id).
//  - The AUTOINCREMENT counter is kept too. Copying the rows resets it to the
//    highest id still present, and handing out a deleted account's id again
//    would put a new person's name on whatever that id still points at.
// foreign_keys is switched OUTSIDE the transaction: SQLite ignores it inside one.
function rebuildUsersTable() {
  const defs = USER_COLUMN_DEFS();
  const known = new Set(defs.map(([n]) => n));
  const existing = db.prepare('PRAGMA table_info(users)').all();
  const extra = existing.filter((c) => !known.has(c.name))
    .map((c) => [c.name, `${c.type || ''}${c.dflt_value != null ? ' DEFAULT ' + c.dflt_value : ''}`]);
  const carried = [...defs, ...extra].map(([n]) => n).filter((n) => existing.some((c) => c.name === n));
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get();
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      db.exec(`CREATE TABLE users_new (\n  ${[...defs, ...extra].map(([n, d]) => `${n} ${d}`).join(',\n  ')}\n)`);
      db.exec(
        `INSERT INTO users_new (${carried.join(', ')}) SELECT ${carried.join(', ')} FROM users;
         DROP TABLE users;
         ALTER TABLE users_new RENAME TO users;`
      );
      if (seq) {
        const after = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'users'").get();
        if (!after) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('users', ?)").run(seq.seq);
        else if (after.seq < seq.seq) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'users'").run(seq.seq);
      }
      // Dropping the old table dropped its indexes with it.
      db.exec(USERNAME_INDEX_SQL);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
}

// Add a column only if it does not already exist.
function addColumn(table, column, type) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
}

/* ------------------------------------------------------------------ */
/*  Password hashing (scrypt)                                          */
/* ------------------------------------------------------------------ */

function hashPassword(password, salt) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), useSalt, 64).toString('hex');
  return { salt: useSalt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/*  Seed: default admin + starter event                               */
/* ------------------------------------------------------------------ */

// v1.2.4: the default clinic event shares ONE identity across every device, so a
// patient created on any computer lands in the same event everywhere and shows up
// in every station's queue. Without this each device made its own event with a
// different id, and the active-event queue filtered out patients synced from
// other devices (they synced into the DB but were invisible).
const DEFAULT_EVENT_UID = '00000000-0000-4000-8000-000000000001';
// v1.4.4: the bootstrap administrator (username 'admin') is seeded independently
// on every device. Give it ONE shared cloud identity — exactly like the default
// event — so the seeded admin is a single synced row instead of N colliding
// 'admin' rows (one per laptop). Real, admin-created accounts keep their own
// unique uid and sync normally.
const DEFAULT_ADMIN_UID = '00000000-0000-4000-8000-000000000002';
// The bootstrap administrator seeded onto a fresh install. Well known on
// purpose — see seed() — and surfaced by defaultAdminActive() so the UI can keep
// asking for it to be changed rather than letting it quietly become permanent.
const DEFAULT_ADMIN_USERNAME = 'admin';
const DEFAULT_ADMIN_PASSWORD = 'admin';
// The stamp every untouched seed carries (convergeSeedAdmin, convergeSeedEvent).
const ANCIENT_STAMP = '0000-01-01T00:00:00.000Z';
// A copy of the shared admin that is still admin / admin exactly as a fresh
// laptop seeds it: ancient-stamped, on the shipped password. Never anybody's
// own account — the clinic's administrator under the shared uid has a real
// stamp from the moment its password was changed.
function isShippedAdminCopy(uid, stamp, data) {
  const d = data || {};
  return uid === DEFAULT_ADMIN_UID && String(stamp || '').startsWith(ANCIENT_STAMP)
    && !!d.salt && !!d.hash && verifyPassword(DEFAULT_ADMIN_PASSWORD, String(d.salt), String(d.hash));
}

/**
 * Guarantee the bootstrap administrator exists, ONCE, on a machine that was
 * already set up before this version shipped.
 *
 * seed() only creates it when the database has no users at all, which covers a
 * fresh install and nothing else. Every machine upgrading from v0.0.2–v0.0.5
 * already had the account its owner made on the old setup screen, so seed()
 * skipped, and admin / admin did not work there — which is exactly what was
 * reported. This closes that gap.
 *
 * Keyed on a settings flag so it happens exactly once. That matters in both
 * directions: an administrator who later changes the password or deletes the
 * account does not get it forced back on the next launch.
 *
 * If an account called 'admin' already exists with a different password, this
 * resets it. That is deliberate — the alternative is that the documented
 * credential silently does not work on precisely the machines most likely to
 * try it. No clinic is running on this yet, and the password is meant to be
 * changed on arrival anyway.
 */
function ensureBootstrapAdmin() {
  if (getSetting('bootstrap_admin_v1') === 'done') return;
  // The global 'admin' only (event_id NULL). Since v0.0.16 a username is unique
  // per event, so a staff account some event calls "admin" is somebody else's
  // and is never promoted or given the shipped password here.
  const row = db.prepare('SELECT * FROM users WHERE username = ? AND event_id IS NULL ORDER BY id LIMIT 1').get(DEFAULT_ADMIN_USERNAME);
  if (row && row.active && row.role === 'admin' && verifyPassword(DEFAULT_ADMIN_PASSWORD, row.salt, row.hash)) {
    setSetting('bootstrap_admin_v1', 'done');   // already correct (fresh install)
    return;
  }
  const { salt, hash } = hashPassword(DEFAULT_ADMIN_PASSWORD);
  if (row) {
    // Clear the sync stamps so the repaired row propagates to the clinic's
    // other laptops rather than being treated as unchanged.
    db.prepare(
      `UPDATE users SET salt = ?, hash = ?, active = 1, role = 'admin', updated_at = ?,
       synced_rev = NULL, content_rev = NULL WHERE id = ?`
    ).run(salt, hash, now(), row.id);
  } else {
    db.prepare(
      `INSERT INTO users (username, full_name, role, salt, hash, active, created_at)
       VALUES (?,?,?,?,?,1,?)`
    ).run(DEFAULT_ADMIN_USERNAME, 'Administrator', 'admin', salt, hash, now());
  }
  setSetting('bootstrap_admin_v1', 'done');
}

/**
 * True while the bootstrap administrator is still signed in with its shipped
 * password. Drives the sign-in hint and the standing warning inside the app;
 * goes false the moment the password is changed, so neither outlives its use.
 */
function defaultAdminActive() {
  const row = db.prepare('SELECT salt, hash, active FROM users WHERE username = ? AND role = ?')
    .get(DEFAULT_ADMIN_USERNAME, 'admin');
  return !!row && !!row.active && verifyPassword(DEFAULT_ADMIN_PASSWORD, row.salt, row.hash);
}

// Ensure this device's default clinic event uses the shared identity above, and
// that the active event points at it — so cloud-synced patients are visible.
function convergeDefaultEvent() {
  // Already converged on this device — do nothing.
  if (db.prepare('SELECT 1 FROM events WHERE uid = ? LIMIT 1').get(DEFAULT_EVENT_UID)) return;
  // CONSERVATIVE: only ever promote the PRISTINE auto-seed event, identified by
  // its exact seed name + location (never a renamed or user-created event), and
  // never change which event is active. This avoids merging genuinely different
  // clinic events or yanking a clinic off the event they deliberately chose.
  const seedEv = db.prepare("SELECT id FROM events WHERE name = 'Lowell Fairgrounds Clinic' AND location = 'Lowell, OR' ORDER BY id ASC LIMIT 1").get();
  if (!seedEv) return; // no pristine seed to promote — leave every event alone
  db.prepare('UPDATE events SET uid = ?, synced_rev = NULL, content_rev = NULL WHERE id = ?').run(DEFAULT_EVENT_UID, seedEv.id);
  // Re-push its patients so their event_uid updates to the shared identity on
  // every device (the applyRemoteRows UPDATE now carries event_id — see below).
  db.prepare('UPDATE patients SET synced_rev = NULL, content_rev = NULL WHERE event_id = ?').run(seedEv.id);
}

// Point this device's bootstrap admin at the shared identity so every laptop's
// seeded 'admin' is ONE cloud row (not N colliding ones). Conservative: only the
// pristine seed admin (username 'admin', role admin) is promoted, and only when
// nothing already holds the shared uid here.
function convergeSeedAdmin() {
  if (db.prepare('SELECT 1 FROM users WHERE uid = ? LIMIT 1').get(DEFAULT_ADMIN_UID)) return;
  const seed = db.prepare("SELECT * FROM users WHERE username = 'admin' AND role = 'admin' ORDER BY id ASC LIMIT 1").get();
  if (!seed) return;
  if (verifyPassword('admin', seed.salt, seed.hash)) {
    // STILL the untouched default admin/admin. Converge it to the shared uid but
    // stamp it "ancient" so it ALWAYS loses last-write-wins to a laptop that set a
    // real admin password — a fresh install must never reset the clinic's admin.
    // content_rev = sig(data) makes collectSyncRows push it verbatim (no re-stamp).
    const s = sig(buildData('user', seed));
    const ancient = '0000-01-01T00:00:00.000Z@' + (getSetting('cloud_device_id') || '0');
    db.prepare('UPDATE users SET uid = ?, updated_at = ?, synced_rev = NULL, content_rev = ? WHERE id = ?')
      .run(DEFAULT_ADMIN_UID, ancient, s, seed.id);
  } else {
    // The admin password was changed on this laptop: converge to the shared uid and
    // let collectSyncRows stamp it with a real current time so it propagates and
    // wins over any default admin still out there.
    db.prepare('UPDATE users SET uid = ?, synced_rev = NULL, content_rev = NULL WHERE id = ?')
      .run(DEFAULT_ADMIN_UID, seed.id);
  }
}

// The default event is seeded on every laptop under the ONE shared uid, but
// with no stamp — so a laptop's first sync stamped it with that moment, and
// sync pushes before it pulls. A laptop new to the clinic therefore sent its
// blank "Mission Minded Clinic" (install date, no city list, never Set active)
// as the NEWEST version of the clinic's event, and it replaced the event the
// director had named, dated and given cities, on the server and then on every
// laptop — each time another laptop joined. Stamped "ancient" like the shipped
// admin / admin (convergeSeedAdmin), the untouched seed loses to an edit made
// anywhere, and is still what every laptop shows until somebody makes one.
//
// Only the untouched seed, never yet sent or received (content_rev IS NULL):
// a fresh install, or an install from before this that nobody has edited or
// connected. Edits never set updated_at here (collectSyncRows stamps them), so
// "untouched" is read from the content: the seed's name, no place, no cities,
// never Set active, one day — the day it was created. An edited event, or one
// already synced, keeps the stamp it has. The random suffix keeps two laptops'
// seeds totally ordered, so they still agree on one of them.
function convergeSeedEvent() {
  const ev = db.prepare('SELECT * FROM events WHERE uid = ? AND content_rev IS NULL AND synced_rev IS NULL').get(DEFAULT_EVENT_UID);
  if (!ev || ev.updated_at) return;
  const created = String(ev.created_at || '').slice(0, 10);
  const untouched = ev.name === 'Mission Minded Clinic' && !ev.location && isEmptyJson(ev.cities) && !ev.selected_at
    && ev.languages === 'en,es' && ev.active === 1 && ev.start_date === created && ev.end_date === created;
  if (!untouched) return;
  const ancient = '0000-01-01T00:00:00.000Z@' + (getSetting('cloud_device_id') || crypto.randomUUID());
  db.prepare('UPDATE events SET updated_at = ?, content_rev = ? WHERE id = ?')
    .run(ancient, sig(buildData('event', ev)), ev.id);
}

/**
 * True when this machine has no usable account and must run first-time setup.
 *
 * Deactivated accounts do not count: an install whose only admin was disabled
 * would otherwise be permanently locked out with no way back in.
 */
function needsSetup() {
  return db.prepare('SELECT COUNT(*) AS n FROM users WHERE active = 1').get().n === 0;
}

/**
 * Create the clinic's first administrator.
 *
 * Security: this is the one call that can create an account without being
 * signed in, so it hard-refuses the moment any account exists. Without that
 * guard it would be a permanent privilege-escalation route on every install.
 *
 * The account gets a fresh sync identity like any other user (uid is assigned
 * lazily on first sync). It deliberately does NOT reuse DEFAULT_ADMIN_UID: that
 * existed to converge the old auto-seeded admin/admin, which was byte-identical
 * on every install. These accounts are not — each is a named person with their
 * own password — so sharing one identity would let two laptops that were both
 * set up independently overwrite each other's password on sync and lock one of
 * them out of their own machine.
 */
function createFirstAdmin(data) {
  if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0) {
    throw new Error('This computer is already set up. Sign in instead.');
  }
  const d = data || {};
  const username = String(d.username || '').trim().toLowerCase();
  const fullName = String(d.full_name || '').trim();
  const password = String(d.password || '');
  if (!fullName) throw new Error('Please enter your name.');
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new Error('Username must be 3–32 characters: letters, numbers, dot, dash or underscore.');
  }
  if (password.length < 8) throw new Error('Password must be at least 8 characters.');

  const { salt, hash } = hashPassword(password);
  const info = db.prepare(
    `INSERT INTO users (username, full_name, role, salt, hash, active, created_at)
     VALUES (?,?,?,?,?,1,?)`
  ).run(username, fullName, 'admin', salt, hash, now());

  // Name the clinic now if they gave one, so the first event is not a placeholder.
  const clinic = String(d.clinic_name || '').trim();
  if (clinic) {
    const evId = Number(getSetting('active_event_id'));
    if (evId) db.prepare('UPDATE events SET name = ?, updated_at = ?, synced_rev = NULL, content_rev = NULL WHERE id = ?').run(clinic, now(), evId);
  }

  const user = db.prepare('SELECT id, username, full_name, role FROM users WHERE id = ?').get(info.lastInsertRowid);
  audit(user, 'setup.admin_created', 'user', user.id, `First administrator created: ${username}`);
  return user;
}

function seed() {
  const userCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (userCount === 0) {
    // A fresh install comes with the bootstrap administrator already in place:
    // username 'admin', password 'admin'. Requested so a laptop can be handed to
    // a volunteer and signed into immediately, without somebody first walking
    // through a setup screen.
    //
    // This is a known credential on a machine that holds patient records, so it
    // is deliberately NOT quiet about itself: the sign-in screen names it while
    // it is still in place, and the app nags on every sign-in until the password
    // is changed (see defaultAdminActive). Change it at the first clinic.
    //
    // No uid is set here on purpose. convergeSeedAdmin(), which runs a few lines
    // below, assigns the shared DEFAULT_ADMIN_UID *and* back-dates the row so a
    // freshly imaged laptop always loses last-write-wins to one whose admin
    // password was actually set. Seeding the uid directly here would skip that
    // and let a new install reset the clinic's real admin password on sync.
    const { salt, hash } = hashPassword(DEFAULT_ADMIN_PASSWORD);
    db.prepare(
      `INSERT INTO users (username, full_name, role, salt, hash, active, created_at)
       VALUES (?,?,?,?,?,1,?)`
    ).run(DEFAULT_ADMIN_USERNAME, 'Administrator', 'admin', salt, hash, now());
  } else {
    // One-time cleanup for databases seeded by an earlier version: disable the
    // old demo doctor/triage accounts if they still use the default password.
    // Every event's, now that a username can be on more than one: a demo
    // password is no safer on the second account than on the first.
    for (const [u, pw] of [['doctor', 'doctor'], ['triage', 'triage']]) {
      for (const row of db.prepare('SELECT * FROM users WHERE username = ?').all(u)) {
        if (row.active && verifyPassword(pw, row.salt, row.hash)) {
          db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(row.id);
        }
      }
    }
  }

  const eventCount = db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  if (eventCount === 0) {
    // Fresh install: create the default event already carrying the shared
    // identity, so every device's default event is the same cloud entity.
    const info = db.prepare(
      `INSERT INTO events (name, location, start_date, end_date, languages, active, created_at, uid)
       VALUES (?,?,?,?,?,1,?,?)`
    ).run('Mission Minded Clinic', '', today(), today(), 'en,es', now(), DEFAULT_EVENT_UID);
    setSetting('active_event_id', String(info.lastInsertRowid));
  }
  // Existing installs (or after any event change): make sure the default event is
  // the shared, cross-device identity and the queue is pointed at it.
  convergeDefaultEvent();
  // ...and an untouched seed must never overwrite the clinic's real event.
  convergeSeedEvent();
  // Upgrades: seed() above only fires on an empty database, so a machine that
  // was already set up needs this to get the shipped administrator. One-time.
  ensureBootstrapAdmin();
  convergeSeedAdmin();
  // After it: the shared admin identity may be what a stray deletion names.
  reviveRefusedUserDeletions();
  // Align this laptop's active event with the clinic-wide selection (synced).
  resolveActiveEvent();

  // v1.0.7: adopt any legacy clinical staff (created before event scoping, so
  // event_id IS NULL) into the active event, so "Start fresh for next event"
  // can clear them like any other event staff. Administrators stay global.
  // v0.0.16: not one whose username the active event already has — that would
  // be a second "ana" on the one event, which the per-event index refuses, and
  // the refusal would stop the app from starting. Such an account (one synced
  // in from a laptop that never adopted it) stays unscoped and is listed with
  // the administrators.
  const activeId = Number(getSetting('active_event_id'));
  if (activeId) {
    db.prepare(`UPDATE users SET event_id = ? WHERE event_id IS NULL AND role != 'admin'
                AND NOT EXISTS (SELECT 1 FROM users o WHERE o.username = users.username AND o.event_id = ?)`).run(activeId, activeId);
  }
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

const now = () => new Date().toISOString();
// Never let a malformed JSON column (e.g. from a bad cloud-sync row) throw and
// take down a whole patient list / detail. Falls back to the given default.
function safeJson(str, fallback) {
  if (str == null || str === '') return fallback;
  try { const v = JSON.parse(str); return v == null ? fallback : v; } catch { return fallback; }
}
const today = () => new Date().toISOString().slice(0, 10);

function setSetting(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?,?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(key, value);
}
function getSetting(key) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : null;
}

function audit(user, action, entity, entityId, detail) {
  db.prepare(
    `INSERT INTO audit_log (user_id, user_name, action, entity, entity_id, detail, created_at)
     VALUES (?,?,?,?,?,?,?)`
  ).run(
    user ? user.id : null,
    user ? user.full_name : 'system',
    action,
    entity || null,
    entityId || null,
    detail || null,
    now()
  );
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    full_name: row.full_name,
    role: row.role,
    active: !!row.active,
    created_at: row.created_at,
    event_id: row.event_id != null ? row.event_id : null,
  };
}

/* ------------------------------------------------------------------ */
/*  Auth & users                                                       */
/* ------------------------------------------------------------------ */

/**
 * Sign in. Since v0.0.16 a username can belong to several accounts — one per
 * event, each with its own password — so which account a username and
 * password sign in to is decided like this:
 *   1. an administrator by that name, if its password matches (administrators
 *      are global, and no staff account may have an administrator's username,
 *      so normally there is nothing else);
 *   2. if the event this laptop is on (the active event) has an account by
 *      that name, THAT account and no other: it signs in when it is turned on
 *      and its password matches, and otherwise nobody does;
 *   3. only when the active event has no account by that name, any other
 *      event's that is turned on and whose password matches, newest first.
 * (2) is what lets an administrator act on this clinic's account. Turning it
 * off, or giving it a new password, has to stop the old way in — and with a
 * fall-through, the person's account for an earlier event (same username,
 * maybe the same password, kept with "Keep the same password") signed them in
 * anyway, with that account's role, and the Staff tab does not even list it.
 * (3) keeps every sign-in that works today working: before v0.0.16 no event
 * had a second account by any name, so whoever signs in today with an account
 * for last week's event is on an event with none of their own, and they keep
 * signing in after the clinic moves on, as they always have.
 */
function login(username, password) {
  const u = String(username || '').trim().toLowerCase();
  const rows = db.prepare('SELECT * FROM users WHERE username = ?').all(u);
  if (!rows.length) return null;
  const activeId = Number(getSetting('active_event_id')) || null;
  const admins = rows.filter((r) => r.role === 'admin');
  const staff = rows.filter((r) => r.role !== 'admin');
  const here = staff.filter((r) => activeId && r.event_id === activeId);
  const elsewhere = staff.filter((r) => !here.includes(r)).sort((a, b) => b.id - a.id);
  // Turned-off accounts are left out only now, AFTER deciding whether this
  // event has one: a turned-off account here still closes (3).
  const row = [...admins, ...(here.length ? here : elsewhere)]
    .find((r) => r.active && verifyPassword(password, r.salt, r.hash));
  if (!row) return null;
  audit(publicUser(row), 'login', 'user', row.id, null);
  return publicUser(row);
}

// The signed-in account as it is now, or null once it no longer exists here.
// Main checks it before every call (ipc.js liveSession): an account can be
// deleted or turned off on another laptop, and that synced in, while somebody
// is still signed in to it on this one.
function sessionAccount(id) {
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(Number(id)));
}

function listUsers() {
  return db.prepare('SELECT * FROM users ORDER BY role, full_name').all().map(publicUser);
}

// An event's name for a message, never an id.
function eventName(eventId) {
  const e = eventId ? db.prepare('SELECT name FROM events WHERE id = ?').get(eventId) : null;
  return e ? e.name : 'an event that has since been deleted';
}
// "Ana Lopez already has the username ana for Sandy Clinic" — who holds a
// username, said the way an administrator can act on.
function holderOf(row) {
  if (row.role === 'admin') return `${row.full_name} already has the username ${row.username} as an administrator`;
  if (row.event_id == null) return `${row.full_name} already has the username ${row.username}`;
  return `${row.full_name} already has the username ${row.username} for ${eventName(row.event_id)}`;
}

/**
 * Create an account. A staff account belongs to ONE event (the active event
 * unless another is given), and since v0.0.16 the same username may be used
 * again on another event: that is a second account with its own password,
 * which is how somebody who worked one clinic is set up for the next. Refused:
 *   - a username this event already has (two "ana" on one event could not be
 *     told apart at sign-in) — the message names who has it;
 *   - an administrator's username, for staff, and ANY username in use, for a
 *     new administrator: administrators are global, and sign-in tries them
 *     first, so sharing a name with one would make the staff account
 *     unreachable or the administrator ambiguous.
 * copy_password_from: the id of an existing staff account whose password the
 * new one should keep (Add staff → "Copy someone from another event"). The salt
 * and hash are copied here, in main; neither ever goes to the screen, which
 * sends only that id. Administrators only, like the rest of this. It is the
 * SAME person's password for another event, so the source must have this
 * username, be on a different event, and be turned on — otherwise the
 * password of whoever was picked would sign in as whoever was typed, or a
 * turned-off account's password would come back on a working one. A request
 * that also carries a typed password is refused rather than one of the two
 * quietly winning.
 */
function createUser(actor, { username, full_name, role, password, event_id, copy_password_from }) {
  const u = String(username || '').trim().toLowerCase();
  if (!u || !full_name || !role) throw new Error('Missing required fields.');
  if (!ROLES.includes(role)) throw new Error('Invalid role.');
  // Administrators are always global (event_id NULL). Clinical staff are scoped
  // to an event so they can be cleared out when the clinic moves on (v1.0.7).
  // A scoped role with no event given falls back to the active event.
  let eid = null;
  if (role !== 'admin') {
    eid = event_id != null ? Number(event_id) : Number(getSetting('active_event_id')) || null;
  }
  let source = null;
  if (copy_password_from != null && copy_password_from !== '') {
    requireAdmin(actor, 'copy a password to a new account');
    if (password) throw new Error('Either type a password or keep the one from another event, not both.');
    source = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(copy_password_from));
    if (!source) throw new Error('The account to copy the password from no longer exists.');
    if (source.role === 'admin' || role === 'admin') {
      throw new Error('Only a staff account\'s password can be kept for another staff account.');
    }
    if (source.username !== u) {
      throw new Error(`The password kept is ${source.full_name}'s, so the username has to stay ${source.username}. Type a password for ${u} instead.`);
    }
    // (A source on THIS event has this event's username, which the per-event
    // refusal below names.)
    if (!source.active) {
      throw new Error(`${source.full_name}'s account for ${eventName(source.event_id)} is turned off, so its password is not kept. Type a new password instead.`);
    }
  }
  if (!password && !source) throw new Error('Missing required fields.');
  const holders = db.prepare('SELECT * FROM users WHERE username = ? ORDER BY id').all(u);
  if (role === 'admin') {
    const taken = holders[0];
    if (taken) {
      throw new Error(`${holderOf(taken)}. An administrator works every event, so an administrator's username cannot be anyone else's — choose another.`);
    }
  } else {
    const admin = holders.find((r) => r.role === 'admin');
    if (admin) throw new Error(`${holderOf(admin)}. Staff cannot share an administrator's username — choose another.`);
    const here = holders.find((r) => (r.event_id == null ? null : r.event_id) === eid);
    if (here) throw new Error(`${holderOf(here)}.`);
  }
  const { salt, hash } = source ? { salt: source.salt, hash: source.hash } : hashPassword(password);
  const info = db.prepare(
    `INSERT INTO users (username, full_name, role, salt, hash, active, created_at, event_id)
     VALUES (?,?,?,?,?,1,?,?)`
  ).run(u, full_name, role, salt, hash, now(), eid);
  audit(actor, 'create', 'user', info.lastInsertRowid,
    `${u} (${role})` + (source ? `, keeping the password of ${source.username} for ${eventName(source.event_id)}` : ''));
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid));
}

// Remove all event-scoped clinical staff for an event so the next clinic starts
// clean. Administrators (global) are never touched, and the actor can't delete
// their own account. Returns the number of accounts removed. (v1.0.7)
function clearEventStaff(actor, eventId) {
  const eid = Number(eventId);
  if (!eid) throw new Error('An event is required to clear its staff.');
  ensureUids();
  const rows = db.prepare(
    `SELECT * FROM users WHERE event_id = ? AND role != 'admin'`
  ).all(eid).filter((r) => !(actor && actor.id === r.id));
  const ids = rows.map((r) => r.id);
  const del = db.prepare('DELETE FROM users WHERE id = ?');
  const tx = db.transaction(() => {
    detachUserRefs(ids);
    // Each account carries its own password hash to every laptop, so clearing
    // staff has to travel or they simply keep signing in elsewhere.
    rows.forEach((r) => recordTombstone(r.uid, 'user', r.event_id ? uidOf('events', r.event_id) : null));
    ids.forEach((id) => del.run(id));
  });
  tx();
  audit(actor, 'clear_staff', 'event', eid, `${rows.length} staff account(s)`);
  return { deleted: rows.length };
}

function updateUser(actor, id, { full_name, role, active, password }) {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new Error('User not found.');
  // Refused like deleting: an administrator turning off her own account, or
  // taking the administrator role from it, and anyone doing either to the last
  // administrator who can sign in. Since a session ends the moment its account
  // is turned off or its role changes (ipc.js liveSession), the next click
  // signed her out with nobody left who could turn her back on — and on a
  // laptop that never connects, no way back in at all.
  const demoting = role != null && row.role === 'admin' && role !== 'admin';
  const disabling = active != null && !active && !!row.active;
  if (demoting || disabling) {
    if (actor && actor.id === row.id) {
      throw new Error(disabling ? 'You cannot turn off your own account.' : 'You cannot take the administrator role from your own account.');
    }
    if (row.role === 'admin' && row.active
        && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n <= 1) {
      throw new Error(disabling ? 'Cannot turn off the last administrator.' : 'Cannot take the administrator role from the last administrator.');
    }
  }
  const fields = [];
  const vals = [];
  if (full_name != null) { fields.push('full_name = ?'); vals.push(full_name); }
  if (role != null) { fields.push('role = ?'); vals.push(role); }
  // Made an administrator: administrators are global, so the account leaves
  // its event — and, as for a new administrator, only if nobody else (on any
  // event) has the username, or sign-in could no longer reach that other
  // account.
  if (role === 'admin' && row.role !== 'admin') {
    const other = db.prepare('SELECT * FROM users WHERE username = ? AND id != ? ORDER BY id').get(row.username, id);
    if (other) throw new Error(`${holderOf(other)}. An administrator's username cannot be anyone else's, so ${row.full_name} cannot be made an administrator under it.`);
    fields.push('event_id = NULL');
  }
  if (active != null) { fields.push('active = ?'); vals.push(active ? 1 : 0); }
  if (password) {
    const { salt, hash } = hashPassword(password);
    fields.push('salt = ?', 'hash = ?'); vals.push(salt, hash);
  }
  if (fields.length) {
    vals.push(id);
    db.prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...vals);
  }
  audit(actor, 'update', 'user', id, full_name || row.full_name);
  return publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));
}

// Null out every reference to these user ids before deleting them, so a staff
// account that has already logged in / triaged / treated / dismissed patients
// can still be removed without hitting a foreign-key constraint. Accountability
// text (audit_log.user_name) is denormalized and stays intact.
function detachUserRefs(ids) {
  if (!ids || !ids.length) return;
  const ph = ids.map(() => '?').join(',');
  // v1.1.0: preserve the accountability name into the denormalized column BEFORE
  // clearing the id, so deleting a staff account doesn't erase (or, via sync,
  // overwrite on other devices) the record of who performed each action.
  db.prepare(`UPDATE triage SET triaged_by_name = COALESCE(triaged_by_name, (SELECT full_name FROM users WHERE id = triaged_by)) WHERE triaged_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET vitals_by_name = COALESCE(vitals_by_name, (SELECT full_name FROM users WHERE id = vitals_by)) WHERE vitals_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET routed_by_name = COALESCE(routed_by_name, (SELECT full_name FROM users WHERE id = routed_by)) WHERE routed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE treatments SET completed_by_name = COALESCE(completed_by_name, (SELECT full_name FROM users WHERE id = completed_by)) WHERE completed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE patients SET dismissed_by_name = COALESCE(dismissed_by_name, (SELECT full_name FROM users WHERE id = dismissed_by)) WHERE dismissed_by IN (${ph})`).run(...ids);
  // v0.0.16: a supply movement and a check-out survey point at users(id) too
  // (a foreign key), and were missed here — so "Start fresh for next event",
  // and Delete, failed with "FOREIGN KEY constraint failed" for anyone who had
  // recorded supplies or taken a survey: every check-out volunteer. Their names
  // are stored beside the id when the row is written, so only the id goes.
  // The Treatment Waiting stamp has no foreign key, but a dangling id is
  // cleared all the same, its name kept first, like the others.
  db.prepare(`UPDATE triage SET treatment_waiting_by_name = COALESCE(treatment_waiting_by_name, (SELECT full_name FROM users WHERE id = treatment_waiting_by)) WHERE treatment_waiting_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE inventory_moves SET created_by_name = COALESCE(created_by_name, (SELECT full_name FROM users WHERE id = created_by)) WHERE created_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE exit_surveys SET completed_by_name = COALESCE(completed_by_name, (SELECT full_name FROM users WHERE id = completed_by)) WHERE completed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET treatment_waiting_by = NULL WHERE treatment_waiting_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE inventory_moves SET created_by = NULL WHERE created_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE exit_surveys SET completed_by = NULL WHERE completed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE audit_log SET user_id = NULL WHERE user_id IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET triaged_by = NULL WHERE triaged_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET vitals_by = NULL WHERE vitals_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE triage SET routed_by = NULL WHERE routed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE treatments SET completed_by = NULL WHERE completed_by IN (${ph})`).run(...ids);
  db.prepare(`UPDATE patients SET dismissed_by = NULL WHERE dismissed_by IN (${ph})`).run(...ids);
}

function deleteUser(actor, id) {
  ensureUids();
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!row) throw new Error('User not found.');
  if (actor && actor.id === id) throw new Error('You cannot delete your own account.');
  // Only guard against removing the last ACTIVE administrator. Deleting an
  // already-inactive admin can never leave the clinic without a usable admin.
  if (row.role === 'admin' && row.active) {
    const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n;
    if (admins <= 1) throw new Error('Cannot delete the last administrator.');
  }
  // A staff account is a synced entity carrying its own password hash, so a
  // local-only delete leaves them able to sign in on every other laptop: the
  // deletion is recorded to travel. Only now, after every refusal, and in the
  // same transaction as the delete itself. It used to be recorded first, so a
  // REFUSED delete — an administrator clicking Delete on her own row — still
  // sent her account's deletion, and since v0.0.16 other laptops (and this
  // one, pulling its own row back) apply such a deletion: she would have been
  // deleted everywhere, the clinic's only administrator included.
  db.transaction(() => {
    if (row.uid) recordTombstone(row.uid, 'user', row.event_id ? uidOf('events', row.event_id) : null);
    detachUserRefs([id]);
    db.prepare('DELETE FROM users WHERE id = ?').run(id);
  })();
  audit(actor, 'delete', 'user', id, row.username);
  return { deleted: true };
}

// Before v0.0.16 deleteUser recorded an account's deletion BEFORE its
// refusals, so a refused delete — an administrator clicking Delete on her own
// row ("You cannot delete your own account."), or on the last administrator —
// left a deletion for an account that was never deleted, and sent it. Every
// laptop held it back over the audit log's foreign key, until v0.0.16 cleared
// those references on apply and so would carry it out: at the next sync she
// was deleted here, pulling her own deletion back, and on every other laptop.
// A user deletion recorded here for an account that is still here is one of
// those. Nothing else leaves both: a real delete removes the row in the same
// transaction, and a deletion from elsewhere is recorded only once it has. So
// it is retired. If it had already gone to the server, the account is sent
// again as a deliberate revival (the server keeps deletions sticky), stamped
// just above both the deletion and its own last change, so it beats the
// deletion on every laptop and still loses to any later edit made elsewhere.
// Runs at every start; normally there is nothing to do.
function reviveRefusedUserDeletions() {
  const strays = db.prepare(
    `SELECT u.*, t.updated_at AS tomb_at, t.synced_rev AS tomb_sent
       FROM tombstones t JOIN users u ON u.uid = t.uid WHERE t.entity = 'user'`
  ).all();
  for (const r of strays) {
    db.transaction(() => {
      db.prepare('DELETE FROM tombstones WHERE uid = ?').run(r.uid);
      // It never left this laptop — not yet sent, or held back here on a move
      // to another server ('held' / 'local'), which the server it is on now
      // has not seen.
      if (!r.tomb_sent || r.tomb_sent === 'held' || r.tomb_sent === 'local') return;
      const latest = [r.tomb_at, r.updated_at].filter(Boolean).map(String).sort().pop();
      db.prepare('UPDATE users SET updated_at = ?, content_rev = ?, synced_rev = NULL WHERE id = ?')
        .run(justAbove(latest), sig(buildData('user', r)), r.id);
      db.prepare('INSERT INTO undeletes (uid, created_at) VALUES (?, ?) ON CONFLICT(uid) DO NOTHING').run(r.uid, now());
    })();
  }
}

/* ------------------------------------------------------------------ */
/*  Events                                                             */
/* ------------------------------------------------------------------ */

function listEvents() {
  const rows = db.prepare('SELECT * FROM events ORDER BY active DESC, created_at DESC').all();
  // Per-event public pre-registration link: patients open it ahead of time, fill
  // the check-in questions, and the submission is routed into THIS event. The
  // link lives on the same cloud server the app already syncs against.
  // v0.0.24: never on the clinic network — its host refuses the form (it is
  // not on the internet), so a link to it led nowhere.
  const sm = getSyncMeta();
  const base = sm.lanPin ? '' : (sm.url || '').replace(/\/+$/, '');
  return rows.map((e) => ({
    ...e,
    active: !!e.active,
    patient_count: db.prepare('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?').get(e.id).n,
    // Deleting the event deletes these too (deleteEvent), so its confirm says so.
    staff_count: db.prepare("SELECT COUNT(*) AS n FROM users WHERE event_id = ? AND role != 'admin'").get(e.id).n,
    prereg_url: (base && e.uid) ? `${base}/checkin/${e.uid}` : null,
    registration: registrationState(e.id),
  }));
}

// The City dropdown's list, as it is stored: names trimmed, inner spacing
// collapsed, empties and "Other" dropped (the form always adds its own Other),
// duplicates removed ignoring case — "Sandy" and "sandy " are one town, and two
// of them would be two report buckets again — capped at 100 names of 80
// characters. Accepts an array or one name per line. NULL when empty, which
// keeps City a free-text box.
function sanitizeCities(v) {
  const raw = Array.isArray(v) ? v : String(v == null ? '' : v).split(/\r?\n/);
  const seen = new Set();
  const out = [];
  for (const c of raw) {
    const name = String(c == null ? '' : c).replace(/\s+/g, ' ').trim().slice(0, 80);
    const fold = name.toLowerCase();
    if (!name || fold === 'other' || seen.has(fold)) continue;
    seen.add(fold);
    out.push(name);
    if (out.length >= 100) break;
  }
  return out.length ? JSON.stringify(out) : null;
}

// v0.0.24: pre-registration time slots. Patients choose the hour they will
// arrive, and each hour takes at most per_hour of them (cloud/worker.js
// keeps count). { start: '08:00', end: '12:00', per_hour: 8 } gives four
// slots — 8:00, 9:00, 10:00 and 11:00 — on each day of the event.
function sanitizeSlots(v) {
  if (v == null || v === '') return null;
  const o = typeof v === 'string' ? safeJson(v, null) : v;
  if (!o || typeof o !== 'object' || o.enabled === false) return null;
  const hm = (t) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(String(t || '')) ? String(t) : null);
  const start = hm(o.start), end = hm(o.end);
  const per = Number(o.per_hour);
  if (!start || !end || end <= start) throw new Error('Time slots need a start time and a later end time, like 8:00 AM to 12:00 PM.');
  if (!Number.isInteger(per) || per < 1 || per > 500) throw new Error('Time slots need how many patients each hour can take — a whole number from 1 to 500.');
  return JSON.stringify({ start, end, per_hour: per });
}

// v0.0.24: an event's days. Time slots are offered on each of them, so they
// need a date: one left blank no longer becomes the day it was made (the
// online form closed, or offered no times, from the next morning).
function checkEventDays(start, end, slots) {
  if (end && start && String(end) < String(start)) throw new Error('The End date is before the Start date.');
  if (slots && !start) throw new Error('Time slots need the clinic\'s date — set the Start date.');
}
// Who asks a walk-in the health questions: 'vitals' (the default) or 'checkin'.
function sanitizeWalkinHealth(v) {
  return v === 'checkin' ? 'checkin' : null;
}
function createEvent(actor, { name, location, start_date, end_date, languages, cities, slots, walkin_health }) {
  if (!name) throw new Error('Event name is required.');
  const slotsVal = sanitizeSlots(slots);
  checkEventDays(start_date || (slotsVal ? '' : today()), end_date, slotsVal);
  // Its sync id now, not at the next sync: its pre-registration link is made
  // from it, and is shown as soon as the event is (v0.0.24).
  const info = db.prepare(
    `INSERT INTO events (uid, name, location, start_date, end_date, languages, active, created_at, cities, slots, walkin_health)
     VALUES (?,?,?,?,?,?,1,?,?,?,?)`
  ).run(crypto.randomUUID(), name, location || '', start_date || today(), end_date || '', languages || 'en,es', now(), sanitizeCities(cities), slotsVal, sanitizeWalkinHealth(walkin_health));
  audit(actor, 'create', 'event', info.lastInsertRowid, name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(info.lastInsertRowid);
}

function setActiveEvent(actor, id) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  if (!e.active) throw new Error('That event is turned off. Reactivate it first.');
  // Stamp this event as the clinic's current selection with a globally-ordered
  // stamp (monotonic time + device id). The event with the greatest selected_at
  // that is still turned on is the active event on EVERY laptop — so "Set active"
  // now propagates through cloud sync instead of staying local to this computer.
  db.prepare('UPDATE events SET selected_at = ? WHERE id = ?').run(stampNow(), id);
  persistStamp();
  setSetting('active_event_id', String(id));
  audit(actor, 'select', 'event', id, e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

function updateEvent(actor, id, { name, location, start_date, end_date, languages, cities, slots, walkin_health }) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  // An update that does not mention cities leaves the list alone; an empty
  // one clears it (back to the free-text box). Time slots the same.
  const slotsVal = slots === undefined ? e.slots : sanitizeSlots(slots);
  const startVal = start_date ?? e.start_date, endVal = end_date ?? e.end_date;
  checkEventDays(startVal, endVal, slotsVal);
  db.prepare(
    `UPDATE events SET name=?, location=?, start_date=?, end_date=?, languages=?, cities=?, slots=?, walkin_health=? WHERE id=?`
  ).run(name ?? e.name, location ?? e.location, startVal, endVal, languages ?? e.languages,
    cities === undefined ? e.cities : sanitizeCities(cities), slotsVal,
    walkin_health === undefined ? sanitizeWalkinHealth(e.walkin_health) : sanitizeWalkinHealth(walkin_health), id);
  audit(actor, 'update', 'event', id, name || e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

// Turn an event on/off. Turning off the active event re-resolves the clinic's
// active event (the most recently selected event that is still on).
function setEventActive(actor, id, active) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  db.prepare('UPDATE events SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
  resolveActiveEvent();
  audit(actor, active ? 'activate' : 'deactivate', 'event', id, e.name);
  return db.prepare('SELECT * FROM events WHERE id = ?').get(id);
}

function deleteEvent(actor, id, { force } = {}) {
  const e = db.prepare('SELECT * FROM events WHERE id = ?').get(id);
  if (!e) throw new Error('Event not found.');
  const count = db.prepare('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?').get(id).n;
  if (count > 0 && !force) {
    throw new Error(`This event has ${count} patient record(s). Turn it off instead, or confirm permanent deletion.`);
  }
  // Cascade: patients -> (triage/treatments/consents/xrays cascade via FK ON DELETE CASCADE).
  // The local cascade has no cloud counterpart, so every row has to be
  // tombstoned by hand or the whole clinic survives on the other stations.
  ensureUids();
  // Keep the de-identified totals even here. Deleting an event is the one
  // destructive action NOT gated behind an export, so silently discarding the
  // clinic's figures with it is the worst possible default.
  if (count > 0) captureEventSummary(actor, id);
  // The shipped event is ONE row on every laptop (DEFAULT_EVENT_UID). Deleting
  // this laptop's copy before it was ever exchanged with a server is tidying up
  // the placeholder, not deleting the clinic's event — yet its tombstone named
  // the clinic's event, and the shipped copy is dated ancient (so it loses to
  // any deletion), so connecting this laptop deleted the clinic's event on the
  // server, and every laptop that joined after skipped its patients and staff.
  // Not recorded, the clinic's event simply arrives here when this laptop
  // connects. Once this copy has been sent or received, deleting it is
  // deleting the clinic's event, and goes everywhere as before.
  const placeholder = e.uid === DEFAULT_EVENT_UID && e.synced_rev == null;
  // The event's staff accounts go with it, as Start fresh removes them. A staff
  // account belongs to its one event; left behind, it pointed at an event that
  // no longer exists, so the Staff tab listed it nowhere while it still signed
  // in — and every laptop it synced to took it as having NO event, the scope of
  // an administrator. Two deleted events' "ana" then clashed there (one of the
  // two refused for good), and a laptop joining afterwards merged them into one
  // account. Administrators are global and stay.
  const staff = db.prepare("SELECT * FROM users WHERE event_id = ? AND role != 'admin'").all(id)
    .filter((r) => !(actor && actor.id === r.id));
  const tx = db.transaction(() => {
    for (const p of db.prepare('SELECT id FROM patients WHERE event_id = ?').all(id)) tombstonePatient(p.id);
    detachUserRefs(staff.map((r) => r.id));
    for (const r of staff) {
      recordTombstone(r.uid, 'user', e.uid);
      db.prepare('DELETE FROM users WHERE id = ?').run(r.id);
    }
    // The event's anonymous survey answers go with it — its totals are kept
    // in the summary captured above.
    for (const r of db.prepare('SELECT uid FROM survey_tallies WHERE event_id = ?').all(id)) {
      if (r.uid) recordTombstone(r.uid, 'survey_tally', e.uid);
    }
    db.prepare('DELETE FROM survey_tallies WHERE event_id = ?').run(id);
    // Not for the shipped placeholder event: its uid is the same on every
    // laptop, so its switch's deletion would delete the real clinic's.
    if (!placeholder) {
      for (const r of db.prepare('SELECT uid FROM registration_switches WHERE event_id = ?').all(id)) {
        if (r.uid) recordTombstone(r.uid, 'reg_switch', e.uid);
      }
    }
    db.prepare('DELETE FROM registration_switches WHERE event_id = ?').run(id);
    if (!placeholder) recordTombstone(e.uid, 'event', null);
    db.prepare('DELETE FROM patients WHERE event_id = ?').run(id);
    db.prepare('DELETE FROM events WHERE id = ?').run(id);
  });
  tx();
  if (Number(getSetting('active_event_id')) === id) resolveActiveEvent();
  audit(actor, 'delete', 'event', id, `${e.name} (+${count} patients, ${staff.length} staff)`);
  return { deleted: true, patients: count, staff: staff.length };
}

// Recompute which event this laptop is on, keeping it in step with every other
// laptop: the ON event with the greatest selected_at (a globally-ordered stamp)
// wins, so a "Set active" done on ANY computer becomes the active event here once
// it syncs. Falls back to the current local event, then any active event.
function resolveActiveEvent() {
  const chosen = db.prepare(
    "SELECT id FROM events WHERE active = 1 AND selected_at IS NOT NULL AND selected_at != '' ORDER BY selected_at DESC LIMIT 1"
  ).get();
  if (chosen) { setSetting('active_event_id', String(chosen.id)); return chosen.id; }
  // No event was ever explicitly selected — keep a valid, still-on local event.
  const curId = Number(getSetting('active_event_id'));
  if (curId && db.prepare('SELECT 1 FROM events WHERE id = ? AND active = 1').get(curId)) return curId;
  const fallback = db.prepare('SELECT id FROM events WHERE active = 1 ORDER BY created_at DESC LIMIT 1').get();
  setSetting('active_event_id', fallback ? String(fallback.id) : '');
  return fallback ? fallback.id : null;
}

function getActiveEvent() {
  const id = getSetting('active_event_id');
  if (!id) return null;
  return db.prepare('SELECT * FROM events WHERE id = ?').get(Number(id)) || null;
}

/* ---------------- v0.0.25: the registration switch ---------------- */

const REG_NOTE_MAX = 200;
const regSwitchUid = (eventUid) => 'regswitch:' + eventUid;
// Registration for an event: open unless its switch says closed.
function registrationState(eventId) {
  const r = eventId ? db.prepare('SELECT closed, note, changed_by_name, changed_at FROM registration_switches WHERE event_id = ? ORDER BY id LIMIT 1').get(Number(eventId)) : null;
  return {
    closed: !!(r && Number(r.closed) === 1),
    note: (r && r.note) || '',
    changed_by_name: (r && r.changed_by_name) || '',
    changed_at: (r && r.changed_at) || '',
  };
}
// Closes or reopens registration for an event (administrators; ipc checks).
// Takes effect here at once; the other laptops — on the internet server or
// the clinic network — and the online form follow at their next sync.
function setRegistrationClosed(actor, eventId, { closed, note } = {}) {
  const e = db.prepare('SELECT id, uid, name FROM events WHERE id = ?').get(Number(eventId));
  if (!e) throw new Error('Event not found.');
  const shut = closed === true || closed === 1 || closed === '1';
  // Plain text: no control characters, no invisible or direction-changing
  // ones (it is shown to patients, at the kiosk and on the online form).
  const text = String(note == null ? '' : note)
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (text.length > REG_NOTE_MAX) throw new Error(`Keep the message to patients to ${REG_NOTE_MAX} characters or fewer.`);
  const by = actor ? (actor.full_name || actor.username || '') : '';
  const at = now();
  db.transaction(() => {
    // An event that has never synced may have no uid yet; the switch is named after it.
    let evUid = e.uid;
    if (!evUid) { evUid = crypto.randomUUID(); db.prepare('UPDATE events SET uid = ? WHERE id = ?').run(evUid, e.id); }
    const uid = regSwitchUid(evUid);
    const here = db.prepare('SELECT * FROM registration_switches WHERE uid = ?').get(uid);
    // Stamped now, when it is decided — not at the next sync, which for a
    // laptop in Offline mode can be much later, and would let this older
    // decision outrank one made since on another laptop. Above the copy it
    // changed, whatever this laptop's clock says (stampAbove).
    let stamp = stampNow();
    if (here && here.updated_at && String(stamp) <= String(here.updated_at)) stamp = stampAbove(here.updated_at);
    // A reopen names the close it undoes (applyRemoteRows: a reopen that did
    // not know of a close never undoes it). A close names nothing.
    const reopens = shut ? '' : (here ? (Number(here.closed) === 1 ? (here.decided_at || '') : (here.reopens || '')) : '');
    if (here) {
      db.prepare('UPDATE registration_switches SET event_id = ?, closed = ?, note = ?, changed_by_name = ?, changed_at = ?, decided_at = ?, reopens = ? WHERE id = ?')
        .run(e.id, shut ? 1 : 0, shut ? text : '', by, at, stamp, reopens, here.id);
    } else {
      db.prepare('INSERT INTO registration_switches (uid, event_id, closed, note, changed_by_name, changed_at, decided_at, reopens) VALUES (?,?,?,?,?,?,?,?)')
        .run(uid, e.id, shut ? 1 : 0, shut ? text : '', by, at, stamp, reopens);
    }
    const row = db.prepare('SELECT * FROM registration_switches WHERE uid = ?').get(uid);
    db.prepare('UPDATE registration_switches SET updated_at = ?, content_rev = ? WHERE id = ?').run(stamp, sig(buildData('reg_switch', row)), row.id);
    // A switch whose clinic was deleted (here, or on a laptop this one heard
    // from) and restored, or one this laptop has never had: the server keeps
    // a deletion for good unless the row says it is a deliberate revival.
    const wasDeleted = db.prepare('DELETE FROM tombstones WHERE uid = ?').run(uid).changes > 0;
    if (wasDeleted || !here) db.prepare('INSERT INTO undeletes (uid, created_at) VALUES (?, ?) ON CONFLICT(uid) DO NOTHING').run(uid, now());
  })();
  persistStamp();
  audit(actor, shut ? 'registration.close' : 'registration.open', 'event', e.id, e.name + (shut && text ? ' — ' + text : ''));
  return registrationState(e.id);
}
// What a check-in, or a new visit, is refused with while registration is
// closed. The kiosk knows it by its first words.
function assertRegistrationOpen(eventId) {
  const st = registrationState(eventId);
  if (!st.closed) return;
  throw new Error('Registration is closed for this clinic' + (st.note ? ` (${st.note})` : '')
    + '. No new check-ins or visits can be started. An administrator can reopen it: Admin → Events → Reopen registration.');
}

/* ------------------------------------------------------------------ */
/*  Patients & intake                                                  */
/* ------------------------------------------------------------------ */

function ageFromDob(dob) {
  if (!dob) return null;
  const d = new Date(dob);
  if (isNaN(d)) return null;
  const diff = Date.now() - d.getTime();
  return Math.floor(diff / (365.25 * 24 * 3600 * 1000));
}

function rowToPatient(p) {
  if (!p) return null;
  return {
    ...p,
    age: ageFromDob(p.dob),
    demographics: safeJson(p.demographics, {}),
    medical_history: safeJson(p.medical_history, {}),
    dental_history: safeJson(p.dental_history, {}),
  };
}

// What the patient said they need decides who they see, so nobody has to pick a
// station by hand: a cleaning is hygienist work; a filling or an extraction is
// dentist work. Returns null for an unrecognised/absent answer, which leaves the
// choice to the EMT exactly as before.
const VISIT_ROUTE = {
  cleaning: 'hygienist',
  filling: 'dentist',
  extraction_pain: 'dentist',
  extraction_no_pain: 'dentist',
};
// Plain-language stand-in for the chief complaint, from what the patient chose.
// A provider overwrites it the moment they type a real one.
const VISIT_COMPLAINT = {
  cleaning: 'Cleaning',
  filling: 'Filling',
  extraction_pain: 'Extraction — in pain',
  extraction_no_pain: 'Extraction — not in pain',
};
function routeFromVisitType(visitType) {
  return VISIT_ROUTE[String(visitType || '')] || null;
}
// An extraction is the only answer that also needs the oral-surgery consent.
function visitNeedsSurgeryConsent(visitType) {
  return String(visitType || '').startsWith('extraction');
}

/**
 * Allocate an unused wristband ID.
 *
 * Six digits, drawn randomly rather than sequentially: a sequential ID leaks
 * how many patients a clinic has seen and, more practically, makes two laptops
 * running offline hand out the same number. Random + a uniqueness check keeps
 * the codes independent per station until they sync.
 */
function generatePatientCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const code = String(crypto.randomInt(100000, 1000000));
    if (!db.prepare('SELECT 1 FROM patients WHERE patient_code = ?').get(code)) return code;
  }
  throw new Error('Could not allocate a patient ID. Please try again.');
}

/** Resolve a scanned wristband to a patient. Returns null when unknown. */
function findPatientByCode(code) {
  const clean = String(code || '').replace(/\D/g, '');
  if (!clean) return null;
  const row = db.prepare('SELECT id FROM patients WHERE patient_code = ?').get(clean);
  return row ? getPatient(row.id) : null;
}

function createPatient(actor, data, { transfer = false } = {}) {
  const eventId = Number(getSetting('active_event_id'));
  if (!eventId) throw new Error('No active clinic event. Ask an admin to create one.');
  // v0.0.25: no new check-in, and no new visit (startVisitFromExisting comes
  // here), while registration is closed. A check-in carried over from another
  // laptop (USB transfer) is a registration already made there: it is kept.
  if (!transfer) assertRegistrationOpen(eventId);
  const d = data || {};
  // Hard guard: never persist a nameless patient (defense-in-depth against any
  // intake bug — this is what produced the empty legacy records).
  if (!(d.first_name || '').trim() || !(d.last_name || '').trim()) {
    throw new Error('Patient first and last name are required.');
  }
  const info = db.prepare(
    `INSERT INTO patients
       (event_id, language, first_name, last_name, dob, gender, phone, email,
        demographics, medical_history, dental_history, status, patient_code, created_at, updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    eventId,
    d.language || 'en',
    (d.first_name || '').trim(),
    (d.last_name || '').trim(),
    d.dob || null,
    d.gender || null,
    d.phone || null,
    d.email || null,
    JSON.stringify(d.demographics || {}),
    JSON.stringify(d.medical_history || {}),
    JSON.stringify(d.dental_history || {}),
    'checked_in',
    generatePatientCode(),
    now(),
    now()
  );
  const id = info.lastInsertRowid;

  // Auto-create an empty triage row so the patient appears in the queue.
  // v1.2.0: the patient chooses dentist or hygienist at check-in (their intended
  // provider). We store that choice on the triage row now, but the patient stays
  // status 'checked_in' — they appear ONLY in the EMT/nurse queue until the EMT
  // records vitals and signs them off into the chosen clinical queue.
  // v1.5.24: if no station was picked explicitly, derive it from what the patient
  // said they need — cleaning to the hygienist, filling/extraction to the dentist.
  const intendedRoute = ['dentist', 'hygienist'].includes(d.route)
    ? d.route
    : routeFromVisitType(d.dental_history && d.dental_history.visit_type);
  db.prepare(
    `INSERT INTO triage (patient_id, complaint, status, route) VALUES (?,?, 'waiting', ?)`
  // complaint used to be seeded from dental_history.reason, which intake no
  // longer asks. What the patient said they need is the honest stand-in, and it
  // keeps the queue rows from all reading "—" until a provider types something.
  // Legacy records that still carry reason keep using it.
  ).run(id, (d.dental_history && (d.dental_history.reason || VISIT_COMPLAINT[String(d.dental_history.visit_type || '')])) || null, intendedRoute);

  // Persist consents
  (d.consents || []).forEach((c) => addConsent(id, c));

  // Registration asks no survey question since v0.0.15 (the whole survey is
  // asked at check-out), so the kiosk no longer sends one. Kept as an inert
  // path: it is how a record from the split-survey era is rebuilt for testing.
  // Never fatal: a survey that fails to save must not lose the patient.
  if (d.survey && (d.survey.answers || d.survey.declined)) {
    try {
      saveExitSurvey(actor, id, { ...d.survey, stage: 'registration' });
    } catch (e) { /* the registration itself stands */ }
  }

  audit(actor || { id: null, full_name: 'kiosk' }, 'create', 'patient', id,
    `${d.first_name || ''} ${d.last_name || ''}`.trim());
  return getPatient(id);
}

// Answers that describe the patient ON THE DAY, not their history. A returning
// patient's new visit must ask them again rather than inherit last visit's —
// last spring's toothache, or a pregnancy, is not today's. Step 3's questions
// come from the main process's one copy of that list (medicalLabels.js, pinned
// to strings.js by the harness), so a question added there is cleared here too.
const VISIT_SPECIFIC_DENTAL_KEYS = Object.keys(require('./medicalLabels').DENTAL_Q_LABELS);

// Returning patient: start a NEW visit (new patient row) in the active event,
// pre-filled from an existing record so the front desk doesn't re-type. Carries
// demographics + medical history; the visit-specific bits (reason / what they
// need / today's symptoms / prior signed consents) start fresh so this visit is
// captured cleanly.
function startVisitFromExisting(actor, sourceId) {
  const src = getPatient(sourceId);
  if (!src) throw new Error('Patient not found.');
  const dental = Object.assign({}, src.dental_history || {});
  delete dental.reason; delete dental.visit_type; delete dental.may_need_extraction;
  VISIT_SPECIFIC_DENTAL_KEYS.forEach((k) => { delete dental[k]; });
  // Pregnancy and "major surgery in the past six months" are time-bound, so
  // they are asked again: with them unanswered, the history form refuses to
  // save until they are (firstMissingMedical) — which is what the Vitals
  // review of the new visit runs into — rather than carrying last visit's
  // answer forward as if it were today's. history_version goes too — it
  // promises a history answered in full, which this one no longer is.
  // Everything else carries over.
  const medical = Object.assign({}, src.medical_history || {});
  delete medical.pregnancy; delete medical.major_surgery; delete medical.surgery_sites;
  delete medical.history_version;
  if (medical.condition_answers && typeof medical.condition_answers === 'object') {
    medical.condition_answers = Object.assign({}, medical.condition_answers);
    delete medical.condition_answers.pregnant;
  }
  // A "None" over the conditions covered pregnancy too — the v0.0.15 form's
  // 25th row, the older checklist's "Currently pregnant" chip — and that answer
  // is exactly what a new visit must ask again, so the history no longer says
  // reviewed-none, whichever form wrote it. Left in place on an older record,
  // the returning patient's new visit read "Conditions: None (reviewed)" with
  // pregnancy never asked.
  if (Array.isArray(medical.conditions) && medical.conditions.length === 1 && medical.conditions[0] === 'none') {
    medical.conditions = [];
    delete medical.conditions_none;
  } else if (medical.conditions_none === true && !(Array.isArray(medical.conditions) && medical.conditions.length)) {
    delete medical.conditions_none;
  }
  // The derived list must not keep saying "pregnant" once the answer is gone.
  if (Array.isArray(medical.conditions) && medical.conditions.includes('pregnant')) {
    medical.conditions = medical.conditions.filter((k) => k !== 'pregnant');
    if (!medical.conditions.length) delete medical.conditions_none;
  }
  // v0.0.26: a new visit started at the desk is a walk-in like any other —
  // unless the event has walk-ins answer the questionnaire at check-in, the
  // nurse goes through the carried-over history (and asks what is asked
  // again) at Vitals before signing the patient off.
  const demographics = { ...(src.demographics || {}) };
  // Started at the desk today: not the online pre-registration an earlier
  // visit may have been (its arrival clock waited for a confirmation that a
  // patient standing at the desk never gets, and the report counted it).
  delete demographics.preregistered; delete demographics.prereg_at; delete demographics.prereg_slot;
  const ev = db.prepare('SELECT walkin_health FROM events WHERE id = ?').get(Number(getSetting('active_event_id')));
  if (ev && ev.walkin_health === 'checkin') delete demographics.health_questions;
  else demographics.health_questions = 'vitals';
  return createPatient(actor, {
    first_name: src.first_name, last_name: src.last_name, dob: src.dob, gender: src.gender,
    phone: src.phone, email: src.email, language: src.language,
    demographics, medical_history: medical,
    dental_history: dental, consents: [],
  });
}

function updatePatient(actor, id, data) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  const d = data || {};
  // Same guard as createPatient: never let an edit blank the patient's name
  // (an explicit '' is not caught by ??), which reintroduces nameless records.
  const first = (d.first_name ?? p.first_name);
  const last = (d.last_name ?? p.last_name);
  if (!String(first || '').trim() || !String(last || '').trim()) {
    throw new Error('Patient first and last name are required.');
  }
  db.prepare(
    `UPDATE patients SET
       language=?, first_name=?, last_name=?, dob=?, gender=?, phone=?, email=?,
       demographics=?, medical_history=?, dental_history=?, updated_at=?
     WHERE id=?`
  ).run(
    d.language || p.language,
    first,
    last,
    d.dob ?? p.dob,
    d.gender ?? p.gender,
    d.phone ?? p.phone,
    d.email ?? p.email,
    JSON.stringify(d.demographics || safeJson(p.demographics, {})),
    JSON.stringify(d.medical_history || safeJson(p.medical_history, {})),
    JSON.stringify(d.dental_history || safeJson(p.dental_history, {})),
    now(),
    id
  );
  audit(actor, 'update', 'patient', id, null);
  return getPatient(id);
}

/* ---------------- Editing the patient's own answers, from any station ----------------
   v0.0.15: the three halves of the intake — who the patient is, their medical
   history, their dental history — can be viewed at every station and corrected
   by the roles that work with them. One section at a time, through one path:

   - MERGED into what is stored NOW, not what the editing screen loaded. Only
     the keys sent change; a key sent as null is removed. Everything else — an
     older record's answers, a newer build's fields, the online form's
     preregistered stamp — is kept. (updatePatient, which replaces a whole
     blob, has no IPC channel any more: only the USB import, in the main
     process, calls it.)
   - Checked by the same rules as check-in: a history is not saved half
     answered, and a required answer is not saved blank.
   - Lock-aware: once a record is signed off and locked, only an administrator
     may change the medical or dental history or who the patient is (name, date
     of birth, gender — the returning-patient match keys off them). Contact
     details stay editable: a finished visit still needs a phone that works.
   - Audited by the section and the NAMES of what changed — never the values,
     which are health information and would sit in a log nobody purges.

   Which role may edit which section is here, beside the rule it serves, and
   is enforced here for every caller (ipc.js checks it too, before the call);
   the stations offer Edit from the renderer's copy, pinned to this one. */
const SECTION_ROLES = {
  demographics: ['admin', 'registration', 'emt', 'triage', 'doctor', 'hygienist', 'checkout'],
  medical_history: ['admin', 'emt', 'triage', 'doctor', 'hygienist'],
  dental_history: ['admin', 'emt', 'triage', 'doctor', 'hygienist'],
};
const IDENTITY_KEYS = ['first_name', 'last_name', 'dob', 'gender'];
const PATIENT_EDIT_KEYS = [...IDENTITY_KEYS, 'phone', 'email', 'language', 'demographics'];
// Check-in's required "About you" answers, as its form names them.
const DEMO_REQUIRED = [
  ['first_name', 'First name'], ['last_name', 'Last name'], ['dob', 'Date of birth'], ['gender', 'Gender'],
  ['phone', 'Phone number'], ['demographics.city', 'City'], ['demographics.state', 'State'],
  ['demographics.emergency_name', 'Emergency contact name'], ['demographics.emergency_phone', 'Emergency contact phone'],
];
const DENTAL_ANSWER_KEYS = Object.keys(require('./medicalLabels').DENTAL_Q_LABELS);

const isPlainObject = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
// A value a station may send for a key it edits: text, a number, yes/no, a
// list or a small object of those — trimmed and size-capped. Anything else is
// refused rather than stored, because it would be stored for every station.
function cleanEditValue(v, where, depth = 0) {
  if (v === null) return null;
  if (typeof v === 'string') return v.trim().slice(0, 2000);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error(`Invalid value for ${where}.`); return v; }
  if (typeof v === 'boolean') return v;
  if (depth < 3 && Array.isArray(v)) {
    if (v.length > 100) throw new Error(`Too many entries for ${where}.`);
    return v.map((x) => cleanEditValue(x, where, depth + 1)).filter((x) => x !== null);
  }
  if (depth < 3 && isPlainObject(v)) {
    const keys = Object.keys(v);
    if (keys.length > 100) throw new Error(`Too many entries for ${where}.`);
    const out = {};
    keys.forEach((k) => { out[String(k).slice(0, 80)] = cleanEditValue(v[k], where, depth + 1); });
    return out;
  }
  throw new Error(`Invalid value for ${where}.`);
}
// Shallow merge where null deletes: the patch format every section uses.
function mergePatch(before, patch, where) {
  const out = { ...(before || {}) };
  for (const [k, raw] of Object.entries(patch || {})) {
    if (raw === undefined) continue;
    const v = cleanEditValue(raw, where);
    if (v === null) delete out[k]; else out[k] = v;
  }
  return out;
}
const blank = (v) => v == null || (typeof v === 'string' && !v.trim()) || (Array.isArray(v) && !v.length);
const sameJson = (a, b) => JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
function changedKeys(before, after, prefix = '') {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter((k) => !sameJson((before || {})[k], (after || {})[k])).map((k) => prefix + k);
}
// Make sure the visit's triage row exists (it always should — createPatient
// makes one — but a row restored from a partial backup may not have one).
function ensureTriageRow(patientId) {
  if (!db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId)) {
    db.prepare("INSERT INTO triage (patient_id, status) VALUES (?, 'waiting')").run(patientId);
  }
}

/**
 * Save one section of a patient's intake answers from a station.
 *   section  'demographics' | 'medical_history' | 'dental_history'
 *   values   the CHANGES: for demographics the patient's own fields (first_name,
 *            last_name, dob, gender, phone, email, language) plus `demographics`
 *            (a patch of that blob); for the two histories a patch of the blob.
 *            A key sent as null is removed; a key not sent is kept as stored.
 *   reviewedOnly  medical_history only: "reviewed with the patient — no
 *            changes". Stamps the review on this visit and changes nothing else.
 * A medical save — edit or review — stamps triage.history_reviewed_at / _by_name
 * (synced), and re-derives the dentist's flags from the saved history.
 */
function updatePatientSection(actor, id, section, values, { reviewedOnly = false } = {}) {
  if (!SECTION_ROLES[section]) throw new Error('Unknown section.');
  if (!actor || !SECTION_ROLES[section].includes(actor.role)) throw new Error('Your role does not have permission for this action.');
  const row = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!row) throw new Error('Patient not found.');
  const isAdmin = !!(actor && actor.role === 'admin');
  const locked = isRecordLocked(id);
  if (values != null && !isPlainObject(values)) throw new Error('Invalid changes.');
  const patch = values || {};
  const ML = require('./medicalLabels');
  const at = now();

  if (section === 'medical_history') {
    if (locked && !isAdmin) throw new Error(LOCKED_MSG);
    const before = safeJson(row.medical_history, {});
    let after = before;
    let changed = [];
    // "Reviewed — no changes" vouches for a history as it stands, so it must
    // stand complete: a returning patient's pregnancy and recent-surgery
    // answers, or an older record's new questions, are gone through with the
    // patient (an edit), not ticked past.
    // (Saving the form with nothing changed is the same review.)
    const reviewing = reviewedOnly || !Object.keys(patch).length;
    const gap = reviewing ? ML.firstMissingMedical(before) : null;
    if (gap) throw new Error('Required: ' + ML.medicalQuestionLabel(gap) + ' — go through the history with the patient (Edit) before marking it reviewed.');
    if (!reviewing) {
      after = ML.normalizeMedical(mergePatch(before, patch, 'the medical history'));
      const missing = ML.firstMissingMedical(after);
      if (missing) throw new Error('Required: ' + ML.medicalQuestionLabel(missing));
      changed = changedKeys(before, after);
    }
    const tx = db.transaction(() => {
      if (changed.length) db.prepare('UPDATE patients SET medical_history = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(after), at, id);
      ensureTriageRow(id);
      // The dentist's flags are a snapshot the queues count from; refreshed
      // here so an allergy added at Vitals is flagged before the dentist opens
      // the chart, not only once they save it.
      db.prepare('UPDATE triage SET history_reviewed_at = ?, history_reviewed_by_name = ?, flags = ? WHERE patient_id = ?')
        .run(at, (actor && actor.full_name) || null, JSON.stringify(ML.clinicalFlags(after)), id);
      audit(actor, changed.length ? 'history_edit' : 'history_review', 'patient', id,
        changed.length ? ('medical_history: ' + changed.join(', ')).slice(0, 500) : 'Reviewed with patient — no changes');
    });
    tx();
    return getPatient(id);
  }

  if (reviewedOnly) throw new Error('Only the medical history is reviewed without changes.');

  if (section === 'dental_history') {
    if (locked && !isAdmin) throw new Error(LOCKED_MSG);
    const before = safeJson(row.dental_history, {});
    const after = mergePatch(before, patch, 'the dental history');
    for (const k of DENTAL_ANSWER_KEYS) {
      if (after[k] != null && after[k] !== 'yes' && after[k] !== 'no') throw new Error('Answer Yes or No: ' + ML.DENTAL_Q_LABELS[k]);
    }
    if (after.visit_type != null && after.visit_type !== '' && !VISIT_ROUTE[after.visit_type]) throw new Error('Unknown answer to "What do you need today?".');
    // Check-in's rule: when they last saw a dentist, all eight questions, and
    // what they need today.
    if (blank(after.prior_dentist)) throw new Error('Required: When did you last see a dentist?');
    const gap = DENTAL_ANSWER_KEYS.find((k) => blank(after[k]));
    if (gap) throw new Error('Required: ' + ML.DENTAL_Q_LABELS[gap]);
    if (blank(after.visit_type)) throw new Error('Required: What do you need today?');
    // The surgery-consent answer follows from the visit type, never from the
    // screen that sent it.
    after.may_need_extraction = visitNeedsSurgeryConsent(after.visit_type) ? 'yes' : 'no';
    const changed = changedKeys(before, after);
    if (!changed.length) return getPatient(id);
    const tx = db.transaction(() => {
      db.prepare('UPDATE patients SET dental_history = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(after), at, id);
      // A changed visit type re-derives where the patient goes and the
      // stand-in complaint — but only while they are still at Vitals. Once the
      // EMT has sent them on, the station they were sent to is a decision a
      // person made, and an edit here does not undo it.
      if (before.visit_type !== after.visit_type) {
        ensureTriageRow(id);
        const tr = db.prepare('SELECT route, complaint, emt_signed_off FROM triage WHERE patient_id = ?').get(id);
        if (!tr.emt_signed_off) {
          const route = routeFromVisitType(after.visit_type);
          if (route) db.prepare('UPDATE triage SET route = ? WHERE patient_id = ?').run(route, id);
          // Only a complaint that is still the automatic one is replaced; a
          // provider's own words, or an older record's reason, stay.
          const auto = VISIT_COMPLAINT[String(before.visit_type || '')] || null;
          if (!tr.complaint || tr.complaint === auto) {
            db.prepare('UPDATE triage SET complaint = ? WHERE patient_id = ?').run(VISIT_COMPLAINT[after.visit_type] || null, id);
          }
        }
      }
      audit(actor, 'history_edit', 'patient', id, ('dental_history: ' + changed.join(', ')).slice(0, 500));
    });
    tx();
    return getPatient(id);
  }

  // demographics — the patient's own columns plus the demographics blob.
  const unknown = Object.keys(patch).filter((k) => !PATIENT_EDIT_KEYS.includes(k));
  if (unknown.length) throw new Error('Unknown field: ' + unknown[0]);
  if (patch.demographics != null && !isPlainObject(patch.demographics)) throw new Error('Invalid changes.');
  const beforeD = safeJson(row.demographics, {});
  const afterD = patch.demographics ? mergePatch(beforeD, patch.demographics, 'the patient details') : beforeD;
  // One town name as every copy stores it (cleanCityName in intakeSections.js).
  if (typeof afterD.city === 'string') afterD.city = afterD.city.replace(/\s+/g, ' ').trim().slice(0, 80);
  ['services', 'race'].forEach((k) => {
    if (afterD[k] != null && !(Array.isArray(afterD[k]) && afterD[k].every((x) => typeof x === 'string'))) throw new Error('Invalid value for ' + k + '.');
  });
  const cols = {};
  for (const k of PATIENT_EDIT_KEYS) {
    if (k === 'demographics' || !Object.prototype.hasOwnProperty.call(patch, k) || patch[k] === undefined) continue;
    const v = cleanEditValue(patch[k], k);
    if (v !== null && typeof v !== 'string') throw new Error('Invalid value for ' + k + '.');
    cols[k] = v === null ? null : v.slice(0, k === 'email' ? 200 : 100);
  }
  if (cols.dob && !/^\d{4}-\d{2}-\d{2}$/.test(cols.dob)) throw new Error('Date of birth must be a date.');
  const current = (k) => (Object.prototype.hasOwnProperty.call(cols, k) ? cols[k] : row[k]);
  const identityChanged = IDENTITY_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(cols, k) && (cols[k] || '') !== (row[k] || ''));
  if (locked && !isAdmin && identityChanged.length) {
    throw new Error('This record is signed off and locked. Name, date of birth and gender can only be changed by an administrator — contact details can still be updated.');
  }
  // Check-in's required answers. The patient's identity is only demanded of
  // someone who may change it: a locked record's missing gender cannot hold up
  // a phone-number fix at check-out.
  const identityEditable = !locked || isAdmin;
  const valueOf = (path) => (path.startsWith('demographics.') ? afterD[path.slice(13)] : current(path));
  for (const [path, label] of DEMO_REQUIRED) {
    if (!identityEditable && IDENTITY_KEYS.includes(path)) continue;
    if (blank(valueOf(path))) throw new Error('Required: ' + label);
  }
  if (!Array.isArray(afterD.services) || !afterD.services.length) throw new Error('Please choose at least one service.');
  const changed = [
    ...Object.keys(cols).filter((k) => (cols[k] || '') !== (row[k] || '')),
    ...changedKeys(beforeD, afterD, 'demographics.'),
  ];
  if (!changed.length) return getPatient(id);
  const setCols = Object.keys(cols);
  db.prepare(`UPDATE patients SET ${setCols.map((c) => c + ' = ?, ').join('')}demographics = ?, updated_at = ? WHERE id = ?`)
    .run(...setCols.map((c) => cols[c]), JSON.stringify(afterD), at, id);
  audit(actor, 'patient_edit', 'patient', id, ('demographics: ' + changed.join(', ')).slice(0, 500));
  return getPatient(id);
}

function addConsent(patientId, c) {
  db.prepare(
    `INSERT INTO consents (patient_id, type, version, language, signer_name, relationship, signature_png, signed_at, tooth_numbers, deemed_consent, signature_method)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    patientId,
    c.type,
    c.version || `${c.type}-${c.language || 'en'}-v1`,
    c.language || 'en',
    c.signer_name || '',
    c.relationship || '',
    c.signature_png || '',
    c.signed_at || now(),
    // Check-in carries these too: the oral-surgery consent names the teeth it
    // covers, and the general consent carries the deemed-notice answer. Both
    // were dropped on this path, which is the one registration actually uses.
    c.tooth_numbers != null && String(c.tooth_numbers).trim() ? String(c.tooth_numbers).trim() : null,
    c.deemed_consent === 'yes' || c.deemed_consent === 'no' ? c.deemed_consent : null,
    ['draw', 'type', 'generate'].includes(c.signature_method) ? c.signature_method : null
  );
}

// Before a chart's summary when the visit was not completed at a treatment
// chair — the Records screen display says the same (records.js).
const UNCONFIRMED_PREFIX = 'Charted, not confirmed as done: ';

// Prior visits for the same person (matched by name + DOB) across all events —
// the returning-patient / continuity-of-care history.
function patientHistory(patientId) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(patientId);
  if (!p) return [];
  const rows = db.prepare(
    `SELECT pt.id, pt.created_at, pt.status, e.name AS event_name
     FROM patients pt JOIN events e ON e.id = pt.event_id
     WHERE pt.id != ? AND lower(pt.first_name) = lower(?) AND lower(pt.last_name) = lower(?)
       AND (pt.dob = ? OR (? IS NULL))
     ORDER BY pt.created_at DESC`
  ).all(patientId, p.first_name, p.last_name, p.dob, p.dob);
  return rows.map((r) => {
    const tr = db.prepare('SELECT status FROM triage WHERE patient_id = ?').get(r.id);
    const tx = db.prepare('SELECT fillings, extractions, cleaning, completed_at FROM treatments WHERE patient_id = ?').get(r.id);
    let summary = [];
    // A visit not completed at a treatment chair (the printed record's rule,
    // aftercare.careStage 'not_treated') lists its chart as not confirmed —
    // the same words as its Visit Summary — never as treatment given.
    const notTreated = !!tx && require('./aftercare').careStage({ status: r.status, treatment: tx, triage: tr || null }) === 'not_treated';
    // v0.0.24: what that visit left for a future one, for the next visit's
    // chart to offer ("Still to do from an earlier visit") — and the teeth it
    // treated, so an item stops being offered once a later visit has done it.
    // A visit the patient left before a chair treated nothing: what it
    // planned for that day is still to do too.
    const future = [];
    const done = [];
    if (tx) {
      const fil = safeJson(tx.fillings, []), ext = safeJson(tx.extractions, []);
      DLabels.futureRows(fil).forEach((x) => future.push({ kind: 'filling', ...x }));
      DLabels.futureRows(ext).forEach((x) => future.push({ kind: 'extraction', ...x }));
      if (notTreated) {
        // (An "Other" extraction is a description, not a tooth's plan.)
        DLabels.thisVisitRows(fil).forEach((x) => { if (x.tooth) future.push({ kind: 'filling', ...x, unfinished: true }); });
        DLabels.thisVisitRows(ext).forEach((x) => { if (x.tooth && !x.other) future.push({ kind: 'extraction', ...x, unfinished: true }); });
      } else {
        DLabels.thisVisitRows(fil).forEach((x) => { if (x.tooth) done.push({ kind: 'filling', tooth: String(x.tooth) }); });
        DLabels.thisVisitRows(ext).forEach((x) => { if (x.tooth) done.push({ kind: 'extraction', tooth: String(x.tooth) }); });
      }
    }
    if (tx) {
      const f = countFillings(tx), x = DLabels.thisVisitRows(safeJson(tx.extractions, [])).length;
      // The report's own rule: the teeth tapped on the chart and the quadrant
      // note are not a cleaning. Every dentist save stores teeth: [], which is
      // truthy, so the old test called every prior visit a cleaning.
      const c = didCleaning(tx);
      if (f) summary.push(`${f} filling(s)`);
      if (x) summary.push(`${x} extraction(s)`);
      if (c) summary.push('cleaning');
      const later = future.filter((it) => !it.unfinished).length;
      if (later) summary.push(`${later} left for a future visit`);
    }
    const unconfirmed = summary.length && notTreated;
    return {
      id: r.id, event_name: r.event_name, created_at: r.created_at, status: r.status,
      summary: summary.length ? (unconfirmed ? UNCONFIRMED_PREFIX : '') + summary.join(', ') : '—',
      // This visit's later work: a future item from a visit the patient
      // left before a chair is still to do.
      future,
      done,
    };
  });
}

// v0.0.24: { filling, extraction, other } — this visit's planned work on a
// treatment record (rows marked for a future visit left out).
function treatmentNeeds(tx) {
  if (!tx) return { filling: false, extraction: false, other: false };
  const has = (r) => !!(String(r.tooth || '').trim() || (typeof r.other === 'string' && r.other.trim()));
  return {
    filling: DLabels.thisVisitRows(safeJson(tx.fillings, [])).some(has),
    extraction: DLabels.thisVisitRows(safeJson(tx.extractions, [])).some(has),
    // Restorative work at a chair (core build-up, re-cement, denture,
    // bridge) and a typed-in procedure are "Other procedure".
    other: !!String(tx.other_procedures || '').trim()
      || Object.values(safeJson(tx.restorative, {}) || {}).some((v) => v && typeof v === 'object' && v.on),
  };
}

// Record that a row was deleted, so the deletion reaches the cloud and every
// other station instead of the record simply being pulled back. Every delete
// path must call this — a DELETE without one is a local-only illusion.
// An account's deletion is recorded as carried out (tombstones.carried_out),
// because it only ever is: deleteUser, Start fresh and deleteEvent record it in
// the transaction that deletes the account. collectSyncRows used to infer that
// from the stamp ending in this laptop's device id, and the device id goes with
// a Disconnect and from every backup — so a deletion of an administrator still
// waiting to go then went without it, and every laptop she had signed in on
// held it back as an old laptop's refused delete, and she kept signing in there.
function recordTombstone(uid, entity, eventUid) {
  if (!uid) return;
  const done = entity === 'user' ? 1 : null;
  db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at, carried_out)
     VALUES (?,?,?,?,NULL,?,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at,
       carried_out = excluded.carried_out`
  ).run(uid, entity, eventUid || null, stampNow(), now(), done);
}

function tombstonePatient(id) {
  const p = db.prepare('SELECT id, uid, event_id FROM patients WHERE id = ?').get(id);
  if (!p) return;
  ensureUids();
  const evUid = p.event_id ? uidOf('events', p.event_id) : null;
  const tomb = db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
     VALUES (?,?,?,?,NULL,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at`
  );
  for (const [table, entity] of [['triage', 'triage'], ['treatments', 'treatment'], ['consents', 'consent'], ['xrays', 'xray'], ['exit_surveys', 'survey']]) {
    for (const c of db.prepare(`SELECT uid FROM ${table} WHERE patient_id = ?`).all(id)) {
      if (c.uid) tomb.run(c.uid, entity, evUid, stampNow(), now());
    }
  }
  const fresh = db.prepare('SELECT uid FROM patients WHERE id = ?').get(id);
  if (fresh && fresh.uid) tomb.run(fresh.uid, 'patient', evUid, stampNow(), now());
}

function deletePatient(actor, id) {
  // Record the deletion BEFORE the rows go, so it reaches the cloud and the
  // other stations instead of the record simply being pulled back.
  tombstonePatient(id);
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  // triage/treatments/consents/xrays cascade via FK ON DELETE CASCADE.
  db.prepare('DELETE FROM patients WHERE id = ?').run(id);
  audit(actor, 'delete', 'patient', id, `${p.first_name} ${p.last_name}`.trim());
  return { deleted: true };
}

// Records left empty by the v1.0 intake bug (no name + empty histories).
function listIncompletePatients() {
  return db.prepare(
    `SELECT p.id, p.first_name, p.last_name, p.created_at, e.name AS event_name
     FROM patients p JOIN events e ON e.id = p.event_id
     WHERE (trim(coalesce(p.first_name,'')) = '' OR trim(coalesce(p.last_name,'')) = '')
        OR (p.demographics = '{}' AND p.medical_history = '{}' AND p.dental_history = '{}')
     ORDER BY p.created_at`
  ).all();
}

function deleteIncompletePatients(actor) {
  const rows = listIncompletePatients();
  const del = db.prepare('DELETE FROM patients WHERE id = ?');
  const tx = db.transaction(() => { rows.forEach((r) => { tombstonePatient(r.id); del.run(r.id); }); });
  tx();
  audit(actor, 'cleanup', 'patient', null, `${rows.length} incomplete record(s)`);
  return { deleted: rows.length };
}

function getPatient(id) {
  const p = rowToPatient(db.prepare('SELECT * FROM patients WHERE id = ?').get(id));
  if (!p) return null;
  p.consents = db.prepare('SELECT * FROM consents WHERE patient_id = ? ORDER BY signed_at').all(id);
  const tr = db.prepare('SELECT * FROM triage WHERE patient_id = ?').get(id);
  p.triage = tr ? { ...tr, flags: safeJson(tr.flags, []), checklist: safeJson(tr.checklist, {}), teeth: safeJson(tr.teeth, []), teeth_notes: safeJson(tr.teeth_notes, {}), emt_review: safeJson(tr.emt_review, {}), bp_rechecks: safeJson(tr.bp_rechecks, []), emt_signed_off: !!tr.emt_signed_off } : null;
  const t = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(id);
  p.treatment = t
    ? {
        ...t,
        locked: !!t.locked,
        fillings: safeJson(t.fillings, []),
        extractions: safeJson(t.extractions, []),
        cleaning: safeJson(t.cleaning, {}),
        anesthetic: safeJson(t.anesthetic, []),
        restorative: safeJson(t.restorative, {}),
        services: safeJson(t.services, {}),
        // null (not {}) when nothing was recorded, so "was a referral made" is
        // a plain truthiness test for every reader.
        referral_out: t.referral_out ? safeJson(t.referral_out, null) : null,
        lock_history: lockHistoryOf(t),
        // The chart as this read found it, for a station to hand back with its
        // save (saveTreatment's data.opened).
        chart_rev: chartRev(t),
      }
    : null;
  p.xrays = db.prepare('SELECT id, station, note, created_at FROM xrays WHERE patient_id = ?').all(id);
  const sv = db.prepare('SELECT * FROM exit_surveys WHERE patient_id = ?').get(id);
  p.exit_survey = sv ? { ...sv, answers: safeJson(sv.answers, {}), declined: !!sv.declined, anonymous: isAnonSurvey(sv) } : null;
  p.event = db.prepare('SELECT * FROM events WHERE id = ?').get(p.event_id);
  // v1.0.6 accountability: resolve the staff name for each recorded action.
  // v1.1.0: prefer the denormalized *_by_name column (set by cloud sync from
  // another device) so accountability survives across stations; fall back to
  // resolving the local user id for rows created on this device.
  const nameOf = (uid) => { if (!uid) return null; const u = db.prepare('SELECT full_name FROM users WHERE id = ?').get(uid); return u ? u.full_name : null; };
  p.triaged_by_name = tr ? (tr.triaged_by_name || nameOf(tr.triaged_by)) : null;
  p.vitals_by_name = tr ? (tr.vitals_by_name || nameOf(tr.vitals_by)) : null;
  p.routed_by_name = tr ? (tr.routed_by_name || nameOf(tr.routed_by)) : null;
  p.treatment_waiting_by_name = tr ? (tr.treatment_waiting_by_name || nameOf(tr.treatment_waiting_by)) : null;
  p.completed_by_name = t ? (t.completed_by_name || nameOf(t.completed_by)) : null;
  p.dismissed_by_name = p.dismissed_by_name || nameOf(p.dismissed_by);
  p.lock = lockInfo(t, p.completed_by_name, p.status);
  // v0.0.26: the health questions the nurse still has to ask at Vitals.
  p.health_pending = p.status === 'checked_in' ? healthQuestionsGap(p) : null;
  // Each history on its own, so Vitals can tick whichever was asked first.
  p.health_parts = healthQuestionsParts(p);
  p.health_at_vitals = !!(p.demographics && p.demographics.health_questions === 'vitals');
  return p;
}

// The lock trail as stored, tolerating a row from before it existed (NULL) or
// a malformed value from a bad sync — never a reason for a chart not to open.
function lockHistoryOf(t) {
  const h = t ? safeJson(t.lock_history, []) : [];
  return Array.isArray(h) ? h.filter((e) => e && typeof e === 'object') : [];
}

// Whether a record is being AMENDED: an administrator unlocked it after its
// visit was finished, and the visit has not been finished again since. The
// unlock has to come after the completion it amends. An admin move (Re-open,
// Back to vitals, Back to check-in) also unlocks, but it restarts the visit,
// and once that visit is completed again — the ordinary way, unlocked — the
// unlock is history, not an amendment in progress. Reading only "unlocked and
// finished" left every record that was ever re-opened amending for good. A
// finished record with no completion stamp (an old import) that was unlocked
// is read as amending, since nothing says it was finished again. The one test
// the chart (lockInfo), the lists (listPatients) and the save use.
function isAmending(t, status) {
  if (!t || t.locked || !t.unlocked_at) return false;
  if (status !== 'completed' && status !== 'dismissed') return false;
  return !(Date.parse(t.completed_at || '') >= Date.parse(t.unlocked_at));
}
// A time for a lock event that must sort AFTER the earlier stamps on the same
// record — an unlock after the sign-off it amends, a completion after the
// unlock it closes — even when they land in the same millisecond, or come from
// two laptops whose clocks disagree. Normally just now().
function isoAfter(...priors) {
  const at = now();
  const p = Math.max(...priors.map((x) => Date.parse(x || '')).filter(Number.isFinite));
  return Number.isFinite(p) && Date.parse(at) <= p ? new Date(p + 1).toISOString() : at;
}

// Everything a screen or a printout says about a record's lock, in one shape:
//   locked, locked_at, locked_by_name   — who signed it off and locked it
//   unlocked_at, unlocked_by_name, unlock_reason — the last admin unlock
//   amending — unlocked by an administrator after the visit was finished, so
//              the clinicians are correcting a signed-off record (isAmending)
//   lockable — an administrator's Lock would be accepted (canLockRecord)
//   history  — [{action:'lock'|'relock'|'unlock', at, by, reason?}]
// locked_at / locked_by_name describe the lock the record is under now, so an
// unlocked record has none (the trail keeps every earlier one).
// A record locked before v0.0.15 has no lock stamp; the completion stamp is the
// sign-off that locked it, so that is what it reads — derived here, never
// written back, so no old row changes (and re-syncs) just because it was read.
function lockInfo(t, completedByName, status) {
  if (!t) return { locked: false, locked_at: null, locked_by_name: null, unlocked_at: null, unlocked_by_name: null, unlock_reason: null, amending: false, lockable: false, history: [] };
  const locked = !!t.locked;
  return {
    locked,
    locked_at: locked ? t.locked_at || t.completed_at || null : null,
    locked_by_name: locked ? t.locked_by_name || completedByName || null : null,
    unlocked_at: t.unlocked_at || null,
    unlocked_by_name: t.unlocked_by_name || null,
    unlock_reason: t.unlock_reason || null,
    amending: isAmending(t, status),
    lockable: canLockRecord(t, status),
    history: lockHistoryOf(t),
  };
}
// Whether lockRecord would accept a Lock: a treatment row that is not locked,
// a finished visit, and a provider named on it. lockRecord refuses the same
// things with a reason each; this is what lets a screen offer the button only
// when it would work (a walk-out with no treatment, or an unsigned record, is
// never offered one).
function canLockRecord(t, status) {
  if (!t || t.locked) return false;
  if (!t.completed_at && status !== 'completed' && status !== 'dismissed') return false;
  return !!String(t.provider_name || '').trim();
}

/* ------------------------------------------------------------------ */
/*  v1.0.6: vitals, consent teeth, dismissal, audit, USB import        */
/* ------------------------------------------------------------------ */

const toIntOrNull = (v) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : null; };

/* ---------------- The record lock, enforced where the data is written ----------------
   Until v0.0.15 only the treatment save checked the lock, so a signed-off
   record's vitals, blood-thinner answer, route, x-rays and consents could all
   still be changed from another station. A locked record is the one a provider
   signed as final; every clinical write refuses it for everyone but an
   administrator, who is the one who may unlock it. Checked here rather than
   only on screen because the screens never live-refresh an open chart: a
   station that opened the record before it was locked still shows it open.
   Not gated, on purpose: check-out, the exit survey, printing and export, and
   the patient's contact details — a signed-off visit still needs a phone
   number that works. */
const LOCKED_MSG = 'This record is signed off and locked. Ask an administrator to unlock it.';
function isRecordLocked(patientId) {
  const t = db.prepare('SELECT locked FROM treatments WHERE patient_id = ?').get(patientId);
  return !!(t && t.locked);
}
function assertNotLocked(actor, patientId) {
  if (actor && actor.role === 'admin') return;
  if (isRecordLocked(patientId)) throw new Error(LOCKED_MSG);
}

// What a vitals reading can be. Outside these a number is a typo (a systolic of
// 400, a pulse of 0), refused rather than stored as a reading the dentist acts
// on. The same numbers as src/renderer/js/vitalsRange.js, which also asks the
// EMT to re-check a possible but unusual one; the harness pins the two equal.
const VITAL_LIMITS = {
  bp_systolic: { min: 50, max: 300, label: 'Systolic' },
  bp_diastolic: { min: 20, max: 200, label: 'Diastolic' },
  heart_rate: { min: 20, max: 250, label: 'Pulse' },
  glucose: { min: 10, max: 900, label: 'Blood sugar' },
  respiration: { min: 4, max: 60, label: 'Respiration' },
};
function assertVitalsPossible(v, prefix = '') {
  const got = {};
  for (const [key, lim] of Object.entries(VITAL_LIMITS)) {
    const raw = String(v[key] == null ? '' : v[key]).trim();
    if (!raw) continue;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < lim.min || n > lim.max) {
      throw new Error(`${prefix}${lim.label} ${raw} is not a possible reading (${lim.min}–${lim.max}). Re-enter it.`);
    }
    got[key] = n;
  }
  if (got.bp_systolic != null && got.bp_diastolic != null && got.bp_diastolic >= got.bp_systolic) {
    throw new Error(`${prefix}Diastolic ${got.bp_diastolic} is not lower than systolic ${got.bp_systolic} — check the two numbers (they may be swapped).`);
  }
}

// EMT / staff-measured vitals stored (with accountability) on the triage row.
function saveVitals(actor, patientId, data) {
  assertNotLocked(actor, patientId);
  assertVitalsPossible(data || {});
  if (data && Array.isArray(data.bp_rechecks)) data.bp_rechecks.slice(0, 2).forEach((r, i) => assertVitalsPossible(r || {}, `Re-check #${i + 1}: `));
  const tr = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  const d = data || {};
  const sys = toIntOrNull(d.bp_systolic), dia = toIntOrNull(d.bp_diastolic), hr = toIntOrNull(d.heart_rate);
  const glu = toIntOrNull(d.glucose), resp = toIntOrNull(d.respiration);
  // Only treat this as a vitals write when at least one vitals key is present, so
  // a review-only or blood-thinner-only save never nulls out previously recorded
  // vitals (or reassigns vitals_by/vitals_at to the wrong actor).
  const hasVitals = ['bp_systolic', 'bp_diastolic', 'heart_rate', 'glucose', 'respiration'].some((k) => Object.prototype.hasOwnProperty.call(d, k));
  // Blood-thinner confirmation is optional and only written when the key is
  // present, so a plain vitals save never clears a previously recorded answer.
  const hasBT = Object.prototype.hasOwnProperty.call(d, 'blood_thinner');
  const bt = hasBT ? (d.blood_thinner || null) : null;
  const btd = hasBT ? (d.blood_thinner_detail || null) : null;
  if (!tr) {
    db.prepare(`INSERT INTO triage (patient_id, status, bp_systolic, bp_diastolic, heart_rate, glucose, respiration, vitals_by, vitals_at, blood_thinner, blood_thinner_detail)
                VALUES (?, 'waiting', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(patientId, sys, dia, hr, glu, resp, hasVitals && actor ? actor.id : null, hasVitals ? now() : null, bt, btd);
  } else {
    if (hasVitals) {
      db.prepare('UPDATE triage SET bp_systolic=?, bp_diastolic=?, heart_rate=?, glucose=?, respiration=?, vitals_by=?, vitals_at=? WHERE patient_id=?')
        .run(sys, dia, hr, glu, resp, actor ? actor.id : null, now(), patientId);
    }
    if (hasBT) db.prepare('UPDATE triage SET blood_thinner=?, blood_thinner_detail=? WHERE patient_id=?').run(bt, btd, patientId);
  }
  // v1.2.0: the EMT's yes/no confirmations, stored only when at least one answer
  // is present so a blank/plain save never wipes a previously filled review.
  // No screen sends them since v0.0.15 (Vitals reviews the whole history
  // instead); the column, its sync and the older records' answers all stay.
  if (Object.prototype.hasOwnProperty.call(d, 'emt_review') && d.emt_review && typeof d.emt_review === 'object' && Object.keys(d.emt_review).length) {
    db.prepare('UPDATE triage SET emt_review=? WHERE patient_id=?').run(JSON.stringify(d.emt_review), patientId);
  }
  // Up to 2 additional BP re-checks (only written when the key is present, so a
  // plain save never wipes them). Each keeps only the vitals fields.
  if (Object.prototype.hasOwnProperty.call(d, 'bp_rechecks') && Array.isArray(d.bp_rechecks)) {
    const cleaned = d.bp_rechecks
      .map((r) => ({ bp_systolic: toIntOrNull(r.bp_systolic), bp_diastolic: toIntOrNull(r.bp_diastolic), heart_rate: toIntOrNull(r.heart_rate) }))
      .filter((r) => r.bp_systolic != null || r.bp_diastolic != null || r.heart_rate != null)
      .slice(0, 2);
    db.prepare('UPDATE triage SET bp_rechecks=? WHERE patient_id=?').run(JSON.stringify(cleaned), patientId);
  }
  audit(actor, 'vitals', 'patient', patientId, `${sys == null ? '—' : sys}/${dia == null ? '—' : dia} HR ${hr == null ? '—' : hr}${hasBT ? ' · thinner:' + (bt || 'no') : ''}`);
  return getPatient(patientId);
}

// v1.0.9: the EMT station sends the patient onward after vitals — to the
// dentist, the hygienist, or both. This is what moves a patient into the
// treatment queues (patients.status 'triaged' is the legacy value the doctor
// and dashboard queues already key on, so routing reuses it).
const ROUTES = ['dentist', 'hygienist', 'both'];
// v1.5.24: vitals are a hard gate. A patient cannot reach a treatment chair
// without a blood pressure or pulse on file — the reading is what tells the
// dentist whether it is safe to give anaesthetic or extract, so a visit that
// skips it is not safe to treat. Enforced here rather than in the UI so every
// path (EMT station, admin override, sync) obeys the same rule.
function hasVitalsRecorded(patientId) {
  const tr = db.prepare('SELECT bp_systolic, heart_rate FROM triage WHERE patient_id = ?').get(patientId);
  return !!(tr && (tr.bp_systolic != null || tr.heart_rate != null));
}
function requireVitals(patientId) {
  if (!hasVitalsRecorded(patientId)) {
    throw new Error('Record a blood pressure or pulse first — vitals are needed before Dental Triage or the hygienist.');
  }
}
// v0.0.26: a walk-in registered at the check-in screen gives only the basics
// there (demographics.health_questions === 'vitals'), and the nurse asks the
// medical and dental questions at Vitals. What is still unasked: 'medical',
// 'dental', or null when nothing is (and for every other patient — the
// pre-registered answer the questionnaire themselves on the online form).
function healthQuestionsParts(p) {
  const obj = (v) => (typeof v === 'string' ? safeJson(v, {}) : v) || {};
  const demo = obj(p && p.demographics);
  if (demo.health_questions !== 'vitals') return null;
  const ML = require('./medicalLabels');
  const dental = obj(p.dental_history);
  return {
    medical: !ML.firstMissingMedical(obj(p.medical_history)),
    dental: !(blank(dental.prior_dentist) || DENTAL_ANSWER_KEYS.some((k) => blank(dental[k]))),
  };
}
function healthQuestionsGap(p) {
  const parts = healthQuestionsParts(p);
  if (!parts) return null;
  return !parts.medical ? 'medical' : !parts.dental ? 'dental' : null;
}
const HEALTH_GAP_MSG = {
  medical: 'Ask the patient the health questions first: the medical history is not done yet. Use "Ask now" under Health questions.',
  dental: 'Ask the patient the health questions first: the dental history is not done yet. Use "Ask now" under Health questions.',
};
// Leaving Vitals needs the health questions asked — the dentist and the
// hygienist read allergies, medicines and conditions from them.
function requireHealthQuestions(patientId) {
  const p = db.prepare('SELECT status, demographics, medical_history, dental_history FROM patients WHERE id = ?').get(patientId);
  if (!p || p.status !== 'checked_in') return;
  const gap = healthQuestionsGap(p);
  if (gap) throw new Error(HEALTH_GAP_MSG[gap]);
}
function routePatient(actor, patientId, route) {
  if (!ROUTES.includes(route)) throw new Error('Choose where the patient goes next: Dental Triage, the hygienist, or both.');
  // The cleaning station may route, but only for its one hand-off: "Transfer
  // to Dental Triage" when a patient needs restorative work. Choosing a
  // patient's station is the vitals station's job.
  if (actor && actor.role === 'hygienist') {
    if (route !== 'dentist') throw new Error('From the cleaning station a patient can only be sent to Dental Triage.');
    const at = db.prepare('SELECT route FROM triage WHERE patient_id = ?').get(patientId);
    if (!at || !['hygienist', 'both'].includes(at.route)) throw new Error('Only a patient at the cleaning station can be transferred from it.');
  }
  // A signed-off record is not re-routed from a station; an administrator's
  // move (Management) is how a finished patient is sent somewhere again.
  assertNotLocked(actor, patientId);
  requireVitals(patientId);
  requireHealthQuestions(patientId);
  const tr = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  // The router's name is written with the id. It used to be left alone, so a
  // name that arrived by sync from the FIRST routing kept naming that person
  // after anyone else re-routed the patient.
  const byName = (actor && actor.full_name) || null;
  if (!tr) {
    db.prepare(`INSERT INTO triage (patient_id, status, route, routed_by, routed_at, routed_by_name, emt_signed_off)
                VALUES (?, 'ready', ?, ?, ?, ?, 1)`).run(patientId, route, actor ? actor.id : null, now(), byName);
  } else {
    // A patient already examined (waiting for a chair, in treatment, or done)
    // keeps that clinical state when they are only being re-routed — a
    // transfer to the hygienist is not a return to the start of the queue.
    db.prepare(`UPDATE triage SET route=?, routed_by=?, routed_at=?, routed_by_name=?, emt_signed_off=1,
                  status = CASE WHEN status IN ('completed','in_treatment','treatment_waiting') THEN status ELSE 'ready' END
                WHERE patient_id=?`).run(route, actor ? actor.id : null, now(), byName, patientId);
  }
  // Routing IS the EMT sign-off: it moves the patient out of the vitals queue and
  // into the chosen clinical queue (checked_in -> triaged). Re-routing later
  // (dentist <-> hygienist transfer) keeps whatever clinical status they're in.
  db.prepare("UPDATE patients SET status='triaged', updated_at=? WHERE id=? AND status='checked_in'").run(now(), patientId);
  audit(actor, 'route', 'patient', patientId, route);
  return getPatient(patientId);
}

// What still stands between this patient and being seen: the consents their
// visit needs, and a station to send them to. Used by the front desk's arrivals
// list and by confirmArrival below, so the screen and the guard can never
// disagree about what is missing.
function arrivalReadiness(patientId) {
  const p = db.prepare('SELECT id, dental_history, arrived_at FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  const dental = safeJson(p.dental_history, {}) || {};
  const consents = db.prepare('SELECT type, signature_png FROM consents WHERE patient_id = ?').all(patientId);
  // A consent counts only when it carries an actual signature — an unsigned row
  // is a form that was opened, not a consent that was given.
  const signed = (type) => consents.some((c) => c.type === type && String(c.signature_png || '').trim().length > 0);
  const tr = db.prepare('SELECT route FROM triage WHERE patient_id = ?').get(patientId);
  const needsSurgery = visitNeedsSurgeryConsent(dental.visit_type);
  const route = (tr && tr.route) || routeFromVisitType(dental.visit_type) || null;
  return {
    patient_id: patientId,
    visit_type: dental.visit_type || null,
    general_signed: signed('general'),
    needs_surgery_consent: needsSurgery,
    surgery_signed: needsSurgery ? signed('oral_surgery') : true,
    route,
    arrived_at: p.arrived_at || null,
    get ready() { return this.general_signed && this.surgery_signed && !!this.route; },
  };
}

// The front desk marking a patient as physically present and ready to be seen.
// Deliberately refuses when a required consent is unsigned or no station is
// assigned — this is the last checkpoint before a patient enters clinical care.
function confirmArrival(actor, patientId, opts = {}) {
  const r = arrivalReadiness(patientId);
  const route = ['dentist', 'hygienist'].includes(opts.route) ? opts.route : r.route;
  if (!r.general_signed) throw new Error('The general consent has not been signed yet. Have the patient sign it before sending them through.');
  if (!r.surgery_signed) throw new Error('This patient is here for an extraction, so the Oral Surgery consent must be signed too.');
  if (!route) throw new Error('Choose which station this patient goes to: Dental Triage or the hygienist.');
  const tr = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  if (!tr) {
    // Seed the complaint the same way check-in does. Without it the whole
    // pre-registered cohort reaches the provider queues showing "—", because
    // dental_history.reason no longer exists to fall back on.
    const dh = safeJson(db.prepare('SELECT dental_history FROM patients WHERE id = ?').get(patientId).dental_history, {});
    db.prepare("INSERT INTO triage (patient_id, complaint, status, route) VALUES (?,?, 'waiting', ?)")
      .run(patientId, dh.reason || VISIT_COMPLAINT[String(dh.visit_type || '')] || null, route);
  }
  else db.prepare('UPDATE triage SET route = ? WHERE patient_id = ?').run(route, patientId);
  // Presence only — they still go to vitals next. This does NOT skip a station.
  db.prepare('UPDATE patients SET arrived_at = ?, arrived_by_name = ?, updated_at = ? WHERE id = ?')
    .run(now(), (actor && actor.full_name) || null, now(), patientId);
  audit(actor, 'arrive', 'patient', patientId, route);
  return getPatient(patientId);
}

// A consent completed chairside for an EXISTING patient — e.g. the dentist has the
// patient sign the oral-surgery consent at the chair (capturing the tooth numbers
// at the same time), or captures a general consent the intake missed. The front
// desk takes one here too, for a patient who reached Arrivals without it.
function addPatientConsent(actor, patientId, consent) {
  const p = db.prepare('SELECT id FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  assertNotLocked(actor, patientId);
  const c = consent || {};
  if (c.type !== 'general' && c.type !== 'oral_surgery') throw new Error('Unknown consent type.');
  // The desk and the vitals station take the patient's signature and nothing
  // else: no consent without the signature image, and no tooth numbers, which
  // the provider records at the chair.
  if (actor && actor.role !== 'admin' && actor.role !== 'doctor') {
    if (!/^data:image\//.test(String(c.signature_png || ''))) throw new Error('The consent needs the patient’s signature — drawn, or with their typed name.');
    if (c.tooth_numbers != null && String(c.tooth_numbers).trim()) throw new Error('Tooth numbers are recorded by the provider at the chair.');
  }
  const teeth = c.tooth_numbers != null && String(c.tooth_numbers).trim() ? String(c.tooth_numbers).trim() : null;
  db.prepare(
    `INSERT INTO consents (patient_id, type, version, language, signer_name, relationship, signature_png, signed_at, tooth_numbers, amended_by, amended_at, deemed_consent, signature_method)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    patientId, c.type, c.version || `${c.type}-${c.language || 'en'}-chairside-v1`, c.language || 'en',
    c.signer_name || '', c.relationship || '', c.signature_png || '', c.signed_at || now(),
    teeth, teeth ? (actor ? actor.full_name : null) : null, teeth ? now() : null,
    c.deemed_consent === 'yes' || c.deemed_consent === 'no' ? c.deemed_consent : null,
    ['draw', 'type', 'generate'].includes(c.signature_method) ? c.signature_method : null
  );
  audit(actor, 'consent_add', 'patient', patientId, c.type + (teeth ? ' · teeth ' + teeth : ''));
  return getPatient(patientId);
}

// Signing a finished visit that was completed to "sign later": the provider's
// name and signature, and nothing else. A full chart save would move the
// patient — a progress save puts them back in treatment, a completion back in
// the check-out queue with a new completion time, and the hygienist's station
// refuses any save once they are checked out — so signing later had no way to
// happen. The visit, its completion and the patient's place stay as they are.
function signTreatment(actor, patientId, { provider_name, provider_signature } = {}) {
  const p = db.prepare('SELECT status FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('There is no treatment record to sign.');
  if (p.status !== 'completed' && p.status !== 'dismissed') throw new Error('Only a finished visit is signed this way — finish the visit from the chart.');
  const t = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(patientId);
  if (!t) throw new Error('There is no treatment record to sign.');
  if (t.locked) throw new Error('This record is signed off and locked.');
  const name = String(provider_name || '').trim();
  const sig = String(provider_signature || '');
  if (!name) throw new Error('Enter the provider’s printed name — a treatment note has to say who provided the care.');
  if (!/^data:image\//.test(sig)) throw new Error('Sign in the signature box first.');
  db.prepare('UPDATE treatments SET provider_name = ?, provider_signature = ? WHERE patient_id = ?').run(name, sig, patientId);
  db.prepare('UPDATE patients SET updated_at = ? WHERE id = ?').run(now(), patientId);
  audit(actor, 'treatment_sign', 'patient', patientId, name);
  return getPatient(patientId);
}

// Doctor adds tooth number(s) to an oral-surgery consent AFTER the patient signed.
function updateConsentTeeth(actor, consentId, toothNumbers) {
  const c = db.prepare("SELECT * FROM consents WHERE id = ? AND type = 'oral_surgery'").get(consentId);
  if (!c) throw new Error('Oral surgery consent not found.');
  assertNotLocked(actor, c.patient_id);
  db.prepare('UPDATE consents SET tooth_numbers=?, amended_by=?, amended_at=? WHERE id=?')
    .run(String(toothNumbers || '').trim(), actor ? actor.full_name : null, now(), consentId);
  audit(actor, 'consent_teeth', 'patient', c.patient_id, String(toothNumbers || ''));
  return getPatient(c.patient_id);
}

// Whether a patient's visit is finished: marked complete at a chair, or
// signed off and locked.
function visitFinished(p) {
  return p.status === 'completed' || isRecordLocked(p.id);
}

// Checkout staff dismiss a patient — only after the provider has signed off.
function dismissPatient(actor, id, opts = {}) {
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  // v1.2.1: patients move through the stations freely — check-out no longer
  // requires the provider to have signed off and LOCKED the record. We only
  // guard the obvious cases so nobody is dismissed before they've been seen.
  if (p.status === 'dismissed') throw new Error('Patient is already checked out.');
  if (p.status === 'checked_in') throw new Error('Patient still needs vitals from the EMT/nurse before check-out.');
  // A patient can leave before their visit is finished — tired of waiting for
  // a chair, feeling unwell — but the desk says so, and why. The check-out
  // confirmation used to say their "treatment and notes are complete", and the
  // Dashboard and the clinic's totals counted the visit as finished.
  const finished = visitFinished(p);
  const reason = String((opts && opts.reason) || '').trim().slice(0, 300);
  if (!finished && !reason) throw new Error('This patient’s visit is not finished. Say why they are leaving before checking them out.');
  db.prepare("UPDATE patients SET status='dismissed', dismissed_by=?, dismissed_at=?, left_early_reason=?, updated_at=? WHERE id=?")
    .run(actor ? actor.id : null, now(), finished ? null : reason, now(), id);
  audit(actor, 'dismiss', 'patient', id, `${p.first_name} ${p.last_name}`.trim() + (finished ? '' : ` · left before the visit was finished: ${reason}`));
  return getPatient(id);
}

// v1.4.0: admin management override — move a patient to any stage regardless of
// the normal flow (send back to vitals, re-route, re-open a finished record so it
// can be edited again, or check them out). Admin-only via the IPC role matrix.
// Where an admin can move a patient, forwards or back. 'checkin' and 'emt' walk
// the patient BACK up the flow; the rest move them on.
// 'dentist' is the Dental Triage station (the stored route key never changed);
// 'treatment_waiting' parks the patient in the queue for a treatment chair.
const MOVE_TARGETS = ['checkin', 'emt', 'dentist', 'treatment_waiting', 'hygienist', 'reopen', 'dismiss'];
// Leaving the Treatment Waiting stage by any route but treatment itself.
const CLEAR_WAITING_SQL = 'treatment_waiting_at=NULL, treatment_waiting_by=NULL, treatment_waiting_by_name=NULL';
// How a move that unlocks a signed-off record names itself in the lock trail.
const MOVE_LABELS = { checkin: 'back to check-in', emt: 'back to vitals', treatment_waiting: 'to Treatment waiting', reopen: 're-open' };
function adminMovePatient(actor, id, target) {
  if (!MOVE_TARGETS.includes(target)) throw new Error('Unknown move target.');
  const p = db.prepare('SELECT * FROM patients WHERE id = ?').get(id);
  if (!p) throw new Error('Patient not found.');
  // Moving TO a treatment chair still obeys the vitals gate, so an override
  // can't quietly walk a patient past the vitals station.
  if (target === 'dentist' && p.status === 'treatment_waiting') {
    // Sending a waiting patient to Dental Triage means "examine them again", so
    // they go back into the triage queue rather than keeping their place in
    // the queue for a chair. Everyone else keeps their clinical status, as a
    // re-route always has.
    routePatient(actor, id, 'dentist');
    db.prepare(`UPDATE triage SET status='ready', ${CLEAR_WAITING_SQL} WHERE patient_id=?`).run(id);
    db.prepare("UPDATE patients SET status='triaged', updated_at=? WHERE id=?").run(now(), id);
    audit(actor, 'admin_move', 'patient', id, target);
    return getPatient(id);
  }
  if (target === 'dentist' || target === 'hygienist') return routePatient(actor, id, target);
  if (target === 'treatment_waiting') {
    // Treatment Waiting is a Dental Triage queue. A patient the EMT never
    // signed off there is routed first, which also enforces the vitals gate.
    requireVitals(id);
    const tr = db.prepare('SELECT route, emt_signed_off FROM triage WHERE patient_id = ?').get(id);
    if (!tr || !tr.emt_signed_off || !(tr.route === 'dentist' || tr.route === 'both')) {
      routePatient(actor, id, tr && tr.route === 'both' ? 'both' : 'dentist');
    }
    // From check-out back to a chair: the visit is open again, like a re-open.
    db.prepare('UPDATE patients SET dismissed_by=NULL, dismissed_by_name=NULL, dismissed_at=NULL, left_early_reason=NULL WHERE id=?').run(id);
    liftLock(actor, id, 'Admin move: ' + MOVE_LABELS[target]);
    markTreatmentWaiting(actor, id);
    audit(actor, 'admin_move', 'patient', id, target);
    return getPatient(id);
  }
  if (target === 'checkin') {
    // All the way back to the front desk: they are no longer confirmed present,
    // no longer signed off by the EMT, and no longer assigned onward. Recorded
    // vitals are kept — they are clinical facts, not workflow state — so the
    // patient reappears in the arrivals list and the vitals queue.
    db.prepare(`UPDATE patients SET status='checked_in', arrived_at=NULL, arrived_by_name=NULL,
                  dismissed_by=NULL, dismissed_by_name=NULL, dismissed_at=NULL, left_early_reason=NULL, updated_at=? WHERE id=?`).run(now(), id);
    db.prepare(`UPDATE triage SET route=NULL, routed_by=NULL, routed_at=NULL, routed_by_name=NULL, emt_signed_off=0,
                  status='waiting', ${CLEAR_WAITING_SQL} WHERE patient_id=?`).run(id);
    liftLock(actor, id, 'Admin move: ' + MOVE_LABELS[target]);
  } else if (target === 'emt') {
    // Back to the vitals queue: undo the EMT sign-off that sent them onward, so
    // they are genuinely waiting to be seen again rather than sitting in a
    // treatment queue with a 'checked_in' label.
    db.prepare(`UPDATE patients SET status='checked_in', dismissed_by=NULL, dismissed_by_name=NULL,
                  dismissed_at=NULL, left_early_reason=NULL, updated_at=? WHERE id=?`).run(now(), id);
    db.prepare(`UPDATE triage SET routed_at=NULL, emt_signed_off=0,
                  status='waiting', ${CLEAR_WAITING_SQL} WHERE patient_id=?`).run(id);
    liftLock(actor, id, 'Admin move: ' + MOVE_LABELS[target]);
  } else if (target === 'reopen') {
    // Bring a completed OR dismissed patient back into treatment and unlock the
    // record so it can be edited again (clears any dismissal).
    db.prepare("UPDATE patients SET status='in_treatment', dismissed_by=NULL, dismissed_by_name=NULL, dismissed_at=NULL, left_early_reason=NULL, updated_at=? WHERE id=?").run(now(), id);
    liftLock(actor, id, 'Admin move: ' + MOVE_LABELS[target]);
    db.prepare("UPDATE triage SET status='in_treatment' WHERE patient_id=? AND status IN ('completed','treatment_waiting')").run(id);
    db.prepare(`UPDATE triage SET ${CLEAR_WAITING_SQL} WHERE patient_id=?`).run(id);
  } else if (target === 'dismiss') {
    // Admin override: check a patient out from any stage — said for what it
    // is when the visit was not finished.
    const before = db.prepare('SELECT id, status FROM patients WHERE id = ?').get(id);
    const early = before && before.status !== 'dismissed' && !visitFinished(before)
      ? `Checked out from Management by ${(actor && actor.full_name) || 'an administrator'}` : null;
    db.prepare("UPDATE patients SET status='dismissed', dismissed_by=?, dismissed_at=?, left_early_reason=COALESCE(?, left_early_reason), updated_at=? WHERE id=?")
      .run(actor ? actor.id : null, now(), early, now(), id);
  }
  audit(actor, 'admin_move', 'patient', id, target);
  return getPatient(id);
}

// Per-patient action log (who did what, when) — for the accountability views.
function patientAudit(id) {
  return db.prepare(
    "SELECT user_name, action, entity, detail, created_at FROM audit_log WHERE entity = 'patient' AND entity_id = ? ORDER BY id DESC LIMIT 100"
  ).all(id);
}

// Whether the record here was unlocked after everything the patient's file
// knows of its sign-off — completion, lock, unlock — so the file was written
// before that unlock and is the older copy.
function unlockedSinceFile(here, portable) {
  if (!here || !here.unlocked_at) return false;
  const ft = portable.treatment || {};
  const lk = portable.lock || {};
  const u = Date.parse(here.unlocked_at);
  const seen = [ft.unlocked_at, lk.unlocked_at, ft.locked_at, lk.locked_at, ft.completed_at]
    .map((x) => Date.parse(x || '')).filter(Number.isFinite);
  return Number.isFinite(u) && !seen.some((x) => x >= u);
}
// Two lock trails as one: every entry either trail holds, once, in time order.
// The trail says who unlocked a signed-off record and why, so an import must
// never drop an entry this laptop holds by replacing the trail with the file's.
function mergeLockTrails(here, file) {
  const out = [];
  const seen = new Set();
  for (const e of [...here, ...file]) {
    if (!e || typeof e !== 'object') continue;
    const key = [e.action, e.at, e.by || ''].join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  const at = (e) => { const x = Date.parse(e.at || ''); return Number.isFinite(x) ? x : Infinity; };
  return out.map((e, i) => [e, i]).sort((a, b) => (at(a[0]) - at(b[0])) || (a[1] - b[1])).map(([e]) => e);
}

// USB import: upsert a portable patient record (match by id, else name+dob+event).
// Returns the patient; `import_skipped` says why nothing was taken from the
// file when the record here is newer than it (see below), so the USB upload
// can say how many files it skipped rather than counting them as uploaded.
function importPatientFromPortable(actor, portable) {
  if (!portable || !portable.first_name) throw new Error('Invalid patient file.');
  const evId = Number(getSetting('active_event_id'));
  let existing = portable.id ? db.prepare('SELECT * FROM patients WHERE id = ?').get(portable.id) : null;
  if (!existing) {
    existing = db.prepare('SELECT * FROM patients WHERE lower(first_name)=lower(?) AND lower(last_name)=lower(?) AND (dob = ? OR ? IS NULL) ORDER BY created_at DESC')
      .get(portable.first_name, portable.last_name, portable.dob, portable.dob);
  }
  let pid;
  let trailHere = [];
  if (existing) {
    pid = existing.id;
    // The record here has been signed off and locked since the patient's file
    // was written, so the file is the older copy. Replaying it used to rewrite
    // the history and the triage row and then fail at the treatment step,
    // leaving half an import behind with no message. Nothing is taken from it.
    // The same holds for a record an administrator unlocked here after the
    // file was written — one being amended, or one the file would lock again
    // with what it held at sign-off: replaying the file silently reverted the
    // amendment and re-locked the record.
    const here = db.prepare('SELECT locked, unlocked_at, completed_at, lock_history FROM treatments WHERE patient_id = ?').get(pid);
    const fileTx = portable.treatment || {};
    const skip = isRecordLocked(pid) ? 'the record here is signed off and locked'
      : ((isAmending(here, existing.status) || fileTx.locked) && unlockedSinceFile(here, portable))
        ? 'the record here was unlocked after this file was written' : null;
    if (skip) {
      audit(actor, 'usb_import', 'patient', pid, 'skipped: ' + skip);
      return { ...getPatient(pid), import_skipped: skip };
    }
    trailHere = lockHistoryOf(here);
    updatePatient(actor, pid, {
      language: portable.language, first_name: portable.first_name, last_name: portable.last_name,
      dob: portable.dob, gender: portable.gender, phone: portable.phone, email: portable.email,
      demographics: portable.demographics, medical_history: portable.medical_history, dental_history: portable.dental_history,
    });
  } else {
    const created = createPatient(actor, portable, { transfer: true });
    pid = created.id;
    (portable.consents || []).forEach((c) => addConsent(pid, c));
  }
  // Triage, treatment, vitals, x-rays from the portable file.
  if (portable.triage) saveTriage(actor, pid, portable.triage, { replay: true });
  if (portable.treatment) {
    // Preserve the treatment's completion state on import: a locked record stays
    // locked, a completed-but-unlocked record stays completed (v1.2.1 "Mark visit
    // complete"), and only a genuinely in-progress record imports as such —
    // otherwise USB checkout silently reverted completed visits to in_treatment.
    const t = portable.treatment;
    const waiting = portable.status === 'treatment_waiting';
    const mode = t.locked ? 'lock' : (t.completed_at ? 'complete' : (waiting ? 'waiting' : false));
    saveTreatment(actor, pid, t, mode);
    // A locked record keeps the sign-off it carries — who locked it, when, and
    // its lock trail — rather than being stamped as locked by whoever ran the
    // import. A file from before those existed falls back to its completion.
    if (t.locked) {
      const lk = portable.lock || {};
      const lockedAt = t.locked_at || lk.locked_at || t.completed_at || null;
      const lockedBy = t.locked_by_name || lk.locked_by_name || portable.completed_by_name || null;
      // The file's own trail; an older file without one gets the single lock it
      // does evidence, rather than one naming whoever ran the import. Merged
      // with the trail this laptop held before the import (not the entry the
      // import's own save just added), so an unlock recorded here survives.
      const hist = Array.isArray(t.lock_history) && t.lock_history.length
        ? t.lock_history : [{ action: 'lock', at: lockedAt, by: lockedBy }];
      db.prepare('UPDATE treatments SET locked_at = COALESCE(?, locked_at), locked_by_name = COALESCE(?, locked_by_name), lock_history = ? WHERE patient_id = ?')
        .run(lockedAt, lockedBy, JSON.stringify(mergeLockTrails(trailHere, hist)), pid);
    }
  } else if (portable.status === 'treatment_waiting') {
    // Parked for a chair with nothing charted yet — an admin can move a patient
    // there from Management without a treatment row. Without this they arrived
    // as 'checked_in', back at the front of the clinic.
    markTreatmentWaiting(actor, pid);
  }
  // The Treatment Waiting stamp says who examined the patient and parked them,
  // and when. It is carried over whatever happened since — still waiting, taken
  // into a chair, finished — because it is also what puts a patient in a chair
  // in the In treatment list rather than back in Dental Triage's, and it is
  // their stamp, not whoever ran the import. The id is local to the laptop the
  // file came from, so only the name travels.
  const ptr = portable.triage || {};
  if (ptr.treatment_waiting_at) {
    db.prepare('UPDATE triage SET treatment_waiting_at=?, treatment_waiting_by=NULL, treatment_waiting_by_name=? WHERE patient_id=?')
      .run(ptr.treatment_waiting_at, portable.treatment_waiting_by_name || ptr.treatment_waiting_by_name || null, pid);
  } else {
    // No stamp in the file. A file from this version that says so (the key is
    // there, empty) had the patient examined at Dental Triage without being
    // parked, or sent back to it; a patient back before the examination
    // ('triaged', or at the front desk) was never parked, whichever version
    // wrote the file. Either way a stamp left here would later file them in
    // the In treatment list instead of Dental Triage's. A file from an older
    // laptop, which knows nothing of the stage, leaves a stamp this laptop
    // holds for a patient past the examination alone.
    const st = (db.prepare('SELECT status FROM patients WHERE id = ?').get(pid) || {}).status;
    const saysNone = Object.prototype.hasOwnProperty.call(ptr, 'treatment_waiting_at');
    if (st !== 'treatment_waiting' && (saysNone || st === 'triaged' || st === 'checked_in')) {
      db.prepare(`UPDATE triage SET ${CLEAR_WAITING_SQL} WHERE patient_id=?`).run(pid);
    }
  }
  (portable.xrays || []).forEach((x) => { if (x.image_png) db.prepare('INSERT INTO xrays (patient_id, station, image_png, note, tooth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)').run(pid, x.station || null, x.image_png, x.note || null, x.tooth || null, x.created_at || now(), now()); });
  recountXrays(pid);
  audit(actor, 'usb_import', 'patient', pid, `${portable.first_name} ${portable.last_name}`.trim());
  return getPatient(pid);
}

// eventId: a numeric id, or 'all' to span every event, or omitted = active event.
function listPatients({ eventId, search } = {}) {
  const allEvents = eventId === 'all';
  const evId = allEvents ? null : (eventId || Number(getSetting('active_event_id')));
  let sql = 'SELECT p.*, e.name AS event_name FROM patients p JOIN events e ON e.id = p.event_id';
  const args = [];
  const where = [];
  if (!allEvents) { where.push('p.event_id = ?'); args.push(evId); }
  if (search) {
    where.push('(lower(p.first_name) LIKE ? OR lower(p.last_name) LIKE ? OR p.phone LIKE ? OR p.dob LIKE ?)');
    const s = `%${String(search).toLowerCase()}%`;
    args.push(s, s, `%${search}%`, `%${search}%`);
  }
  if (where.length) sql += ' WHERE ' + where.join(' AND ');
  sql += ' ORDER BY p.created_at DESC';
  return db.prepare(sql).all(...args).map((p) => {
    const pt = rowToPatient(p);
    const tr = db.prepare('SELECT status, complaint, flags, assigned_to, route, bp_systolic, bp_diastolic, heart_rate, blood_thinner, emt_signed_off, vitals_at, routed_at, treatment_waiting_at FROM triage WHERE patient_id = ?').get(p.id);
    const tx = db.prepare("SELECT locked, unlocked_at, completed_at, provider_name, cleaning, fillings, extractions, other_procedures, restorative, (provider_signature IS NOT NULL AND provider_signature != '') AS signed FROM treatments WHERE patient_id = ?").get(p.id);
    return {
      id: pt.id,
      first_name: pt.first_name,
      last_name: pt.last_name,
      dob: pt.dob,
      age: pt.age,
      gender: pt.gender,
      language: pt.language,
      status: pt.status,
      created_at: pt.created_at,
      event_id: p.event_id,
      event_name: p.event_name,
      email: pt.email || (pt.demographics && pt.demographics.email) || null,
      phone: pt.phone || null,
      triage_status: tr ? tr.status : null,
      complaint: tr ? tr.complaint : null,
      flags: tr ? safeJson(tr.flags, []) : [],
      assigned_to: tr ? tr.assigned_to : null,
      route: tr ? tr.route : null,
      has_vitals: !!(tr && (tr.bp_systolic != null || tr.heart_rate != null)),
      // v0.0.24: what the patient needs at a treatment chair this visit, from
      // the plan Dental Triage made — the Treatment Waiting list's category,
      // so an oral surgeon can take only the extractions without opening
      // each chart.
      needs: treatmentNeeds(tx),
      preregistered: !!(pt.demographics && pt.demographics.preregistered),
      // v0.0.24: the arrival time chosen on the online form ('2026-12-05T09:00'),
      // when the event has time slots.
      prereg_slot: pt.demographics && typeof pt.demographics.prereg_slot === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(pt.demographics.prereg_slot)
        ? pt.demographics.prereg_slot : null,
      // v1.5.24: front-desk arrival state — confirmed present, and whether the
      // consents this visit needs are actually signed.
      arrived_at: p.arrived_at || null,
      visit_type: (pt.dental_history && pt.dental_history.visit_type) || null,
      // v0.0.26: a walk-in whose health questions the nurse still has to ask
      // at Vitals ('medical' or 'dental'), or null.
      health_pending: pt.status === 'checked_in' ? healthQuestionsGap(pt) : null,
      health_at_vitals: !!(pt.demographics && pt.demographics.health_questions === 'vitals'),
      ...(() => {
        // Which consents are still unsigned, so the desk's "Sign consent" asks
        // for exactly those.
        try {
          const r = arrivalReadiness(p.id);
          const missing = [r.general_signed ? null : 'general', r.surgery_signed ? null : 'oral_surgery'].filter(Boolean);
          return { consents_ok: !missing.length, consents_missing: missing };
        } catch { return { consents_ok: false, consents_missing: [] }; }
      })(),
      // Stage timestamps for the live board's "total time" + "time at stage" tags.
      vitals_at: tr ? tr.vitals_at : null,
      routed_at: tr ? tr.routed_at : null,
      // When Dental Triage parked the patient for a treatment chair. Also what
      // separates "in treatment at the chair" from "in progress at triage" on
      // the queues and the board, since both are status in_treatment.
      treatment_waiting_at: tr ? tr.treatment_waiting_at : null,
      dismissed_at: pt.dismissed_at || null,
      left_early_reason: pt.left_early_reason || null,
      // A finished visit nobody has signed off ("Complete — sign later"):
      // the Dashboard and check-out say so until someone signs it.
      unsigned: (pt.status === 'completed' || pt.status === 'dismissed') && !pt.left_early_reason && !!tx && !tx.signed,
      emt_signed_off: !!(tr && tr.emt_signed_off),
      blood_thinner: tr ? tr.blood_thinner : null,
      // Reconciled thinner signal so the QUEUES can't understate the risk: true if
      // the EMT confirmed it, OR a thinner is in the med list, OR the patient
      // self-reported the condition at check-in. Queue pills read this.
      on_thinner: (tr && tr.blood_thinner === 'yes') || detectsBloodThinner(pt.medical_history),
      // The record lock, so a list (Management) can show and act on it without
      // opening every chart. `amending`: unlocked by an administrator after the
      // visit was finished — the same test the chart and the save use.
      // `lockable`: an administrator's Lock would be accepted (canLockRecord).
      locked: !!(tx && tx.locked),
      amending: isAmending(tx, pt.status),
      lockable: canLockRecord(tx, pt.status),
      // A cleaning is on the chart (the report's own rule, didCleaning) —
      // whoever put it there: the hygienist's save, or Dental Triage charting
      // one as planned. The row cannot tell which, so this says "on the
      // chart", never "done". The hygienist's queue marks a patient waiting
      // for a treatment chair with it, as something to check before starting:
      // finishing their cleaning leaves them waiting, and in that queue.
      cleaning_on_chart: didCleaning(tx),
      // v0.0.26: when the visit was finished — how long check-out's queue
      // has waited.
      completed_at: tx ? tx.completed_at || null : null,
    };
  });
}

// Backend mirror of the renderer's blood-thinner detection (medFlags.js), used so
// listPatients can expose a reconciled on_thinner to the queue views (which don't
// carry the full medical history). Keep this list in sync with medFlags.js.
const BLOOD_THINNER_MEDS = [
  'eliquis', 'apixaban', 'warfarin', 'coumadin', 'xarelto', 'rivaroxaban', 'plavix', 'clopidogrel',
  'pradaxa', 'dabigatran', 'aspirin', 'asa', 'heparin', 'lovenox', 'enoxaparin', 'brilinta',
  'ticagrelor', 'effient', 'prasugrel', 'savaysa', 'edoxaban', 'aggrenox', 'pletal', 'cilostazol',
];
function detectsBloodThinner(mh) {
  const m = mh || {};
  const medHit = ((m.medications) || []).some((x) => {
    const n = (x && x.name ? x.name : '').toLowerCase();
    return n && BLOOD_THINNER_MEDS.some((b) => n.split(/[^a-z]+/).includes(b) || n.includes(b));
  });
  const condHit = ((m.conditions) || []).some((k) => k === 'blood_thinners' || k === 'bleeding');
  return medHit || condHit;
}

// Returning-patient lookup across ALL events.
function searchAllPatients(term) {
  const s = `%${String(term || '').toLowerCase()}%`;
  return db.prepare(
    `SELECT p.*, e.name AS event_name FROM patients p
     JOIN events e ON e.id = p.event_id
     WHERE lower(p.first_name) LIKE ? OR lower(p.last_name) LIKE ? OR p.phone LIKE ? OR p.dob LIKE ?
     ORDER BY p.created_at DESC LIMIT 50`
  ).all(s, s, `%${term}%`, `%${term}%`).map((p) => ({
    id: p.id,
    first_name: p.first_name,
    last_name: p.last_name,
    dob: p.dob,
    age: ageFromDob(p.dob),
    phone: p.phone,
    event_name: p.event_name,
    created_at: p.created_at,
  }));
}

/* ------------------------------------------------------------------ */
/*  Triage                                                             */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  Supplies                                                           */
/* ------------------------------------------------------------------ */

const MOVE_REASONS = ['received', 'used', 'wasted', 'adjusted'];

/**
 * Every item with what is on hand right now.
 *
 * On hand is SUMMED FROM THE MOVEMENTS, never stored. A stored count is a number
 * somebody edits, and once edited there is no way to answer how it got there or
 * where two hundred gloves went. Summing a ledger costs nothing at this size and
 * means a miscount is fixed by recording the correction, which is itself a
 * fact worth keeping.
 */
function listInventory({ eventId } = {}) {
  const evId = eventId === 'all' ? null : (eventId || Number(getSetting('active_event_id')) || null);
  const rows = db.prepare(`
    SELECT i.*,
           COALESCE((SELECT SUM(m.delta) FROM inventory_moves m WHERE m.item_id = i.id), 0) AS on_hand,
           COALESCE((SELECT -SUM(m.delta) FROM inventory_moves m
                      WHERE m.item_id = i.id AND m.delta < 0
                        AND (? IS NULL OR m.event_id = ?)), 0) AS used_here
      FROM inventory_items i
     ORDER BY i.active DESC, i.category, i.name
  `).all(evId, evId);
  return rows.map((r) => ({
    ...r,
    active: !!r.active,
    // Out is not the same as low, and a clinic reads them differently: low is a
    // note for the restock list, out is a problem on the floor right now.
    status: r.on_hand <= 0 ? 'out' : (r.par_level > 0 && r.on_hand <= r.par_level ? 'low' : 'ok'),
  }));
}

function getInventoryItem(id) {
  const r = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id);
  if (!r) return null;
  const onHand = db.prepare('SELECT COALESCE(SUM(delta),0) AS n FROM inventory_moves WHERE item_id = ?').get(id).n;
  const moves = db.prepare(`
    SELECT m.*, e.name AS event_name FROM inventory_moves m
      LEFT JOIN events e ON e.id = m.event_id
     WHERE m.item_id = ? ORDER BY m.created_at DESC, m.id DESC LIMIT 200
  `).all(id);
  return { ...r, active: !!r.active, on_hand: onHand, moves };
}

function saveInventoryItem(actor, data) {
  const d = data || {};
  const name = String(d.name || '').trim();
  if (!name) throw new Error('Give the item a name.');
  const par = Math.max(0, Math.round(Number(d.par_level) || 0));
  const fields = [name, String(d.category || '').trim() || null, String(d.unit || '').trim() || null,
                  par, d.active === false ? 0 : 1, String(d.notes || '').trim() || null];
  if (d.id) {
    db.prepare(`UPDATE inventory_items SET name=?, category=?, unit=?, par_level=?, active=?, notes=? WHERE id=?`)
      .run(...fields, d.id);
    audit(actor, 'inventory.item_update', 'inventory', d.id, name);
    return getInventoryItem(d.id);
  }
  const info = db.prepare(
    `INSERT INTO inventory_items (name, category, unit, par_level, active, notes, created_at) VALUES (?,?,?,?,?,?,?)`
  ).run(...fields, now());
  audit(actor, 'inventory.item_add', 'inventory', info.lastInsertRowid, name);
  return getInventoryItem(info.lastInsertRowid);
}

/**
 * Record stock moving.
 *
 * `delta` is signed by the CALLER, not inferred from the reason: a correction
 * ('adjusted') can go either way, and guessing the sign from a word is how a
 * count silently doubles. Receiving is positive, using and wasting are negative,
 * and the caller is expected to have got that right — which the UI enforces.
 */
function recordInventoryMove(actor, data) {
  const d = data || {};
  const item = db.prepare('SELECT id, name FROM inventory_items WHERE id = ?').get(d.item_id);
  if (!item) throw new Error('That item is not in the inventory.');
  const reason = MOVE_REASONS.includes(d.reason) ? d.reason : 'adjusted';
  const delta = Math.round(Number(d.delta) || 0);
  if (!delta) throw new Error('Enter how many.');
  // Stock received between clinics belongs to no event; anything used belongs to
  // the clinic it was used at, so consumption can be reported per clinic.
  const evId = reason === 'received' ? (d.event_id || null) : (d.event_id || Number(getSetting('active_event_id')) || null);
  db.prepare(
    `INSERT INTO inventory_moves (item_id, event_id, delta, reason, note, created_by, created_by_name, created_at)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(item.id, evId, delta, reason, String(d.note || '').trim() || null,
        actor ? actor.id : null, actor ? actor.full_name : null, now());
  audit(actor, 'inventory.move', 'inventory', item.id, `${reason} ${delta > 0 ? '+' : ''}${delta} ${item.name}`);
  return getInventoryItem(item.id);
}

function deleteInventoryItem(actor, id) {
  const item = db.prepare('SELECT * FROM inventory_items WHERE id = ?').get(id);
  if (!item) return { ok: true };
  // Tombstone the movements as well as the item: the cloud holds each row
  // separately, so an item deleted here would otherwise leave its ledger behind
  // and be rebuilt by the next pull.
  ensureUids();
  const tomb = db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
     VALUES (?,?,?,?,NULL,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at`
  );
  for (const m of db.prepare('SELECT uid, event_id FROM inventory_moves WHERE item_id = ?').all(id)) {
    if (m.uid) tomb.run(m.uid, 'inv_move', m.event_id ? uidOf('events', m.event_id) : null, stampNow(), now());
  }
  if (item.uid) tomb.run(item.uid, 'inv_item', null, stampNow(), now());
  db.prepare('DELETE FROM inventory_items WHERE id = ?').run(id);
  audit(actor, 'inventory.item_delete', 'inventory', id, item.name);
  return { ok: true };
}

/**
 * What the chair RECORDED using, as a cross-check against the ledger.
 *
 * Deliberately not an automatic decrement. A provider logging three carpules is
 * evidence, not an inventory transaction, and quietly moving stock on the back
 * of a clinical note means a corrected note silently corrupts the count. The
 * clinic sees both numbers and reconciles them.
 */
function inventoryChairUsage(eventId) {
  const evId = eventId === 'all' ? null : (eventId || Number(getSetting('active_event_id')) || null);
  const rows = db.prepare(`
    SELECT t.anesthetic FROM treatments t
      JOIN patients p ON p.id = t.patient_id
     WHERE (? IS NULL OR p.event_id = ?)
  `).all(evId, evId);
  const carps = {};
  for (const r of rows) {
    for (const a of safeJson(r.anesthetic, [])) {
      const agent = a && a.agent ? String(a.agent) : null;
      const n = Number(a && a.carps);
      if (!agent || !Number.isFinite(n) || n <= 0) continue;
      carps[agent] = (carps[agent] || 0) + n;
    }
  }
  return { carps };
}

/* ------------------------------------------------------------------ */
/*  Exit survey                                                        */
/* ------------------------------------------------------------------ */

/**
 * Save the patient's exit survey. One per patient, like triage and treatment,
 * so answering it twice corrects the record rather than double-counting the
 * household in a grant return.
 *
 * `declined` is a first-class answer, not an absence. A patient may refuse — it
 * is a voluntary survey attached to free care — and check-out must be able to
 * say "asked, declined" rather than leaving a row that looks like the question
 * was never put. Without it the only way past a required survey would be to
 * invent answers, which is worse than no data.
 *
 * Answers are stored as a blob of closed choices: {questionKey: value} for a
 * single-choice question, {questionKey: [values]} for select-all-that-apply.
 * Nothing free-text is accepted, so the survey carries no sentence a patient
 * could be identified by — which is what lets the aggregate live on past the
 * clinic's own records.
 */
// v0.0.24: a check-out survey's answers are added to the clinic's totals
// (survey_tallies), and the patient's row records only that it was answered —
// its version carries this mark, so a row answered that way is never opened
// again: its answers cannot be found, and a second Finish would count the
// patient twice.
const ANON_MARK = '+anon';
const isAnonSurvey = (row) => !!row && String(row.version || '').endsWith(ANON_MARK);
function saveExitSurvey(actor, patientId, data) {
  const pt = db.prepare('SELECT id, event_id FROM patients WHERE id = ?').get(patientId);
  if (!pt) throw new Error('Patient not found.');
  const d = data || {};
  const stage = d.stage === 'registration' ? 'registration' : 'exit';
  const declined = d.declined ? 1 : 0;
  // Keep only keys the survey actually defines, and only values those questions
  // offer. A renamed question or a hand-edited payload would otherwise put
  // answers in the blob that no report can ever explain.
  // A save replaces the answers to ITS OWN stage's questions and keeps the
  // rest. Since v0.0.15 check-out owns all 34, so a check-out Finish stores
  // exactly what was on the form — which was pre-filled with anything given at
  // registration by an older build, so nothing is lost that the patient did not
  // take off — and a check-out Decline clears every answer, as the patient was
  // told it would. 'registration' owns none and only ever adds to the blob. It
  // is written only by db.createPatient's in-process legacy path (how a
  // split-era record is rebuilt): the survey:save channel always saves 'exit',
  // and a split-era row from an old kiosk or the old online form arrives
  // through applyRemoteRows, which replaces the whole row last-writer-wins and
  // never comes through here. Nor does it add anything to a row the patient
  // declined at check-out — a decline withdraws every answer, and anything
  // added afterwards would be counted in the grant totals.
  const prior = db.prepare('SELECT answers, exit_status, version FROM exit_surveys WHERE patient_id = ?').get(patientId);
  if (stage === 'exit' && isAnonSurvey(prior) && prior.exit_status === 'completed') {
    throw new Error('This patient has answered the survey already. The answers were added to the clinic\'s totals, apart from the patient, so they cannot be opened or changed.');
  }
  const kept = prior ? safeJson(prior.answers, {}) : {};
  const exitDeclined = !!(prior && prior.exit_status === 'declined');
  const fresh = declined || (stage === 'registration' && exitDeclined) ? {} : sanitizeSurveyAnswers(d.answers);
  const stageKeys = new Set(STAGE_QUESTIONS[stage]);
  const answers = { ...kept };
  for (const k of stageKeys) delete answers[k];
  for (const [k, v] of Object.entries(fresh)) answers[k] = v;
  // Answered at check-out: the answers go to an anonymous row for the event,
  // and none stay on the patient's (v0.0.24). Older answers on this row —
  // given before 0.0.24 and shown for the patient to check — go with them.
  const anonymous = stage === 'exit' && !declined;
  const baseVersion = String(d.version || 'mmw-exit-v2').replace(/\+anon$/, '');
  const version = anonymous ? baseVersion + ANON_MARK : baseVersion;
  const language = d.language ? String(d.language) : null;
  const existing = db.prepare('SELECT id FROM exit_surveys WHERE patient_id = ?').get(patientId);
  const status = declined ? 'declined' : 'completed';
  const col = stage === 'registration' ? 'registration_status' : 'exit_status';
  const onRow = anonymous ? {} : answers;
  const write = db.transaction(() => {
  if (anonymous) addToSurveyTally(pt.event_id, answers);
  // `declined` stays the EXIT answer: it is what check-out gates on, so a
  // registration row from an older build that was skipped must not set it.
  if (existing) {
    db.prepare(
      `UPDATE exit_surveys SET version=?, language=?, answers=?, ${col}=?,
         declined = CASE WHEN ? = 'exit' THEN ? ELSE declined END,
         completed_at=?, completed_by=?, completed_by_name=? WHERE patient_id=?`
    ).run(version, language, JSON.stringify(onRow), status, stage, declined, now(),
          actor ? actor.id : null, actor ? actor.full_name : null, patientId);
  } else {
    db.prepare(
      `INSERT INTO exit_surveys (patient_id, version, language, answers, declined,
         ${col}, completed_at, completed_by, completed_by_name, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?)`
    ).run(patientId, version, language, JSON.stringify(onRow),
          stage === 'exit' ? declined : 0, status, now(),
          actor ? actor.id : null, actor ? actor.full_name : null, now());
  }
  });
  write();
  // The write-ahead log keeps every earlier version of a page until it is
  // checkpointed: with the totals, one survey's answers are the difference
  // between two. Checkpointed and emptied at once, it holds none.
  if (anonymous) { try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { /* a reader is busy: the next save tries again */ } }
  // No dirty-marking here on purpose: sync decides dirtiness by hashing a row's
  // syncable columns (see collectSyncRows), so a plain write is enough.
  audit(actor, 'survey.save', 'patient', patientId,
        declined ? `Survey (${stage}) declined by patient`
          : anonymous ? 'Survey (exit) completed — answers added to the clinic totals, apart from the patient'
            : `Survey (${stage}) completed — ${Object.keys(answers).length} answered in total`);
  return getExitSurvey(patientId);
}

// A tally's counts in one fixed order — the survey's questions and answers
// as SURVEY_SCHEMA lists them — whatever order they were added in. Kept in
// the order answers first arrived, the first key under each question was
// the first patient's answer, readable from any copy however large the
// totals grew. Zero and unknown counts are dropped; an answer this build
// does not know (a newer form's) is kept after the known ones, sorted.
function canonicalCounts(c) {
  const src = c && typeof c === 'object' ? c : {};
  const out = {};
  const qs = [...Object.keys(SURVEY_SCHEMA), ...Object.keys(src).filter((q) => !SURVEY_SCHEMA[q]).sort()];
  for (const q of qs) {
    const b = src[q];
    if (!b || typeof b !== 'object') continue;
    const known = SURVEY_SCHEMA[q] || [];
    const o = {};
    for (const k of [...known, ...Object.keys(b).filter((x) => !known.includes(x)).sort()]) {
      const n = Number(b[k]);
      if (Number.isFinite(n) && n > 0) o[k] = n;
    }
    if (Object.keys(o).length) out[q] = o;
  }
  return out;
}
const countsText = (raw) => JSON.stringify(canonicalCounts(typeof raw === 'string' ? safeJson(raw, {}) : raw));

// Add one survey's answers to this laptop's tally for the event: one more
// response, and one more for each answer chosen (each option of a select-all
// question). The tally is this laptop's own row, so no other laptop's write
// can undo an addition (last writer wins per row).
function addToSurveyTally(eventId, answers) {
  const device = ensureDeviceId();
  const row = db.prepare('SELECT id, responses, counts FROM survey_tallies WHERE event_id IS ? AND device = ? ORDER BY id LIMIT 1').get(eventId, device);
  const counts = row ? (safeJson(row.counts, {}) || {}) : {};
  for (const [q, v] of Object.entries(answers || {})) {
    const bucket = (counts[q] = counts[q] && typeof counts[q] === 'object' ? counts[q] : {});
    for (const one of (Array.isArray(v) ? v : [v])) bucket[one] = (Number(bucket[one]) || 0) + 1;
  }
  if (row) db.prepare('UPDATE survey_tallies SET responses = ?, counts = ? WHERE id = ?').run((Number(row.responses) || 0) + 1, countsText(counts), row.id);
  else db.prepare('INSERT INTO survey_tallies (uid, event_id, device, responses, counts) VALUES (?,?,?,?,?)').run(crypto.randomUUID(), eventId, device, 1, countsText(counts));
}

function getExitSurvey(patientId) {
  const r = db.prepare('SELECT * FROM exit_surveys WHERE patient_id = ?').get(patientId);
  return r ? { ...r, answers: safeJson(r.answers, {}), declined: !!r.declined, anonymous: isAnonSurvey(r) } : null;
}

/**
 * The questions and the values each one allows.
 *
 * Deliberately duplicated from the renderer's schema rather than imported: the
 * renderer is ES modules and this is CommonJS, and a survey answer that reaches
 * the database has to be validated on this side regardless of what the form
 * sent. The harness asserts the two lists agree, so they cannot drift.
 */
const SURVEY_SCHEMA = {
  first_time: ['yes', 'no', 'not_sure'],
  heard_about: ['friend_family', 'church', 'social_media', 'flyer', 'community_org', 'healthcare_provider', 'previous_mmw'],
  household_size: ['1', '2', '3', '4', '5', '6_or_more'],
  children_under_18: ['none', '1', '2', '3', '4_or_more', 'pna'],
  disability: ['yes', 'no', 'unsure', 'pna'],
  living_situation: ['own', 'rent', 'with_family', 'temporary', 'shelter', 'homeless', 'pna'],
  education: ['none', 'elementary', 'some_high_school', 'high_school', 'some_college', 'associate', 'bachelor', 'graduate', 'pna'],
  household_in_school: ['yes', 'no', 'pna'],
  employment: ['full_time', 'part_time', 'self_employed', 'unable_to_work', 'unemployed_looking', 'unemployed_not_looking', 'retired', 'student', 'homemaker', 'pna'],
  work_type: ['healthcare', 'education', 'construction', 'retail', 'food_service', 'transportation', 'agriculture', 'office', 'pna'],
  income: ['0_15k', '15k_25k', '25k_35k', '35k_50k', '50k_75k', '75k_100k', 'over_100k', 'pna'],
  assistance: ['snap', 'medicaid', 'ssi', 'ssdi', 'housing', 'wic', 'other_public', 'none', 'pna'],
  health_insurance: ['yes', 'no', 'unsure', 'pna'],
  health_insurance_type: ['employer', 'medicaid', 'medicare', 'private', 'military_va', 'pna', 'na'],
  dental_insurance: ['yes', 'no', 'unsure', 'pna'],
  vision_insurance: ['yes', 'no', 'unsure', 'pna'],
  last_checkup: ['under_6m', '6_12m', '1_2y', 'over_2y', 'never', 'pna'],
  last_eye_exam: ['under_6m', '6_12m', '1_2y', 'over_2y', 'never', 'pna'],
  delayed_care_cost: ['yes', 'no', 'pna'],
  access_barriers: ['cost', 'no_insurance', 'high_deductible', 'transportation', 'no_providers', 'wait_times', 'work_schedule', 'childcare', 'language', 'no_new_patients', 'none', 'pna'],
  unmet_need: ['yes', 'no', 'unsure', 'pna'],
  food_insecurity: ['yes', 'no', 'pna'],
  rate_care: ['1', '2', '3', '4', '5'],
  rate_staff: ['1', '2', '3', '4', '5'],
  rate_wait: ['1', '2', '3', '4', '5'],
  comfortable_questions: ['yes', 'no', 'somewhat'],
  explained_care: ['yes', 'no', 'somewhat', 'na'],
  recommend: ['1', '2', '3', '4', '5'],
  health_concern_daily: ['yes', 'no', 'unsure', 'pna'],
  will_improve_health: ['yes', 'no', 'unsure'],
  reduced_financial_burden: ['yes', 'no', 'unsure', 'pna'],
  available_elsewhere: ['yes', 'no', 'unsure', 'pna'],
  future_needs: ['dental', 'medical', 'vision', 'prescriptions', 'mental_health', 'screenings', 'health_education', 'none'],
  future_interest: ['yes', 'no', 'maybe'],
};
// Select-all-that-apply questions, which store an array rather than a string.
const SURVEY_MULTI = new Set(['assistance', 'access_barriers', 'future_needs']);
// Which stage each question belongs to. Mirrors the `stage` on each section in
// src/renderer/i18n/exitSurvey.js; the harness pins the two together. Since
// v0.0.15 every question is asked at check-out. 'registration' is a legacy
// stage that asks nothing: it is still accepted, and only merges (see
// saveExitSurvey), for rows filed by v0.0.10–v0.0.14.
const STAGE_QUESTIONS = {
  registration: [],
  exit: Object.keys(SURVEY_SCHEMA),
};

function sanitizeSurveyAnswers(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const out = {};
  for (const [key, allowed] of Object.entries(SURVEY_SCHEMA)) {
    const v = src[key];
    if (v == null || v === '') continue;
    if (SURVEY_MULTI.has(key)) {
      const picked = (Array.isArray(v) ? v : [v]).map(String).filter((x) => allowed.includes(x));
      // De-duplicated: a double-tap must not count a household's SNAP twice.
      const uniq = [...new Set(picked)];
      if (uniq.length) out[key] = uniq;
    } else if (allowed.includes(String(v))) {
      out[key] = String(v);
    }
  }
  return out;
}

// Move a patient to a stage, stamping the row only when the stage changes (and
// never out of one of `unless`). The stamp is what sync's last-write-wins
// compares a peer's copy against. A save that leaves the stage as it was
// changes nothing that syncs, so the row is never sent — and the fresh stamp
// it used to leave made this laptop refuse every copy from before it: a visit
// completed and signed off at another station stayed "in treatment" here,
// under the signed chart it had received, and never reached check-out.
function setPatientStatus(patientId, status, { at, unless = [] } = {}) {
  const keep = [status, ...unless];
  db.prepare(`UPDATE patients SET status = ?, updated_at = ? WHERE id = ? AND status NOT IN (${keep.map(() => '?').join(', ')})`)
    .run(status, at || now(), patientId, ...keep);
}

// opts.replay: a USB import replaying another laptop's record, which states the
// patient's stage as that laptop has it (see importPatientFromPortable). Never
// set over IPC, which passes three arguments.
function saveTriage(actor, patientId, data, opts = {}) {
  // The provider saves the triage half before the treatment half, so without
  // this a locked chart's complaint, teeth and notes were rewritten before the
  // treatment save refused.
  assertNotLocked(actor, patientId);
  const existing = db.prepare('SELECT id FROM triage WHERE patient_id = ?').get(patientId);
  const d = data || {};
  // Validated before anything is written, so a refused count leaves the rest
  // of the triage row exactly as it was.
  const hasXraysTaken = Object.prototype.hasOwnProperty.call(d, 'xrays_taken');
  const xraysTaken = hasXraysTaken ? xraysTakenValue(d.xrays_taken) : null;
  if (existing) {
    db.prepare(
      `UPDATE triage SET complaint=?, flags=?, checklist=?, teeth=?, teeth_notes=?, notes=?,
         xray_count=?, xray_station=?, assigned_to=?, status=?,
         triage_signature=?, triage_signer_name=?, triaged_by=?, triaged_at=?
       WHERE patient_id=?`
    ).run(
      d.complaint || null,
      JSON.stringify(d.flags || []),
      JSON.stringify(d.checklist || {}),
      JSON.stringify(d.teeth || []),
      JSON.stringify(d.teeth_notes || {}),
      d.notes || null,
      d.xray_count || 0,
      d.xray_station || null,
      d.assigned_to || null,
      d.status || 'ready',
      d.triage_signature || null,
      d.triage_signer_name || null,
      actor ? actor.id : null,
      now(),
      patientId
    );
  } else {
    db.prepare(
      `INSERT INTO triage (patient_id, complaint, flags, checklist, teeth, teeth_notes, notes,
          xray_count, xray_station, assigned_to, status, triage_signature, triage_signer_name, triaged_by, triaged_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      patientId, d.complaint || null, JSON.stringify(d.flags || []),
      JSON.stringify(d.checklist || {}), JSON.stringify(d.teeth || []), JSON.stringify(d.teeth_notes || {}), d.notes || null,
      d.xray_count || 0, d.xray_station || null, d.assigned_to || null,
      d.status || 'ready', d.triage_signature || null, d.triage_signer_name || null,
      actor ? actor.id : null, now()
    );
  }
  // Number of X-rays taken, typed at Dental Triage. Written only when the
  // caller sends it, so a triage save from an older portable file (or any path
  // that does not know the field) never blanks a count already recorded.
  if (hasXraysTaken) db.prepare('UPDATE triage SET xrays_taken = ? WHERE patient_id = ?').run(xraysTaken, patientId);
  if (d.status === 'ready') {
    // Never pulls a patient back out of Treatment Waiting: only moving them on
    // (treatment) or an admin move may do that. A USB import is the exception:
    // a file whose patient an admin sent back to Dental Triage says so, and
    // the guard used to leave the local copy parked for a chair while its
    // triage row said 'ready'.
    setPatientStatus(patientId, 'triaged', { unless: opts.replay ? [] : ['treatment_waiting'] });
  }
  audit(actor, 'triage', 'patient', patientId, d.status || 'saved');
  return getPatient(patientId);
}

// A count a person typed: blank means "not recorded", anything else has to be a
// whole number of films a chair could plausibly take. Refused rather than
// quietly dropped, so a mistyped "150" is corrected instead of lost.
function xraysTakenValue(v) {
  if (v == null || String(v).trim() === '') return null;
  const s = String(v).trim();
  const n = Number(s);
  if (!/^\d+$/.test(s) || !Number.isInteger(n) || n < 0 || n > 99) {
    throw new Error('Number of X-rays taken must be a whole number from 0 to 99.');
  }
  return n;
}

/* ------------------------------------------------------------------ */
/*  Treatment                                                          */
/* ------------------------------------------------------------------ */

// The hygienist's station says what it is doing, as its progress save does
// ('cleaning'): 'cleaning_complete' for "Mark cleaning complete" and
// 'cleaning_lock' for its sign-off. For a patient Dental Triage has parked for
// a treatment chair, a finished cleaning is not a finished visit — the dental
// treatment is still to come. Completing the visit there used to take the
// patient out of the queue for their chair and send them to check-out, where
// the chart of the extraction they never had printed as after-care for care
// done. So the cleaning is saved and the patient keeps their place (and their
// time in the queue); the treating dentist completes the visit. One parked and
// then transferred to the hygienist goes back to Dental Triage's queue with it,
// as parking them does (markTreatmentWaiting). Signing off and locking would
// shut the dentist out of the record, so it waits for them too. For every
// other patient the two are the plain 'complete' and 'lock'.
//
// 'cleaning_waiting' is the station's button for a patient it SHOWED as
// waiting for a chair ("Save cleaning — patient still waiting for a chair").
// A chart does not refresh while it is open, so by the click a dentist on
// another station may have taken the patient into a chair, or the desk checked
// them out. Sent as 'cleaning_complete', that click completed the whole visit
// of a patient sitting in a treatment chair. This intent can never complete
// or lock anything: still waiting, it is the save above; anywhere else —
// taken into a chair included — nothing is written and the station is told
// why. (It used to save a chair patient's chart as a progress save, and the
// station's copy, opened before the chair, wrote over what the dentist had
// saved there since: their extractions, anesthetic, notes and signature.)
//
// And no save from the cleaning station, whichever button, brings back a
// patient who has been checked out: a plain cleaning save used to put them
// back in treatment, with their check-out still stamped. Amending a finished
// record an administrator unlocked is the exception — that is a correction,
// and the patient stays checked out (saveTreatment).
const HYGIENIST_INTENTS = new Set(['cleaning', 'cleaning_complete', 'cleaning_lock', 'cleaning_waiting']);
function hygienistFinalize(actor, patientId, finalize) {
  if (!HYGIENIST_INTENTS.has(finalize)) return finalize;
  const cur = db.prepare('SELECT status FROM patients WHERE id = ?').get(patientId);
  const statusLabel = () => (cur ? require('./dentalLabels').statusLabel(cur.status) : 'not found');
  if (cur && cur.status === 'dismissed'
    && !isAmending(db.prepare('SELECT locked, unlocked_at, completed_at FROM treatments WHERE patient_id = ?').get(patientId), cur.status)) {
    throw new Error('This patient has been checked out, so nothing can be saved to their visit from the cleaning station — a save here would bring them back into the clinic. Nothing was saved.');
  }
  if (finalize === 'cleaning') return finalize;
  if (finalize === 'cleaning_waiting' && !(cur && cur.status === 'treatment_waiting')) {
    throw new Error(`This patient is no longer waiting for a treatment chair (${statusLabel()}) — that changed after their chart was opened here. Nothing was saved: go back to the list and open them again.`);
  }
  if (!(cur && cur.status === 'treatment_waiting')) return finalize === 'cleaning_lock' ? 'lock' : 'complete';
  if (finalize === 'cleaning_lock') {
    throw new Error('This patient is waiting for a treatment chair at Dental Triage, so the record cannot be signed off and locked from the cleaning station yet — their dental treatment is not done. Save the cleaning; the treating dentist completes the visit.');
  }
  const tr = db.prepare('SELECT route FROM triage WHERE patient_id = ?').get(patientId);
  if (tr && tr.route === 'hygienist') {
    // The mover's name goes with the id, as routePatient writes it; otherwise
    // the name of whoever routed the patient before is what every station shows.
    db.prepare("UPDATE triage SET route='dentist', routed_by=?, routed_at=?, routed_by_name=? WHERE patient_id=?")
      .run(actor ? actor.id : null, now(), (actor && actor.full_name) || null, patientId);
    audit(actor, 'route', 'patient', patientId, 'dentist');
  }
  return 'cleaning';
}

// A chart's revision: a digest of everything a station's save writes back
// (and whether the visit was completed or locked), from the stored row. Any
// save that changes the chart changes it; sync bookkeeping and the lock trail
// do not. getPatient hands it out with the chart, and a station that says
// which chart it opened (saveTreatment's data.opened) is held to it.
const CHART_REV_COLS = ['fillings', 'extractions', 'cleaning', 'anesthetic', 'restorative', 'services', 'referral_out',
  'other_procedures', 'clinical_notes', 'provider_name', 'provider_signature', 'locked', 'completed_at'];
function chartRev(t) {
  if (!t) return null;
  return crypto.createHash('sha1').update(JSON.stringify(CHART_REV_COLS.map((k) => (t[k] == null ? null : t[k])))).digest('hex');
}

// A station's save carries its copy of the WHOLE chart, not only what that
// station changed — the hygienist's carries the dentist's fillings,
// extractions, anesthetic, notes and signature as they were when the chart was
// opened, because a chart does not refresh while it is open. When another
// station has saved since, writing that copy silently undoes their work. So a
// station that says what it opened (data.opened = { status, chart_rev }, as
// getPatient gave them) has its save refused, with nothing written, when the
// chart has changed since or the patient has moved on — a dentist took them
// into a chair, Dental Triage changed the plan, the desk checked them out. The
// station opens the chart again and sees the other station's work. A caller
// that does not say (the USB import, an older screen) saves as before.
function assertChartAsOpened(patientId, existing, opened) {
  if (!opened || typeof opened !== 'object') return;
  const cur = db.prepare('SELECT status FROM patients WHERE id = ?').get(patientId);
  const status = cur ? cur.status : null;
  if (status !== opened.status) {
    const where = cur ? require('./dentalLabels').statusLabel(status) : 'not found';
    throw new Error((opened.status === 'treatment_waiting'
      ? `This patient is no longer waiting for a treatment chair (${where})`
      : `This patient is now: ${where}`)
      + ' — that changed after their chart was opened here. Nothing was saved: go back to the list and open them again.');
  }
  if (chartRev(existing) !== (opened.chart_rev || null)) {
    throw new Error('This chart was changed on another station after it was opened here. Nothing was saved, so their work is not written over: go back to the list and open the chart again.');
  }
}

function saveTreatment(actor, patientId, data, finalize) {
  const existing = db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(patientId);
  if (existing && existing.locked) throw new Error('This record is locked and signed off.');
  const d = data || {};
  // Before anything is written — hygienistFinalize below may re-route.
  assertChartAsOpened(patientId, existing, d.opened);
  // v1.2.1: decouple "complete" from "lock". Patients move through the stations
  // without being forced to sign off and lock a record. finalize can be:
  //   falsy      -> save progress (status in_treatment), record stays editable
  //   'waiting'  -> v0.0.15: save progress AND park the patient in Treatment
  //                 Waiting — examined at Dental Triage, waiting for a chair
  //   'cleaning' -> v0.0.15: the hygienist's progress save — a patient waiting
  //                 for a treatment chair keeps their place (see below)
  //   'cleaning_complete' / 'cleaning_lock' -> v0.0.15: the hygienist's
  //                 complete and sign-off (see hygienistFinalize)
  //   'cleaning_waiting' -> v0.0.15: the hygienist's save for a patient the
  //                 station showed as waiting for a chair — never completes
  //                 (see hygienistFinalize)
  //   'complete' -> mark the visit done (status completed) but NOT locked/editable
  //   'lock'/true-> mark done AND lock the record read-only (optional sign-off)
  finalize = hygienistFinalize(actor, patientId, finalize);
  const lock = finalize === true || finalize === 'lock';
  const complete = lock || finalize === 'complete';
  const waiting = !complete && finalize === 'waiting';
  // Restorative, Services and Referral are written only by the Dental Triage
  // screen. Every other writer — the hygienist's cleaning save, a USB import of
  // an older file — leaves them out, and a key left out must mean "leave it
  // alone", not "wipe it": each hygienist save after the dentist used to erase
  // the dentist's denture, crown and pulpotomy entries.
  const has = (k) => Object.prototype.hasOwnProperty.call(d, k);
  const restorative = has('restorative') ? JSON.stringify(d.restorative || {}) : ((existing && existing.restorative) || '{}');
  const services = has('services') ? JSON.stringify(d.services || {}) : ((existing && existing.services) || '{}');
  const referralOut = has('referral_out') ? cleanReferralOut(d.referral_out) : (existing ? existing.referral_out : null);
  // v0.0.15: an administrator unlocked a FINISHED visit so its record can be
  // corrected. That is an amendment, not the visit starting again: a save must
  // not pull a checked-out patient back into the clinic, drop a completed one
  // out of the check-out queue, or erase who completed the visit and when.
  // (An admin "Re-open" is the move that does restart treatment; it leaves the
  // patient in treatment, so it is not amending and saves as it always has —
  // and once that visit is completed again it is not amending afterwards.)
  const curStatus = (db.prepare('SELECT status FROM patients WHERE id = ?').get(patientId) || {}).status;
  const amending = isAmending(existing, curStatus);
  // The completion an amendment keeps: who completed the visit and when, on a
  // correction saved AND on the re-sign that locks it again. Re-signing used to
  // stamp the completion as now, by the re-signer — which moved the visit's
  // procedures out of the clinic day into the day of the amendment in the
  // report, and put "Completed" after "Checked out". The re-lock is recorded
  // where it belongs: locked_at / locked_by_name and a 'relock' in the trail.
  // (A finished record with no completion stamp to keep is stamped now.)
  const keepCompletion = amending && !waiting && !(complete && !existing.completed_at);
  const freshCompletion = complete && !keepCompletion;
  // Who completed the visit is written by name with the id, as every other
  // *_by_name is: left alone, a name that arrived by sync from another laptop
  // kept naming that person after someone here completed (or re-opened) it.
  // A fresh completion is stamped after any earlier unlock of the record, so
  // the amending test above reads it as finished again, whatever the clocks.
  const completedBy = freshCompletion ? (actor ? actor.id : null) : (keepCompletion ? existing.completed_by : null);
  const completedAt = freshCompletion ? isoAfter(existing && existing.unlocked_at) : (keepCompletion ? existing.completed_at : null);
  const completedByName = freshCompletion ? ((actor && actor.full_name) || null) : (keepCompletion ? existing.completed_by_name : null);
  if (existing) {
    db.prepare(
      `UPDATE treatments SET fillings=?, extractions=?, cleaning=?, anesthetic=?,
         restorative=?, services=?, referral_out=?,
         other_procedures=?, clinical_notes=?, provider_name=?, provider_signature=?,
         locked=?, completed_by=?, completed_at=?, completed_by_name=?
       WHERE patient_id=?`
    ).run(
      JSON.stringify(d.fillings || []),
      JSON.stringify(d.extractions || []),
      JSON.stringify(d.cleaning || {}),
      JSON.stringify(d.anesthetic || []),
      restorative,
      services,
      referralOut,
      d.other_procedures || null,
      d.clinical_notes || null,
      d.provider_name || null,
      d.provider_signature || null,
      lock ? 1 : 0,
      completedBy,
      completedAt,
      completedByName,
      patientId
    );
  } else {
    db.prepare(
      `INSERT INTO treatments (patient_id, fillings, extractions, cleaning, anesthetic,
          restorative, services, referral_out,
          other_procedures, clinical_notes, provider_name, provider_signature, locked, completed_by, completed_at, completed_by_name)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      patientId, JSON.stringify(d.fillings || []), JSON.stringify(d.extractions || []),
      JSON.stringify(d.cleaning || {}), JSON.stringify(d.anesthetic || []),
      restorative, services, referralOut,
      d.other_procedures || null, d.clinical_notes || null, d.provider_name || null,
      d.provider_signature || null, lock ? 1 : 0,
      completedBy, completedAt, completedByName
    );
  }
  if (lock) stampLock(actor, patientId, 'lock');
  if (complete) {
    // A checked-out patient whose record is re-signed after an amendment has
    // still left: re-signing finishes the record, not the visit.
    if (!(amending && curStatus === 'dismissed')) {
      setPatientStatus(patientId, 'completed');
    }
    db.prepare("UPDATE triage SET status = 'completed' WHERE patient_id = ?").run(patientId);
  } else if (keepCompletion) {
    // Amending a finished visit: the patient stays exactly where they are.
  } else if (waiting) {
    markTreatmentWaiting(actor, patientId);
  } else {
    // A cleaning saved at the hygienist's station for a patient who is waiting
    // for a treatment chair (a 'both' patient) has not taken them into
    // treatment — they keep their place in Dental Triage's Treatment Waiting
    // queue. The station says so ('cleaning'); it is not read from who is
    // signed in, because an administrator works the hygienist's screen too, and
    // their cleaning save used to move the patient into a chair. Any other
    // progress save, including the treating dentist opening a waiting patient,
    // is the move into treatment.
    const cur = db.prepare('SELECT status FROM patients WHERE id = ?').get(patientId);
    const keepWaiting = !!(cur && cur.status === 'treatment_waiting' && finalize === 'cleaning');
    if (!keepWaiting) {
      setPatientStatus(patientId, 'in_treatment');
      db.prepare("UPDATE triage SET status = 'in_treatment' WHERE patient_id = ? AND status != 'completed'").run(patientId);
    }
  }
  audit(actor, lock ? 'sign_off' : complete ? 'complete' : waiting ? 'treatment_waiting' : keepCompletion ? 'amend' : 'treatment', 'patient', patientId,
    amending ? 'amending a signed-off record' : null);
  return getPatient(patientId);
}

/* ---------------- Lock and unlock (administrator) ----------------
   Locking says "this record is final". Until v0.0.15 the only way back out was
   an admin MOVE (check-in, vitals, re-open), which silently set locked=0 as a
   side effect of changing where the patient was, left no stamp, and could not
   be done at all to a finished patient still waiting at check-out. Unlocking
   is now its own act — an administrator, a reason, no change to where the
   patient is — and every lock and unlock is recorded on the treatment row
   itself (lock_history), which syncs, so each station can see who and why. */
const LOCK_REASON_MAX = 500;
function pushLockHistory(patientId, entry) {
  const t = db.prepare('SELECT lock_history FROM treatments WHERE patient_id = ?').get(patientId);
  const hist = lockHistoryOf(t);
  hist.push(entry);
  db.prepare('UPDATE treatments SET lock_history = ? WHERE patient_id = ?').run(JSON.stringify(hist), patientId);
}
// Stamp a lock that has just been applied: who, when, and whether it is the
// first sign-off or a re-lock after an unlock.
function stampLock(actor, patientId, action) {
  const t = db.prepare('SELECT unlocked_at FROM treatments WHERE patient_id = ?').get(patientId);
  // After the unlock it closes, as a completion is (isoAfter): an unlock made
  // on a laptop whose clock ran ahead otherwise sorted after the re-lock, in the
  // trail and in the sync's comparison of the two (olderThanLock).
  const at = isoAfter(t && t.unlocked_at);
  const by = (actor && actor.full_name) || null;
  db.prepare('UPDATE treatments SET locked_at = ?, locked_by_name = ? WHERE patient_id = ?').run(at, by, patientId);
  pushLockHistory(patientId, { action: action === 'lock' && t && t.unlocked_at ? 'relock' : action, at, by });
  return at;
}
// The one way a lock is lifted, whoever asks: an administrator from a station,
// or an admin move that walks a signed-off patient back. Returns whether there
// was a lock to lift. Status is never touched here — where the patient goes is
// the caller's business.
function liftLock(actor, patientId, reason) {
  const t = db.prepare('SELECT locked, completed_at, locked_at FROM treatments WHERE patient_id = ?').get(patientId);
  if (!t || !t.locked) return false;
  // After the sign-off it unlocks (isAmending compares it with the completion;
  // the USB import, with the lock a patient's file carries).
  const at = isoAfter(t.completed_at, t.locked_at);
  const by = (actor && actor.full_name) || null;
  const why = String(reason || '').trim().slice(0, LOCK_REASON_MAX);
  db.prepare('UPDATE treatments SET locked = 0, unlocked_at = ?, unlocked_by_name = ?, unlock_reason = ? WHERE patient_id = ?')
    .run(at, by, why, patientId);
  pushLockHistory(patientId, { action: 'unlock', at, by, reason: why });
  audit(actor, 'unlock', 'patient', patientId, why);
  return true;
}
function requireAdmin(actor, what) {
  if (!actor || actor.role !== 'admin') throw new Error(`Only an administrator can ${what}.`);
}

// Unlock a signed-off record so it can be amended. The patient stays where they
// are — a checked-out patient stays checked out, a completed one stays in the
// check-out queue — and the reason is kept with the record.
function unlockRecord(actor, patientId, reason) {
  requireAdmin(actor, 'unlock a signed-off record');
  const why = String(reason == null ? '' : reason).trim();
  if (!why) throw new Error('Say why the record is being unlocked — the reason is kept with the record.');
  if (!db.prepare('SELECT id FROM patients WHERE id = ?').get(patientId)) throw new Error('Patient not found.');
  if (!liftLock(actor, patientId, why)) throw new Error('This record is not locked.');
  return getPatient(patientId);
}

// Lock a record: re-lock one an administrator unlocked for an amendment, or
// lock a finished visit that was marked complete but never locked (locking has
// been optional since v1.2.1). An unfinished visit is refused — the provider
// finishes it — and so is a record nobody signed, since a lock says whose
// record it is.
function lockRecord(actor, patientId) {
  requireAdmin(actor, 'lock a record');
  const p = db.prepare('SELECT status FROM patients WHERE id = ?').get(patientId);
  if (!p) throw new Error('Patient not found.');
  const t = db.prepare('SELECT locked, completed_at, provider_name FROM treatments WHERE patient_id = ?').get(patientId);
  if (!t) throw new Error('No treatment has been recorded for this patient, so there is nothing to lock.');
  if (t.locked) throw new Error('This record is already locked.');
  if (!t.completed_at && p.status !== 'completed' && p.status !== 'dismissed') {
    throw new Error('This visit is not finished. The provider marks it complete (or signs it off) first.');
  }
  if (!String(t.provider_name || '').trim()) throw new Error('This record does not name its provider. The provider signs it before it can be locked.');
  db.prepare('UPDATE treatments SET locked = 1 WHERE patient_id = ?').run(patientId);
  stampLock(actor, patientId, 'lock');
  audit(actor, 'lock', 'patient', patientId, null);
  return getPatient(patientId);
}

// Park a patient in Treatment Waiting: examined at Dental Triage, waiting for a
// treatment chair. The stamp says who parked them and when; the board times the
// wait from it, and it is what later tells "in treatment at the chair" apart
// from "in progress at triage" (both are status in_treatment).
function markTreatmentWaiting(actor, patientId) {
  const at = now();
  const tr = db.prepare('SELECT id, route FROM triage WHERE patient_id = ?').get(patientId);
  if (!tr) {
    db.prepare("INSERT INTO triage (patient_id, status) VALUES (?, 'treatment_waiting')").run(patientId);
  } else if (tr.route === 'hygienist') {
    // Treatment Waiting is Dental Triage's queue for a chair, whichever way the
    // patient gets there. A patient the dentist opened from the hygienist's
    // list and parked for a chair used to keep route 'hygienist': the provider
    // screen and the board then filed them with the hygienist while the
    // Treatment waiting count included them, so no chair queue showed them.
    // They are re-routed as an admin move to Treatment waiting routes them;
    // 'both' already reaches Dental Triage and stays as it is. The mover is
    // named with the id: getPatient prefers a stored name, so the EMT who sent
    // them to the hygienist was otherwise credited with this move — on Dental
    // Triage's "Sent here by", at Vitals, and on every station it synced to.
    db.prepare("UPDATE triage SET route='dentist', routed_by=?, routed_at=?, routed_by_name=? WHERE patient_id=?")
      .run(actor ? actor.id : null, at, (actor && actor.full_name) || null, patientId);
    audit(actor, 'route', 'patient', patientId, 'dentist');
  }
  // The name is stored alongside the id at the moment of the move, so a later
  // sync can never pair this stamp with a stale name from an earlier one.
  db.prepare(`UPDATE triage SET status='treatment_waiting', treatment_waiting_at=?, treatment_waiting_by=?,
                treatment_waiting_by_name=? WHERE patient_id=?`)
    .run(at, actor ? actor.id : null, (actor && actor.full_name) || null, patientId);
  setPatientStatus(patientId, 'treatment_waiting', { at });
}

// The outbound Referral card, as stored. Whitelisted and trimmed so the blob a
// report or the after-care sheet reads is always the same shape; nothing at all
// recorded is NULL, which is how "no referral" reads everywhere, and details
// with no destination are refused (hasReferralOut in dentalLabels is the rule).
const REFERRAL_URGENCIES = ['routine', 'soon', 'urgent'];
function cleanReferralOut(v) {
  const r = typeof v === 'string' ? safeJson(v, null) : v;
  if (!r || typeof r !== 'object') return null;
  const str = (x, max) => String(x == null ? '' : x).trim().slice(0, max);
  const out = {
    // Destination keys are not checked against today's list: a key a newer
    // laptop added must survive a save here rather than vanish.
    to: Array.from(new Set((Array.isArray(r.to) ? r.to : []).map((k) => str(k, 40)).filter(Boolean))).slice(0, 12),
    to_other: str(r.to_other, 200),
    urgency: REFERRAL_URGENCIES.includes(r.urgency) ? r.urgency : '',
    tooth: str(r.tooth, 40),
    reason: str(r.reason, 1000),
  };
  if (!out.to.length && !out.to_other) {
    // A referral is where the patient is sent. An urgency, tooth or reason with
    // nowhere to send them is refused here as on the screen, rather than kept
    // where no count, list or printed record would ever show it.
    if (out.urgency || out.tooth || out.reason) throw new Error('Required: Refer to — tick where the patient is being referred.');
    return null;
  }
  return JSON.stringify(out);
}

/* ------------------------------------------------------------------ */
/*  X-rays                                                             */
/* ------------------------------------------------------------------ */

function recountXrays(patientId) {
  const cnt = db.prepare('SELECT COUNT(*) AS n FROM xrays WHERE patient_id = ?').get(patientId).n;
  db.prepare('UPDATE triage SET xray_count = ? WHERE patient_id = ?').run(cnt, patientId);
  return cnt;
}

function addXray(actor, patientId, { station, image_png, note, tooth }) {
  assertNotLocked(actor, patientId);
  const info = db.prepare(
    `INSERT INTO xrays (patient_id, station, image_png, note, tooth, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`
  ).run(patientId, station || null, image_png, note || null, tooth != null && String(tooth).trim() ? String(tooth).trim() : null, now(), now());
  recountXrays(patientId);
  audit(actor, 'xray', 'patient', patientId, [station ? `station ${station}` : 'uploaded', tooth ? `tooth ${tooth}` : null].filter(Boolean).join(' · '));
  return { id: info.lastInsertRowid, count: recountXrays(patientId) };
}

// Assign / change the tooth an x-ray belongs to (dentist, chairside).
function updateXrayTooth(actor, id, tooth) {
  const row = db.prepare('SELECT patient_id FROM xrays WHERE id = ?').get(id);
  if (!row) throw new Error('X-ray not found.');
  assertNotLocked(actor, row.patient_id);
  const t = tooth != null && String(tooth).trim() ? String(tooth).trim() : null;
  db.prepare('UPDATE xrays SET tooth = ?, updated_at = ? WHERE id = ?').run(t, now(), id);
  audit(actor, 'xray_tooth', 'patient', row.patient_id, `#${id} → ${t || '—'}`);
  return { id, tooth: t };
}

function getXray(id) {
  return db.prepare('SELECT * FROM xrays WHERE id = ?').get(id);
}

// Full x-ray list WITH image data — used by the provider gallery.
function listXrays(patientId) {
  return db.prepare(
    'SELECT id, patient_id, station, note, tooth, image_png, created_at FROM xrays WHERE patient_id = ? ORDER BY id'
  ).all(patientId);
}

function deleteXray(actor, id) {
  // Refused before the tombstone is written, so a refusal leaves no trace.
  const target = db.prepare('SELECT patient_id FROM xrays WHERE id = ?').get(id);
  if (target) assertNotLocked(actor, target.patient_id);
  ensureUids();
  // An x-ray is a full sync entity carrying the image itself, so deleting it on
  // one laptop and nowhere else leaves the image on every other station and in
  // the cloud forever.
  {
    const x = db.prepare('SELECT uid, patient_id FROM xrays WHERE id = ?').get(id);
    if (x && x.uid) {
      const pr = db.prepare('SELECT event_id FROM patients WHERE id = ?').get(x.patient_id);
      recordTombstone(x.uid, 'xray', pr && pr.event_id ? uidOf('events', pr.event_id) : null);
    }
  }
  const row = db.prepare('SELECT patient_id FROM xrays WHERE id = ?').get(id);
  if (!row) throw new Error('X-ray not found.');
  db.prepare('DELETE FROM xrays WHERE id = ?').run(id);
  const count = recountXrays(row.patient_id);
  audit(actor, 'xray_delete', 'patient', row.patient_id, `#${id}`);
  return { count };
}

/* ------------------------------------------------------------------ */
/*  Dashboard stats & audit                                           */
/* ------------------------------------------------------------------ */

function dashboardStats() {
  const evId = Number(getSetting('active_event_id'));
  const base = 'SELECT COUNT(*) AS n FROM patients WHERE event_id = ?';
  const count = (extra, ...a) => db.prepare(base + extra).get(evId, ...a).n;
  return {
    total: count(''),
    checked_in: count(" AND status = 'checked_in'"),
    triaged: count(" AND status = 'triaged'"),
    // Examined at Dental Triage, waiting for a treatment chair.
    treatment_waiting: count(" AND status = 'treatment_waiting'"),
    in_treatment: count(" AND status = 'in_treatment'"),
    completed: count(" AND status = 'completed'"),
    // "Waiting for vitals" = checked in, no vitals taken yet. This must be read
    // from the PATIENT's state, not from a triage row: a triage row is created
    // by the in-person check-in, but a patient who PRE-REGISTERED online arrives
    // as a patient row alone, so an inner join to triage counted the walk-ins and
    // silently ignored everyone who pre-registered. Now it matches what the live
    // board's "Checked in" column and the vitals station queue already show
    // (both key on status + whether a BP/pulse has been recorded).
    waiting_triage: db.prepare(
      `SELECT COUNT(*) AS n FROM patients p LEFT JOIN triage t ON t.patient_id = p.id
       WHERE p.event_id = ? AND p.status = 'checked_in'
         AND t.bp_systolic IS NULL AND t.heart_rate IS NULL`
    ).get(evId).n,
  };
}

function listAudit(limit = 200) {
  return db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
}

/* ------------------------------------------------------------------ */
/*  Backup / export                                                    */
/* ------------------------------------------------------------------ */

// What a backup leaves out: the connection to the sync server. The clinic key
// is shown only to an administrator who asks (and audited), yet every backup
// on a USB stick or hard drive carried it in plain text, with the address
// beside it. A backup is the clinic's records, as Disconnect leaves them; a
// laptop put back from one is connected again under Admin → Cloud. The device
// id goes too, so two laptops can never stamp changes as the same device.
// The clinic network's host (v0.0.17) is part of that connection too.
const BACKUP_DROPS = ['cloud_url', 'cloud_key', 'cloud_cursor', 'cloud_pending', 'cloud_device_id',
  'cloud_last_push', 'cloud_last_ok', 'cloud_last_error', 'cloud_accounts_before', 'cloud_last_url',
  'cloud_lan_pin', 'cloud_lan_host', 'cloud_lan_name', 'cloud_last_pin'];
async function backupTo(destPath) {
  // better-sqlite3 online backup -> single consistent .db file
  const r = await db.backup(destPath);
  const copy = new Database(destPath);
  try {
    // One self-contained file, with no -wal beside it on the drive.
    copy.pragma('journal_mode = MEMORY');
    // The settings table is rebuilt rather than those rows deleted: a deleted
    // row's bytes stay in its page as free space, and so do those of every
    // earlier value of the key (a key changed, or another server's). With
    // secure_delete, the dropped table's pages are zeroed as they are freed.
    copy.pragma('secure_delete = ON');
    const ddl = copy.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
    copy.transaction(() => {
      const kept = copy.prepare('SELECT key, value FROM settings').all().filter((s) => !BACKUP_DROPS.includes(s.key));
      copy.exec('DROP TABLE settings');
      copy.exec(ddl.sql);
      const put = copy.prepare('INSERT INTO settings (key, value) VALUES (?, ?)');
      for (const s of kept) put.run(s.key, s.key === 'cloud_mode' ? 'offline' : s.value);
      // Written, never left out: an absent cloud_mode is not read as offline.
      if (!kept.some((s) => s.key === 'cloud_mode')) put.run('cloud_mode', 'offline');
    })();
  } finally {
    copy.close();
  }
  return r;
}

/* ---------------- Clinic bundle: export, restore, purge ----------------- */

// A COMPLETE, restorable copy of one clinic event — raw rows, uids and all,
// including the things a spreadsheet cannot hold (consent signatures, x-ray
// images). This is the file that makes it safe to wipe a laptop after a clinic:
// the spreadsheet is for reading, this is for putting the clinic back.
const BUNDLE_FORMAT = 'mmw-clinic';
const BUNDLE_VERSION = 1;
function exportClinicBundle(eventId) {
  // uids are normally handed out lazily by the first cloud sync. A clinic that
  // ran entirely offline would otherwise export rows with no uid at all, and
  // nothing could be matched on restore — every re-import would duplicate the
  // whole clinic and every consent and x-ray would be dropped.
  ensureUids();
  const evId = eventId || Number(getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  if (!event) throw new Error('No clinic event to export.');
  // Who did each step, by name, the way sync sends it (NAME_SOURCE). A row
  // written on this laptop holds only the local user id until something fills
  // its *_by_name — who completed a visit was not written by name at all before
  // v0.0.15 — and an id means nothing in the spreadsheet, or on the laptop a
  // backup is restored to. So the spreadsheet's "Locked by" was blank for a
  // record the screens and the PDF (which resolve the id) said who locked.
  const named = (rows) => rows.map((r) => {
    const out = { ...r };
    for (const [col, idCol] of Object.entries(NAME_SOURCE)) {
      if (Object.prototype.hasOwnProperty.call(out, col) && out[col] == null && out[idCol]) out[col] = nameOfId(out[idCol]);
    }
    return out;
  });
  const patients = named(db.prepare('SELECT * FROM patients WHERE event_id = ?').all(evId));
  const ids = patients.map((p) => p.id);
  const kids = (table) => (ids.length
    ? db.prepare(`SELECT * FROM ${table} WHERE patient_id IN (${ids.map(() => '?').join(',')})`).all(...ids)
    : []);
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    exported_at: now(),
    event,
    patients,
    triage: named(kids('triage')),
    treatments: named(kids('treatments')),
    consents: kids('consents'),
    xrays: kids('xrays'),
    exit_surveys: kids('exit_surveys'),
    // v0.0.24: the event's survey totals, a tally per laptop — no patient in them.
    survey_tallies: db.prepare('SELECT uid, device, responses, counts, updated_at FROM survey_tallies WHERE event_id = ?').all(evId),
  };
}

// Put a clinic back. Matched by uid, so re-importing the same file twice cannot
// duplicate anyone, and importing a clinic that is partly still present merges
// rather than doubling it.
function importClinicBundle(actor, bundle) {
  const b = bundle || {};
  if (b.format !== BUNDLE_FORMAT) throw new Error('That is not a Mission Minded clinic backup file.');
  if (!b.event || !Array.isArray(b.patients)) throw new Error('This backup file is incomplete or damaged.');

  const counts = { patients: 0, updated: 0, consents: 0, xrays: 0 };
  const tx = db.transaction(() => {
    // The event first — everything else hangs off it.
    let ev = b.event.uid ? db.prepare('SELECT * FROM events WHERE uid = ?').get(b.event.uid) : null;
    if (!ev) ev = db.prepare('SELECT * FROM events WHERE name = ? AND created_at = ?').get(b.event.name, b.event.created_at);
    let eventId;
    if (ev) {
      eventId = ev.id;
    } else {
      const info = db.prepare(
        `INSERT INTO events (uid, name, location, start_date, end_date, languages, active, created_at, selected_at, cities, slots, walkin_health)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
      ).run(b.event.uid || crypto.randomUUID(), b.event.name, b.event.location || '', b.event.start_date || today(),
        b.event.end_date || '', b.event.languages || 'en,es', 0, b.event.created_at || now(), null,
        b.event.cities == null ? null : sanitizeCities(safeJson(b.event.cities, b.event.cities)),
        (() => { try { return sanitizeSlots(b.event.slots); } catch (_) { return null; } })(),
        sanitizeWalkinHealth(b.event.walkin_health));
      eventId = info.lastInsertRowid;
    }

    // Patients, keyed by uid so a repeat import updates instead of duplicating.
    const PCOLS = ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email',
      'demographics', 'medical_history', 'dental_history', 'status', 'created_at', 'updated_at',
      'dismissed_at', 'dismissed_by_name', 'arrived_at', 'arrived_by_name', 'left_early_reason'];
    // A backup's treatment row is the record as it stood when the backup was
    // made. Restored over a record signed off and locked here since, it
    // silently unlocked it and put back the unsigned chart, and one taken at an
    // earlier sign-off put back the chart an administrator has since unlocked,
    // amended and had signed again — under a trail that still recorded the
    // amendment. So the rule sync uses (olderThanLock) applies: a backup whose
    // last lock or unlock comes before the last one here is older than the
    // signed record, which stays whole — and so, over a record locked here, is
    // one of the same sign-off (orSame). The other way round, a backup taken at
    // sign-off would lock again a record an administrator has since unlocked
    // to amend, with what it held before the amendment — as a patient's older
    // USB file would (unlockedSinceFile), so that record stays as it is too.
    // A backup made before the record was charted at all has no treatment row
    // to weigh, and a record locked here since is kept the same way.
    // Keeping the chart and restoring the rest of the visit left a patient back
    // "in treatment" (or at Vitals) under a signed, locked chart: no clinician
    // could complete or lock it again, and check-out never listed them. So for
    // such a record the restore also leaves what the lock protects — the
    // patient's stage and check-out, name, date of birth, gender and histories
    // (contact details are still restored, as they are still editable), and the
    // triage row with its vitals and route.
    const uidOfBackupId = new Map(b.patients.map((p) => [p.id, p.uid]));
    const puidOf = (row) => uidOfBackupId.get(row.patient_id);
    const backupTx = new Map((b.treatments || []).map((r) => [puidOf(r), r]));
    const keepsSigned = new Set();
    for (const p of b.patients) {
      const here = p.uid ? db.prepare('SELECT id FROM patients WHERE uid = ?').get(p.uid) : null;
      const t = here ? db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(here.id) : null;
      if (!t) continue;
      const row = backupTx.get(p.uid);
      const kept = row
        ? olderThanLock(t.id, row, { orSame: true }) || (!t.locked && Number(row.locked) === 1 && unlockedSinceFile(t, { treatment: row }))
        : !!t.locked;
      if (kept) keepsSigned.add(p.uid);
    }
    // Its stamp stays too: the row here is as new as the lock it kept.
    const SIGNED_PCOLS = ['status', 'dismissed_at', 'dismissed_by_name', 'first_name', 'last_name', 'dob', 'gender', 'medical_history', 'dental_history', 'updated_at'];
    const idByUid = new Map();
    for (const p of b.patients) {
      const uid = p.uid || crypto.randomUUID();
      const existing = db.prepare('SELECT id FROM patients WHERE uid = ?').get(uid);
      // A backup from an older version lacks the newer columns; those keep
      // what this laptop has (or take the default) rather than being blanked.
      const pcols = writableCols('patients', PCOLS, p, null)
        .filter((c) => !(existing && keepsSigned.has(uid) && SIGNED_PCOLS.includes(c)));
      if (existing) {
        db.prepare(`UPDATE patients SET ${pcols.map((c) => c + '=?, ').join('')}event_id=? WHERE id=?`)
          .run(...pcols.map((c) => p[c]), eventId, existing.id);
        idByUid.set(uid, existing.id);
        counts.updated++;
      } else {
        const info = db.prepare(
          `INSERT INTO patients (uid, event_id${pcols.map((c) => ', ' + c).join('')}) VALUES (?, ?${pcols.map(() => ', ?').join('')})`
        ).run(uid, eventId, ...pcols.map((c) => p[c]));
        idByUid.set(uid, info.lastInsertRowid);
        counts.patients++;
      }
    }

    // Child rows. triage/treatments are one-per-patient, so they upsert on the
    // patient rather than on their own uid.
    const childOf = (row) => {
      const puid = puidOf(row);
      return puid ? idByUid.get(puid) : null;
    };
    const restoreOnePerPatient = (table, cols) => {
      for (const row of (b[table] || [])) {
        const pid = childOf(row);
        if (!pid) continue;
        const existing = db.prepare(`SELECT * FROM ${table} WHERE patient_id = ?`).get(pid);
        // The signed record here stays whole (keepsSigned, above).
        if (existing && (table === 'treatments' || table === 'triage') && keepsSigned.has(puidOf(row))) continue;
        // Keys an older backup never had keep their local value / default.
        const use = writableCols(table, cols, row, existing);
        // The lock trail says who unlocked a signed-off record and why. A backup
        // from before the trail existed, or before this record was signed off,
        // carries none (or an empty one), and writing that over the trail here
        // wiped it; the two are merged, as a USB import merges them.
        const trailHere = table === 'treatments' && existing ? lockHistoryOf(existing) : [];
        const vals = use.map((c) => (c === 'lock_history' && trailHere.length
          ? JSON.stringify(mergeLockTrails(trailHere, lockHistoryOf(row))) : row[c]));
        if (existing) {
          if (use.length) db.prepare(`UPDATE ${table} SET ${use.map((c) => c + '=?').join(', ')} WHERE id=?`).run(...vals, existing.id);
        } else {
          db.prepare(`INSERT INTO ${table} (uid, patient_id${use.map((c) => ', ' + c).join('')}) VALUES (?, ?${use.map(() => ', ?').join('')})`)
            .run(row.uid || crypto.randomUUID(), pid, ...vals);
        }
      }
    };
    const restoreMany = (table, cols, counterKey) => {
      for (const row of (b[table] || [])) {
        const pid = childOf(row);
        if (!pid) continue;
        const uid = row.uid || crypto.randomUUID();
        const existing = db.prepare(`SELECT id FROM ${table} WHERE uid = ?`).get(uid);
        const use = writableCols(table, cols, row, null);
        const vals = use.map((c) => row[c]);
        if (existing) {
          if (use.length) db.prepare(`UPDATE ${table} SET ${use.map((c) => c + '=?').join(', ')} WHERE id=?`).run(...vals, existing.id);
        } else {
          db.prepare(`INSERT INTO ${table} (uid, patient_id${use.map((c) => ', ' + c).join('')}) VALUES (?, ?${use.map(() => ', ?').join('')})`)
            .run(uid, pid, ...vals);
          if (counterKey) counts[counterKey]++;
        }
      }
    };
    restoreOnePerPatient('triage', SYNC_COLS.triage);
    restoreOnePerPatient('treatments', SYNC_COLS.treatment);
    restoreMany('consents', SYNC_COLS.consent, 'consents');
    restoreMany('xrays', SYNC_COLS.xray, 'xrays');
    restoreOnePerPatient('exit_surveys', SYNC_COLS.survey, 'exit_surveys');
    // The survey totals, by uid. A tally only ever grows (its laptop adds
    // to it, nobody else writes it), so the copy with more responses is the
    // newer, whatever its stamp — an offline laptop's was never stamped. It
    // keeps the stamp it came with and is marked as written then (content_rev):
    // stamped now, it would outrank — on the server and on its own laptop —
    // every survey that laptop has added since the backup was made.
    //   Two refinements. The responses ride in the stamp, just after the time
    // it came with: the server and every laptop take a copy only over an OLDER
    // stamp, so a fuller copy carried with the same stamp the server holds
    // already (an owner that synced, then stopped syncing, and kept taking
    // surveys; or a second backup of a laptop that never synced) was refused
    // everywhere but here. Any stamp the owner makes later still wins: its time
    // is later. And a tally whose clinic was DELETED here sorts just above that
    // deletion — the deletion was the newer thing, and the owner's copy went
    // with it — or the restored totals lost to the deletion on the server.
    for (const r of (Array.isArray(b.survey_tallies) ? b.survey_tallies : [])) {
      if (!r || !r.uid) continue;
      const counts = countsText(r.counts);
      const responses = Number(r.responses) || 0;
      let stamp = (r.updated_at || '1970-01-01T00:00:00.000Z@import') + '~' + String(responses).padStart(10, '0');
      const tomb = db.prepare('SELECT updated_at FROM tombstones WHERE uid = ?').get(r.uid);
      if (tomb && tomb.updated_at && String(tomb.updated_at) >= stamp) stamp = justAbove(tomb.updated_at);
      const here = db.prepare('SELECT id, responses FROM survey_tallies WHERE uid = ?').get(r.uid);
      if (here && (Number(here.responses) || 0) >= responses) continue;
      if (!here) {
        db.prepare('INSERT INTO survey_tallies (uid, event_id, device, responses, counts, updated_at) VALUES (?,?,?,?,?,?)')
          .run(r.uid, eventId, String(r.device || ''), responses, counts, stamp);
      } else {
        db.prepare('UPDATE survey_tallies SET responses = ?, counts = ?, updated_at = ? WHERE id = ?').run(responses, counts, stamp, here.id);
      }
      const row = db.prepare('SELECT * FROM survey_tallies WHERE uid = ?').get(r.uid);
      db.prepare('UPDATE survey_tallies SET content_rev = ?, synced_rev = NULL WHERE id = ?').run(sig(buildData('survey_tally', row)), row.id);
    }
    return eventId;
  });
  const eventId = tx();
  // A restored record must not be re-deleted by its own tombstone on the next
  // sync — and the cloud copy must be re-published, so clear the sent marker.
  const uids = [];
  // The EVENT first. Restoring a clinic that had been deleted outright rebuilt
  // its patients but left the event's own tombstone standing, so the next sync
  // deleted the whole clinic again — the restore silently undid itself.
  if (b.event && b.event.uid) uids.push(b.event.uid);
  for (const p of (b.patients || [])) if (p.uid) uids.push(p.uid);
  for (const t of ['triage', 'treatments', 'consents', 'xrays', 'exit_surveys', 'survey_tallies']) {
    for (const r of (b[t] || [])) if (r.uid) uids.push(r.uid);
  }
  if (uids.length) {
    const chunk = 400;
    for (let i = 0; i < uids.length; i += chunk) {
      const part = uids.slice(i, i + chunk);
      db.prepare(`DELETE FROM tombstones WHERE uid IN (${part.map(() => '?').join(',')})`).run(...part);
      // The cloud treats a deletion as sticky, so a restored row has to say
      // explicitly that it is a deliberate revival or it will be refused.
      db.prepare(`INSERT INTO undeletes (uid, created_at) VALUES ${part.map(() => '(?,?)').join(',')}
                  ON CONFLICT(uid) DO NOTHING`).run(...part.flatMap((u) => [u, now()]));
    }
  }
  audit(actor, 'import', 'event', eventId, `${counts.patients} restored, ${counts.updated} updated`);
  return { ok: true, event_id: eventId, ...counts };
}

// The de-identified figures a finished clinic leaves behind. Everything here is
// a count or a band — there is no row that belongs to a person, so it can sit on
// the server indefinitely without holding patient information.
// The de-identified counting, over whatever rows it is given. Shared by the
// live database and by a rebuild from an exported backup, so a recovered report
// can never disagree with the one the clinic saw on the day.
// THE counting rules. Everything that reports a number — the live Reports tab,
// the totals kept when a clinic is finished, a report rebuilt from a backup —
// goes through these, so a clinic can never be shown two different answers to
// the same question depending on which screen it is read from.
// v0.0.24: a filling or extraction marked for a future visit was not done at
// this one, and is not counted (DLabels.thisVisitRows).
const countFillings = (t) => (t ? DLabels.thisVisitRows(safeJson(t.fillings, [])).length : 0);
// An extraction row with 'other' ticked and no tooth number is a note, not a
// procedure — the live tab has always excluded those, so the kept totals must too.
const countExtractions = (t) => (t ? DLabels.thisVisitRows(safeJson(t.extractions, [])).filter((e) => !e.other || e.tooth).length : 0);
// A cleaning counts once per patient, and only if something was actually
// recorded — 'quad_detail' and 'teeth' are notes attached to a cleaning, not
// evidence that one happened.
const didCleaning = (t) => {
  if (!t) return false;
  const cl = safeJson(t.cleaning, {}) || {};
  return Object.entries(cl).some(([k, v]) => v && k !== 'quad_detail' && k !== 'teeth');
};
// Through the clinic and gone: treatment finished, or checked out and left.
const isFinishedStatus = (s) => s === 'completed' || s === 'dismissed';
// A referral counts when it sends the patient somewhere — a reason or urgency
// typed with no destination is a note, not a referral.
const madeReferral = (t) => {
  const r = t ? safeJson(t.referral_out, null) : null;
  return !!(r && ((Array.isArray(r.to) && r.to.length) || (r.to_other && String(r.to_other).trim())));
};
// X-rays TAKEN is the number the dentist typed at the chair. A visit from before
// that field existed, or where it was left blank, counts its uploaded images
// instead — the only figure it has, and what "x-rays taken" meant until now.
const xraysTakenOf = (tri, images) => {
  const typed = tri && tri.xrays_taken != null && tri.xrays_taken !== '' ? Number(tri.xrays_taken) : NaN;
  return Number.isFinite(typed) && typed >= 0 ? typed : images;
};

// One town, one bucket. "Sandy, OR", "sandy, OR" and "Sandy , OR" were three
// rows of the by-city table a grant return is written from; they are folded
// together ignoring case and spacing, under the spelling most of them used (the
// first one met on a tie). Mutates and returns the map; keys stay readable
// "Town, ST" and "Not recorded" is left as it is.
function foldCityCounts(map) {
  const groups = new Map();
  for (const [key, n] of Object.entries(map || {})) {
    const fold = key === 'Not recorded' ? key : key.replace(/\s+/g, ' ').replace(/\s*,\s*/g, ', ').trim().toLowerCase();
    if (!groups.has(fold)) groups.set(fold, []);
    groups.get(fold).push([key, Number(n) || 0]);
  }
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const winner = members.reduce((best, cur) => (cur[1] > best[1] ? cur : best));
    const total = members.reduce((sum, [, n]) => sum + n, 0);
    members.forEach(([key]) => { delete map[key]; });
    map[winner[0]] = total;
  }
  return map;
}

function summarize(event, patients, treatmentOf, xrayCountOf, triageOf, surveyOf, surveyTallies = []) {
  const bump = (o, k) => { const key = k || 'Not recorded'; o[key] = (o[key] || 0) + 1; };
  // An impossible age is 'Not recorded', not a band. A date of birth typed after
  // the visit gives a negative number, which would otherwise satisfy `a < 18`
  // and render a data-entry error as a child in the demographic table.
  const ageBand = (a) => (a == null || a < 0 || a >= 130 ? 'Not recorded' : a < 18 ? 'Under 18' : a < 35 ? '18–34' : a < 55 ? '35–54' : '55+');
  // Age AS OF THE VISIT. Using today's date would move boundary-crossers every
  // time a report is rebuilt, so the same clinic would report different bands.
  const ageAtVisit = (p) => {
    if (!p.dob) return null;
    const born = new Date(p.dob), seen = new Date(p.created_at || Date.now());
    if (isNaN(born) || isNaN(seen)) return p.age == null ? null : p.age;
    return Math.floor((seen.getTime() - born.getTime()) / (365.25 * 24 * 3600 * 1000));
  };
  const dayOf = (iso) => (String(iso || '').slice(0, 10) || 'Not recorded');
  const by_gender = {}, by_age = {}, by_language = {}, by_city = {}, by_day = {}, by_status = {}, by_race = {};
  const conditions = {}, visit_types = {}, days = {};
  const dayRow = (k) => (days[k] = days[k] || { date: k, seen: 0, completed: 0, fillings: 0, extractions: 0, cleanings: 0, treatments: 0 });
  let extractions = 0, fillings = 0, cleanings = 0, xrays = 0, completed = 0;
  let xrays_taken = 0, referrals = 0;
  let checked_out = 0, left_early = 0, flagged = 0, patients_with_xray = 0;
  let pre_signups = 0, pre_checked_out = 0, onsite_signups = 0, onsite_checked_out = 0;
  // Mean age is kept as a SUM and a COUNT, never as an average. mergeSummaries
  // adds the NUM fields together, and averaging two stored averages across
  // clinics of different sizes gives a number that is simply wrong.
  let age_sum = 0, age_known = 0;
  // People, not ticks: someone choosing three categories counts once here and
  // three times in by_race, so a percentage of race_answered is of patients and
  // a percentage of by_race is of selections. Both are useful; conflating them
  // is how a demographic table ends up summing past 100%.
  let race_answered = 0, race_declined = 0;
  for (const p of patients) {
    const d = p.demographics || {}, m = p.medical_history || {}, dh = p.dental_history || {};
    bump(by_gender, p.gender); bump(by_language, p.language);
    const ageV = ageAtVisit(p);
    bump(by_age, ageBand(ageV));
    // A date of birth typed after the visit date yields a negative age; one such
    // record would drag a whole clinic's average, so it is banded but not meaned.
    if (ageV != null && ageV >= 0 && ageV < 130) { age_sum += ageV; age_known++; }
    let races = Array.isArray(d.race) ? d.race.filter(Boolean) : [];
    // "Prefer not to answer" is about the list, so it replaces it. The kiosk
    // enforces this, but a row can also arrive by sync or by clinic import, and
    // one patient must never appear as both "White" and "declined".
    if (races.includes('prefer_not')) races = ['prefer_not'];
    if (!races.length) bump(by_race, null);
    else races.forEach((r) => bump(by_race, r));
    if (races.includes('prefer_not')) race_declined++;
    else if (races.length) race_answered++;
    const cityName = String(d.city || '').replace(/\s+/g, ' ').trim();
    bump(by_city, cityName ? (cityName + (d.state ? ', ' + d.state : '')) : 'Not recorded');
    bump(by_day, dayOf(p.created_at));
    bump(by_status, p.status);
    bump(visit_types, dh.visit_type);
    // 'none' and 'other' are what the form stores for "none of these" and "I
    // typed something" — not conditions, so never counted as one.
    (m.conditions || []).forEach((c) => { if (c && c !== 'none' && c !== 'other') bump(conditions, c); });
    // A patient checked out before their visit was finished left; their
    // visit did not finish, and is counted for what it was.
    const finished = isFinishedStatus(p.status) && !p.left_early_reason;
    if (finished) completed++;
    if (p.status === 'dismissed') checked_out++;
    if (p.status === 'dismissed' && p.left_early_reason) left_early++;
    // Where the patient came from: the online link, or the front desk.
    if (d.preregistered) { pre_signups++; if (p.status === 'dismissed') pre_checked_out++; }
    else { onsite_signups++; if (p.status === 'dismissed') onsite_checked_out++; }
    const tri = triageOf ? triageOf(p) : null;
    if (tri && safeJson(tri.flags, []).length) flagged++;
    const t = treatmentOf(p);
    const f = countFillings(t), x = countExtractions(t), c = didCleaning(t) ? 1 : 0;
    extractions += x; fillings += f; cleanings += c;
    const nx = xrayCountOf(p);
    xrays += nx;
    if (nx) patients_with_xray++;
    xrays_taken += xraysTakenOf(tri, nx);
    if (madeReferral(t)) referrals++;

    const seenDay = dayRow(dayOf(p.created_at));
    seenDay.seen++;
    const txDay = dayRow(dayOf((t && t.completed_at) || p.updated_at || p.created_at));
    txDay.fillings += f; txDay.extractions += x; txDay.cleanings += c;
    txDay.treatments += f + x + c;
    if (finished) txDay.completed++;
  }
  foldCityCounts(by_city);
  // The exit survey, as counts only. Every answer is a closed choice, so a
  // tally of them carries nothing that belongs to a person — which is the whole
  // point: these figures are what a grant return is written from, and they have
  // to survive the clinic purging its patient records.
  // Counted per stage. Since v0.0.15 only check-out asks, so for a new clinic
  // `registration` is all not_asked; the stage block is kept because rows from
  // the split-survey builds (v0.0.10–v0.0.14) carry a registration outcome, and
  // reports kept by those builds must still merge with these. The Reports tab
  // and the export show the registration line only when it has a real count.
  const survey = {
    responses: 0, declined: 0, not_asked: 0, answers: {},
    registration: { completed: 0, declined: 0, not_asked: 0 },
    exit: { completed: 0, declined: 0, not_asked: 0 },
  };
  for (const p of patients) {
    const sv = surveyOf ? surveyOf(p) : null;
    for (const stage of ['registration', 'exit']) {
      const st = sv ? sv[`${stage}_status`] : null;
      if (st === 'completed') survey[stage].completed++;
      else if (st === 'declined') survey[stage].declined++;
      else survey[stage].not_asked++;
    }
    // The headline trio stays the CHECK-OUT figures, so a report kept by an
    // older build still means the same thing when the two are merged.
    if (!sv) { survey.not_asked++; continue; }
    if (sv.declined) survey.declined++; else survey.responses++;
    // Answers are tallied whenever the row holds any. A check-out decline
    // stores none since v0.0.15, so this changes nothing for a new row; but a
    // patient who answered the household questions at registration on an older
    // build and then declined at check-out gave those answers, and until now
    // they were silently left out of every total. Percentages are of the people
    // who answered each question, so they stay honest either way.
    const ans = typeof sv.answers === 'string' ? safeJson(sv.answers, {}) : (sv.answers || {});
    for (const [q, v] of Object.entries(ans)) {
      const bucket = (survey.answers[q] = survey.answers[q] || {});
      // A select-all question contributes once per option chosen, so its
      // percentages are of respondents, not of ticks.
      for (const one of (Array.isArray(v) ? v : [v])) bucket[one] = (bucket[one] || 0) + 1;
    }
  }
  // v0.0.24: the totals kept apart from the patients, a tally per laptop —
  // added in. A patient's row says the survey was answered; the tallies say
  // how many chose each answer.
  for (const raw of (Array.isArray(surveyTallies) ? surveyTallies : [])) {
    const counts = typeof raw === 'string' ? safeJson(raw, {}) : (raw || {});
    for (const [q, vals] of Object.entries(counts || {})) {
      if (!vals || typeof vals !== 'object') continue;
      const bucket = (survey.answers[q] = survey.answers[q] || {});
      for (const [one, n] of Object.entries(vals)) { const k = Number(n); if (k > 0) bucket[one] = (bucket[one] || 0) + k; }
    }
  }

  return {
    survey,
    event_name: event ? event.name : null,
    event_location: event ? event.location : null,
    event_start: event ? event.start_date : null,
    patients_seen: patients.length,
    visits_completed: completed,
    checked_out,
    left_early,
    flagged,
    patients_with_xray,
    pre_signups, pre_checked_out, onsite_signups, onsite_checked_out,
    extractions, fillings, cleanings, xrays,
    // v0.0.15: xrays is the images uploaded; xrays_taken is what was taken.
    xrays_taken, referrals,
    by_gender, by_age, by_language, by_city, by_day, by_status, visit_types, by_race,
    age_sum, age_known, race_answered, race_declined,
    conditions,
    days: Object.values(days).filter((d) => d.date !== 'Not recorded').sort((a, b) => (a.date < b.date ? -1 : 1)),
    generated_at: now(),
  };
}

function buildEventSummary(eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  const patients = db.prepare('SELECT * FROM patients WHERE event_id = ?').all(evId).map(rowToPatient);
  return summarize(
    event, patients,
    (p) => db.prepare('SELECT * FROM treatments WHERE patient_id = ?').get(p.id),
    (p) => db.prepare('SELECT COUNT(*) AS n FROM xrays WHERE patient_id = ?').get(p.id).n,
    (p) => db.prepare('SELECT flags, xrays_taken FROM triage WHERE patient_id = ?').get(p.id),
    (p) => db.prepare('SELECT answers, declined, registration_status, exit_status FROM exit_surveys WHERE patient_id = ?').get(p.id),
    db.prepare('SELECT counts FROM survey_tallies WHERE event_id = ?').all(evId).map((r) => r.counts),
  );
}

// Add two summaries together. Counters sum, breakdown maps merge key-by-key,
// day rows merge by date. Fields a summary predates are simply absent and count
// as zero, so a report kept by an older version still contributes its totals.
function mergeSummaries(list) {
  const NUM = ['patients_seen', 'visits_completed', 'checked_out', 'left_early', 'flagged', 'patients_with_xray',
    'pre_signups', 'pre_checked_out', 'onsite_signups', 'onsite_checked_out',
    'extractions', 'fillings', 'cleanings', 'xrays', 'referrals',
    'age_sum', 'age_known', 'race_answered', 'race_declined'];
  const MAPS = ['by_gender', 'by_age', 'by_language', 'by_city', 'by_day', 'by_status', 'visit_types', 'conditions', 'by_race'];
  const SURVEY_NUM = ['responses', 'declined', 'not_asked'];
  const out = { generated_at: now() };
  NUM.forEach((k) => { out[k] = 0; });
  out.xrays_taken = 0;
  MAPS.forEach((k) => { out[k] = {}; });
  out.survey = {
    responses: 0, declined: 0, not_asked: 0, answers: {},
    registration: { completed: 0, declined: 0, not_asked: 0 },
    exit: { completed: 0, declined: 0, not_asked: 0 },
  };
  const days = {};
  // Totals kept by an older version hold only the headline counts. Coercing
  // their missing fields to 0 is right for the sum, but the page must be able to
  // SAY so — a check-out rate of "0%" that really means "not recorded then" is
  // worse than no figure at all.
  let legacy = 0;
  for (const s of list) {
    if (!s) continue;
    if (s.checked_out === undefined) legacy++;
    // Totals kept before v0.0.15 have no xrays_taken; for them "x-rays taken"
    // was the image count, so that is what they contribute — the same fallback
    // summarize() applies to a single visit. A kept report has no referrals
    // figure at all, and contributes zero to that one.
    out.xrays_taken += s.xrays_taken !== undefined ? (Number(s.xrays_taken) || 0) : (Number(s.xrays) || 0);
    NUM.forEach((k) => { out[k] += Number(s[k]) || 0; });
    MAPS.forEach((k) => {
      Object.entries(s[k] || {}).forEach(([kk, v]) => { out[k][kk] = (out[k][kk] || 0) + (Number(v) || 0); });
    });
    // Survey tallies add like any other breakdown, one level deeper: question
    // -> option -> count. A report kept before the survey existed simply has
    // none, which contributes zero rather than breaking the merge.
    if (s.survey) {
      SURVEY_NUM.forEach((k) => { out.survey[k] += Number(s.survey[k]) || 0; });
      for (const stage of ['registration', 'exit']) {
        // A report kept by v0.0.8–v0.0.9 has no stage blocks: its survey was
        // asked at check-out, so its headline trio (always the check-out
        // figures) IS its check-out outcome. Adding nothing here left every
        // merged report — the Reports tab and the export both read one —
        // saying "0" at check-out above that report's own answers. Nothing was
        // asked at registration then, so that block gets nothing.
        const src = s.survey[stage] || (stage === 'exit'
          ? { completed: s.survey.responses, declined: s.survey.declined, not_asked: s.survey.not_asked } : {});
        out.survey[stage] = out.survey[stage] || { completed: 0, declined: 0, not_asked: 0 };
        ['completed', 'declined', 'not_asked'].forEach((k) => { out.survey[stage][k] += Number(src[k]) || 0; });
      }
      Object.entries(s.survey.answers || {}).forEach(([q, opts]) => {
        const bucket = (out.survey.answers[q] = out.survey.answers[q] || {});
        Object.entries(opts || {}).forEach(([o, v]) => { bucket[o] = (bucket[o] || 0) + (Number(v) || 0); });
      });
    }
    (s.days || []).forEach((d) => {
      const row = (days[d.date] = days[d.date] || { date: d.date, seen: 0, completed: 0, fillings: 0, extractions: 0, cleanings: 0, treatments: 0 });
      ['seen', 'completed', 'fillings', 'extractions', 'cleanings', 'treatments'].forEach((k) => { row[k] += Number(d[k]) || 0; });
    });
  }
  out.days = Object.values(days).sort((a, b) => (a.date < b.date ? -1 : 1));
  // Kept reports are frozen with whatever spelling they were counted under, so
  // the fold is applied to the merged totals too, not only to new counts.
  foldCityCounts(out.by_city);
  out.legacy_parts = legacy;
  return out;
}

// The numbers behind the Reports tab, for one event or for all of them.
//
// The bug this exists to kill: the tab computed from the live patient list
// alone, so the moment a clinic was finished or purged — which is exactly when
// its report matters — it contributed ZERO to "All events". Here every event
// with patients is counted from its records, and every event without them
// contributes the de-identified totals kept when its records were removed.
function reportRollup(scope) {
  const all = scope == null || scope === 'all' || scope === '';
  const events = db.prepare('SELECT * FROM events ORDER BY id').all();
  const keptBy = new Map(listEventReports().map((r) => [r.event_id, r]));
  const wanted = all ? events : events.filter((e) => e.id === Number(scope));
  const parts = [], live_events = [], kept_events = [];
  // A report whose EVENT row is gone (the clinic was deleted outright) still
  // counts. Walking events alone would have hidden exactly the figures that the
  // deletion was supposed to leave behind.
  const known = new Set(events.map((e) => e.id));
  for (const [evId, rec] of keptBy) {
    if (known.has(evId)) continue;
    if (!all && Number(scope) !== evId) continue;
    const sm = rec.summary || {};
    parts.push(sm);
    kept_events.push({
      id: evId, name: rec.event_name || sm.event_name || 'Deleted clinic', location: sm.event_location || null,
      finished_at: rec.finished_at, finished_by_name: rec.finished_by_name,
      patients_seen: rec.patients_seen || 0, event_deleted: true,
    });
  }
  for (const ev of wanted) {
    const n = db.prepare('SELECT COUNT(*) AS n FROM patients WHERE event_id = ?').get(ev.id).n;
    if (n > 0) {
      // Records are still here: count them, which also refreshes anything a
      // stale kept summary would have got wrong.
      parts.push(buildEventSummary(ev.id));
      live_events.push({ id: ev.id, name: ev.name, location: ev.location });
    } else if (keptBy.has(ev.id)) {
      const rec = keptBy.get(ev.id);
      parts.push(rec.summary || {});
      kept_events.push({
        id: ev.id, name: ev.name || (rec.summary && rec.summary.event_name), location: ev.location,
        finished_at: rec.finished_at, finished_by_name: rec.finished_by_name,
        patients_seen: rec.patients_seen || 0,
      });
    }
  }
  const summary = mergeSummaries(parts);
  const single = !all ? (wanted[0] || null) : null;
  const orphan = !all && !single && kept_events.length === 1 ? kept_events[0] : null;
  if (single) {
    summary.event_name = single.name;
    summary.event_location = single.location;
    summary.event_start = single.start_date;
  } else if (orphan) {
    summary.event_name = orphan.name;
    summary.event_location = orphan.location;
  }
  return {
    scope: all ? 'all' : Number(scope),
    all,
    event: single
      ? { id: single.id, name: single.name, location: single.location }
      : (orphan ? { id: orphan.id, name: orphan.name, location: orphan.location, deleted: true } : null),
    live_events,
    kept_events,
    source: live_events.length && kept_events.length ? 'mixed' : (kept_events.length ? 'kept' : 'live'),
    summary,
  };
}

// Store (or refresh) an event's kept totals. Called before ANY path that removes
// patients, so the numbers a clinic reports on can never be destroyed by a
// deletion — only the people can.
function captureEventSummary(actor, eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const summary = buildEventSummary(evId);
  const existing = db.prepare('SELECT id FROM event_reports WHERE event_id = ?').get(evId);
  if (existing) {
    db.prepare('UPDATE event_reports SET summary=?, patients_seen=?, finished_at=?, finished_by_name=?, updated_at=?, synced_rev=NULL, content_rev=NULL WHERE id=?')
      .run(JSON.stringify(summary), summary.patients_seen, now(), (actor && actor.full_name) || null, now(), existing.id);
  } else {
    db.prepare(`INSERT INTO event_reports (uid, event_id, summary, patients_seen, finished_at, finished_by_name, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), evId, JSON.stringify(summary), summary.patients_seen, now(),
        (actor && actor.full_name) || null, now(), now());
  }
  return summary;
}

// Rebuild an event's totals from an exported backup, WITHOUT restoring any
// patients. This is the recovery path for a clinic that purged before the
// totals were being captured: the numbers come back, the people do not.
function rebuildSummaryFromBundle(actor, bundle) {
  const b = bundle || {};
  if (b.format !== BUNDLE_FORMAT) throw new Error('That is not a Mission Minded clinic backup file.');
  if (!b.event || !Array.isArray(b.patients)) throw new Error('This backup file is incomplete or damaged.');
  const txBy = new Map((b.treatments || []).map((r) => [r.patient_id, r]));
  const triBy = new Map((b.triage || []).map((r) => [r.patient_id, r]));
  const xrayCount = {};
  (b.xrays || []).forEach((x) => { xrayCount[x.patient_id] = (xrayCount[x.patient_id] || 0) + 1; });
  const patients = b.patients.map((p) => rowToPatient({ ...p }));
  const svBy = new Map((b.exit_surveys || []).map((r) => [r.patient_id, r]));
  const summary = summarize(b.event, patients, (p) => txBy.get(p.id), (p) => xrayCount[p.id] || 0, (p) => triBy.get(p.id), (p) => svBy.get(p.id),
    (b.survey_tallies || []).map((r) => r && r.counts));

  // Attach to the matching local event if there is one; otherwise recreate the
  // event shell (name/date only) so the report has somewhere to live.
  let ev = b.event.uid ? db.prepare('SELECT * FROM events WHERE uid = ?').get(b.event.uid) : null;
  if (!ev) ev = db.prepare('SELECT * FROM events WHERE name = ? AND created_at = ?').get(b.event.name, b.event.created_at);
  let eventId;
  if (ev) eventId = ev.id;
  else {
    eventId = db.prepare(
      `INSERT INTO events (uid, name, location, start_date, end_date, languages, active, created_at, selected_at, cities)
       VALUES (?,?,?,?,?,?,0,?,NULL,?)`
    ).run(b.event.uid || crypto.randomUUID(), b.event.name, b.event.location || '', b.event.start_date || today(),
      b.event.end_date || '', b.event.languages || 'en,es', b.event.created_at || now(),
      b.event.cities == null ? null : sanitizeCities(safeJson(b.event.cities, b.event.cities))).lastInsertRowid;
  }
  const existing = db.prepare('SELECT id FROM event_reports WHERE event_id = ?').get(eventId);
  if (existing) {
    db.prepare('UPDATE event_reports SET summary=?, patients_seen=?, finished_at=?, finished_by_name=?, updated_at=?, synced_rev=NULL, content_rev=NULL WHERE id=?')
      .run(JSON.stringify(summary), summary.patients_seen, now(), (actor && actor.full_name) || null, now(), existing.id);
  } else {
    db.prepare(`INSERT INTO event_reports (uid, event_id, summary, patients_seen, finished_at, finished_by_name, created_at, updated_at)
                VALUES (?,?,?,?,?,?,?,?)`)
      .run(crypto.randomUUID(), eventId, JSON.stringify(summary), summary.patients_seen, now(),
        (actor && actor.full_name) || null, now(), now());
  }
  audit(actor, 'rebuild_report', 'event', eventId, `${summary.patients_seen} patient(s) recounted from a backup`);
  return { ok: true, event_id: eventId, event_name: summary.event_name, summary };
}

// Remove every patient record for an event from THIS device and, via tombstones,
// from the cloud and every other station. Irreversible by design — the caller is
// expected to have exported a backup first, which the UI enforces.
function purgeEventPatients(actor, eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  if (!ev) throw new Error('Event not found.');
  // ALWAYS keep the de-identified totals before the people go. Previously only
  // "Finish clinic" did this, so the Delete button — the one that unlocks right
  // after an export — destroyed the clinic's reporting figures outright.
  captureEventSummary(actor, evId);
  ensureUids(); // nothing can be tombstoned that has no uid yet
  const patients = db.prepare('SELECT id, uid FROM patients WHERE event_id = ?').all(evId);
  const tomb = db.prepare(
    `INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at)
     VALUES (?,?,?,?,NULL,?) ON CONFLICT(uid) DO UPDATE SET synced_rev = NULL, updated_at = excluded.updated_at`
  );
  // Deleting the patient row locally cascades to the chart, but the CLOUD holds
  // each row separately — so every child needs its own tombstone. Miss them and
  // the consent signatures and x-ray images (the most identifying data in the
  // system) stay in the cloud forever and are re-served to every station.
  const CHILDREN = [['triage', 'triage'], ['treatments', 'treatment'], ['consents', 'consent'], ['xrays', 'xray'], ['exit_surveys', 'survey']];
  const tx = db.transaction(() => {
    for (const p of patients) {
      for (const [table, entity] of CHILDREN) {
        for (const c of db.prepare(`SELECT uid FROM ${table} WHERE patient_id = ?`).all(p.id)) {
          if (c.uid) tomb.run(c.uid, entity, ev.uid || null, stampNow(), now());
        }
      }
      if (p.uid) tomb.run(p.uid, 'patient', ev.uid || null, stampNow(), now());
      db.prepare('DELETE FROM patients WHERE id = ?').run(p.id);
    }
    // A purged patient's rows may also be parked in the orphan buffer waiting for
    // a parent that will never come back; drop them or they are re-applied later.
    const purged = new Set(patients.map((p) => p.uid).filter(Boolean));
    const pending = safeJson(getSetting('cloud_pending'), []) || [];
    setSetting('cloud_pending', JSON.stringify(pending.filter((r) => !purged.has(r.patient_uid) && !purged.has(r.uid))));
  });
  tx();
  persistStamp();
  // A clinic whose records have been taken off the machines is over. Leaving it
  // active meant the first new walk-in made the event look live again, which hid
  // the kept report and restarted the count from one.
  db.prepare('UPDATE events SET active = 0 WHERE id = ?').run(evId);
  resolveActiveEvent();
  audit(actor, 'purge', 'event', evId, `${patients.length} patient record(s) removed`);
  return { ok: true, removed: patients.length, event_uid: ev.uid || null };
}

// Close a clinic: keep the de-identified figures, remove every patient record.
function finishEvent(actor, eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const ev = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  if (!ev) throw new Error('Event not found.');
  const summary = captureEventSummary(actor, evId);
  const purged = purgeEventPatients(actor, evId);
  db.prepare('UPDATE events SET active = 0 WHERE id = ?').run(evId);
  resolveActiveEvent();
  audit(actor, 'finish', 'event', evId, `${purged.removed} record(s) purged; report kept`);
  return { ok: true, summary, removed: purged.removed, event_uid: ev.uid || null };
}

function listEventReports() {
  return db.prepare(`SELECT r.*, e.name AS event_name, e.location AS event_location, e.start_date
                     FROM event_reports r LEFT JOIN events e ON e.id = r.event_id
                     ORDER BY r.finished_at DESC`).all()
    .map((r) => ({ ...r, summary: safeJson(r.summary, {}) }));
}

function exportEventJson(eventId) {
  const evId = eventId || Number(getSetting('active_event_id'));
  const event = db.prepare('SELECT * FROM events WHERE id = ?').get(evId);
  const patients = db.prepare('SELECT * FROM patients WHERE event_id = ?').all(evId).map((p) => {
    const full = getPatient(p.id);
    return full;
  });
  return { exported_at: now(), event, patients };
}

/* ================================================================== */
/*  v1.1.0 — CLOUD SYNC (row-level, uid-keyed, last-write-wins)        */
/*  Offline-first: these functions are only driven by cloud.js when an */
/*  admin enables sync. Dirtiness is content-based (a row's syncable   */
/*  fields are hashed) so no write path had to change.                 */
/* ================================================================== */

const ENTITY_TABLE = { event: 'events', user: 'users', presence: 'user_sessions', report: 'event_reports', survey_tally: 'survey_tallies', reg_switch: 'registration_switches', patient: 'patients', triage: 'triage', treatment: 'treatments', consent: 'consents', xray: 'xrays', survey: 'exit_surveys', inv_item: 'inventory_items', inv_move: 'inventory_moves' };
// 'user' is applied right after 'event' (a scoped staff account is parented to an
// event, exactly like a patient) and before patients.
// inv_item before inv_move: a movement hangs off an item, so the item has to
// exist locally first or the movement is deferred for nothing.
const APPLY_ORDER = ['event', 'user', 'presence', 'report', 'survey_tally', 'reg_switch', 'inv_item', 'inv_move', 'patient', 'triage', 'treatment', 'consent', 'xray', 'survey'];
// Syncable payload columns per entity (fixed order -> stable content hash).
const SYNC_COLS = {
  // cities: the check-in City list, so every station and the online form offer
  // the same towns.
  // slots (v0.0.24): the pre-registration time slots, which the online form reads.
  // walkin_health (v0.0.26): who asks a walk-in the health questions, so every
  // check-in station and Vitals station works the same way.
  event: ['name', 'location', 'start_date', 'end_date', 'languages', 'active', 'created_at', 'selected_at', 'cities', 'slots', 'walkin_health'],
  // Staff account. salt+hash travel so the account can sign in on every laptop;
  // event scoping travels via event_uid (the parent), NULL for global admins.
  user: ['username', 'full_name', 'role', 'salt', 'hash', 'active', 'created_at'],
  // left_early_reason: a check-out before the visit was finished, and why, so
  // every station's board and the clinic's totals tell it from a finished one.
  patient: ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'demographics', 'medical_history', 'dental_history', 'status', 'created_at', 'dismissed_at', 'dismissed_by_name', 'arrived_at', 'arrived_by_name', 'left_early_reason'],
  // glucose and respiration were recorded at Vitals since v0.0.4 but never
  // listed here, so the blood sugar and breathing rate existed only on the EMT's
  // own laptop — no other station, printed record or clinic restore had them.
  triage: ['complaint', 'flags', 'checklist', 'teeth', 'teeth_notes', 'notes', 'xray_count', 'xray_station', 'assigned_to', 'status', 'triage_signature', 'triage_signer_name', 'triaged_at', 'bp_systolic', 'bp_diastolic', 'heart_rate', 'vitals_at', 'blood_thinner', 'blood_thinner_detail', 'route', 'routed_at', 'emt_review', 'emt_signed_off', 'bp_rechecks', 'triaged_by_name', 'vitals_by_name', 'routed_by_name',
    'xrays_taken', 'treatment_waiting_at', 'treatment_waiting_by_name',
    'glucose', 'respiration', 'history_reviewed_at', 'history_reviewed_by_name'],
  // restorative and services were added as columns in v0.0.4 but never listed
  // here, so the dentist's denture, crown and pulpotomy entries lived only on
  // the laptop that entered them and were dropped by every clinic restore.
  // The lock columns travel with `locked` so every station can say who signed
  // a record off, and who unlocked it and why.
  treatment: ['fillings', 'extractions', 'cleaning', 'anesthetic', 'other_procedures', 'clinical_notes', 'provider_name', 'provider_signature', 'locked', 'completed_at', 'completed_by_name',
    'restorative', 'services', 'referral_out',
    'locked_at', 'locked_by_name', 'unlocked_at', 'unlocked_by_name', 'unlock_reason', 'lock_history'],
  // deemed_consent was added as a column and written by both consent paths, but
  // never listed here — so the HIV/Hepatitis answer a patient gives has been
  // silently dropped on every sync and every USB clinic restore since it shipped.
  // A consent that cannot evidence what was agreed is the one thing this row
  // exists to do.
  consent: ['type', 'version', 'language', 'signer_name', 'relationship', 'signature_png', 'signed_at', 'tooth_numbers', 'amended_by', 'amended_at', 'deemed_consent', 'signature_method'],
  xray: ['station', 'image_png', 'note', 'created_at', 'tooth'],
  // v1.6.0: the de-identified totals a finished clinic leaves behind. Event-
  // scoped like a patient, so it survives on the server after the PHI is gone.
  report: ['summary', 'patients_seen', 'finished_at', 'finished_by_name', 'created_at'],
  // The exit survey. Closed-choice answers only, so the blob carries no free
  // text a patient could be identified by.
  survey: ['version', 'language', 'answers', 'declined', 'completed_at', 'completed_by_name', 'created_at', 'registration_status', 'exit_status'],
  // v0.0.24: a laptop's survey totals for an event, with no patient —
  // event-scoped, like a report.
  survey_tally: ['device', 'responses', 'counts'],
  // v0.0.25: registration closed (1) or open (0) for the event, an optional
  // message for patients, and who changed it when (shown on every laptop).
  reg_switch: ['closed', 'note', 'changed_by_name', 'changed_at', 'decided_at', 'reopens'],
  // v0.0.24: an account signed in on a laptop (see notePresence).
  presence: ['user_uid', 'device', 'computer', 'signed_in_at', 'last_seen', 'signed_out_at'],
  // Supplies. An item is clinic-wide (no parent); a movement is event-scoped so
  // consumption can be reported per clinic.
  inv_item: ['name', 'category', 'unit', 'par_level', 'active', 'notes', 'created_at'],
  inv_move: ['delta', 'reason', 'note', 'created_by_name', 'created_at'],
};
// The lists every station synced with before v0.0.15, frozen. They are what a
// database from before rebaselineSyncColumns existed was hashed under, so they
// are how its rows are recognised as in step. Never edit these: add to
// SYNC_COLS above, and the stored copy of the lists takes care of the rest.
const SYNC_COLS_BEFORE_V0_0_15 = {
  event: ['name', 'location', 'start_date', 'end_date', 'languages', 'active', 'created_at', 'selected_at'],
  user: ['username', 'full_name', 'role', 'salt', 'hash', 'active', 'created_at'],
  patient: ['language', 'first_name', 'last_name', 'dob', 'gender', 'phone', 'email', 'demographics', 'medical_history', 'dental_history', 'status', 'created_at', 'dismissed_at', 'dismissed_by_name', 'arrived_at', 'arrived_by_name'],
  triage: ['complaint', 'flags', 'checklist', 'teeth', 'teeth_notes', 'notes', 'xray_count', 'xray_station', 'assigned_to', 'status', 'triage_signature', 'triage_signer_name', 'triaged_at', 'bp_systolic', 'bp_diastolic', 'heart_rate', 'vitals_at', 'blood_thinner', 'blood_thinner_detail', 'route', 'routed_at', 'emt_review', 'emt_signed_off', 'bp_rechecks', 'triaged_by_name', 'vitals_by_name', 'routed_by_name'],
  treatment: ['fillings', 'extractions', 'cleaning', 'anesthetic', 'other_procedures', 'clinical_notes', 'provider_name', 'provider_signature', 'locked', 'completed_at', 'completed_by_name'],
  consent: ['type', 'version', 'language', 'signer_name', 'relationship', 'signature_png', 'signed_at', 'tooth_numbers', 'amended_by', 'amended_at', 'deemed_consent', 'signature_method'],
  xray: ['station', 'image_png', 'note', 'created_at', 'tooth'],
  report: ['summary', 'patients_seen', 'finished_at', 'finished_by_name', 'created_at'],
  survey: ['version', 'language', 'answers', 'declined', 'completed_at', 'completed_by_name', 'created_at', 'registration_status', 'exit_status'],
  inv_item: ['name', 'category', 'unit', 'par_level', 'active', 'notes', 'created_at'],
  inv_move: ['delta', 'reason', 'note', 'created_by_name', 'created_at'],
};
Object.values(SYNC_COLS_BEFORE_V0_0_15).forEach(Object.freeze);
Object.freeze(SYNC_COLS_BEFORE_V0_0_15);
// Denormalized name field -> the local user-id column it is resolved from.
const NAME_SOURCE = {
  dismissed_by_name: 'dismissed_by', triaged_by_name: 'triaged_by',
  vitals_by_name: 'vitals_by', routed_by_name: 'routed_by', completed_by_name: 'completed_by',
  treatment_waiting_by_name: 'treatment_waiting_by',
};

/* ---------------- An absent key is not a NULL ----------------
   A row that reaches this laptop from a peer still on an older version, or
   from a backup exported before a column existed, has no value at all for that
   column. Writing NULL in its place is not "no change": it erases what this
   laptop holds, and for a NOT NULL column it throws — which silently skipped
   the whole row on sync (fillings and extractions included) and aborted the
   whole restore of an old backup. So a key the incoming row does not carry is
   left out of the write: an UPDATE keeps the local value, an INSERT takes the
   column's default. Used by applyRemoteRows and by the clinic-bundle restore. */
let _colMeta = new Map();
function columnMeta(table) {
  if (!_colMeta.has(table)) {
    const m = new Map();
    for (const c of db.prepare(`PRAGMA table_info(${table})`).all()) m.set(c.name, { notnull: !!c.notnull });
    _colMeta.set(table, m);
  }
  return _colMeta.get(table);
}
// JSON blobs a peer that never received them holds as '{}' — restorative and
// services never synced before v0.0.15, so every other laptop has an empty one.
// Once they sync, that empty copy must not be able to overwrite the dentist's
// real entry. The Dental Triage screen always saves all four restorative
// entries, so a genuine save is never an empty object.
const KEEP_NONEMPTY = { treatments: ['restorative', 'services'] };
// What an account's deletion carries when the laptop that sent it really
// deleted the account (v0.0.16+). No details of the account, only that.
// See collectSyncRows and the user deletion in applyRemoteRows.
const USER_DELETION_DONE = Object.freeze({ carried_out: 1 });
function isEmptyJson(v) {
  if (v == null || v === '') return true;
  if (typeof v === 'object') return !Object.keys(v).length;
  try { const p = JSON.parse(v); return p == null || (typeof p === 'object' && !Object.keys(p).length); } catch { return false; }
}
function writableCols(table, cols, incoming, local) {
  const meta = columnMeta(table);
  const keep = KEEP_NONEMPTY[table] || [];
  return cols.filter((c) => {
    if (!incoming || !Object.prototype.hasOwnProperty.call(incoming, c) || incoming[c] === undefined) return false;
    // NULL into a NOT NULL column can only fail; keep local / take the default.
    if (incoming[c] === null && meta.get(c) && meta.get(c).notnull) return false;
    if (local && keep.includes(c) && isEmptyJson(incoming[c]) && !isEmptyJson(local[c])) return false;
    return true;
  });
}

/* ---------------- A lock is only lifted by an unlock ----------------
   Last-write-wins let any later copy of a treatment row that says "unlocked"
   clear a lock made elsewhere: a laptop still on v0.0.14, or one that saved the
   chart before the sign-off reached it, pushed its stale copy with a newer
   stamp, and every station then read the signed-off record as open — with a
   lock trail whose last word was still "Locked" (a new build's stale copy even
   sent the trail as null and wiped it). An unlocked copy now lifts a lock here
   only when it carries an administrator's unlock made AFTER that lock
   (liftLock always stamps one, strictly after the lock it lifts). Any other
   unlocked copy was saved from the chart as it stood before the lock — every
   edit made after a lock needs an unlock, and saveTreatment refuses the rest —
   so none of it applies: not the sign-off, and not its notes, procedures,
   provider name or signature either. Keeping only the lock and taking the rest
   left a record reported as "Signed off & locked by Dr X" that held content
   nobody signed and no signature, and no clinician could correct it, because a
   locked record refuses every save. The row here stays whole and goes back up
   (applyRemoteRows re-pushes any row it did not take whole), so the cloud and
   the stale laptop get the signed record back. A v0.0.14 laptop's admin move
   that re-opened a record carries no unlock stamp and so does not unlock it
   here; an administrator unlocks it on an updated station. The clinic-backup
   restore applies the same rule (importClinicBundle).
   A LOCKED copy can be just as stale. One signed off at an earlier sign-off —
   before an administrator here unlocked the record and it was amended, and
   perhaps signed again — was taken whole, because it said "locked": the
   amendment, and the unlock and re-lock in its trail, were erased on every
   laptop (the refusal above is what carried such a copy back up: a laptop that
   only ever saw the first sign-off re-pushes it over a stale unlocked copy).
   So a locked copy is older too when the last lock or unlock it knows of comes
   before the last one here. The lock or unlock a laptop last saw is compared,
   not the lock alone, because the re-lock of an amendment is stamped by the
   clock of whichever laptop re-signs it, while its unlock is always stamped
   after the sign-off it lifts. Of two sign-offs neither laptop knew of, the
   later one stands. A locked copy with no stamp at all (an import from before
   any existed) is not judged; it applies as it always has. And an unlocked copy
   is older in the same way over a record an administrator has unlocked here —
   an amendment still open, or a visit re-opened — when it knows of no unlock
   that recent: taken, it put the chart from before the sign-off in place of
   the amendment and cleared the unlock, and the first sign-off then came back
   over it.
   orSame (a clinic-backup restore): over a record locked here, a locked copy
   of the same sign-off, or one with no stamp, is kept out too — as a patient's
   USB file is over any locked record — so a backup cannot put back the stage
   the patient was at when it was made. Sync takes such a copy: under one
   sign-off, the later write is the newer one. */
function lastLockEvent(...stamps) {
  return Math.max(-Infinity, ...stamps.map((x) => Date.parse(x || '')).filter(Number.isFinite));
}
function olderThanLock(treatmentId, incoming, { orSame = false } = {}) {
  const t = db.prepare('SELECT locked, locked_at, completed_at, unlocked_at FROM treatments WHERE id = ?').get(treatmentId);
  if (!t || !incoming) return false;
  // The last lock or unlock this laptop holds. The lock stamp of an unlocked
  // record is the lock its unlock lifted, so there only the unlock counts.
  const here = t.locked ? lastLockEvent(t.locked_at || t.completed_at, t.unlocked_at) : lastLockEvent(t.unlocked_at);
  if (Number(incoming.locked) === 1) {
    const theirs = lastLockEvent(incoming.locked_at || incoming.completed_at, incoming.unlocked_at);
    if (orSame && t.locked) return !(theirs > here);
    return theirs > -Infinity && theirs < here;
  }
  const unlockedAt = Date.parse(incoming.unlocked_at || '');
  if (t.locked) return !(Number.isFinite(unlockedAt) && unlockedAt > here);
  // Unlocked here too, by an administrator (an amendment open, or a visit
  // re-opened): a copy that knows of no unlock that recent was saved from the
  // chart as it stood before the lock that unlock lifted.
  return here > -Infinity && !(Number.isFinite(unlockedAt) && unlockedAt >= here);
}

function nameOfId(uid) { if (!uid) return null; const u = db.prepare('SELECT full_name FROM users WHERE id = ?').get(uid); return u ? u.full_name : null; }
// A globally-unique, totally-ordered revision stamp: a strictly-increasing
// per-device ISO time, PERSISTED across restarts (so a wall-clock rewind can't
// hand out an older stamp), with the device id appended so two devices can never
// produce an identical stamp. String comparison of these stamps is therefore a
// deterministic total order — used identically for the pull cursor AND for
// last-write-wins on both the server and the client, so ms-level ties can neither
// skip a row at a page boundary nor cause the two devices to disagree.
let _lastStamp = null;
function monotonicIso() {
  if (_lastStamp == null) _lastStamp = getSetting('cloud_last_stamp') || '';
  let t = now();
  if (t <= _lastStamp) t = new Date(Date.parse(_lastStamp || t) + 1).toISOString();
  _lastStamp = t;
  return t;
}
function stampNow() {
  return monotonicIso() + '@' + (getSetting('cloud_device_id') || '0');
}
function persistStamp() { if (_lastStamp) setSetting('cloud_last_stamp', _lastStamp); }
function sig(obj) { return crypto.createHash('sha256').update(JSON.stringify(obj)).digest('hex'); }
function uidOf(table, id) { if (!id) return null; const r = db.prepare(`SELECT uid FROM ${table} WHERE id = ?`).get(id); return r ? r.uid : null; }
function localIdByUid(table, uid) { if (!uid) return null; const r = db.prepare(`SELECT id FROM ${table} WHERE uid = ?`).get(uid); return r ? r.id : null; }

// A stamp that sorts immediately after `stamp` and before any later one: the
// same instant, then this device. It replaces the copy that carries `stamp`
// under last-write-wins, and loses to any edit made after it anywhere else.
function justAbove(stamp) {
  return String(stamp) + '~' + (getSetting('cloud_device_id') || '0');
}
// The same promise for a row changed after seeing `stamp` (v0.0.25), at a
// fixed length: the millisecond after it, then this device. Appending to it
// every time instead made the stamp of a switch thrown back and forth grow
// without end once its copy's clock ran ahead of this laptop's.
function stampAbove(stamp) {
  const t = Date.parse(String(stamp).slice(0, 24));
  if (isNaN(t)) return justAbove(stamp);
  const s = new Date(t + 1).toISOString() + '@' + (getSetting('cloud_device_id') || '0');
  return s > String(stamp) ? s : justAbove(stamp);
}

// Build the ordered, stable payload object for a row (denormalizing names).
function buildData(entity, row) {
  return buildDataCols(SYNC_COLS[entity], row);
}
function buildDataCols(cols, row) {
  const out = {};
  for (const col of cols) {
    if (NAME_SOURCE[col]) {
      // Keep an already-stored name verbatim (including an empty string synced
      // from a peer) so its content hash is stable and it isn't re-pushed every
      // cycle; only resolve from the local user id when the column is null.
      out[col] = row[col] != null ? row[col] : (nameOfId(row[NAME_SOURCE[col]]) || null);
    } else {
      out[col] = row[col] === undefined ? null : row[col];
    }
  }
  return out;
}

/* ---------------- A newly synced column is not a new edit ----------------
   Whether a row needs sending is decided by a hash of its synced columns, so
   adding a column to SYNC_COLS changes the hash of EVERY row, and the next sync
   used to re-stamp each one with the current time and push it. Sync pushes
   before it pulls: a laptop whose copy was behind (switched off just before a
   colleague's last edit) pushed its whole stale table with fresh stamps, and
   those won last-write-wins over the newer edits in the cloud and then on every
   laptop — fillings, notes, the completion, the lock.

   So when the lists change, a row that was in step under the OLD lists is
   re-hashed under the new ones and keeps its stamp. A row with an edit still
   waiting to go keeps its stamp too, which is when that edit was made. Only a
   row whose newly synced columns hold something the cloud has never had — the
   dentist's Restorative and Services entries, which were never synced before
   v0.0.15 — is sent again, and with a stamp just above its own: enough to
   replace the copy the cloud holds, never enough to beat a later edit made
   elsewhere. The lists are stored once handled, so the next release that syncs
   another column is dealt with the same way. */
function rebaselineSyncColumns() {
  const current = JSON.stringify(SYNC_COLS);
  const seen = getSetting('sync_cols_seen');
  if (seen === current) return;
  const prior = safeJson(seen, null) || SYNC_COLS_BEFORE_V0_0_15;
  db.transaction(() => {
    for (const [entity, cols] of Object.entries(SYNC_COLS)) {
      const oldCols = prior[entity];
      // A brand-new entity has nothing in the cloud to be in step with.
      if (!Array.isArray(oldCols) || JSON.stringify(oldCols) === JSON.stringify(cols)) continue;
      const table = ENTITY_TABLE[entity];
      const added = cols.filter((c) => !oldCols.includes(c));
      const upd = db.prepare(`UPDATE ${table} SET content_rev = ?, synced_rev = ?, updated_at = ? WHERE id = ?`);
      // content_rev IS NULL: never collected, so first sync stamps it fairly.
      for (const row of db.prepare(`SELECT * FROM ${table} WHERE content_rev IS NOT NULL`).all()) {
        const oldSig = sig(buildDataCols(oldCols, row));
        // Edited since it was last stamped: an ordinary local change, which the
        // next collect stamps now — exactly as it would have without an upgrade.
        if (row.content_rev !== oldSig) continue;
        const data = buildData(entity, row);
        const newSig = sig(data);
        if (row.synced_rev !== oldSig) upd.run(newSig, row.synced_rev, row.updated_at, row.id);
        else if (added.some((c) => !isEmptyJson(data[c]))) upd.run(newSig, row.synced_rev, row.updated_at ? justAbove(row.updated_at) : null, row.id);
        else upd.run(newSig, newSig, row.updated_at, row.id);
      }
    }
    setSetting('sync_cols_seen', current);
  })();
}

// Give every syncable row a uid (once). Cheap, idempotent.
function ensureUids() {
  const tx = db.transaction(() => {
    for (const table of Object.values(ENTITY_TABLE)) {
      const missing = db.prepare(`SELECT id FROM ${table} WHERE uid IS NULL`).all();
      const upd = db.prepare(`UPDATE ${table} SET uid = ? WHERE id = ?`);
      for (const r of missing) upd.run(crypto.randomUUID(), r.id);
    }
  });
  tx();
}

// Local-change cursor: gather dirty rows (content sig != synced_rev) as sync
// envelopes. Stamps updated_at only when the content actually changed (tracked
// by content_rev) so an offline edit keeps its original timestamp for fair LWW.
// v0.0.21: also no more than about maxBytes of row data a push (always one
// row). Counted only in rows, a laptop with a day of X-rays behind it sent
// hundreds of megabytes in one request — more than a Cloudflare Worker may
// receive, or has memory for — and sent it again every few seconds. What is
// left goes with the next push. Every changed row is still stamped now, sent
// or not: a row's stamp is what keeps a change made here from losing to an
// older copy pulled in from another laptop in the meantime.
const PUSH_BYTES = 3000000;
function collectSyncRows(max = 400, maxBytes = PUSH_BYTES) {
  ensureUids();
  const rows = [];
  const mark = [];
  let bytes = 0;
  let full = false;
  for (const entity of APPLY_ORDER) {
    const table = ENTITY_TABLE[entity];
    const all = db.prepare(`SELECT * FROM ${table}`).all();
    for (const row of all) {
      const data = buildData(entity, row);
      const json = JSON.stringify(data);
      const s = crypto.createHash('sha256').update(json).digest('hex'); // sig(data)
      if (s === row.synced_rev) continue; // clean
      // Stamp updated_at only when the content is different from what it was
      // last stamped for (content_rev), keeping timestamps stable across retries.
      let updatedAt = row.updated_at;
      if (row.content_rev !== s || !updatedAt) {
        if (row.content_rev == null && updatedAt && !String(updatedAt).includes('@')) {
          // First sync of a pre-existing row: KEEP its real edit time (fair LWW)
          // but append the device id so the stamp is still globally unique and
          // totally ordered (no page-boundary ties across devices).
          updatedAt = String(updatedAt) + '@' + (getSetting('cloud_device_id') || '0');
          db.prepare(`UPDATE ${table} SET updated_at = ?, content_rev = ? WHERE id = ?`).run(updatedAt, s, row.id);
        } else {
          updatedAt = stampNow();
          // v0.0.25: the registration switch is changed after seeing the copy
          // it holds, so the change outranks it whatever this laptop's clock
          // says: closed here after a reopen from a laptop whose clock runs
          // ahead, the older-looking stamp lost, and the close undid itself.
          if (entity === 'reg_switch' && row.updated_at && String(updatedAt) <= String(row.updated_at)) updatedAt = stampAbove(row.updated_at);
          db.prepare(`UPDATE ${table} SET updated_at = ?, content_rev = ? WHERE id = ?`).run(updatedAt, s, row.id);
        }
      }
      if (full || rows.length >= max || (rows.length && bytes + json.length > maxBytes)) { full = true; continue; }
      bytes += json.length;
      const reviving = !!db.prepare('SELECT 1 FROM undeletes WHERE uid = ?').get(row.uid);
      rows.push({
        entity, uid: row.uid,
        ...(reviving ? { undelete: true } : {}),
        // Patients and (event-scoped) staff both hang off an event; a global admin
        // has event_id NULL -> event_uid NULL (no parent, never deferred on apply).
        // A supply movement belongs to the clinic it happened at (NULL for stock
        // received back at base); a supply ITEM belongs to no event at all.
        event_uid: (entity === 'patient' || entity === 'user' || entity === 'report' || entity === 'survey_tally' || entity === 'reg_switch' || entity === 'inv_move')
          ? uidOf('events', row.event_id) : null,
        // patient_uid is the generic parent slot on the wire. For a movement the
        // parent is its ITEM, not a patient — supplies never touch a chart.
        patient_uid: entity === 'inv_move'
          ? uidOf('inventory_items', row.item_id)
          : ((entity !== 'event' && entity !== 'patient' && entity !== 'user' && entity !== 'presence' && entity !== 'report' && entity !== 'survey_tally' && entity !== 'reg_switch' && entity !== 'inv_item')
            ? uidOf('patients', row.patient_id) : null),
        deleted: 0, updated_at: updatedAt, data,
      });
      mark.push({ table, id: row.id, sig: s, undelete: reviving ? row.uid : null });
    }
  }
  // Deletions travel too. A tombstone carries a uid and nothing else, so a
  // purge reaches every other station and the cloud instead of being quietly
  // undone by the next pull.
  // One exception, an account's deletion made HERE: it says it was carried out
  // (USER_DELETION_DONE). Before v0.0.16 a refused delete — an administrator
  // clicking Delete on her own row — still sent a deletion, and the laptops
  // still on that version keep doing so; an updated laptop holds back such a
  // deletion of an administrator, as those versions did (see applyRemoteRows),
  // and carries out one that says it was. From here it is true: deleteUser and
  // Start fresh record the deletion in the same transaction as the delete, and
  // a stray left by an older version is retired at start
  // (reviveRefusedUserDeletions). recordTombstone notes it on the deletion
  // (tombstones.carried_out). One recorded before that, by an older version,
  // has no note, and counts when this laptop stamped it — as this used to
  // decide for all of them, until a Disconnect or a backup gave the laptop a
  // new device id and its own deletions went without it.
  const ownStamp = '@' + (getSetting('cloud_device_id') || '0');
  for (const tomb of db.prepare('SELECT * FROM tombstones WHERE synced_rev IS NULL').all()) {
    if (rows.length >= max || full) break;
    const done = tomb.entity === 'user' && (!!tomb.carried_out
      || (tomb.carried_out == null && String(tomb.updated_at || '').endsWith(ownStamp)));
    rows.push({
      entity: tomb.entity, uid: tomb.uid,
      event_uid: tomb.event_uid || null, patient_uid: null,
      deleted: 1, updated_at: tomb.updated_at, data: done ? { ...USER_DELETION_DONE } : {},
    });
    mark.push({ tombstone: tomb.uid });
  }
  persistStamp(); // survive restarts / clock rewinds
  return { rows, mark };
}

// Confirm rows as synced (called after a successful push). Only marks clean if
// the content hasn't changed again since it was collected.
function markSynced(mark) {
  const tx = db.transaction(() => {
    for (const m of (mark || [])) {
      if (m.tombstone) {
        db.prepare("UPDATE tombstones SET synced_rev = 'sent' WHERE uid = ?").run(m.tombstone);
        continue;
      }
      db.prepare(`UPDATE ${m.table} SET synced_rev = ? WHERE id = ? AND content_rev = ?`).run(m.sig, m.id, m.sig);
      if (m.undelete) db.prepare('DELETE FROM undeletes WHERE uid = ?').run(m.undelete);
    }
  });
  tx();
}

// Apply remote envelopes into the local database (LWW), remapping parent uids to
// local ids and marking applied rows clean so they are never echoed back.
function applyRemoteRows(remoteRows) {
  // Order matters twice over, in OPPOSITE directions. Creations go parents
  // first, so a child always finds its parent. DELETIONS have to go children
  // first: 'patients.event_id' has no ON DELETE CASCADE, so deleting an event
  // while its patients are still here raises a foreign-key error. That error was
  // caught as a plain skip, which also rolled back the local tombstone — so a
  // clinic deleted on one laptop was silently never deleted on the others, and
  // nothing ever retried it.
  const DELETE_ORDER = APPLY_ORDER.slice().reverse();
  const rank = (r) => (r.deleted ? DELETE_ORDER.indexOf(r.entity) : APPLY_ORDER.indexOf(r.entity) + 100);
  const list = (remoteRows || []).slice().sort((a, b) => rank(a) - rank(b));
  // The newest live copy of each record in this batch. A deletion held back
  // from an earlier pull (deferredRows, retried with every page) can arrive
  // beside a NEWER copy of the same record — which, the server keeping
  // deletions sticky, only a deliberate revival is (a restore; an account whose
  // deletion was recorded by mistake, see reviveRefusedUserDeletions). Applied
  // in order, deletions first, the record was deleted and then re-created:
  // a patient without the chart its deletion cascaded away, an account with
  // nothing it did here pointing at it any more, and signed out. The older
  // deletion loses instead, as it would to the same copy already applied.
  const liveStamp = new Map();
  for (const r of list) {
    if (r.deleted || !r.uid || !r.updated_at) continue;
    const prev = liveStamp.get(r.uid);
    if (prev == null || String(r.updated_at) > String(prev)) liveStamp.set(r.uid, r.updated_at);
  }
  let applied = 0, skipped = 0, deferred = 0, deleted = 0, pushBack = 0;
  const deferredRows = [];
  const applyOne = (env) => {
    const entity = env.entity, table = ENTITY_TABLE[entity];
    if (!table || !env.uid) { skipped++; return; }
    // A tombstone from another station (or the cloud purge): remove the record
    // here too. Children cascade via the schema's ON DELETE CASCADE.
    if (env.deleted) {
      if (env.updated_at && liveStamp.has(env.uid) && String(liveStamp.get(env.uid)) > String(env.updated_at)) { skipped++; return; }
      const hit = db.prepare(`SELECT id, updated_at FROM ${table} WHERE uid = ?`).get(env.uid);
      // Same last-write-wins rule the live branch uses. Without it, a station
      // with a big unpushed backlog has recent local edits wiped by an older
      // deletion it is only now catching up on.
      if (hit && hit.updated_at && env.updated_at && String(hit.updated_at) >= String(env.updated_at)) { skipped++; return; }
      if (hit) {
        if (entity === 'user') {
          // Never the last administrator that can sign in here. deleteUser
          // refuses that on the laptop it is clicked on, but laptops can differ
          // (an administrator made on one and not yet synced), and a deletion
          // recorded by mistake — before v0.0.16 a REFUSED delete was still
          // recorded, see deleteUser — would otherwise leave this laptop with
          // nobody who can manage it. Held back instead, like a deletion whose
          // children are still to come: once another administrator is here,
          // the retry goes through.
          const acct = db.prepare('SELECT role, active, salt, hash FROM users WHERE id = ?').get(hit.id);
          if (acct.role === 'admin' && acct.active
              && db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1").get().n <= 1) {
            deferred++; deferredRows.push(env); return;
          }
          // A staff account is pointed at by everything it did on THIS laptop —
          // its sign-ins in the audit log at the least — which no tombstone from
          // elsewhere will ever clear. So its deletion failed the foreign key
          // here and was held back as "children still to come" for good: "Start
          // fresh" and Delete never reached a laptop the person had used, and
          // they kept signing in on it. Detached first, as deleteUser does.
          // An ADMINISTRATOR's deletion only when it says it was carried out
          // where it was made (USER_DELETION_DONE, sent since v0.0.16). One
          // without it comes from a laptop on an older version, whose Delete
          // sent the deletion even when it refused it ("You cannot delete your
          // own account.", the last administrator): carried out here, she was
          // deleted on every updated laptop while the clinic was still updating,
          // and the old laptop, which kept her, put her back only once it was
          // updated itself. Such a deletion is held back where she has signed
          // in or worked — over the foreign key, below — exactly as before
          // v0.0.16, until the laptop that sent it is updated and sends her back
          // (reviveRefusedUserDeletions) or a deletion that says it was carried
          // out arrives. A staff account's deletion goes through either way:
          // the only refusal an older version sent one for is its own
          // "FOREIGN KEY constraint failed" on a Delete the administrator meant,
          // and its Start fresh sent nothing unless it went through.
          // Nor the shipped admin / admin while it is still on the shipped
          // password here (and, by the hold-back above, not the last
          // administrator): that is what every director is asked to delete, and
          // one who did it on an older laptop sent no marker, so a laptop set up
          // by signing in as admin / admin — which writes a sign-in to the audit
          // log — held that deletion back for good and kept the known password
          // working, its hint on the sign-in screen. Even one such a laptop
          // refused is safe to carry out: it takes nothing but a password the
          // sign-in screen prints, and that laptop, once updated, sends the
          // account back (reviveRefusedUserDeletions).
          const shipped = env.uid === DEFAULT_ADMIN_UID && verifyPassword(DEFAULT_ADMIN_PASSWORD, acct.salt, acct.hash);
          if (acct.role !== 'admin' || (env.data && env.data.carried_out) || shipped) detachUserRefs([hit.id]);
        }
        try { db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(hit.id); deleted++; }
        catch (e) {
          // Still has children here (their tombstones are in a later page).
          // Hand it back so the cursor holds and the next pull retries it,
          // instead of losing the deletion to a swallowed error.
          if (/FOREIGN KEY/i.test(e.message || '')) { deferred++; deferredRows.push(env); return; }
          throw e;
        }
      } else skipped++;
      // Remember the deletion locally too. Without this the record is gone now
      // but any station still holding an old copy re-creates it on the next
      // sync — the patient reappears and the deletion looks like it never took.
      // Marked 'received', not NULL, because this tombstone came FROM the
      // cloud and so is never pushed back to it. Not 'sent' either: that is
      // this laptop's own deletion once the server has it, and on a move to
      // another server only those are passed on (see markAllUnsent). A second,
      // older deletion of the same record (one held back from before, beside
      // the newer one that carried it out) leaves the newer stamp, and what it
      // said, in place.
      const done = entity === 'user' && env.data && env.data.carried_out ? 1 : null;
      db.prepare(`INSERT INTO tombstones (uid, entity, event_uid, updated_at, synced_rev, created_at, carried_out)
                  VALUES (?,?,?,?,'received',?,?)
                  ON CONFLICT(uid) DO UPDATE SET
                    carried_out = CASE WHEN excluded.updated_at >= updated_at THEN excluded.carried_out ELSE carried_out END,
                    updated_at = MAX(updated_at, excluded.updated_at)`)
        .run(env.uid, entity, env.event_uid || null, env.updated_at || stampNow(), now(), done);
      return;
    }
    // Was this record deleted here? A deletion beats any copy that is not newer
    // than the deletion itself. A copy that IS newer means the record was
    // deliberately brought back (a restore, or an edit after the delete), so the
    // tombstone is retired and the row applies normally.
    //
    // This laptop's deletion of the shared admin, kept from before a change of
    // server ('held' — see markAllUnsent; 'local' from v0.0.16), was about
    // another server's copy, or its own: it refuses only admin / admin as a
    // fresh laptop sends it, and gives way to any other copy, which is the
    // clinic's own administrator on this server. And it goes once this server
    // is seen to hold that untouched copy: deleting it there takes nothing but
    // the shipped password, and is what keeps it gone on the laptop that sent
    // it and every laptop joining later. v0.0.16 let it go only when it had
    // never reached a server. One that had ('local') stayed here alone, so on
    // the server the laptop moved to, every laptop that joined later sent in
    // its own admin / admin, and every laptop but this one let it in. Moving
    // is routine on the clinic network: hosting it, joining it, handing it to
    // another laptop.
    const tomb = db.prepare('SELECT updated_at, synced_rev FROM tombstones WHERE uid = ?').get(env.uid);
    if (tomb && (tomb.synced_rev === 'local' || tomb.synced_rev === 'held')) {
      if (isShippedAdminCopy(env.uid, env.updated_at, env.data)) {
        db.prepare('UPDATE tombstones SET synced_rev = NULL WHERE uid = ?').run(env.uid);
        skipped++; return;
      }
      db.prepare('DELETE FROM tombstones WHERE uid = ?').run(env.uid);
    } else if (tomb) {
      if (!(env.updated_at && String(env.updated_at) > String(tomb.updated_at))) { skipped++; return; }
      db.prepare('DELETE FROM tombstones WHERE uid = ?').run(env.uid);
    }
    if (!env.data) { skipped++; return; }
    const existing = db.prepare(`SELECT id, updated_at FROM ${table} WHERE uid = ?`).get(env.uid);
    if (existing && existing.updated_at && env.updated_at && existing.updated_at >= env.updated_at) { skipped++; return; }
    // A tally only grows. A copy with fewer responses than this laptop's is an
    // older one, whatever its stamp: one restored from a backup can sort above
    // the owner's own stamp (see importClinicBundle), and the owner may have
    // added a survey since it last stamped its copy.
    if (entity === 'survey_tally' && existing && env.data) {
      const mine = db.prepare('SELECT responses FROM survey_tallies WHERE id = ?').get(existing.id);
      if (mine && (Number(mine.responses) || 0) > (Number(env.data.responses) || 0)) { skipped++; return; }
    }
    // v0.0.25: the registration switch leans to closed. Two administrators who
    // changed it without hearing of each other's change were ordered by their
    // laptops' clocks — a reopen from a laptop whose clock ran ahead undid a
    // close made after it, and registration opened again with nobody choosing
    // that. Now a reopen undoes a close only if it names that close (it was
    // made on a laptop that had it); otherwise the close stands, and goes back
    // out above the reopen, so every laptop and the server end up closed and
    // an administrator, seeing it, reopens it knowingly. A close is undone
    // only by the reopen that names it.
    if (entity === 'reg_switch' && existing && env.data) {
      const mine = db.prepare('SELECT * FROM registration_switches WHERE id = ?').get(existing.id);
      const inClosed = env.data.closed === 1 || env.data.closed === true || env.data.closed === '1';
      const myClosed = Number(mine.closed) === 1;
      const keepMine = (myClosed && !inClosed && String(env.data.reopens || '') !== String(mine.decided_at || ''))
        || (!myClosed && inClosed && !!mine.reopens && String(mine.reopens) === String(env.data.decided_at || ''));
      if (keepMine) {
        db.prepare('UPDATE registration_switches SET updated_at = ?, content_rev = ?, synced_rev = NULL WHERE id = ?')
          .run(stampAbove(env.updated_at), sig(buildData('reg_switch', mine)), mine.id);
        pushBack++; skipped++; return;
      }
    }
    // Rebuild an ordered data object so the applied sig matches the origin's.
    const data = {};
    for (const col of SYNC_COLS[entity]) data[col] = env.data[col] === undefined ? null : env.data[col];
    // Survey totals are kept in one fixed order (canonicalCounts), whatever
    // order a copy arrives in — before the signature, so the copy stays as
    // its own laptop sent it and is never pushed back from here.
    if (entity === 'survey_tally' && data.counts != null) data.counts = countsText(data.counts);
    const rowSig = sig(data);
    // Resolve parent local id. A child whose parent has not arrived yet is
    // parked and retried; but a child whose parent was deliberately DELETED here
    // has no home and never will, so parking it forever only crowds out the
    // orphans that are genuinely still waiting.
    const parentGone = (uid) => !!(uid && db.prepare('SELECT 1 FROM tombstones WHERE uid = ?').get(uid));
    const noParent = (uid) => { if (parentGone(uid)) { skipped++; return 'skip'; } deferred++; deferredRows.push(env); return 'defer'; };
    let parentCol = null, parentId = null;
    // A supply movement is the one row with TWO parents: the item it moves, and
    // the clinic it moved at. parentCol carries the item; this carries the event.
    let moveEventId;
    if (entity === 'patient' || entity === 'report' || entity === 'survey_tally' || entity === 'reg_switch') { parentCol = 'event_id'; parentId = localIdByUid('events', env.event_uid); if (!parentId) { noParent(env.event_uid); return; } }
    // A supply item stands alone — clinic property, not part of any event.
    else if (entity === 'inv_item' || entity === 'presence') { parentCol = null; parentId = null; }
    else if (entity === 'inv_move') {
      // Parented to its ITEM; the event rides alongside and is optional, because
      // stock received between clinics belongs to no event.
      parentCol = 'item_id';
      parentId = localIdByUid('inventory_items', env.patient_uid);
      if (!parentId) { noParent(env.patient_uid); return; }
      const evId = env.event_uid ? localIdByUid('events', env.event_uid) : null;
      if (env.event_uid && !evId) { noParent(env.event_uid); return; }
      moveEventId = evId;
    }
    else if (entity === 'user') {
      // A staff account is parented to an event (NULL for a global admin). Defer a
      // scoped account whose event hasn't synced here yet; a NULL parent is fine.
      parentCol = 'event_id';
      if (env.event_uid) { parentId = localIdByUid('events', env.event_uid); if (!parentId) { noParent(env.event_uid); return; } }
      else parentId = null;
      const staffCopy = !!env.data && env.data.role !== 'admin';
      // A staff account that arrives with no event, for one this laptop has on
      // an event, keeps its event here. Nothing moves a staff account off its
      // event (only becoming an administrator does); what sends one without is
      // a laptop where its event was deleted from under it, before deleteEvent
      // took the event's staff with it — it has no uid for the event any more.
      // Taken as sent, the account had an administrator's scope here, and two
      // events' "ana" clashed on it: the second was refused for good, so
      // turning her off never reached this laptop.
      if (existing && staffCopy && parentId == null) {
        const here = db.prepare('SELECT event_id FROM users WHERE id = ?').get(existing.id);
        if (here && here.event_id != null) parentId = here.event_id;
      }
      // Username guard: if a DIFFERENT local row already owns this username ON THE
      // SAME EVENT (every device seeds its own 'admin'; two admins could also
      // create the same username offline), adopt that row's identity instead of a
      // colliding INSERT that would otherwise skip this account forever. LWW then
      // reconciles fields. Same event only, as the per-event index is: since
      // v0.0.16 "ana" for the Oct 18 clinic and "ana" for the Oct 25 one are two
      // accounts, and adopting by username alone merged them into one on every
      // laptop. parentId is the event the row arrived for (NULL for an admin).
      // And an administrator only for an administrator, staff for staff. A
      // staff account with no event (an old unscoped one, or one whose event
      // was deleted where it came from) adopts only an account made here and
      // never exchanged — the old unscoped account this guard was for — never
      // one that came from the server under its own uid: with no event to tell
      // them apart, that was another event's "ana", and the two became one.
      if (!existing) {
        const uname = env.data && env.data.username;
        const dupe = uname
          ? db.prepare(`SELECT id FROM users WHERE username = ? AND IFNULL(event_id, 0) = IFNULL(?, 0)
                        AND (role = 'admin') = ?${staffCopy && parentId == null ? ' AND synced_rev IS NULL' : ''}`)
            .get(uname, parentId, staffCopy ? 0 : 1)
          : null;
        if (dupe) { db.prepare('UPDATE users SET uid = ? WHERE id = ?').run(env.uid, dupe.id); return applyOne(env); }
      }
    }
    else if (entity !== 'event') {
      parentCol = 'patient_id'; parentId = localIdByUid('patients', env.patient_uid); if (!parentId) { noParent(env.patient_uid); return; }
      // Guard the UNIQUE(patient_id) tables (triage/treatments): if a row already
      // exists for this patient under a DIFFERENT uid, adopt it instead of a
      // colliding INSERT (can't happen in the normal single-check-in flow, but
      // keeps a stray/duplicate from wedging the whole batch).
      if (!existing && (table === 'triage' || table === 'treatments')) {
        const dupe = db.prepare(`SELECT id FROM ${table} WHERE patient_id = ?`).get(parentId);
        if (dupe) { db.prepare(`UPDATE ${table} SET uid = ? WHERE id = ?`).run(env.uid, dupe.id); return applyOne(env); }
      }
    }
    // Only the keys this row actually carries are written (see writableCols).
    // When this laptop keeps a value the sender did not have, its copy is no
    // longer the row that arrived, and is pushed back (below) — which is what
    // puts the kept value back in the cloud copy the older laptop overwrote.
    // A copy older than the lock this laptop holds writes nothing but what its
    // lock trail adds (see olderThanLock, and the trail below): the signed
    // record stays whole and is re-pushed below.
    const local = existing && KEEP_NONEMPTY[table] ? db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(existing.id) : null;
    const keepLocal = entity === 'treatment' && !!existing && olderThanLock(existing.id, env.data);
    let cols = keepLocal ? [] : writableCols(table, SYNC_COLS[entity], env.data, local);
    // The lock trail says who unlocked a signed-off record and why, and each
    // laptop may hold an entry the other has not seen (two administrators
    // unlocking the same record apart). A copy that applies used to replace the
    // trail here — a stale copy from this build even sent it as null — and one
    // refused kept only this laptop's. Either way it is merged, as a USB import
    // and a backup restore merge it; taken as it arrived when it already holds
    // every entry here, so two laptops agree after one exchange.
    const trail = {};
    if (entity === 'treatment' && existing && env.data.lock_history !== undefined) {
      const here = lockHistoryOf(db.prepare('SELECT lock_history FROM treatments WHERE id = ?').get(existing.id));
      const theirs = lockHistoryOf({ lock_history: env.data.lock_history });
      const keyOf = (e) => [e.action, e.at, e.by || ''].join('|');
      const holdsAll = (a, b) => { const has = new Set(a.map(keyOf)); return b.every((e) => has.has(keyOf(e))); };
      if (keepLocal ? !holdsAll(here, theirs) : !holdsAll(theirs, here)) {
        trail.lock_history = JSON.stringify(mergeLockTrails(here, theirs));
        if (keepLocal) cols = ['lock_history'];
      }
    }
    const vals = cols.map((c) => (c in trail ? trail[c] : data[c]));
    const extraCols = ['uid', 'updated_at', 'synced_rev', 'content_rev'];
    const extraVals = [env.uid, env.updated_at, rowSig, rowSig];
    if (parentCol) { extraCols.push(parentCol); extraVals.push(parentId); }
    if (moveEventId !== undefined) { extraCols.push('event_id'); extraVals.push(moveEventId); }
    if (existing) {
      // Include the parent FK (event_id / patient_id) in the UPDATE so a row that
      // was re-parented on another device (e.g. moved to the shared clinic event)
      // actually moves here too — not just on first INSERT.
      const upCols = [...cols, 'updated_at', 'synced_rev', 'content_rev'];
      const upVals = [...vals, env.updated_at, rowSig, rowSig];
      if (parentCol) { upCols.push(parentCol); upVals.push(parentId); }
      if (moveEventId !== undefined) { upCols.push('event_id'); upVals.push(moveEventId); }
      const setSql = upCols.map((c) => `${c} = ?`).join(', ');
      db.prepare(`UPDATE ${table} SET ${setSql} WHERE id = ?`).run(...upVals, existing.id);
    } else {
      const allCols = [...cols, ...extraCols];
      const ph = allCols.map(() => '?').join(', ');
      db.prepare(`INSERT INTO ${table} (${allCols.join(', ')}) VALUES (${ph})`).run(...vals, ...extraVals);
    }
    // The merged copy differs from what arrived — a column the sender's version
    // does not have, a real Restorative kept against an empty one, a name only
    // this laptop can resolve, a signed record kept against a copy older than
    // its lock — so it has to go back up. It is stamped JUST
    // above the row it merged, never with the current time: a current stamp
    // outranks every edit made elsewhere since the sender's, so a colleague's
    // later, genuine edit was refused here on the next pull and lost in the
    // cloud, and the older laptop's content won everywhere.
    // Only a row that could have been merged is read back and re-hashed: one
    // with a column not written from what arrived, or an existing row whose
    // name the sender left empty, which buildData may fill from the local id
    // (a new row has no local id to fill it from). Every other row IS what
    // arrived, which rowSig already describes — re-reading and re-hashing them
    // all (x-ray images included) doubled the cost of a full pull.
    const mayDiffer = cols.length !== SYNC_COLS[entity].length || Object.keys(trail).length > 0
      || (!!existing && SYNC_COLS[entity].some((c) => NAME_SOURCE[c] && data[c] == null));
    const merged = mayDiffer && env.updated_at ? db.prepare(`SELECT * FROM ${table} WHERE uid = ?`).get(env.uid) : null;
    const mergedSig = merged ? sig(buildData(entity, merged)) : rowSig;
    if (mergedSig !== rowSig) {
      db.prepare(`UPDATE ${table} SET updated_at = ?, content_rev = ? WHERE id = ?`).run(justAbove(env.updated_at), mergedSig, merged.id);
    }
    applied++;
  };
  // Each row is applied in its own transaction so one malformed/poison row can
  // never roll back or wedge the whole pull batch — it is counted and skipped.
  let tallyIn = false;
  for (const env of list) {
    const before = applied;
    try { db.transaction(applyOne)(env); }
    catch (e) { skipped++; }
    if (applied > before && env.entity === 'survey_tally') tallyIn = true;
  }
  // The survey totals: each copy that arrives differs from the one before by
  // one laptop's latest surveys, so the copy it replaced must not linger in
  // the log, where the two could be compared (secure_delete, set at start-up,
  // clears the freed page in the database itself) — as saveExitSurvey does.
  if (tallyIn) { try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { /* a reader is busy: the next one clears it */ } }
  // If any event synced in, re-resolve the clinic's active event so a "Set active"
  // performed on another laptop takes effect here too (highest selected_at wins).
  if (list.some((e) => e.entity === 'event')) resolveActiveEvent();
  // deferredRows = children whose parent wasn't present in THIS batch. The caller
  // (cloud.js) holds the sync cursor back so they are re-pulled, never lost.
  // Deletions are reported separately so a caller (and the user-facing toast)
  // can say "brought in" and "removed" honestly instead of lumping them together.
  // pushBack: rows kept here over the copy that arrived, to be sent back out
  // (the registration switch's close, above a reopen that never knew of it).
  return { applied, skipped, deferred, deleted, deferredRows, pushBack };
}

// Cloud config/state lives in the settings table under a cloud_ prefix.
//
// There is NO built-in server. Earlier versions shipped a hard-coded Worker URL
// and bearer key and connected to it at boot with no user action — which, after
// this app was forked from another organisation's, meant two unrelated clinics
// were reading and writing each other's patient records over one shared key.
// Nothing is baked in now: an endpoint exists only if an administrator typed it
// in, and this function FAILS CLOSED — no URL or no key means no sync, whatever
// cloud_mode happens to say.
//
// v0.0.17: a server can also be the clinic network's host, a laptop on the
// same Wi-Fi (src/main/hub.js). Its certificate's fingerprint (cloud_lan_pin)
// is what makes it that server — cloud.js pins every connection to it — with
// its id (cloud_lan_host, to find it again at a new address) and its name.
// All three are new keys, empty for an internet server; nothing older changes
// meaning.
function getSyncMeta() {
  const url = (getSetting('cloud_url') || '').trim();
  const key = (getSetting('cloud_key') || '').trim();
  const configured = !!url && !!key;
  // Offline unless a clinic both configured a server AND left sync switched on.
  // Defaulting an unconfigured install to 'online' is what made the old
  // always-on behaviour possible, so the default flips when nothing is set up.
  const mode = configured && getSetting('cloud_mode') !== 'offline' ? 'online' : 'offline';
  return {
    url, key, mode,
    enabled: configured && mode === 'online',
    configured,
    deviceId: getSetting('cloud_device_id') || '',
    cursor: getSetting('cloud_cursor') || '',
    lastPush: getSetting('cloud_last_push') || '',
    lastOk: getSetting('cloud_last_ok') || '',
    lastError: getSetting('cloud_last_error') || '',
    lanPin: (getSetting('cloud_lan_pin') || '').trim(),
    lanHost: (getSetting('cloud_lan_host') || '').trim(),
    lanName: getSetting('cloud_lan_name') || '',
    // v0.0.21: records the server refused as too large ([{ entity, uid }]).
    refused: (() => { try { const r = JSON.parse(getSetting('cloud_refused') || '[]'); return Array.isArray(r) ? r : []; } catch { return []; } })(),
  };
}
function setSyncMeta(patch) {
  const map = { url: 'cloud_url', key: 'cloud_key', mode: 'cloud_mode', deviceId: 'cloud_device_id', cursor: 'cloud_cursor', lastPush: 'cloud_last_push', lastOk: 'cloud_last_ok', lastError: 'cloud_last_error',
    lanPin: 'cloud_lan_pin', lanHost: 'cloud_lan_host', lanName: 'cloud_lan_name', refused: 'cloud_refused' };
  for (const [k, v] of Object.entries(patch || {})) {
    // Back-compat: an `enabled` boolean maps onto the online/offline mode.
    if (k === 'enabled') { setSetting('cloud_mode', v ? 'online' : 'offline'); continue; }
    if (!map[k]) continue;
    setSetting(map[k], v == null ? '' : (k === 'refused' ? JSON.stringify(v) : String(v)));
  }
  return getSyncMeta();
}
// Recovery hatch: forget where this station had got to and re-read the whole
// clinic from the cloud on the next sync. Used by Admin -> Cloud -> "Re-sync
// everything" when a station is missing patients the others can see. Applying
// rows is idempotent (last-write-wins), so nothing local is lost or duplicated.
/**
 * Forget the cloud entirely: endpoint, key, and every trace of where this
 * station had got to. Used by Admin -> Cloud -> Disconnect and by the severing
 * migration. Deliberately does NOT delete clinic records — disconnecting is not
 * the same as erasing, and the two are separate, separately-confirmed actions.
 *
 * cloud_cursor_heal is intentionally left at its current value: clearing it
 * makes migrate()'s one-time heal re-fire on the next boot, which blanks the
 * cursor and forces a full re-read from whatever server is configured next.
 */
function disconnectCloud() {
  // cloud_last_url stays: which server this laptop was last on (see
  // cloud.applyConfig), the address only, never the key — and cloud_last_pin
  // with it, which clinic network host that address was.
  for (const k of ['cloud_url', 'cloud_key', 'cloud_cursor', 'cloud_pending',
                   'cloud_device_id', 'cloud_last_push', 'cloud_last_ok', 'cloud_last_error',
                   'cloud_lan_pin', 'cloud_lan_host', 'cloud_lan_name', 'cloud_refused']) {
    db.prepare('DELETE FROM settings WHERE key = ?').run(k);
  }
  // Written, not deleted: an absent cloud_mode is not treated as offline.
  setSetting('cloud_mode', 'offline');
  return { ok: true };
}

function resetSyncCursor() {
  setSetting('cloud_cursor', '');
  setSetting('cloud_pending', '[]');
  return { ok: true };
}

// Count every record and deletion here as not yet sent. synced_rev means "the
// server this laptop is connected to has this version", and once the laptop is
// pointed at a different server — or at any server after a Disconnect — that is
// true of nothing: a row still marked sent was never pushed to the new server,
// so the clinic's other laptops never saw it while this one did. content_rev is
// kept, so each row goes with the stamp of its own last change and loses to
// anything newer the new server already holds. Used by cloud.applyConfig().
//
// Deletions are not all this laptop's to pass on. One it HEARD from the old
// server ('received') is that server's business: re-sent, it deleted the
// record on the new server too, and a server's deletions are sticky. A trial
// server's director deleting the shipped event and admin / admin (both shared
// uids, so they ARE the clinic's event and the clinic's admin on its own
// server) deleted the clinic's event and administrator, and every laptop that
// joined afterwards skipped each patient and event staff account filed under
// it. Kept here, it would still hide the new server's copy from this laptop.
// So those are forgotten, and only this laptop's own deletions ('sent', or
// never sent) go to the new server. The shared event and the shared admin are
// never deleted by a move at all, whoever deleted them: their tombstone was
// about the old server's copy (or this laptop's own placeholder before it had
// a server), and the new server's copy is what this laptop should now get.
//
// But this laptop's own deletion of the shared admin is not forgotten either.
// Forgotten, it took admin / admin back as soon as any fresh laptop joined the
// new server and sent its seed — and a laptop's FIRST connection counts as a
// move, so a director who deleted admin / admin before connecting got it back
// on every laptop, his own included. It is kept, unsent ('held'), against the
// shipped copy alone, and goes once the new server is seen to hold only the
// shipped admin / admin — see applyRemoteRows. And so is a deletion of it this
// laptop only HEARD about (v0.0.17). Forgotten, the next fresh laptop's
// admin / admin was let in by every laptop that had not made the deletion
// itself — on a clinic network, every laptop but the one that hosted it first.
// Whoever made it, all it can take on the new server is the shipped password
// the sign-in screen prints.
//
// sameServer: reconnecting, after a Disconnect, to the server this laptop was
// on. Nothing there is another server's, so the deletions go as they would
// have had it stayed connected.
//
// relay (v0.0.17): a move between the clinic's own servers — to or from its
// clinic network: hosting it, joining it, handing it to another laptop,
// bringing the day up to the internet server. Each of those is the same
// clinic's records moving on, so every deletion here goes too, heard or made
// here (the shared event and admin still as above). Forgotten, a deletion
// made on any other laptop was gone from every laptop that moved, and the
// first laptop to arrive still holding the record — one asleep while it was
// deleted, or the internet server itself — brought the patient back to all of
// them. Between two internet servers they are still forgotten, as above.
function markAllUnsent({ sameServer = false, relay = false } = {}) {
  db.transaction(() => {
    for (const table of Object.values(ENTITY_TABLE)) {
      db.prepare(`UPDATE ${table} SET synced_rev = NULL WHERE synced_rev IS NOT NULL`).run();
    }
    if (!sameServer) {
      db.prepare('DELETE FROM tombstones WHERE uid = ?').run(DEFAULT_EVENT_UID);
      db.prepare('DELETE FROM tombstones WHERE uid = ?').run(regSwitchUid(DEFAULT_EVENT_UID));
      db.prepare("UPDATE tombstones SET synced_rev = 'held' WHERE uid = ?").run(DEFAULT_ADMIN_UID);
    }
    if (!relay) db.prepare("DELETE FROM tombstones WHERE synced_rev = 'received'").run();
    db.prepare("UPDATE tombstones SET synced_rev = NULL WHERE synced_rev IS NOT NULL AND synced_rev NOT IN ('local', 'held')").run();
  })();
  return { ok: true };
}

// Join's question — did the clinic arrive? — is answered by the accounts that
// came from the server. Counting every account here but admin / admin also
// counted the ones this laptop made itself, so a used laptop joining a server
// nobody had sent anything to was told "Clinic downloaded". So the accounts
// here as this laptop is pointed at a server are noted (each row and its
// stamp), and only an active account that is not one of them, as it was then,
// and whose current version was not stamped by this laptop, came down.
// A laptop connected before this note existed is judged by the stamp alone.
function noteAccountsHere() {
  const rows = db.prepare('SELECT id, updated_at FROM users').all();
  setSetting('cloud_accounts_before', JSON.stringify(rows.map((u) => [u.id, u.updated_at || ''])));
}
function accountsFromServer() {
  const before = new Map(safeJson(getSetting('cloud_accounts_before'), []));
  const dev = getSetting('cloud_device_id') || '';
  // Stamped here: never collected (no stamp, or a plain time), stamped by this
  // device ('@id', or '~id' when re-sent just above another's), or stamped
  // before this laptop had a device id at all ('@0', '~0' — the shipped admin's
  // ancient seed stamp among them).
  const stampedHere = (s) => !s || !s.includes('@') || s.endsWith('@0') || s.endsWith('~0')
    || (!!dev && (s.endsWith('@' + dev) || s.endsWith('~' + dev)));
  const shipped = defaultAdminActive();
  return db.prepare('SELECT id, username, role, updated_at FROM users WHERE active = 1').all().filter((u) => {
    const stamp = String(u.updated_at || '');
    if (shipped && u.role === 'admin' && u.username === DEFAULT_ADMIN_USERNAME) return false;
    if (before.has(u.id) && before.get(u.id) === stamp) return false;
    return !stampedHere(stamp);
  }).length;
}

// Before v0.0.16 a deletion heard from the server was marked 'sent', like this
// laptop's own once pushed, so the two cannot be told apart by the mark. They
// can by the stamp: this laptop stamps its own deletions with its device id.
// Once, every older 'sent' deletion not stamped by this laptop is counted as
// heard. Erring that way only means a move to another server does not pass
// such a deletion on — never that it deletes something there.
function classifyReceivedTombstones() {
  if (getSetting('tombstones_received_v1') === 'done') return;
  const dev = getSetting('cloud_device_id') || '';
  db.transaction(() => {
    for (const t of db.prepare("SELECT uid, updated_at FROM tombstones WHERE synced_rev = 'sent'").all()) {
      if (!dev || !String(t.updated_at || '').endsWith('@' + dev)) {
        db.prepare("UPDATE tombstones SET synced_rev = 'received' WHERE uid = ?").run(t.uid);
      }
    }
    setSetting('tombstones_received_v1', 'done');
  })();
}

// v0.0.24: an account signed in on this laptop, kept fresh while it stays
// signed in (ipc.js calls this at sign-in, every few minutes after, and at
// sign-out). One row per laptop and account, so the table cannot grow
// without end.
const PRESENCE_MS = 15 * 60 * 1000;
function notePresence(user, { computer = '', signedOut = false } = {}) {
  if (!user || !user.id) return null;
  const u = db.prepare('SELECT uid FROM users WHERE id = ?').get(user.id);
  if (!u) return null;
  let userUid = u.uid;
  if (!userUid) { userUid = crypto.randomUUID(); db.prepare('UPDATE users SET uid = ? WHERE id = ?').run(userUid, user.id); }
  const device = ensureDeviceId();
  const uid = `presence:${device}:${userUid}`;
  const t = now();
  const row = db.prepare('SELECT id, signed_out_at FROM user_sessions WHERE uid = ?').get(uid);
  const name = String(computer || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 64) || null;
  if (!row) {
    db.prepare('INSERT INTO user_sessions (uid, user_uid, device, computer, signed_in_at, last_seen, signed_out_at) VALUES (?,?,?,?,?,?,?)')
      .run(uid, userUid, device, name, t, t, signedOut ? t : null);
  } else if (signedOut) {
    db.prepare('UPDATE user_sessions SET last_seen = ?, signed_out_at = ? WHERE id = ?').run(t, t, row.id);
  } else {
    // Signing in again after signing out starts a new session.
    db.prepare(`UPDATE user_sessions SET computer = COALESCE(?, computer), last_seen = ?,
      signed_in_at = CASE WHEN signed_out_at IS NOT NULL THEN ? ELSE signed_in_at END, signed_out_at = NULL WHERE id = ?`)
      .run(name, t, t, row.id);
  }
  // Signing out also closes this computer's sign-ins recorded under an older
  // device id (after a Disconnect), so no laptop is told it is in use here.
  if (signedOut && name) {
    db.prepare('UPDATE user_sessions SET signed_out_at = ? WHERE user_uid = ? AND computer = ? AND device != ? AND signed_out_at IS NULL').run(t, userUid, name, device);
  }
  return uid;
}
// Other laptops where this account is signed in now: seen in the last
// fifteen minutes and not signed out. Known only as far as sync has brought
// their rows here.
function otherSessions(user) {
  if (!user || !user.id) return [];
  const u = db.prepare('SELECT uid FROM users WHERE id = ?').get(user.id);
  if (!u || !u.uid) return [];
  const me = getSetting('cloud_device_id') || '';
  const cutoff = Date.now() - PRESENCE_MS;
  return db.prepare('SELECT device, computer, last_seen, signed_out_at FROM user_sessions WHERE user_uid = ?').all(u.uid)
    .filter((r) => r.device !== me && !r.signed_out_at && Date.parse(r.last_seen) >= cutoff)
    .map((r) => ({ computer: r.computer || 'Another laptop', last_seen: r.last_seen }));
}

function ensureDeviceId() {
  let id = getSetting('cloud_device_id');
  if (!id) { id = crypto.randomUUID(); setSetting('cloud_device_id', id); }
  return id;
}

// A small, persistent buffer of pulled rows whose parent wasn't present yet
// (e.g. a treatment arriving before its patient). They are retried on every
// pull until their parent shows up, so the pull cursor can always move forward
// instead of wedging — and no row is ever dropped.
// Sized for a whole clinic day's records rather than a single queue, so a
// station that pulls a big backlog (or re-reads everything after a "Re-sync
// everything") never has to drop a child whose parent lands later in the run.
// If it ever does overflow, the oldest are kept — they are the ones whose parent
// is most likely already on its way — and a re-sync recovers the rest.
const PENDING_CAP = 5000;
function getSyncPending() { return safeJson(getSetting('cloud_pending'), []); }
function setSyncPending(rows) {
  const arr = Array.isArray(rows) ? rows.slice(0, PENDING_CAP) : [];
  setSetting('cloud_pending', JSON.stringify(arr));
}

function close() {
  if (db) db.close();
  db = null;
}

module.exports = {
  init, close,
  login, sessionAccount, listUsers, createUser, updateUser, deleteUser, clearEventStaff,
  saveExitSurvey, getExitSurvey, SURVEY_SCHEMA, SURVEY_MULTI, STAGE_QUESTIONS,
  listInventory, getInventoryItem, saveInventoryItem, recordInventoryMove, deleteInventoryItem,
  inventoryChairUsage, MOVE_REASONS,
  needsSetup, createFirstAdmin, defaultAdminActive,
  DEFAULT_ADMIN_USERNAME, DEFAULT_ADMIN_PASSWORD,
  listEvents, createEvent, updateEvent, setActiveEvent, setEventActive, deleteEvent, getActiveEvent,
  registrationState, setRegistrationClosed, assertRegistrationOpen, REG_NOTE_MAX,
  createPatient, startVisitFromExisting, updatePatient, deletePatient, getPatient, listPatients, searchAllPatients, patientHistory,
  updatePatientSection, SECTION_ROLES, unlockRecord, lockRecord, assertNotLocked,
  findPatientByCode,
  listIncompletePatients, deleteIncompletePatients,
  saveVitals, VITAL_LIMITS, routePatient, healthQuestionsGap, updateConsentTeeth, signTreatment, addPatientConsent, dismissPatient, adminMovePatient, patientAudit, importPatientFromPortable,
  arrivalReadiness, confirmArrival, routeFromVisitType, visitNeedsSurgeryConsent,
  saveTriage, saveTreatment,
  addXray, updateXrayTooth, getXray, listXrays, deleteXray,
  dashboardStats, listAudit, audit,
  backupTo, exportEventJson,
  exportClinicBundle, importClinicBundle, buildEventSummary, captureEventSummary, rebuildSummaryFromBundle,
  mergeSummaries, reportRollup,
  purgeEventPatients, finishEvent, listEventReports,
  getSetting, setSetting, disconnectCloud, resetClinicData,
  // v1.1.0 cloud sync
  collectSyncRows, applyRemoteRows, markSynced, getSyncMeta, setSyncMeta, ensureDeviceId, notePresence, otherSessions, PRESENCE_MS,
  getSyncPending, setSyncPending, resetSyncCursor, markAllUnsent, noteAccountsHere, accountsFromServer,
  // Read-only; lets the harness rebuild a database exactly as v0.0.14 left it.
  SYNC_COLS_BEFORE_V0_0_15,
};

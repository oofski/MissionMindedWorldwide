// Self-contained Node test for worker.js — no external deps.
// Exercises the Worker's default export against a tiny in-memory fake D1 that
// implements prepare().bind().run()/.all()/.first() over an array.
//
// v0.0.17: then runs every check again over the clinic network's D1 — the
// better-sqlite3 wrapper a laptop hosting the clinic network serves this same
// worker.js from (src/main/hub.js) — so the two can never disagree, and checks
// the hub's HTTPS server itself. That pass needs the app's node_modules (it is
// skipped, and says so, where only the cloud/ folder exists).
//
// Run: node test-worker.mjs   (exits non-zero on any failed check)

import worker from './worker.js';
import { createRequire } from 'module';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
// The walk-in form's own definition of a complete medical history. The online
// form must store exactly what it would, so the checks below compare the two.
import { normalizeMedical, INTAKE_CONDITIONS } from '../src/renderer/js/medicalHistory.js';

const CLINIC_KEY = 'super-secret-clinic-key';

let failures = 0;
// Which D1 the checks are running over, named in every line of the second pass.
let passLabel = '';
function check(name, cond) {
  if (cond) {
    console.log('PASS: ' + passLabel + name);
  } else {
    console.log('FAIL: ' + passLabel + name);
    failures++;
  }
}
// The worker under test: the imported module for the fake, a fresh copy of
// the same file for the clinic network pass (see makeD1).
let activeWorker = worker;

// ---------------------------------------------------------------------------
// Tiny fake D1 — recognizes exactly the SQL that worker.js issues.
// ---------------------------------------------------------------------------
function makeFakeD1() {
  const store = new Map(); // uid -> row object
  let seq = 0; // the server's delivery counter (sync_seq table)
  const log = []; // every statement prepared, in order

  function prepare(sql) {
    log.push(sql);
    return {
      _sql: sql,
      _binds: [],
      bind(...args) {
        this._binds = args;
        return this;
      },
      async first() {
        const s = this._sql;
        // Pre-registration: look up an event row by uid (must exist, not deleted).
        if (/SELECT data FROM sync_rows WHERE uid = \? AND entity = 'event' AND deleted = 0/.test(s)) {
          const uid = this._binds[0];
          const row = store.get(uid);
          return row && row.entity === 'event' && !row.deleted ? { data: row.data } : null;
        }
        // v1.10.0: the registration switch, by its uid.
        if (/^SELECT data, deleted FROM sync_rows WHERE uid = \?$/.test(s)) {
          const row = store.get(this._binds[0]);
          return row ? { data: row.data, deleted: row.deleted } : null;
        }
        throw new Error('fake D1: unsupported first() SQL: ' + s);
      },
      async run() {
        const s = this._sql;
        // Self-initializing schema DDL (CREATE TABLE/INDEX IF NOT EXISTS) — the
        // in-memory store needs no schema, so these are no-ops. The v1.5.0
        // migrations (ADD COLUMN / backfill / counter seed) are likewise a no-op
        // here: the in-memory rows carry seq directly.
        if (/^\s*CREATE\s+(TABLE|INDEX)/i.test(s)) {
          return { success: true, meta: { changes: 0 } };
        }
        if (/^\s*ALTER TABLE sync_rows ADD COLUMN seq/.test(s)) {
          return { success: true, meta: { changes: 0 } };
        }
        if (/^\s*UPDATE sync_rows SET seq = rowid/.test(s)) {
          return { success: true, meta: { changes: 0 } };
        }
        if (/^\s*INSERT INTO sync_seq \(id, v\) SELECT 1/.test(s)) {
          return { success: true, meta: { changes: 0 } };
        }
        // v1.8.0 delivery counter: move it on by the n rows about to be written.
        if (/^INSERT INTO sync_seq \(id, v\) VALUES \(1, \?\) ON CONFLICT\(id\) DO UPDATE SET v = v \+ excluded\.v$/.test(s)) {
          seq += Number(this._binds[0]);
          return { success: true, meta: { changes: 1 } };
        }
        // v1.8.0: rows written with their delivery number (counter - n + their
        // place), keeping the newer copy and — unless restored — a deletion.
        const UPSERT = ' ON CONFLICT\\(uid\\) DO UPDATE SET entity = excluded\\.entity, event_uid = excluded\\.event_uid, patient_uid = excluded\\.patient_uid, deleted = excluded\\.deleted, updated_at = excluded\\.updated_at, data = excluded\\.data, seq = excluded\\.seq WHERE excluded\\.updated_at > sync_rows\\.updated_at( AND \\(sync_rows\\.deleted = 0 OR excluded\\.deleted = 1\\))?$';
        const many = new RegExp("^INSERT INTO sync_rows \\(uid, entity, event_uid, patient_uid, deleted, updated_at, data, seq\\) SELECT json_extract\\(value, '\\$\\[0\\]'\\).*, \\(SELECT v FROM sync_seq WHERE id = 1\\) - \\? \\+ json_extract\\(value, '\\$\\[7\\]'\\) FROM json_each\\(\\?\\) WHERE true" + UPSERT).exec(s);
        const one = new RegExp('^INSERT INTO sync_rows \\(uid, entity, event_uid, patient_uid, deleted, updated_at, data, seq\\) VALUES \\(\\?, \\?, \\?, \\?, \\?, \\?, \\?, \\(SELECT v FROM sync_seq WHERE id = 1\\) - \\? \\+ \\?\\)' + UPSERT).exec(s);
        if (many || one) {
          const sticky = !!(many || one)[1];
          const list = many ? JSON.parse(this._binds[1]) : [[...this._binds.slice(0, 7), this._binds[8]]];
          const n = Number(many ? this._binds[0] : this._binds[7]);
          let changes = 0;
          for (const [uid, entity, event_uid, patient_uid, deleted, updated_at, data, place] of list) {
            const ex = store.get(uid);
            if (ex && !(String(updated_at) > String(ex.updated_at))) continue;
            if (ex && sticky && ex.deleted && !deleted) continue;
            store.set(uid, { uid, entity, event_uid, patient_uid, deleted, updated_at, data, seq: seq - n + Number(place) });
            changes++;
          }
          return { success: true, meta: { changes } };
        }
        throw new Error('fake D1: unsupported run() SQL: ' + s);
      },
      async all() {
        const s = this._sql;
        // Push: the stored rows' stamps and deletion flags, a batch of uids at
        // a time — and, for entities whose older builds omit columns, their
        // entity and data in the same read.
        const lookup = /^SELECT uid, updated_at, deleted(, entity, data)? FROM sync_rows WHERE uid IN \(SELECT value FROM json_each\(\?\)\)$/.exec(s);
        if (lookup) {
          const results = [];
          for (const uid of JSON.parse(this._binds[0])) {
            const row = store.get(uid);
            if (!row) continue;
            const out = { uid, updated_at: row.updated_at, deleted: row.deleted ? 1 : 0 };
            if (lookup[1]) Object.assign(out, { entity: row.entity, data: row.data });
            results.push(out);
          }
          return { results };
        }
        // v1.9.0: how many of an event's patients chose each time slot.
        if (/^SELECT CASE WHEN json_valid\(data\) AND json_valid\(json_extract\(data, '\$\.demographics'\)\) THEN json_extract\(json_extract\(data, '\$\.demographics'\), '\$\.prereg_slot'\) END AS slot, COUNT\(\*\) AS n FROM sync_rows WHERE event_uid = \? AND \+entity = 'patient' AND deleted = 0 GROUP BY slot$/.test(s)) {
          const ev = this._binds[0];
          const by = new Map();
          for (const r of store.values()) {
            if (r.entity !== 'patient' || r.event_uid !== ev || r.deleted) continue;
            let slot = null;
            try { const d = JSON.parse(r.data); const demo = typeof d.demographics === 'string' ? JSON.parse(d.demographics) : d.demographics; slot = demo && demo.prereg_slot != null ? demo.prereg_slot : null; } catch (_) { slot = null; }
            by.set(slot, (by.get(slot) || 0) + 1);
          }
          return { results: Array.from(by, ([slot, n]) => ({ slot, n })) };
        }
        // Pull, v1.8.0: the next rows' sizes, then the rows up to a seq.
        const sized = /^SELECT seq, (?:octet_)?length\(data\) AS n FROM sync_rows WHERE seq > \?( AND event_uid = \?)? ORDER BY seq ASC, uid ASC LIMIT \?$/.exec(s);
        const ranged = /^SELECT uid, entity, event_uid, patient_uid, deleted, updated_at, data, seq FROM sync_rows WHERE seq > \? AND seq <= \?( AND event_uid = \?)? ORDER BY seq ASC, uid ASC LIMIT \?$/.exec(s);
        if (sized || ranged) {
          const b = [...this._binds];
          const since = Number(b.shift());
          const upTo = ranged ? Number(b.shift()) : Infinity;
          const eventUid = (sized || ranged)[1] ? b.shift() : undefined;
          const limit = b.shift();
          const rows = Array.from(store.values())
            .filter((r) => r.seq != null && Number(r.seq) > since && Number(r.seq) <= upTo && (eventUid === undefined || r.event_uid === eventUid))
            .sort((a, b2) => (Number(a.seq) - Number(b2.seq)) || (a.uid < b2.uid ? -1 : a.uid > b2.uid ? 1 : 0))
            .slice(0, limit);
          return { results: rows.map((r) => (sized ? { seq: r.seq, n: r.data == null ? null : String(r.data).length } : { ...r })) };
        }
        // Pull from an older app: the legacy timestamp cursor.
        if (/SELECT .* FROM sync_rows WHERE updated_at > \?/.test(s)) {
          const hasEvent = /event_uid = \?/.test(s);
          let since, eventUid, limit;
          if (hasEvent) {
            [since, eventUid, limit] = this._binds;
          } else {
            [since, limit] = this._binds;
          }
          let rows = Array.from(store.values()).filter((r) => String(r.updated_at) > String(since));
          if (hasEvent) rows = rows.filter((r) => r.event_uid === eventUid);
          rows.sort((a, b) => {
            if (a.updated_at < b.updated_at) return -1;
            if (a.updated_at > b.updated_at) return 1;
            return a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0;
          });
          rows = rows.slice(0, limit);
          return { results: rows.map((r) => ({ ...r })) };
        }
        throw new Error('fake D1: unsupported all() SQL: ' + s);
      },
    };
  }

  // D1 runs a batch as one transaction; here, one statement after another.
  async function batch(statements) {
    const out = [];
    for (const st of statements) out.push(await st.run());
    return out;
  }

  return { prepare, batch, _store: store, _log: log };
}

// ---------------------------------------------------------------------------
// The clinic network's D1: hub.js's wrapper over a real SQLite database.
// ---------------------------------------------------------------------------
const requireApp = createRequire(import.meta.url);
// Skipped only where the app is not there at all (the cloud/ folder copied on
// its own); in the app, a missing or broken hub is a failure.
const APP_PATH = new URL('../src/main/db.js', import.meta.url);
let hubMod = null;
const D1_MODE = { kind: 'fake' };
// The same _store / _log the checks read from the fake, read from SQLite.
async function makeSqliteD1() {
  const Database = requireApp('better-sqlite3');
  const sqlite = new Database(':memory:');
  const d = hubMod.d1(sqlite);
  const log = [];
  const DB = {
    prepare(sql) { log.push(sql); return d.prepare(sql); },
    batch: (statements) => d.batch(statements),
    get _store() { return new Map(sqlite.prepare('SELECT * FROM sync_rows').all().map((r) => [r.uid, r])); },
    _log: log,
  };
  // Tables made by the worker itself, as on a real host: a fresh copy of the
  // module, so its "schema ready" flag is not the one an earlier database set.
  const fresh = await hubMod.loadWorker();
  await fresh.fetch(new Request('https://sync.example.com/v1/pull?since=&limit=1', { headers: { Authorization: 'Bearer ' + CLINIC_KEY } }), { CLINIC_KEY, DB: d }, {});
  return DB;
}
const makeD1 = () => (D1_MODE.kind === 'sqlite' ? makeSqliteD1() : makeFakeD1());

// ---------------------------------------------------------------------------
// Helper to invoke the worker like a real HTTP request.
// ---------------------------------------------------------------------------
async function call(env, method, path, { auth, body } = {}) {
  const headers = {};
  if (auth) headers['Authorization'] = 'Bearer ' + auth;
  const init = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const req = new Request('https://sync.example.com' + path, init);
  const res = await activeWorker.fetch(req, env, {});
  let data = null;
  try {
    data = await res.json();
  } catch (_e) {
    data = null;
  }
  return { status: res.status, data, res };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
async function main() {
  const env = { CLINIC_KEY, DB: await makeD1() };

  // --- /health (no auth) ---
  const h = await call(env, 'GET', '/health');
  check(
    '/health ok',
    h.status === 200 &&
      h.data &&
      h.data.ok === true &&
      h.data.service === 'mmw-sync' &&
      h.data.version === '1.10.0' &&
      h.data.seq === true &&
      typeof h.data.time === 'string'
  );

  // --- push without auth -> 401 ---
  const noAuth = await call(env, 'POST', '/v1/push', {
    body: { device_id: 'd1', rows: [] },
  });
  check(
    'push without auth -> 401',
    noAuth.status === 401 && noAuth.data && noAuth.data.ok === false
  );

  // --- push with wrong bearer -> 401 ---
  const badAuth = await call(env, 'POST', '/v1/push', {
    auth: 'not-the-key',
    body: { device_id: 'd1', rows: [] },
  });
  check('push with wrong bearer -> 401', badAuth.status === 401);

  // --- push with correct bearer -> applied count (+ 1 invalid row skipped) ---
  const rows1 = [
    {
      entity: 'event',
      uid: 'evt-1',
      event_uid: null,
      updated_at: '2026-07-04T03:00:00.000Z',
      data: { name: 'Field Day Clinic' },
    },
    {
      entity: 'patient',
      uid: 'pat-1',
      event_uid: 'evt-1',
      updated_at: '2026-07-04T03:05:00.000Z',
      data: { name: 'Alice', vitals_by_name: 'Nurse Joy' },
    },
    {
      entity: 'patient',
      uid: 'pat-2',
      event_uid: 'evt-2',
      updated_at: '2026-07-04T03:06:00.000Z',
      data: { name: 'Bob' },
    },
    // invalid: missing updated_at + data -> must be skipped
    { uid: 'bad-row', entity: 'patient' },
  ];
  const push1 = await call(env, 'POST', '/v1/push', {
    auth: CLINIC_KEY,
    body: { device_id: 'd1', rows: rows1 },
  });
  check(
    'push applied=3 skipped=1 (invalid skipped)',
    push1.status === 200 &&
      push1.data.ok === true &&
      push1.data.applied === 3 &&
      push1.data.skipped === 1 &&
      typeof push1.data.time === 'string'
  );

  // --- LWW: older updated_at is skipped ---
  const older = await call(env, 'POST', '/v1/push', {
    auth: CLINIC_KEY,
    body: {
      device_id: 'd1',
      rows: [
        {
          entity: 'patient',
          uid: 'pat-1',
          event_uid: 'evt-1',
          updated_at: '2026-07-04T02:00:00.000Z', // older than stored 03:05
          data: { name: 'Alice STALE' },
        },
      ],
    },
  });
  check(
    'LWW older updated_at skipped',
    older.data.applied === 0 && older.data.skipped === 1
  );

  // --- LWW: newer updated_at is applied ---
  const newer = await call(env, 'POST', '/v1/push', {
    auth: CLINIC_KEY,
    body: {
      device_id: 'd1',
      rows: [
        {
          entity: 'patient',
          uid: 'pat-1',
          event_uid: 'evt-1',
          updated_at: '2026-07-04T04:00:00.000Z', // newer than stored
          data: { name: 'Alice FRESH' },
        },
      ],
    },
  });
  check(
    'LWW newer updated_at applied',
    newer.data.applied === 1 && newer.data.skipped === 0
  );

  // --- pull since returns rows in asc order with a cursor ---
  const pull = await call(
    env,
    'GET',
    '/v1/pull?since=2026-07-04T00:00:00.000Z&limit=500',
    { auth: CLINIC_KEY }
  );
  const uats = pull.data.rows.map((r) => r.updated_at);
  const ascending = uats.every((v, i, a) => i === 0 || a[i - 1] <= v);
  check(
    'pull ok + 3 rows + ascending order',
    pull.status === 200 &&
      pull.data.ok === true &&
      pull.data.rows.length === 3 &&
      ascending
  );
  check(
    'pull data parsed back to objects',
    pull.data.rows.every(
      (r) => r.data && typeof r.data === 'object' && !Array.isArray(r.data)
    )
  );
  const lastUat = pull.data.rows[pull.data.rows.length - 1].updated_at;
  check(
    'pull cursor = last updated_at',
    pull.data.cursor === lastUat && lastUat === '2026-07-04T04:00:00.000Z'
  );
  check('pull more=false when limit not hit', pull.data.more === false);
  check(
    'pull reflects LWW winner (Alice FRESH)',
    pull.data.rows.find((r) => r.uid === 'pat-1').data.name === 'Alice FRESH'
  );

  // --- pull with event_uid filters ---
  const pullEvt = await call(
    env,
    'GET',
    '/v1/pull?since=2026-07-04T00:00:00.000Z&event_uid=evt-1',
    { auth: CLINIC_KEY }
  );
  check(
    'pull event_uid=evt-1 only returns that event\'s rows',
    pullEvt.data.rows.length === 1 &&
      pullEvt.data.rows[0].uid === 'pat-1' &&
      pullEvt.data.rows.every((r) => r.event_uid === 'evt-1')
  );
  check(
    'pull event_uid filter excludes evt-2 patient',
    pullEvt.data.rows.every((r) => r.uid !== 'pat-2')
  );

  // --- pull with empty result: cursor = incoming since ---
  const pullEmpty = await call(
    env,
    'GET',
    '/v1/pull?since=2030-01-01T00:00:00.000Z',
    { auth: CLINIC_KEY }
  );
  check(
    'pull empty -> cursor = since, more=false',
    pullEmpty.data.rows.length === 0 &&
      pullEmpty.data.cursor === '2030-01-01T00:00:00.000Z' &&
      pullEmpty.data.more === false
  );

  // --- pull with limit hit -> more=true ---
  const pullLim = await call(
    env,
    'GET',
    '/v1/pull?since=2026-07-04T00:00:00.000Z&limit=1',
    { auth: CLINIC_KEY }
  );
  check(
    'pull more=true when limit hit',
    pullLim.data.rows.length === 1 && pullLim.data.more === true
  );

  // --- unknown /v1 route -> 404 ---
  const notFound = await call(env, 'GET', '/v1/nope', { auth: CLINIC_KEY });
  check('unknown /v1 route -> 404', notFound.status === 404);

  // --- unknown top-level route -> 404 ---
  const notFound2 = await call(env, 'GET', '/whatever');
  check('unknown top-level route -> 404', notFound2.status === 404);

  // --- wrong method on push -> 405 ---
  const wrongMethod = await call(env, 'GET', '/v1/push', { auth: CLINIC_KEY });
  check('GET /v1/push -> 405', wrongMethod.status === 405);

  // --- wrong method on health -> 405 ---
  const healthPost = await call(env, 'POST', '/health');
  check('POST /health -> 405', healthPost.status === 405);

  // --- OPTIONS preflight -> 204 with CORS headers ---
  const opt = await call(env, 'OPTIONS', '/v1/push');
  check(
    'OPTIONS preflight -> 204 + CORS',
    opt.status === 204 &&
      opt.res.headers.get('Access-Control-Allow-Origin') === '*'
  );

  // --- CORS header present on a normal JSON response ---
  check(
    'CORS header on /health response',
    h.res.headers.get('Access-Control-Allow-Origin') === '*'
  );

  // --- push accepts data already given as a JSON string ---
  const strData = await call(env, 'POST', '/v1/push', {
    auth: CLINIC_KEY,
    body: {
      device_id: 'd1',
      rows: [
        {
          entity: 'triage',
          uid: 'tri-1',
          patient_uid: 'pat-1',
          updated_at: '2026-07-04T05:00:00.000Z',
          data: JSON.stringify({ bp: '120/80' }),
        },
      ],
    },
  });
  const pullStr = await call(
    env,
    'GET',
    '/v1/pull?since=2026-07-04T04:30:00.000Z',
    { auth: CLINIC_KEY }
  );
  const triRow = pullStr.data.rows.find((r) => r.uid === 'tri-1');
  check(
    'push string data round-trips to an object on pull',
    strData.data.applied === 1 &&
      triRow &&
      typeof triRow.data === 'object' &&
      triRow.data.bp === '120/80'
  );

  // --- Pre-registration (public /checkin) — event 'evt-1' was pushed above ---
  // v1.6.2 requires an emergency contact and an answer to every history
  // question, so every submission below carries them unless it is the one
  // deliberately leaving something out. v0.0.15: the history is Dr. Trinh's
  // form — 25 conditions answered, the allergy gate, medications (or none),
  // major surgery, "Do you smoke?" — and Step 3 is his eight questions.
  const NO_CONDITIONS = Object.fromEntries(INTAKE_CONDITIONS.map((k) => [k, k === 'pregnant' ? 'na' : 'no']));
  const REQ = {
    form_version: 3,
    // The MMW consent's HIV / Hepatitis Yes or No (v0.0.20), as at the kiosk.
    deemed_consent: 'yes',
    // Required online since v0.0.15, as it always was at the kiosk.
    phone: '5550002222',
    emergency_name: 'Kin Contact', emergency_phone: '5550001111',
    under_treatment: 'no', condition_answers: NO_CONDITIONS, medications_none: true,
    major_surgery: 'no', tobacco: 'no', allergy_status: 'nkda',
    pain_cold: 'no', pain_hot: 'no', pain_eating: 'no', toothache_night: 'no',
    pain_touch: 'no', grinding_night: 'no', jaw_pain_waking: 'no', sores: 'no',
    // Required since the last-dental-visit question became a closed dropdown.
    prior_dentist: 'about_2_years',
    // Required since the online form started asking which clinics to queue for.
    services: ['dental'],
  };
  async function getText(path) {
    const res = await activeWorker.fetch(new Request('https://sync.example.com' + path, { method: 'GET' }), env, {});
    return { status: res.status, ctype: res.headers.get('content-type') || '', text: await res.text() };
  }
  const formGet = await getText('/checkin/evt-1');
  check('GET /checkin/<event> serves the HTML form for that event',
    formGet.status === 200 && /text\/html/.test(formGet.ctype) && formGet.text.includes('Field Day Clinic') && /Pre-registration/i.test(formGet.text));

  const badGet = await getText('/checkin/does-not-exist');
  check('GET /checkin/<unknown> -> 404 error page', badGet.status === 404 && /not valid|not found/i.test(badGet.text));

  // Full check-in-parity submission WITH a signed general consent.
  const preReg = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ,
      first_name: 'Pre', last_name: 'Reg', dob: '1990-01-02', gender: 'female', phone: '(555) 123-4567', language: 'es',
      address: '1 Main St', city: 'Sandy', state: 'OR', emergency_name: 'Kin', emergency_phone: '5550001111',
      visit_type: 'filling', allergy_status: 'yes', allergies: ['penicillin', 'other', 'made_up'], allergies_other: 'shellfish',
      condition_answers: { ...NO_CONDITIONS, diabetes: 'yes', bleeding: 'unsure' }, conditions_other: 'Gout',
      medications_none: false, med_keys: ['metformin', 'warfarin', 'not_a_drug'], medications_other: ['Fish oil'],
      major_surgery: 'yes', surgery_sites: ['knee', 'spleen'],
      under_treatment: 'yes', tobacco: 'no', pain_cold: 'yes', prior_dentist: 'about_2_years',
      // A retired Step 3 question posted straight to the endpoint.
      gum_bleeding: 'yes',
      consent_agree: true, signer_name: 'Pre Reg', relationship: 'Self', signature_png: 'data:image/png;base64,AAAA',
    },
  });
  check('POST /checkin/<event> accepts a full submission with a signed consent', preReg.status === 200 && preReg.data && preReg.data.ok === true);

  const stored = Array.from(env.DB._store.values()).find((r) => r.entity === 'patient' && r.event_uid === 'evt-1' && /@prereg$/.test(String(r.updated_at)));
  const pd = stored ? JSON.parse(stored.data) : null;
  check('pre-registration is stored as a checked-in patient row scoped to the event',
    !!pd && pd.status === 'checked_in' && pd.first_name === 'Pre' && pd.last_name === 'Reg');
  const demo = pd ? JSON.parse(pd.demographics) : null;
  const mh = pd ? JSON.parse(pd.medical_history) : null;
  const dh = pd ? JSON.parse(pd.dental_history) : null;
  check('pre-registration maps ALL the in-person options natively (parity)',
    !!demo && demo.preregistered === true && demo.address === '1 Main St' && demo.city === 'Sandy' && demo.state === 'OR' && demo.emergency_name === 'Kin' && pd.phone === '5551234567' &&
    !!mh && mh.history_version === 2 && mh.allergy_status === 'yes' && mh.allergies.includes('penicillin') && mh.allergies_other === 'shellfish' &&
    mh.condition_answers.diabetes === 'yes' && mh.condition_answers.bleeding === 'unsure' && mh.under_treatment === 'yes' && mh.tobacco === 'no' &&
    !!dh && dh.visit_type === 'filling' && dh.pain_cold === 'yes' && dh.prior_dentist === 'about_2_years');
  // The walk-in form's own normaliser, run over the same answers, must produce
  // the very history the online form stored — derived fields and all. This is
  // what makes the blood-thinner rules, the report counts and the flags read a
  // pre-registration exactly as they read a walk-in.
  {
    const expected = normalizeMedical({
      under_treatment: 'yes', condition_answers: { ...NO_CONDITIONS, diabetes: 'yes', bleeding: 'unsure' }, conditions_other: 'Gout',
      medications: [{ key: 'metformin', name: 'Metformin (Glucophage)' }, { key: 'warfarin', name: 'Warfarin (Coumadin)' }, { key: 'other', name: 'Fish oil' }],
      major_surgery: 'yes', surgery_sites: ['knee'], tobacco: 'no',
      allergy_status: 'yes', allergies: ['penicillin', 'other'], allergies_other: 'shellfish',
    });
    // Key order is not meaning, so both sides are compared with their keys
    // sorted at EVERY depth. (A replacer array would not do: it filters nested
    // keys too, and condition_answers and each medication row compared as {}.)
    const stable = (v) => (Array.isArray(v) ? v.map(stable)
      : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v);
    const sorted = (o) => JSON.stringify(stable(o));
    check('the comparison below sees the answers and the medications themselves',
      sorted({ a: { x: 1 }, m: [{ key: 'warfarin' }] }) !== sorted({ a: { x: 2 }, m: [{ key: 'aspirin' }] }));
    check('the online history is exactly what the walk-in form would store for the same answers', !!mh && sorted(mh) === sorted(expected));
    check('derived for the report and the flags: conditions = the Yes answers plus the typed one',
      !!mh && JSON.stringify(mh.conditions) === JSON.stringify(['diabetes', 'other']) && mh.conditions_other === 'Gout');
    check('checklist medications are stored by key with the canonical name the blood-thinner rules recognise',
      !!mh && mh.medications.some((x) => x.key === 'warfarin' && x.name === 'Warfarin (Coumadin)') && mh.medications.some((x) => x.key === 'other' && x.name === 'Fish oil'));
    check('only keys the form offers are stored (an invented allergy, drug or body site is dropped)',
      !!mh && !mh.allergies.includes('made_up') && !mh.medications.some((x) => x.key === 'not_a_drug') && JSON.stringify(mh.surgery_sites) === '["knee"]');
    check('a retired Step 3 answer posted straight to the endpoint is not stored', !!dh && dh.gum_bleeding === undefined);
  }
  // The free-text reason is gone from BOTH forms. If the online one kept posting
  // it, pre-registrations would be the only records carrying it and the report
  // would show a split nobody could see.
  check('C2: pre-registration no longer stores a free-text reason', !!dh && dh.reason === undefined);
  // And a free-text value posted directly to the endpoint must not be stored.
  const junkDent = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, first_name: 'Junk', last_name: 'Dent', dob: '1990-01-02', gender: 'male', phone: '5551112222',
      city: 'Sandy', state: 'OR', visit_type: 'cleaning', prior_dentist: 'a while ago',
      consent_agree: true, signer_name: 'Junk Dent', signature_png: 'data:image/png;base64,AAAA' },
  });
  check('C2: a free-text last-dental-visit posted straight to the endpoint is rejected, naming the question',
    junkDent.status === 400 && /When did you last see a dentist\?/.test(junkDent.data.error));

  // The general consent must be written as a consent row bound to that patient.
  const gConsent = Array.from(env.DB._store.values()).find((r) => r.entity === 'consent' && r.patient_uid === stored.uid && JSON.parse(r.data).type === 'general');
  const gc = gConsent ? JSON.parse(gConsent.data) : null;
  check('a SIGNED general consent is filed with the patient (routes into the chart)',
    !!gc && gc.type === 'general' && gc.signer_name === 'Pre Reg' && gc.relationship === 'Self' && typeof gc.signature_png === 'string' && gc.version === 'mmw-general-es-v2' && gc.deemed_consent === 'yes' && gConsent.event_uid === 'evt-1');

  // The MMW consent's HIV / Hepatitis Yes or No is required, as at the kiosk (v0.0.20).
  const noDeemed = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, deemed_consent: '', first_name: 'No', last_name: 'Deemed', dob: '1990-01-01', gender: 'male', city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true, signer_name: 'No Deemed', signature_png: 'data:image/png;base64,AAAA' } });
  const noDeemedEs = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, deemed_consent: 'maybe', language: 'es', first_name: 'Sin', last_name: 'Aviso', dob: '1990-01-01', gender: 'male', city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true, signer_name: 'Sin Aviso', signature_png: 'data:image/png;base64,AAAA' } });
  check('the HIV / Hepatitis Yes or No is required online, as at the kiosk — refused by name, in the patient\'s language',
    noDeemed.status === 400 && /HIV \/ Hepatitis notice/.test(noDeemed.data.error) && noDeemedEs.status === 400 && /VIH \/ Hepatitis/.test(noDeemedEs.data.error));

  // Birthdate and gender are REQUIRED (Sandy Oregon clinic request).
  const noDob = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'No', last_name: 'Dob', gender: 'male', visit_type: 'cleaning', consent_agree: true } });
  check('POST /checkin without a date of birth -> 400', noDob.status === 400 && /date of birth/i.test(noDob.data.error));
  const noGender = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'No', last_name: 'Gender', dob: '1990-01-01', visit_type: 'cleaning', consent_agree: true } });
  check('POST /checkin without a gender -> 400', noGender.status === 400 && /gender/i.test(noGender.data.error));
  // City + state are REQUIRED too — grant-funded clinics report town of origin.
  const noCity = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'No', last_name: 'City', dob: '1990-01-01', gender: 'male', state: 'OR', visit_type: 'cleaning', consent_agree: true } });
  check('POST /checkin without a city -> 400', noCity.status === 400 && /city/i.test(noCity.data.error));
  const noState = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'No', last_name: 'State', dob: '1990-01-01', gender: 'male', city: 'Sandy', visit_type: 'cleaning', consent_agree: true } });
  check('POST /checkin without a state -> 400', noState.status === 400 && /state/i.test(noState.data.error));
  const noCityEs = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'Sin', last_name: 'Ciudad', dob: '1990-01-01', gender: 'male', state: 'OR', language: 'es', consent_agree: true } });
  check('POST /checkin (es) without a city -> Spanish 400', noCityEs.status === 400 && /ciudad/i.test(noCityEs.data.error));

  // A Spanish submission gets Spanish validation errors.
  const noDobEs = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'Sin', last_name: 'Fecha', gender: 'male', language: 'es', consent_agree: true } });
  check('POST /checkin (es) without a date of birth -> Spanish 400', noDobEs.status === 400 && /fecha de nacimiento/i.test(noDobEs.data.error));

  // General consent is REQUIRED — a submission without it is rejected.
  const noConsent = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'No', last_name: 'Consent', dob: '1990-01-01', gender: 'male', city: 'Sandy', state: 'OR', visit_type: 'cleaning' } });
  check('POST /checkin without agreeing to the consent -> 400', noConsent.status === 400 && /consent/i.test(noConsent.data.error));

  // v1.6.0: consent must be SIGNED, not just ticked. A pre-registration without
  // a signature would reach the clinic looking complete while the dentist still
  // has to stop and capture consent at the chair.
  const base = { first_name: 'Un', last_name: 'Signed', dob: '1990-01-01', gender: 'male', city: 'Sandy', state: 'OR', visit_type: 'cleaning' };
  const noSig = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, ...base, consent_agree: true, signer_name: 'Un Signed' } });
  check('POST /checkin agreed but NOT signed -> 400', noSig.status === 400 && /sign the consent/i.test(noSig.data.error));
  const noSigner = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, ...base, consent_agree: true, signature_png: 'data:image/png;base64,AAAA' } });
  check('POST /checkin signed but no name typed -> 400', noSigner.status === 400 && /type your name/i.test(noSigner.data.error));
  const noSigEs = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, ...base, language: 'es', consent_agree: true, signer_name: 'Sin Firma' } });
  check('POST /checkin (es) not signed -> Spanish 400', noSigEs.status === 400 && /firme el consentimiento/i.test(noSigEs.data.error));

  // An extraction ALSO needs the Oral Surgery consent signed — a general
  // signature alone is not enough.
  const exNoSurgerySig = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, ...base, last_name: 'Extraction', visit_type: 'extraction_pain', consent_agree: true, signer_name: 'Un Signed',
      signature_png: 'data:image/png;base64,AAAA', surgery_agree: true },
  });
  check('POST /checkin extraction agreed but surgery NOT signed -> 400',
    exNoSurgerySig.status === 400 && /sign the oral surgery/i.test(exNoSurgerySig.data.error));

  // A NON-extraction visit must NOT be asked for the surgery consent.
  const cleaningOk = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, ...base, last_name: 'Cleaning', consent_agree: true, signer_name: 'Un Signed', signature_png: 'data:image/png;base64,AAAA' },
  });
  check('POST /checkin cleaning needs only the general consent -> 200', cleaningOk.status === 200 && cleaningOk.data.ok === true);
  const cleanRow = Array.from(env.DB._store.values()).find((r) => r.entity === 'patient' && JSON.parse(r.data).last_name === 'Cleaning');
  const cleanConsents = Array.from(env.DB._store.values()).filter((r) => r.entity === 'consent' && r.patient_uid === cleanRow.uid);
  check('a cleaning files exactly one consent, and it carries a signature',
    cleanConsents.length === 1 && JSON.parse(cleanConsents[0].data).type === 'general' &&
    /^data:image\//.test(JSON.parse(cleanConsents[0].data).signature_png || ''));

  // The form itself marks both signatures required.
  const sigForm = await getText('/checkin/evt-1');
  check('the form marks the signature required and blocks submit until it is drawn',
    /Signature <span class="req">\*<\/span>/.test(sigForm.text) &&
    sigForm.text.includes('T.errSign') && sigForm.text.includes('T.errSignSurgery') &&
    !/Signature \(optional\)/.test(sigForm.text));

  // An extraction visit also requires (and files) the Oral Surgery consent.
  const noSurgery = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'Ex', last_name: 'Tract', dob: '1990-01-01', gender: 'male', city: 'Sandy', state: 'OR', visit_type: 'extraction_pain', consent_agree: true, signer_name: 'Ex Tract', signature_png: 'data:image/png;base64,BBBB' } });
  check('POST /checkin extraction without surgery consent -> 400', noSurgery.status === 400 && /surgery/i.test(noSurgery.data.error));
  const withSurgery = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: 'Ex', last_name: 'Tract', dob: '1990-01-01', gender: 'male', city: 'Sandy', state: 'OR', visit_type: 'extraction_pain', consent_agree: true, surgery_agree: true, surgery_teeth: '14, 15', signer_name: 'Ex Tract', signature_png: 'data:image/png;base64,BBBB', surgery_signature_png: 'data:image/png;base64,CCCC' } });
  check('POST /checkin extraction WITH surgery consent -> 200', withSurgery.status === 200 && withSurgery.data.ok === true);
  const exPatient = Array.from(env.DB._store.values()).find((r) => r.entity === 'patient' && JSON.parse(r.data).last_name === 'Tract');
  const surgeryRow = Array.from(env.DB._store.values()).find((r) => r.entity === 'consent' && r.patient_uid === exPatient.uid && JSON.parse(r.data).type === 'oral_surgery');
  const sc = surgeryRow ? JSON.parse(surgeryRow.data) : null;
  check('the Oral Surgery consent is filed with tooth numbers + signature',
    !!sc && sc.type === 'oral_surgery' && sc.tooth_numbers === '14, 15' && typeof sc.signature_png === 'string');

  const noName = await call(env, 'POST', '/checkin/evt-1', { body: { ...REQ, ...REQ, first_name: '', last_name: '', consent_agree: true } });
  check('POST /checkin with no name -> 400', noName.status === 400 && noName.data.ok === false);

  const postBadEvent = await call(env, 'POST', '/checkin/does-not-exist', { body: { ...REQ, ...REQ, first_name: 'A', last_name: 'B', consent_agree: true } });
  check('POST /checkin/<unknown> -> 404 (only real events accept submissions)', postBadEvent.status === 404 && postBadEvent.data.ok === false);

  // The GET form now carries the FULL option set + consent text.
  const fullForm = await getText('/checkin/evt-1');
  check('the pre-registration form carries the full check-in options + consent to sign',
    /Azithromycin \/ Erythromycin \/ Clarithromycin/.test(fullForm.text) && /Osteoporosis \/ Bone Disease/.test(fullForm.text) && /Sleep Apnea/.test(fullForm.text) &&
    /Warfarin \(Coumadin\)/.test(fullForm.text) && /name="surgery_site" value="knee"/.test(fullForm.text) &&
    /PATIENT WAIVER/.test(fullForm.text) && /NOTICE OF DEEMED CONSENT FOR HIV/.test(fullForm.text) && /Consent for Oral Surgery/.test(fullForm.text)
    && /Leave a message for Vinh Trinh/.test(fullForm.text) && /<div class="ynb" id="deemed" role="radiogroup">/.test(fullForm.text) && /id="gsig"/.test(fullForm.text));
  check('the 25 conditions are each a row of one-tap answers with a namespaced id (kidney and liver are surgery sites too)',
    (fullForm.text.match(/<div class="ynb" id="cond_[a-z_]+" role="radiogroup">/g) || []).length === 25 && !/<select id="cond_/.test(fullForm.text)
    && !/id="kidney"|id="liver"/.test(fullForm.text));
  check('the retired conditions are no longer asked online',
    !/Rheumatic fever|Weight management program|Heart murmur/.test(fullForm.text));
  // The question wording must match the app's in-person check-in EXACTLY.
  check('the pre-registration questions use the app\'s exact wording',
    fullForm.text.includes('What do you need today?') &&
    !fullForm.text.includes('Reason for today’s visit') &&   // C2: removed from both forms
    fullForm.text.includes('Within the past 6 months') &&    // C2: the dropdown, not a text box
    fullForm.text.includes('Never') &&
    fullForm.text.includes('Are you currently under a doctor’s care?') &&
    fullForm.text.includes('Major surgery within the past 6 months?') &&
    fullForm.text.includes('Do you smoke?') &&
    fullForm.text.includes('Do you have an allergy or serious reaction to any medication?') &&
    fullForm.text.includes('No known drug allergies (NKDA)') &&
    fullForm.text.includes('When did you last see a dentist?') &&
    fullForm.text.includes('Does the toothache wake you up at night?') &&
    !fullForm.text.includes('Hospitalized in the last 2 years?') &&
    !fullForm.text.includes('History of bleeding after a tooth was pulled?') &&
    fullForm.text.includes('Extraction — no pain') &&
    fullForm.text.includes('Check all that apply') &&
    fullForm.text.includes('I have read and understand the above, and I consent.'));

  // City + State fields are collected on the pre-registration form (Sandy Oregon grant reporting).
  check('the pre-registration form collects City and State',
    /id="city"/.test(fullForm.text) && /id="state"/.test(fullForm.text) &&
    fullForm.text.includes('City') && fullForm.text.includes('State'));
  // ...and they are marked required, with the browser blocking submit.
  check('the pre-registration form marks City and State required',
    fullForm.text.includes("if(!val('city'))") && fullForm.text.includes("if(!val('state'))") &&
    /City <span class="req">\*<\/span>/.test(fullForm.text) && /State <span class="req">\*<\/span>/.test(fullForm.text));
  // DOB and gender are marked required on the form (asterisk + client-side validation).
  check('the pre-registration form marks date of birth and gender required',
    /id="dob"/.test(fullForm.text) && /id="gender"/.test(fullForm.text) &&
    fullForm.text.includes("if(!val('dob'))") && fullForm.text.includes("if(!val('gender'))"));
  // The clinic's own medication list, on the rendered form. A datalist rather
  // than a select: it suggests, but a patient on a drug outside the hundred must
  // still be recordable — the provider reads this before deciding what is safe.
  check('the form suggests the clinic medication list',
    /<datalist id="medlist">/.test(fullForm.text) &&
    /value="Atorvastatin"/.test(fullForm.text) && /value="Metformin"/.test(fullForm.text) &&
    (fullForm.text.match(/<option value="[^"]*"><\/option>/g) || []).length >= 100);
  // Dr. Trinh's allergy list, and none of the retired items.
  check('the form offers Dr. Trinh\'s allergy list',
    /name="allergy" value="sulfa">Sulfa antibiotics/.test(fullForm.text) && /Cephalosporins/.test(fullForm.text) &&
    /Lidocaine \/ local anesthetic/.test(fullForm.text) && /General anesthetic/.test(fullForm.text) && /Clindamycin/.test(fullForm.text) &&
    (fullForm.text.match(/name="allergy" value=/g) || []).length === 25);
  check('the retired allergies (Mepivacaine, Articaine…) are no longer offered online',
    !/Mepivacaine|Articaine|Bupivacaine|Prilocaine|Amoxicillin \+ clavulanate/.test(fullForm.text));

  // The two forms must agree about what a COMPLETE medical history is. The
  // walk-in form gives pregnancy a third answer, because making a man or a child
  // tap "No" makes their answer indistinguishable from the clinically loaded No
  // the dentist reads. This form has to accept the same, and only on that
  // question.
  const selectBody = (id) => ((fullForm.text.match(new RegExp('<div class="ynb" id="' + id + '" role="radiogroup">([\\s\\S]*?)</div>')) || [])[1] || '');
  check('the form offers "Not applicable" on the pregnancy row only',
    /value="na"/.test(selectBody('cond_pregnant')) && !/value="na"/.test(selectBody('cond_autoimmune')) &&
    !/value="na"/.test(selectBody('tobacco')) && /value="unsure"/.test(selectBody('cond_diabetes')));
  const naPreg = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, first_name: 'Not', last_name: 'Applicable', dob: '1970-01-02', gender: 'male',
      phone: '5551234567', city: 'Sandy', state: 'OR', visit_type: 'cleaning',
      condition_answers: { ...NO_CONDITIONS, pregnant: 'na' },
      consent_agree: true, signer_name: 'Not Applicable', signature_png: 'data:image/png;base64,AAAA' },
  });
  check('a pregnancy answer of "Not applicable" is accepted, not refused as unanswered', naPreg.status === 200);
  const naRow = Array.from(env.DB._store.values())
    .filter((r) => r.entity === 'patient').map((r) => JSON.parse(r.data))
    .find((x) => x.last_name === 'Applicable');
  check('and it is stored as "na", the same code the walk-in form uses',
    !!naRow && JSON.parse(naRow.medical_history).condition_answers.pregnant === 'na');
  const junkPreg = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, first_name: 'Junk', last_name: 'Preg', dob: '1970-01-02', gender: 'male',
      phone: '5551234567', city: 'Sandy', state: 'OR', visit_type: 'cleaning',
      condition_answers: { ...NO_CONDITIONS, pregnant: 'maybe' },
      consent_agree: true, signer_name: 'Junk Preg', signature_png: 'data:image/png;base64,AAAA' },
  });
  check('a value that is not yes/no/unsure/na is still refused', junkPreg.status === 400);
  const naElsewhere = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, first_name: 'Na', last_name: 'Diabetes', dob: '1970-01-02', gender: 'male',
      phone: '5551234567', city: 'Sandy', state: 'OR', visit_type: 'cleaning',
      condition_answers: { ...NO_CONDITIONS, diabetes: 'na' },
      consent_agree: true, signer_name: 'Na Diabetes', signature_png: 'data:image/png;base64,AAAA' },
  });
  check('"Not applicable" is refused on any row but pregnancy, naming the question',
    naElsewhere.status === 400 && /Diabetes – Type 1 or Type 2/.test(naElsewhere.data.error));

  // The English form offers a link to switch to Spanish.
  check('the English form links to the Spanish version',
    /\?lang=es/.test(fullForm.text) && fullForm.text.includes('Español'));

  // --- Spanish pre-registration (?lang=es) — full parity in Spanish ---
  const esForm = await getText('/checkin/evt-1?lang=es');
  check('GET /checkin/<event>?lang=es serves the Spanish form',
    esForm.status === 200 && /text\/html/.test(esForm.ctype) &&
    esForm.text.includes('Sobre usted') &&
    esForm.text.includes('¿Qué necesita hoy?') &&
    !esForm.text.includes('Motivo de la visita de hoy') &&
    esForm.text.includes('En los últimos 6 meses') &&        // C2: Spanish dropdown options
    esForm.text.includes('Nunca') &&
    esForm.text.includes('Ciudad') && esForm.text.includes('Estado'));
  check('the Spanish form offers "No aplica" on the pregnancy question',
    /value="na"><span>No aplica<\/span>/.test(esForm.text));
  check('the Spanish form carries the Spanish consent + agree text',
    esForm.text.includes('Solicitud del Paciente y Consentimiento para Atención Médica') &&
    esForm.text.includes('AVISO DE CONSENTIMIENTO PRESUNTO PARA LAS PRUEBAS DE VIH') && esForm.text.includes('Consentimiento para Cirugía Oral') &&
    esForm.text.includes('He leído y entiendo lo anterior, y doy mi consentimiento.'));
  check('the Spanish form links back to English',
    /\?lang=en/.test(esForm.text) && esForm.text.includes('English'));
  // A Spanish submission still round-trips (writes a checked-in patient + Spanish-versioned consent).
  const esSubmit = await call(env, 'POST', '/checkin/evt-1', {
    body: { ...REQ, first_name: 'Ana', last_name: 'Ruiz', dob: '1988-05-05', gender: 'female', language: 'es', city: 'Sandy', state: 'OR',
      visit_type: 'cleaning', consent_agree: true, signer_name: 'Ana Ruiz', relationship: 'Self', signature_png: 'data:image/png;base64,DDDD' },
  });
  check('POST /checkin (es) full submission -> 200', esSubmit.status === 200 && esSubmit.data.ok === true);
  const esStored = Array.from(env.DB._store.values()).find((r) => r.entity === 'patient' && JSON.parse(r.data).last_name === 'Ruiz');
  const esPat = esStored ? JSON.parse(esStored.data) : null;
  const esDemo = esPat ? JSON.parse(esPat.demographics) : null;
  check('Spanish pre-registration saves language, city, and state',
    !!esPat && esPat.language === 'es' && !!esDemo && esDemo.city === 'Sandy' && esDemo.state === 'OR');

  // --- v1.5.0: delivery is ordered by the SERVER's counter, never by a clock ---
  // Regression for the bug where patients registered on one laptop never
  // appeared on another. Rows used to be handed out in timestamp order against a
  // high-water-mark cursor, so any row that arrived with an older stamp — an
  // offline check-in, or anything written by a laptop whose clock ran slow — fell
  // below another laptop's cursor and was skipped forever.
  {
    const env2 = { CLINIC_KEY, DB: await makeD1() };
    const T = (min, dev) => new Date(Date.parse('2026-07-30T17:00:00.000Z') + min * 60000).toISOString() + '@' + dev;
    const pushRows = (device, rows) => call(env2, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { device_id: device, rows } });
    const pullFrom = (since) => call(env2, 'GET', '/v1/pull?since=' + encodeURIComponent(since) + '&limit=400', { auth: CLINIC_KEY });
    const pat = (uid, name, stamp) => ({
      entity: 'patient', uid, event_uid: 'evt-c', patient_uid: null, deleted: 0, updated_at: stamp,
      data: { first_name: name, last_name: 'X', status: 'checked_in', created_at: stamp.split('@')[0] },
    });
    const namesIn = (r) => (r.data.rows || []).filter((x) => x.entity === 'patient').map((x) => x.data.first_name);

    await pushRows('laptopA', [{ entity: 'event', uid: 'evt-c', event_uid: null, patient_uid: null, deleted: 0, updated_at: T(0, 'laptopA'), data: { name: 'Clinic', active: 1 } }]);

    // Laptop B's clock is 10 minutes FAST. It checks someone in and syncs, so its
    // cursor is now built from its own future-dated row.
    await pushRows('laptopB', [pat('p-fast', 'Bianca', T(10, 'laptopB'))]);
    const bFirst = await pullFrom('');
    const cursorB = bFirst.data.cursor;
    check('v1.5.0: the pull cursor is the server counter, not a timestamp', /^\d+$/.test(String(cursorB)) && bFirst.data.mode === 'seq');

    // Now a walk-in on the correctly-clocked laptop, and an online pre-registration.
    await pushRows('laptopA', [pat('p-walkin', 'Alberto', T(2, 'laptopA'))]);
    await pushRows('prereg', [pat('p-prereg', 'Ana', T(3, 'prereg'))]);

    const bAgain = await pullFrom(cursorB);
    const bSees = namesIn(bAgain);
    check('v1.5.0: a fast-clock laptop still receives patients registered on the others',
      bSees.includes('Alberto') && bSees.includes('Ana'));

    // The offline case: a laptop that was off the network all morning finally
    // pushes a patient whose stamp is HOURS older than everything already synced.
    const cursorAfter = bAgain.data.cursor;
    await pushRows('laptopC', [pat('p-offline', 'Olivia', T(-360, 'laptopC'))]);
    const afterOffline = await pullFrom(cursorAfter);
    check('v1.5.0: a back-dated offline check-in is still delivered (not skipped)',
      namesIn(afterOffline).includes('Olivia'));

    // And it is delivered exactly once — the cursor still advances normally.
    const settled = await pullFrom(afterOffline.data.cursor);
    check('v1.5.0: the cursor still advances (no repeat delivery loop)', settled.data.rows.length === 0);

    // An un-updated laptop (legacy timestamp cursor) keeps working unchanged, so
    // a clinic can update its stations one at a time.
    const legacy = await pullFrom('2026-07-30T17:01:00.000Z@old');
    check('v1.5.0: an older app\'s timestamp cursor is still served (rolling update)',
      legacy.data.mode === 'time' && String(legacy.data.cursor).includes('T') && namesIn(legacy).includes('Bianca'));
  }

  // --- v1.6.2: emergency contact + every history question are required ---
  {
    const full = {
      ...REQ, first_name: 'All', last_name: 'Answers', dob: '1990-01-01', gender: 'female',
      city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true,
      signer_name: 'All Answers', signature_png: 'data:image/png;base64,AAAA',
    };
    const post = (body) => call(env, 'POST', '/checkin/evt-1', { body });

    const okAll = await post(full);
    check('POST /checkin with every answer -> 200', okAll.status === 200 && okAll.data.ok === true);

    const noKin = await post({ ...full, emergency_name: '' });
    check('POST /checkin without an emergency contact name -> 400',
      noKin.status === 400 && /emergency contact name/i.test(noKin.data.error));
    const noKinPhone = await post({ ...full, emergency_phone: '' });
    check('POST /checkin without an emergency contact phone -> 400',
      noKinPhone.status === 400 && /emergency contact phone/i.test(noKinPhone.data.error));
    // v0.0.15: the phone number is required online, as it always was at the
    // kiosk — refused by name, in the kiosk's order (after City and State).
    const noPhone = await post({ ...full, phone: '' });
    check('POST /checkin without a phone number -> 400, naming it (required at the kiosk, so here)',
      noPhone.status === 400 && /phone number/i.test(noPhone.data.error) && !/emergency/i.test(noPhone.data.error));
    const noPhoneEs = await post({ ...full, language: 'es', phone: '(---)' });
    check('... in Spanish, and punctuation alone is not a phone number',
      noPhoneEs.status === 400 && /número de teléfono/.test(noPhoneEs.data.error));
    const noKinEs = await post({ ...full, language: 'es', emergency_name: '' });
    check('POST /checkin (es) without an emergency contact -> Spanish 400',
      noKinEs.status === 400 && /contacto de emergencia/i.test(noKinEs.data.error));

    // A blank history answer is not "no" — it has to be asked. Each refusal
    // names the question, as the walk-in form's does.
    const noMed = await post({ ...full, tobacco: '' });
    check('POST /checkin with an unanswered medical question -> 400, naming it',
      noMed.status === 400 && /every medical and dental history question/i.test(noMed.data.error) && /Do you smoke\?/.test(noMed.data.error));
    const noDent = await post({ ...full, pain_eating: '' });
    check('POST /checkin with an unanswered dental question -> 400, naming it',
      noDent.status === 400 && /every medical and dental history question/i.test(noDent.data.error) && /Any pain when eating\?/.test(noDent.data.error));
    const noMedEs = await post({ ...full, language: 'es', major_surgery: '' });
    check('POST /checkin (es) with an unanswered question -> Spanish 400, naming it',
      noMedEs.status === 400 && /historial médico y dental/i.test(noMedEs.data.error) && /Cirugía mayor/.test(noMedEs.data.error));
    // v0.0.15 closes the gap: allergies, conditions and medications were
    // optional online while the walk-in form required them.
    const needs = async (body, re, name) => { const r = await post(body); check(name, r.status === 400 && re.test(r.data.error)); };
    const noCond = { ...NO_CONDITIONS }; delete noCond.stroke;
    await needs({ ...full, condition_answers: noCond }, /Stroke \/ TIA/, 'a condition left unanswered is refused by name');
    await needs({ ...full, allergy_status: '' }, /allergy or serious reaction/, 'the allergy question is required online');
    await needs({ ...full, allergy_status: 'yes', allergies: [] }, /Medication allergies/, 'an allergy answer of Yes requires one ticked');
    await needs({ ...full, allergy_status: 'yes', allergies: ['other'], allergies_other: '' }, /Other allergy/, 'an Other allergy requires its name');
    await needs({ ...full, medications_none: false }, /Current medications/, 'medications are required online (a medication, or "No medications")');
    await needs({ ...full, major_surgery: 'yes', surgery_sites: [] }, /If so, where\?/, 'a Yes to major surgery requires where');
    await needs({ ...full, visit_type: '' }, /what you need today/i, 'what the patient needs today is required online, as at the kiosk');
    const unsureOk = await post({ ...full, first_name: 'Unsure', last_name: 'Allergy', allergy_status: 'unsure' });
    const unsureRow = Array.from(env.DB._store.values()).filter((r) => r.entity === 'patient').map((r) => JSON.parse(r.data)).find((x) => x.last_name === 'Allergy');
    check('an allergy answer of Unsure is accepted and stored as unsure, never as "none"',
      unsureOk.status === 200 && !!unsureRow && JSON.parse(unsureRow.medical_history).allergy_status === 'unsure' &&
      JSON.stringify(JSON.parse(unsureRow.medical_history).allergies) === '[]' && !JSON.parse(unsureRow.medical_history).allergies_none);

    // The form itself marks them required and blocks submit.
    const f = await getText('/checkin/evt-1');
    check('the form marks the phone number required and blocks submit without one',
      /Phone number <span class="req">\*<\/span><\/label><input type="tel" id="phone"/.test(f.text) && f.text.includes('T.errPhone'));
    check('the page says which form it is, from the one constant the server checks', f.text.includes('var payload={form_version:3,'));
    check('the form marks the emergency contact required',
      /id="emergency_name"/.test(f.text) && /Emergency contact name <span class="req">\*<\/span>/.test(f.text) &&
      f.text.includes("if(!val('emergency_name')"));
    check('the form marks every history question required and blocks submit',
      /Do you smoke\? <span class="req">\*<\/span>/.test(f.text) &&
      /Any pain when drinking cold water\? <span class="req">\*<\/span>/.test(f.text) &&
      /var CONDQ=/.test(f.text) && /var DENTQ=/.test(f.text) && f.text.includes('function missingHistory') && f.text.includes('T.errMedical'));
    // The page posts Step 3 from the same list it renders and the server checks,
    // so the three can never name different questions.
    check('the Step 3 answers are posted from the list the page renders, not a hand-kept copy',
      f.text.includes('DENTQ.forEach(function(k){payload[k]=val(k);})') && !/gum_bleeding|post_extraction_bleeding/.test(f.text));
    // A page opened before v0.0.15 posts the old shape; it is told to reload.
    const oldPage = await post({ first_name: 'Old', last_name: 'Page', dob: '1990-01-01', gender: 'female', city: 'Sandy', state: 'OR',
      emergency_name: 'K', emergency_phone: '5550001111', services: ['dental'], visit_type: 'cleaning',
      under_treatment: 'no', hospitalized: 'no', tobacco: 'no', pregnancy: 'no', allergies: ['none'], conditions: ['none'], medications_none: true,
      gum_bleeding: 'no', sores: 'no', jaw_injury: 'no', grinding: 'no', post_extraction_bleeding: 'no', ortho: 'no', prior_dentist: 'never',
      survey: { first_time: 'yes' }, survey_declined: false,
      consent_agree: true, signer_name: 'Old Page', signature_png: 'data:image/png;base64,AAAA' });
    check('a page opened before v0.0.15 is refused with "reload the page", not a list of questions it never showed',
      oldPage.status === 400 && /reload the page/i.test(oldPage.data.error));
    const oldPageEs = await post({ first_name: 'Vieja', last_name: 'Pagina', language: 'es', hospitalized: 'no', gum_bleeding: 'no' });
    check('... in Spanish too', oldPageEs.status === 400 && /cargar la página/i.test(oldPageEs.data.error));
    // From v0.0.15 a page says which form it is; one that is not this form is
    // told to reload however complete its answers look.
    const otherForm = await post({ ...full, first_name: 'Other', last_name: 'Version', form_version: 4 });
    check('a page that says it is a different form is told to reload the page',
      otherForm.status === 400 && /reload the page/i.test(otherForm.data.error));
  }

  // --- Online parity: services, referral, no survey, the City list ---
  // Everything the online form fails to ask has to be asked again at the desk,
  // which is the whole point of pre-registering.
  {
    const post = (body) => call(env, 'POST', '/checkin/evt-1', { body });
    const base = {
      ...REQ, dob: '1990-01-01', gender: 'female', city: 'Sandy', state: 'OR',
      visit_type: 'cleaning', consent_agree: true, signer_name: 'Pre Registrant', signature_png: 'data:image/png;base64,AAAA',
    };
    const patientNamed = (last) => Array.from(env.DB._store.values())
      .find((r) => r.entity === 'patient' && JSON.parse(r.data).last_name === last);
    const demoOf = (last) => { const p = patientNamed(last); return p ? JSON.parse(JSON.parse(p.data).demographics) : null; };
    const surveyOf = (last) => {
      const p = patientNamed(last);
      const row = p && Array.from(env.DB._store.values()).find((r) => r.entity === 'survey' && r.patient_uid === p.uid);
      return row ? { row, data: JSON.parse(row.data) } : null;
    };
    const en = await getText('/checkin/evt-1');
    const es = await getText('/checkin/evt-1?lang=es');

    // --- GAP 2: which services the patient needs ---
    check('the online form asks which services are needed, in both languages',
      /id="services"/.test(en.text) && en.text.includes('Services needed today') &&
      /name="service" value="dental"/.test(en.text) && /name="service" value="medical"/.test(en.text) && /name="service" value="vision"/.test(en.text) &&
      es.text.includes('Servicios que necesita hoy') && es.text.includes('Médico') && es.text.includes('Visión'));
    check('the online form marks the services question required and blocks submit',
      /Services needed today <span class="req">\*<\/span>/.test(en.text) && en.text.includes("checked('service').length") && en.text.includes('T.errServices'));
    const svcOk = await post({ ...base, first_name: 'Multi', last_name: 'Service', services: ['dental', 'vision'] });
    check('a submission stores every service the patient chose (it prints on the wristband)',
      svcOk.status === 200 && JSON.stringify((demoOf('Service') || {}).services) === JSON.stringify(['dental', 'vision']));
    const noSvc = await post({ ...base, first_name: 'No', last_name: 'Service', services: [] });
    check('POST /checkin with no service chosen -> 400', noSvc.status === 400 && /at least one service/i.test(noSvc.data.error));
    const noSvcEs = await post({ ...base, first_name: 'Sin', last_name: 'Servicio', language: 'es', services: [] });
    check('POST /checkin (es) with no service chosen -> Spanish 400', noSvcEs.status === 400 && /al menos un servicio/i.test(noSvcEs.data.error));
    const junkSvc = await post({ ...base, first_name: 'Junk', last_name: 'Service', services: ['dental-ish', 'podiatry'] });
    check('a junk service posted straight to the endpoint is rejected',
      junkSvc.status === 400 && /at least one service/i.test(junkSvc.data.error));

    // --- GAP 3: how they heard about us ---
    check('the online form asks how the patient heard about us, in both languages',
      /id="referral"/.test(en.text) && en.text.includes('How did you hear about us?') &&
      /<option value="friend_referral">Friend \/ referral<\/option>/.test(en.text) && /<option value="sign">/.test(en.text) &&
      es.text.includes('¿Cómo se enteró de nosotros?') && es.text.includes('Amigo / referencia'));
    check('the referral question reveals a free-text box for "Other", as the walk-in form does',
      /id="referral_other"/.test(en.text) && en.text.includes('Please specify') && es.text.includes('Por favor especifique') &&
      en.text.includes("val('referral')==='other'"));
    const refOk = await post({ ...base, first_name: 'Heard', last_name: 'Flyer', referral: 'flyer' });
    check('a submission stores the referral source as a countable key',
      refOk.status === 200 && (demoOf('Flyer') || {}).referral === 'flyer');
    const refOther = await post({ ...base, first_name: 'Heard', last_name: 'Other', referral: 'other', referral_other: 'Saw the bus' });
    check('"Other" keeps its free text in its own field',
      refOther.status === 200 && (demoOf('Other') || {}).referral === 'other' && (demoOf('Other') || {}).referral_other === 'Saw the bus');
    const refJunk = await post({ ...base, first_name: 'Heard', last_name: 'Dream', referral: 'from a dream' });
    check('a junk referral posted straight to the endpoint is rejected (never stored as prose)',
      refJunk.status === 200 && (demoOf('Dream') || {}).referral === '');

    // --- v0.0.15: the survey moved to check-out ("Step 5 — remove entire step") ---
    // Registration asks no survey question, online or at the kiosk: the whole
    // grant survey is asked in one sitting at check-out, which files the row.
    check('the online form no longer carries the survey card, its copy or its script',
      !/class="svq"/.test(en.text) && !/id="survey_skip"/.test(en.text) && !/var SVQ=/.test(en.text) &&
      !en.text.includes('skipBox') && !en.text.includes('function survey()') && !en.text.includes('A few last questions') &&
      !/class="svq"/.test(es.text) && !es.text.includes('Unas últimas preguntas'));
    const withSurvey = await post({ ...base, first_name: 'Survey', last_name: 'Posted',
      survey: { first_time: 'yes', household_size: '4' }, survey_declined: true });
    check('survey answers posted by an old cached page are ignored — the registration still succeeds',
      withSurvey.status === 200 && !!patientNamed('Posted'));
    check('a pre-registration files NO survey row (check-out creates it)',
      !surveyOf('Posted') && !Array.from(env.DB._store.values()).some((r) => r.entity === 'survey'));
    const postedP = patientNamed('Posted');
    check('the patient and its consent are still filed',
      !!postedP && Array.from(env.DB._store.values()).some((r) => r.entity === 'consent' && r.patient_uid === postedP.uid));

    // --- v0.0.15: City from the event's own list ---
    // The admin sets the towns on the event; the list travels to the server in
    // the event row, and the online form offers exactly the kiosk's list.
    await call(env, 'POST', '/v1/push', {
      auth: CLINIC_KEY,
      body: { device_id: 'd1', rows: [{ entity: 'event', uid: 'evt-cities', event_uid: null, updated_at: '2026-08-05T00:00:00.000Z',
        data: { name: 'Towns Clinic', active: 1, cities: JSON.stringify(['Sandy', 'Boring', ' sandy ', 'Other', '']) } }] },
    });
    const cityForm = await getText('/checkin/evt-cities');
    check('an event with a city list serves City as a dropdown of those towns, plus Other',
      /<select id="city"[^>]*>/.test(cityForm.text) && /<option value="Sandy">Sandy<\/option>/.test(cityForm.text) &&
      /<option value="Boring">Boring<\/option>/.test(cityForm.text) && /<option value="other">Other<\/option>/.test(cityForm.text) &&
      (cityForm.text.match(/<option value="Sandy">/g) || []).length === 1 && /id="city_other"/.test(cityForm.text) &&
      /City <span class="req">\*<\/span>/.test(cityForm.text) && cityForm.text.includes("if(!val('city'))"));
    check('without a list, City stays the text box it always was', /<input type="text" id="city"/.test(en.text) && !/id="city_other"/.test(en.text));
    const cityPost = (body) => call(env, 'POST', '/checkin/evt-cities', { body: { ...base, ...body } });
    const cityOf = (last) => { const r = Array.from(env.DB._store.values()).find((x) => x.entity === 'patient' && x.event_uid === 'evt-cities' && JSON.parse(x.data).last_name === last); return r ? JSON.parse(JSON.parse(r.data).demographics).city : null; };
    await cityPost({ first_name: 'Listed', last_name: 'Town', city: 'Boring' });
    check('a listed town is stored by its name', cityOf('Town') === 'Boring');
    await cityPost({ first_name: 'Typed', last_name: 'Elsewhere', city: 'other', city_other: '  Estacada ' });
    check('"Other" stores the typed town in the same field (never the word "other")', cityOf('Elsewhere') === 'Estacada');
    await cityPost({ first_name: 'Typed', last_name: 'Listed', city: 'other', city_other: 'sandy' });
    check('a typed town that is really a listed one is stored in the listed spelling', cityOf('Listed') === 'Sandy');
    await cityPost({ first_name: 'Direct', last_name: 'Cased', city: 'BORING' });
    check('a differently-cased listed town posted straight to the endpoint is canonicalised', cityOf('Cased') === 'Boring');
    // The admin cleared the list while a patient had the page open: "Other"
    // with a typed town still stores the town, never the word "other".
    const staleOther = await post({ ...base, first_name: 'Stale', last_name: 'Page', city: 'other', city_other: 'Gresham' });
    check('"Other" posted to an event whose list was since cleared stores the typed town',
      staleOther.status === 200 && (demoOf('Page') || {}).city === 'Gresham');
    const typedOther = await post({ ...base, first_name: 'Typed', last_name: 'Word', city: 'other' });
    check('with no list, whatever is typed in the City box is kept, as at the kiosk',
      typedOther.status === 200 && (demoOf('Word') || {}).city === 'other');
    const blankOther = await cityPost({ first_name: 'Blank', last_name: 'Other', city: 'other', city_other: '' });
    check('"Other" with nothing typed is refused as a missing city', blankOther.status === 400 && /city/i.test(blankOther.data.error));
    const longTown = '  Far   Away ' + 'x'.repeat(100);
    await cityPost({ first_name: 'Long', last_name: 'Townname', city: 'other', city_other: longTown });
    check('a typed town is stored cleaned as the kiosk cleans it (one space, trimmed, 80 characters)',
      cityOf('Townname') === ('Far Away ' + 'x'.repeat(100)).slice(0, 80));
    check('the online City boxes stop at 80 characters, as the kiosk\'s do',
      /id="city_other" maxlength="80"/.test(cityForm.text) && /id="city" autocomplete="address-level2" maxlength="80"/.test(en.text));

    // A laptop still on v0.0.14 knows nothing of the City list: when it saves
    // the event, its row simply leaves the list out. That must not take the
    // list off the online form (every station is meant to be upgraded first,
    // but a straggler must not be able to undo an admin's list).
    const pushEvent = (stamp, data) => call(env, 'POST', '/v1/push', { auth: CLINIC_KEY,
      body: { device_id: 'old', rows: [{ entity: 'event', uid: 'evt-cities', event_uid: null, updated_at: stamp, data }] } });
    const oldBuild = await pushEvent('2026-08-06T00:00:00.000Z', { name: 'Towns Clinic (renamed)', active: 1 });
    const afterOld = await getText('/checkin/evt-cities');
    check('an older laptop re-saving the event keeps the City list online, and its own change still lands',
      oldBuild.data.applied === 1 && /<select id="city"/.test(afterOld.text) && /<option value="Boring">Boring<\/option>/.test(afterOld.text)
      && afterOld.text.includes('Towns Clinic (renamed)'));
    await pushEvent('2026-08-07T00:00:00.000Z', { name: 'Towns Clinic', active: 1, cities: null });
    const cleared = await getText('/checkin/evt-cities');
    check('an admin clearing the list (an explicit empty value) still clears it online',
      /<input type="text" id="city"/.test(cleared.text) && !/id="city_other"/.test(cleared.text));
  }

  // --- v1.6.1: a deletion is sticky in the cloud ---
  // Plain last-write-wins let a station that had been offline push its old copy
  // back over the tombstone, clearing `deleted` and resurrecting the patient on
  // every station — as a shell, because the chart rows stayed deleted.
  {
    const envD = { CLINIC_KEY, DB: await makeD1() };
    const push = (rows) => call(envD, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { device_id: 'd', rows } });
    const pull = () => call(envD, 'GET', '/v1/pull?since=0&limit=100', { auth: CLINIC_KEY });
    const live = (stamp, extra = {}) => ({
      entity: 'patient', uid: 'p-sticky', event_uid: 'e1', patient_uid: null, deleted: 0,
      updated_at: stamp, data: { first_name: 'Back', last_name: 'Again' }, ...extra,
    });

    await push([live('2026-01-01T00:00:00.000Z@a')]);
    await push([{ entity: 'patient', uid: 'p-sticky', event_uid: 'e1', deleted: 1, updated_at: '2026-01-02T00:00:00.000Z@a', data: {} }]);
    let rows = (await pull()).data.rows.filter((r) => r.uid === 'p-sticky');
    check('v1.6.1: a deletion is stored in the cloud', rows.length === 1 && rows[0].deleted === 1);

    // The offline station catches up and pushes its NEWER copy.
    const late = await push([live('2026-01-03T00:00:00.000Z@b')]);
    rows = (await pull()).data.rows.filter((r) => r.uid === 'p-sticky');
    check('v1.6.1: a newer copy from a station that missed the deletion does NOT undo it',
      late.data.skipped === 1 && rows[0].deleted === 1);

    // A deliberate restore says so, and is allowed through.
    const revive = await push([live('2026-01-04T00:00:00.000Z@a', { undelete: true })]);
    rows = (await pull()).data.rows.filter((r) => r.uid === 'p-sticky');
    check('v1.6.1: a deliberate restore is allowed to bring the record back',
      revive.data.applied === 1 && rows[0].deleted === 0 && rows[0].data.last_name === 'Again');
  }

  // --- v0.0.15: a laptop on an older build does not strip the newer columns ---
  // The server used to store every push whole. A v0.0.14 laptop re-saving a
  // triage or treatment row sends only the columns it knows, so the x-ray
  // count, the Treatment Waiting stamp, glucose, the referral, the lock trail
  // and the history-review stamp vanished from the cloud copy — and a laptop
  // set up fresh or restored from the cloud never received them.
  {
    const envM = { CLINIC_KEY, DB: await makeD1() };
    const push = (rows) => call(envM, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { device_id: 'd', rows } });
    const stored = (uid) => { const r = envM.DB._store.get(uid); return r ? { ...r, data: JSON.parse(r.data) } : null; };
    const pulled = async (uid) => (await call(envM, 'GET', '/v1/pull?since=0&limit=100', { auth: CLINIC_KEY })).data.rows.find((r) => r.uid === uid);
    const row = (entity, uid, stamp, data, extra = {}) => ({ entity, uid, event_uid: entity === 'patient' ? 'e-mixed' : null,
      patient_uid: entity === 'patient' ? null : 'p-mixed', deleted: 0, updated_at: stamp, data, ...extra });

    // An upgraded laptop sends the whole triage row, the new columns included.
    await push([row('triage', 't-mixed', '2026-09-01T10:00:00.000Z@new', { status: 'treatment_waiting', route: 'dentist', bp_systolic: '120',
      xrays_taken: 2, treatment_waiting_at: '2026-09-01T09:58:00.000Z', treatment_waiting_by_name: 'Dr New', glucose: '110', respiration: '18',
      history_reviewed_at: '2026-09-01T09:40:00.000Z', history_reviewed_by_name: 'Emt New' })]);
    // Then a v0.0.14 laptop saves it later, knowing none of them.
    const oldTri = await push([row('triage', 't-mixed', '2026-09-01T10:05:00.000Z@old', { status: 'in_treatment', route: 'dentist', bp_systolic: '118' })]);
    const t1 = stored('t-mixed').data;
    const t1Pulled = await pulled('t-mixed');
    check('mixed fleet: an older laptop\'s triage push keeps the x-ray count, Treatment Waiting stamp, glucose, breathing rate and review stamp it does not know — and its own edit lands',
      oldTri.data.applied === 1 && t1.status === 'in_treatment' && t1.bp_systolic === '118' && t1.xrays_taken === 2
      && t1.treatment_waiting_at === '2026-09-01T09:58:00.000Z' && t1.treatment_waiting_by_name === 'Dr New' && t1.glucose === '110' && t1.respiration === '18'
      && t1.history_reviewed_by_name === 'Emt New');
    check('mixed fleet: so a laptop set up fresh pulls them', !!t1Pulled && t1Pulled.data.xrays_taken === 2 && t1Pulled.data.glucose === '110');

    // The treatment row: the referral, Restorative and the lock trail.
    const trail = JSON.stringify([{ action: 'lock', at: '2026-09-01T11:00:00.000Z', by: 'Dr New' }]);
    await push([row('treatment', 'tx-mixed', '2026-09-01T11:00:00.000Z@new', { fillings: '[]', clinical_notes: 'Signed', locked: 1,
      referral_out: '{"to":["oral_surgeon"]}', restorative: '{"crown":{"on":true}}', locked_at: '2026-09-01T11:00:00.000Z', locked_by_name: 'Dr New', lock_history: trail })]);
    await push([row('treatment', 'tx-mixed', '2026-09-01T11:05:00.000Z@old', JSON.stringify({ fillings: '[]', clinical_notes: 'Signed', locked: 1 }))]);
    const x1 = stored('tx-mixed').data;
    check('mixed fleet: an older laptop\'s treatment push (sent as a JSON string, too) keeps the referral, Restorative and the lock stamp and trail',
      x1.referral_out === '{"to":["oral_surgeon"]}' && x1.restorative === '{"crown":{"on":true}}' && x1.locked_by_name === 'Dr New' && x1.lock_history === trail);

    // Keeping those keys costs no extra read: the stored copy comes back with
    // the stamp lookup every push already makes, and only for the entities a
    // newer build added columns to — an x-ray re-push never reads its stored
    // image back.
    const readsOf = async (rows) => {
      const from = envM.DB._log.length;
      const res = await push(rows);
      return { res, reads: envM.DB._log.slice(from).filter((q) => /^\s*SELECT .* FROM sync_rows/.test(q)) };
    };
    const txRe = await readsOf([row('treatment', 'tx-mixed', '2026-09-01T11:06:00.000Z@old', { fillings: '[]', clinical_notes: 'Signed again', locked: 1 })]);
    const x2 = stored('tx-mixed').data;
    await push([row('xray', 'xr-mixed', '2026-09-01T11:07:00.000Z@new', { station: 'triage', image_png: 'data:image/png;base64,AAAA', note: null, created_at: '2026-09-01T11:07:00.000Z', tooth: '3' })]);
    const xrRe = await readsOf([row('xray', 'xr-mixed', '2026-09-01T11:08:00.000Z@new', { station: 'triage', image_png: 'data:image/png;base64,AAAA', note: 'Bitewing', created_at: '2026-09-01T11:07:00.000Z', tooth: '3' })]);
    check('mixed fleet: a re-pushed row is read once — the stored copy a treatment row keeps keys from comes with the stamp lookup, and an x-ray\'s image is never read back',
      txRe.res.data.applied === 1 && txRe.reads.length === 1 && /entity, data/.test(txRe.reads[0])
      && x2.clinical_notes === 'Signed again' && x2.lock_history === trail && x2.referral_out === '{"to":["oral_surgeon"]}'
      && xrRe.res.data.applied === 1 && xrRe.reads.length === 1 && !/data/.test(xrRe.reads[0]) && stored('xr-mixed').data.note === 'Bitewing');

    // An upgraded laptop that has no value sends null, and null still clears.
    await push([row('triage', 't-mixed', '2026-09-01T10:10:00.000Z@new', { status: 'in_treatment', route: 'dentist', bp_systolic: '118',
      xrays_taken: null, treatment_waiting_at: null, treatment_waiting_by_name: null, glucose: '110', respiration: '18',
      history_reviewed_at: '2026-09-01T09:40:00.000Z', history_reviewed_by_name: 'Emt New' })]);
    const t2 = stored('t-mixed').data;
    check('mixed fleet: an explicit null from an upgraded laptop still clears the value',
      t2.xrays_taken === null && t2.treatment_waiting_at === null && t2.treatment_waiting_by_name === null && t2.glucose === '110');

    // A deletion is pushed with empty data so the patient's details leave the
    // server. Nothing may be merged back into it, nor into a row brought back.
    await push([row('patient', 'p-mixed', '2026-09-01T12:00:00.000Z@new', { first_name: 'Mia', last_name: 'Mixed', phone: '5035550100', dob: '1980-01-01' })]);
    const del = await push([row('patient', 'p-mixed', '2026-09-01T12:05:00.000Z@new', {}, { deleted: 1 })]);
    const d1 = stored('p-mixed');
    const d1Pulled = await pulled('p-mixed');
    check('mixed fleet: a deletion still scrubs the patient\'s details from the server — nothing is merged into a tombstone',
      del.data.applied === 1 && d1.deleted === 1 && JSON.stringify(d1.data) === '{}' && d1Pulled.deleted === 1 && JSON.stringify(d1Pulled.data) === '{}');
    await push([row('patient', 'p-mixed', '2026-09-01T12:10:00.000Z@new', { first_name: 'Mia', last_name: 'Mixed' }, { undelete: true })]);
    const d2 = stored('p-mixed');
    check('mixed fleet: a record restored after deletion holds exactly what the restore sent',
      d2.deleted === 0 && JSON.stringify(Object.keys(d2.data).sort()) === JSON.stringify(['first_name', 'last_name']));
  }

  // --- v1.6.6: finishing a clinic must close its public pre-registration link ---
  {
    const closedUid = 'evt-closed';
    const openPush = await call(env, 'POST', '/v1/push', {
      auth: CLINIC_KEY,
      body: { device_id: 'd1', rows: [{ entity: 'event', uid: closedUid, event_uid: null,
        updated_at: '2026-08-01T00:00:00.000Z', data: { name: 'Closing Clinic', active: 1 } }] },
    });
    const openGet = await activeWorker.fetch(new Request('https://sync.example.com/checkin/' + closedUid), env, {});
    check('v1.6.6: an open clinic still serves its pre-registration form',
      openPush.data.applied === 1 && openGet.status === 200);

    // "Finish clinic" in the app sets active = 0 and syncs the event row up.
    await call(env, 'POST', '/v1/push', {
      auth: CLINIC_KEY,
      body: { device_id: 'd1', rows: [{ entity: 'event', uid: closedUid, event_uid: null,
        updated_at: '2026-08-02T00:00:00.000Z', data: { name: 'Closing Clinic', active: 0 } }] },
    });
    const closedGet = await activeWorker.fetch(new Request('https://sync.example.com/checkin/' + closedUid), env, {});
    const closedText = await closedGet.text();
    check('v1.6.6: a finished clinic no longer serves the pre-registration form',
      closedGet.status === 410 && /has closed/i.test(closedText));

    const closedPost = await call(env, 'POST', '/checkin/' + closedUid, {
      body: { ...REQ, first_name: 'Too', last_name: 'Late', dob: '1990-01-02', gender: 'male',
        city: 'Sandy', state: 'OR', visit_type: 'cleaning',
        consent_general: true, consent_general_name: 'Too Late',
        consent_general_signature: 'data:image/png;base64,AAAA' },
    });
    check('v1.6.6: a finished clinic refuses new pre-registrations',
      closedPost.status === 410 && closedPost.data.ok === false && /closed/i.test(closedPost.data.error));
  }

  // --- v1.8.0: a push fits Cloudflare's per-request query allowance ---
  // D1 allows 50 queries a request on the free plan. A push read, numbered
  // and wrote one row at a time — three queries a row — so a laptop with a
  // backlog failed every push, and on the free plan never got past its first
  // forty or so rows.
  {
    const envQ = { CLINIC_KEY, DB: await makeD1() };
    const push = (rows) => call(envQ, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { device_id: 'q', rows } });
    const queriesOf = async (fn) => { const from = envQ.DB._log.length; const res = await fn(); return { res, queries: envQ.DB._log.length - from }; };
    const pullAll = async (since = '0') => {
      const got = []; let cursor = since; let pages = 0; let biggest = 0;
      for (;;) {
        const r = await call(envQ, 'GET', `/v1/pull?since=${cursor}&limit=400`, { auth: CLINIC_KEY });
        pages++; got.push(...r.data.rows); biggest = Math.max(biggest, r.data.rows.length);
        cursor = r.data.cursor;
        if (!r.data.more) break;
        if (pages > 100) break;
      }
      return { got, cursor, pages, biggest };
    };
    await push([{ entity: 'event', uid: 'ev-q', event_uid: 'ev-q', updated_at: '2026-10-01T00:00:00.000Z@q', data: { name: 'Q' } }]);
    const ENT = ['patient', 'consent', 'triage', 'treatment', 'survey'];
    const many = [];
    for (let i = 0; i < 400; i++) {
      const entity = ENT[i % ENT.length];
      many.push({ entity, uid: `q-${entity}-${i}`, event_uid: 'ev-q', patient_uid: `qp-${i}`, updated_at: `2026-10-01T01:00:00.${String(i).padStart(3, '0')}Z@q`, data: { n: i, note: 'x'.repeat(300) } });
    }
    const big = await queriesOf(() => push(many));
    const after = await pullAll('0');
    const qRows = after.got.filter((r) => r.uid.startsWith('q-'));
    check('v1.8.0: a push of 400 rows is stored whole in a handful of queries, not three a row (the free plan allows 50 a request)',
      big.res.status === 200 && big.res.data.ok === true && big.res.data.applied === 400 && big.queries <= 6 && qRows.length === 400);

    const again = await queriesOf(() => push(many));
    check('v1.8.0: the same 400 rows pushed again are all skipped — read in a batch, nothing written',
      again.res.data.ok === true && again.res.data.applied === 0 && again.res.data.skipped === 400 && again.queries <= 2);

    const idle = await queriesOf(() => call(envQ, 'GET', `/v1/pull?since=${after.cursor}&limit=400`, { auth: CLINIC_KEY }));
    check('v1.8.0: a check for news with nothing new is one query, and says there is no more',
      idle.res.data.ok === true && idle.res.data.rows.length === 0 && idle.res.data.more === false && idle.res.data.cursor === after.cursor && idle.queries === 1);

    // The same row twice in one push: decided in order, written once as it
    // stands last.
    const twice = await push([
      { entity: 'patient', uid: 'q-twice', event_uid: 'ev-q', updated_at: '2026-10-01T02:00:00.000Z@q', data: { first_name: 'First' } },
      { entity: 'patient', uid: 'q-twice', event_uid: 'ev-q', updated_at: '2026-10-01T02:00:01.000Z@q', data: { first_name: 'Second' } },
      { entity: 'patient', uid: 'q-twice', event_uid: 'ev-q', updated_at: '2026-10-01T02:00:00.500Z@q', data: { first_name: 'Older' } },
    ]);
    const twiceRows = (await pullAll(after.cursor)).got.filter((r) => r.uid === 'q-twice');
    check('v1.8.0: one row sent twice in a push is applied in order and stored once, as the newer copy; an older third copy is skipped',
      twice.data.applied === 2 && twice.data.skipped === 1 && twiceRows.length === 1 && twiceRows[0].data.first_name === 'Second');

    // D1 refuses a row over 2,000,000 bytes. Such a row is refused on its
    // own; the rest of the push is stored.
    const huge = 'data:image/jpeg;base64,' + 'A'.repeat(2000000);
    const tooBig = await push([
      { entity: 'xray', uid: 'q-xray-huge', event_uid: 'ev-q', patient_uid: 'qp-1', updated_at: '2026-10-01T03:00:00.000Z@q', data: { image_png: huge } },
      { entity: 'survey', uid: 'q-after-huge', event_uid: 'ev-q', patient_uid: 'qp-1', updated_at: '2026-10-01T03:00:01.000Z@q', data: { ok: 1 } },
    ]);
    const storedQ = envQ.DB._store;
    check('v1.8.0: a row too big for the database is refused on its own, named in the answer, and the rest of the push is stored',
      tooBig.status === 200 && tooBig.data.ok === true && tooBig.data.applied === 1 && Array.isArray(tooBig.data.refused)
      && tooBig.data.refused.length === 1 && tooBig.data.refused[0].uid === 'q-xray-huge' && storedQ.has('q-after-huge') && !storedQ.has('q-xray-huge'));

    // More than one request's allowance of writing: forty X-rays of about
    // 1 MB, one statement each. The first push saves what fits and asks for
    // the rest; the same push again skips what was saved and finishes.
    const mb = 'data:image/jpeg;base64,' + 'B'.repeat(1000000);
    const xrays = [];
    for (let i = 0; i < 40; i++) xrays.push({ entity: 'xray', uid: `q-xr-${i}`, event_uid: 'ev-q', patient_uid: `qp-${i}`, updated_at: `2026-10-01T04:00:00.${String(i).padStart(3, '0')}Z@q`, data: { image_png: mb, n: i } });
    const tries = [];
    for (let t = 0; t < 5; t++) {
      const r = await queriesOf(() => push(xrays));
      tries.push(r);
      if (r.res.data.ok) break;
    }
    const firstTry = tries[0].res;
    const xrStored = [...envQ.DB._store.values()].filter((r) => r.uid.startsWith('q-xr-'));
    check('v1.8.0: a push bigger than one request\'s query allowance saves what fits, says how far it got, and finishes on the next try',
      firstTry.status === 503 && firstTry.data.ok === false && firstTry.data.partial === true && firstTry.data.written > 0 && firstTry.data.written < 40
      && /saved \d+ of the 40 changes/.test(firstTry.data.error)
      && tries.length === 2 && tries[1].res.data.ok === true && tries.every((x) => x.queries <= 32) && xrStored.length === 40);

    // Pulled back in pages of about 4 MB at most, every row once.
    const xrPull = await pullAll(after.cursor);
    const xrGot = xrPull.got.filter((r) => r.uid.startsWith('q-xr-'));
    check('v1.8.0: a backlog of X-rays comes down in pages of about 4 MB, every row exactly once and in delivery order',
      xrGot.length === 40 && new Set(xrGot.map((r) => r.uid)).size === 40 && xrPull.biggest <= 5 && xrPull.pages >= 10
      && xrGot.every((r) => r.data.image_png.length === mb.length));

    // Every row stored above, batch-written or not, has a number of its own.
    const seqs = [...envQ.DB._store.values()].map((r) => Number(r.seq));
    check('v1.8.0: every stored row has its own delivery number',
      seqs.every((n) => Number.isFinite(n) && n > 0) && new Set(seqs).size === seqs.length);
  }

  // --- v1.8.0: a push being written while others push and pull ---
  // The first write (the batch) of one push is held back while another laptop
  // pushes and a third pulls. Numbered before it was written, the held push's
  // rows got numbers below the other laptop's, the third laptop's cursor went
  // past them, and it never received them.
  {
    const base = await makeD1();
    const DBg = Object.create(base);
    // armed: the next batch waits until release() is called.
    let armed = false;
    let release = null;
    DBg.batch = async (statements) => {
      if (armed) { armed = false; await new Promise((r) => { release = r; }); }
      return base.batch(statements);
    };
    const envG = { CLINIC_KEY, DB: DBg };
    const push = (rows) => call(envG, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { device_id: 'g', rows } });
    const pullFrom = (c) => call(envG, 'GET', `/v1/pull?since=${c}&limit=400`, { auth: CLINIC_KEY });
    const live = (uid, stamp, extra = {}) => ({ entity: 'patient', uid, event_uid: 'ev-g', updated_at: stamp, data: { first_name: uid }, ...extra });
    await push([live('g-seed', '2026-10-02T00:00:00.000Z@g')]);
    const start = (await pullFrom('0')).data.cursor;
    // While a's batch waits, the server must not look half-written to anyone.
    const aRows = [];
    for (let i = 0; i < 50; i++) aRows.push(live(`g-a-${i}`, `2026-10-02T01:00:00.${String(i).padStart(3, '0')}Z@a`));
    armed = true; release = null;
    const aDone = push(aRows);
    while (release === null) await new Promise((r) => setTimeout(r, 1));
    await push([live('g-b', '2026-10-02T02:00:00.000Z@b')]);
    const c1 = (await pullFrom(start)).data;
    release();
    await aDone;
    const c2 = (await pullFrom(c1.cursor)).data;
    const gotA = c1.rows.concat(c2.rows).filter((r) => r.uid.startsWith('g-a-')).length;
    check('v1.8.0: rows are numbered as they are written — a laptop pulling while another\'s push is being written still receives every row of it',
      c1.rows.some((r) => r.uid === 'g-b') && gotA === 50);

    // Keep-newest and sticky deletion hold at the moment of writing: a live
    // copy read before a deletion arrived does not bring the patient back.
    await push([live('g-del', '2026-10-02T09:00:00.000Z@a')]);
    armed = true; release = null;
    const stale = push([live('g-del', '2026-10-02T09:30:00.000Z@a')]);
    while (release === null) await new Promise((r) => setTimeout(r, 1));
    await push([live('g-del', '2026-10-02T10:00:00.000Z@b', { deleted: 1, data: {} })]);
    release();
    await stale;
    const gDel = base._store.get('g-del');
    check('v1.8.0: a live copy decided before a deletion reached the server is not written over it — the patient stays deleted',
      gDel.deleted === 1 && String(gDel.updated_at) === '2026-10-02T10:00:00.000Z@b');
  }

  // --- v1.8.0: the start-up check finds the counter's row too ---
  if (D1_MODE.kind === 'sqlite') {
    const DBs = await makeD1();
    const envS = { CLINIC_KEY, DB: DBs };
    const w1 = await hubMod.loadWorker();
    await w1.fetch(new Request('https://sync.example.com/v1/push', { method: 'POST', headers: { Authorization: 'Bearer ' + CLINIC_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ rows: [{ entity: 'patient', uid: 's-1', event_uid: 'e', updated_at: '2026-10-03T00:00:00.000Z@s', data: {} }] }) }), envS, {});
    const before = Math.max(...[...DBs._store.values()].map((r) => Number(r.seq)));
    await DBs.prepare('DELETE FROM sync_seq').run();
    const w2 = await hubMod.loadWorker();
    await w2.fetch(new Request('https://sync.example.com/v1/push', { method: 'POST', headers: { Authorization: 'Bearer ' + CLINIC_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ rows: [{ entity: 'patient', uid: 's-2', event_uid: 'e', updated_at: '2026-10-03T00:00:01.000Z@s', data: {} }] }) }), envS, {});
    check('v1.8.0: a server whose counter row is missing seeds it again at start-up, so new rows are numbered after every row it holds',
      Number(DBs._store.get('s-2').seq) > before);
  }

  // --- v1.8.0: a database without octet_length still pages pulls by size ---
  {
    const base = await makeD1();
    const DBo = Object.create(base);
    DBo.prepare = (sql) => {
      if (/octet_length/.test(sql)) return { bind() { return this; }, async all() { throw new Error('no such function: octet_length'); } };
      return base.prepare(sql);
    };
    const envO = { CLINIC_KEY, DB: DBo };
    await call(envO, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { rows: [{ entity: 'patient', uid: 'o-1', event_uid: 'e', updated_at: '2026-10-04T00:00:00.000Z@o', data: { a: 1 } }] } });
    const r = await call(envO, 'GET', '/v1/pull?since=0&limit=10', { auth: CLINIC_KEY });
    check('v1.8.0: on a database without octet_length, a pull falls back to length() and still delivers',
      r.status === 200 && r.data.rows.some((x) => x.uid === 'o-1'));
  }

  // --- v1.9.0: pre-registration time slots, with a limit an hour ---
  {
    const envS = { CLINIC_KEY, DB: await makeD1() };
    const slotsJson = JSON.stringify({ start: '08:00', end: '12:00', per_hour: 2 });
    await call(envS, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { rows: [
      { entity: 'event', uid: 'evt-slots', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Slot Clinic', active: 1, start_date: '2099-12-05', end_date: '', location: 'Sandy, OR', slots: slotsJson } },
      { entity: 'event', uid: 'evt-noslots', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Walk-in Clinic', active: 1, start_date: '2099-12-06', location: 'Sandy, OR', slots: null } },
      { entity: 'event', uid: 'evt-twodays', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Weekend Clinic', active: 1, start_date: '2099-12-05', end_date: '2099-12-06', location: 'Sandy, OR', slots: JSON.stringify({ start: '09:30', end: '11:00', per_hour: 5 }) } },
    ] } });
    const getS = async (uid, q = '') => {
      const res = await activeWorker.fetch(new Request('https://sync.example.com/checkin/' + uid + q, { method: 'GET' }), envS, {});
      return { status: res.status, text: await res.text() };
    };
    const f1 = await getS('evt-slots');
    check('v1.9.0: an event with time slots asks "When will you arrive?" — one choice an hour, each with the places left',
      f1.status === 200 && /When will you arrive\?/.test(f1.text) && (f1.text.match(/name="prereg_slot"/g) || []).length === 4
      && /Sat Dec 5 · 8:00 AM <small>2 left<\/small>/.test(f1.text) && /Sat Dec 5 · 11:00 AM/.test(f1.text) && !/12:00 PM/.test(f1.text));
    const f2d = await getS('evt-twodays');
    check('v1.9.0: a two-day event offers each day\'s hours, from the first arrival, one an hour',
      (f2d.text.match(/name="prereg_slot"/g) || []).length === 4 && /Sat Dec 5 · 9:30 AM/.test(f2d.text) && /Sun Dec 6 · 10:30 AM/.test(f2d.text));
    await call(envS, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { rows: [
      { entity: 'event', uid: 'evt-past', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Past Clinic', active: 1, start_date: '2020-03-07', end_date: '2020-03-08', location: 'Sandy, OR', slots: slotsJson } },
      { entity: 'event', uid: 'evt-pastnoend', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Running Clinic', active: 1, start_date: '2020-03-07', end_date: '', location: 'Sandy, OR', slots: slotsJson } },
      { entity: 'event', uid: 'evt-badday', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Odd Date Clinic', active: 1, start_date: '2099-02-30', end_date: '', location: 'Sandy, OR', slots: slotsJson } },
      { entity: 'event', uid: 'evt-long', event_uid: null, updated_at: '2026-11-01T00:00:00.000Z@a', data: { name: 'Long Clinic', active: 1, start_date: '2020-01-01', end_date: '2099-12-31', location: 'Sandy, OR', slots: slotsJson } }] } });
    const fPast = await getS('evt-past');
    const postPast = await call(envS, 'POST', '/checkin/evt-past', { body: { ...REQ, first_name: 'Late', last_name: 'Comer', dob: '1990-01-01', gender: 'female', city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true, signer_name: 'L C', signature_png: 'data:image/png;base64,AAAA' } });
    check('v1.9.0: an event with time slots whose end date has passed says it is closed, and takes no more sign-ups',
      fPast.status === 410 && !/prereg_slot"/.test(fPast.text) && postPast.status === 410);
    // App 0.0.23 had no End date: an event with only a start date may be a
    // clinic of several days, still running — its form stays open, no times.
    const fRun = await getS('evt-pastnoend');
    const postRun = await call(envS, 'POST', '/checkin/evt-pastnoend', { body: { ...REQ, first_name: 'Day', last_name: 'Two', dob: '1990-01-01', gender: 'female', city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true, signer_name: 'D T', signature_png: 'data:image/png;base64,AAAA' } });
    check('v1.9.0: an event with no end date whose start day is past keeps its form open (no arrival times) — never "closed" on day 2',
      fRun.status === 200 && !/When will you arrive/.test(fRun.text) && postRun.status !== 410 && postRun.status < 300);
    const fBad = await getS('evt-badday');
    check('v1.9.0: a start date that is not a real day (Feb 30) offers no times, and does not close the form',
      fBad.status === 200 && !/prereg_slot"/.test(fBad.text));
    const fLong = await getS('evt-long');
    const todayIso = new Date(Date.now() - 12 * 3600000).toISOString().slice(0, 10);
    check('v1.9.0: an event longer than 31 days offers the days ahead (not its first 31), and is not closed',
      fLong.status === 200 && (fLong.text.match(/name="prereg_slot"/g) || []).length === 31 * 4 && fLong.text.includes('value="' + todayIso + 'T08:00"'));
    const fNo = await getS('evt-noslots');
    check('v1.9.0: an event without time slots asks no arrival time', fNo.status === 200 && !/When will you arrive/.test(fNo.text) && !/prereg_slot"/.test(fNo.text));
    const sub = (uid, slot, n) => call(envS, 'POST', '/checkin/' + uid, { body: { ...REQ, first_name: 'Slot', last_name: 'P' + n, dob: '1990-01-01', gender: 'female',
      city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true, signer_name: 'Slot P', signature_png: 'data:image/png;base64,AAAA',
      ...(slot === undefined ? {} : { prereg_slot: slot }) } });
    const none = await sub('evt-slots', undefined, 0);
    const bogus = await sub('evt-slots', '2099-12-05T13:00', 0);
    const a = await sub('evt-slots', '2099-12-05T09:00', 1);
    const b = await sub('evt-slots', '2099-12-05T09:00', 2);
    const c = await sub('evt-slots', '2099-12-05T09:00', 3);
    const d = await sub('evt-slots', '2099-12-05T10:00', 4);
    const walkIn = await sub('evt-noslots', '2099-12-05T09:00', 5);
    const rowsOf = (uid) => Array.from(envS.DB._store.values()).filter((r) => r.entity === 'patient' && r.event_uid === uid);
    const slotOf = (r) => JSON.parse(JSON.parse(r.data).demographics).prereg_slot;
    check('v1.9.0: no arrival time, or one the event does not have, is refused; the time chosen is kept with the patient',
      none.status === 400 && /choose the time you will arrive/.test(none.data.error) && bogus.status === 400
      && a.status === 200 && b.status === 200 && d.status === 200 && rowsOf('evt-slots').filter((r) => slotOf(r) === '2099-12-05T09:00').length === 2);
    check('v1.9.0: an hour with its places taken is refused, and the patient asked to choose another',
      c.status === 409 && /just filled up/.test(c.data.error) && rowsOf('evt-slots').length === 3);
    check('v1.9.0: on an event without time slots a time posted is not kept', walkIn.status === 200 && slotOf(rowsOf('evt-noslots')[0]) === undefined);
    const f2 = await getS('evt-slots', '?lang=es');
    check('v1.9.0: the form shows a full hour as full, and it cannot be chosen — in Spanish too',
      /value="2099-12-05T09:00" disabled>sáb 5 dic · 9:00 <small>Lleno<\/small>/.test(f2.text) && /¿A qué hora llegará\?/.test(f2.text)
      && /value="2099-12-05T10:00">sáb 5 dic · 10:00 <small>quedan 1<\/small>/.test(f2.text));
  }

  // --- v1.10.0: the registration switch (the app's kill switch) ---
  {
    const envR = { CLINIC_KEY, DB: await makeD1() };
    const push = (rows) => call(envR, 'POST', '/v1/push', { auth: CLINIC_KEY, body: { device_id: 'admin-laptop', rows } });
    const sw = (closed, note, at, extra = {}) => ({ entity: 'reg_switch', uid: 'regswitch:evt-reg', event_uid: 'evt-reg', patient_uid: null, updated_at: at,
      data: { closed, note, changed_by_name: 'Ana Admin', changed_at: at.slice(0, 24) }, ...extra });
    await push([{ entity: 'event', uid: 'evt-reg', event_uid: null, updated_at: '2026-12-01T00:00:00.000Z@a', data: { name: 'Switch Clinic', active: 1, start_date: '2099-12-05', location: 'Sandy, OR' } },
      { entity: 'event', uid: 'evt-other', event_uid: null, updated_at: '2026-12-01T00:00:00.000Z@a', data: { name: 'Other Clinic', active: 1, start_date: '2099-12-05', location: 'Sandy, OR' } }]);
    const getR = async (uid) => { const res = await activeWorker.fetch(new Request('https://sync.example.com/checkin/' + uid, { method: 'GET' }), envR, {}); return { status: res.status, text: await res.text() }; };
    const postR = (uid, n) => call(envR, 'POST', '/checkin/' + uid, { body: { ...REQ, first_name: 'Reg', last_name: 'Switch' + n, dob: '1990-01-01', gender: 'female', city: 'Sandy', state: 'OR', visit_type: 'cleaning', consent_agree: true, signer_name: 'R S', signature_png: 'data:image/png;base64,AAAA' } });
    const patientsOf = (uid) => [...envR.DB._store.values()].filter((r) => r.entity === 'patient' && r.event_uid === uid && !r.deleted);
    const open0 = await getR('evt-reg');
    const pushedClose = await push([sw(1, 'Full for today <3', '2026-12-04T15:00:00.000Z@admin')]);
    const shut = await getR('evt-reg');
    const shutPost = await postR('evt-reg', 1);
    const other = await getR('evt-other');
    check('v1.10.0: registration closed in the app closes the online form — it says so, with the clinic\'s message (escaped), and takes no sign-up',
      open0.status === 200 && /<form/i.test(open0.text) && pushedClose.status === 200
      && shut.status === 403 && /Registration for Switch Clinic is closed/.test(shut.text) && /La clínica no está aceptando/.test(shut.text)
      && shut.text.includes('Full for today &lt;3') && !/<form/i.test(shut.text)
      && shutPost.status === 403 && shutPost.data.closed === true && /Registration is closed/.test(shutPost.data.error) && /Full for today/.test(shutPost.data.error)
      && patientsOf('evt-reg').length === 0);
    check('v1.10.0: another clinic\'s form is not closed by it', other.status === 200 && /<form/i.test(other.text));
    // Reopened (a newer switch), the form takes sign-ups again; an older copy
    // of the closed switch, from a laptop that synced late, does not shut it.
    await push([sw(0, '', '2026-12-04T16:00:00.000Z@admin')]);
    const reopened = await getR('evt-reg');
    const okPost = await postR('evt-reg', 2);
    await push([sw(1, 'stale', '2026-12-04T15:30:00.000Z@other')]);
    const afterStale = await getR('evt-reg');
    check('v1.10.0: reopened, the form takes sign-ups again — and an older "closed" from a laptop that synced late does not shut it (the latest decision stands)',
      reopened.status === 200 && /<form/i.test(reopened.text) && okPost.status === 200 && patientsOf('evt-reg').length === 1 && afterStale.status === 200);
    // Deleted with its clinic: no switch, the form as the event says.
    await push([sw(1, 'x', '2026-12-04T17:00:00.000Z@admin')]);
    const shutAgain = await getR('evt-reg');
    await push([{ ...sw(1, 'x', '2026-12-04T18:00:00.000Z@admin'), deleted: 1, data: {} }]);
    const afterDelete = await getR('evt-reg');
    check('v1.10.0: a deleted switch closes nothing', shutAgain.status === 403 && afterDelete.status === 200);
  }

}

// ---------------------------------------------------------------------------
// The clinic network host: this worker.js behind hub.js's HTTPS server.
// ---------------------------------------------------------------------------
async function hubChecks() {
  const lan = requireApp('../src/main/lan.js');
  const dir = mkdtempSync(join(tmpdir(), 'mmw-hub-test-'));
  hubMod.init(dir);
  try {
    const st = await hubMod.start({ name: 'Test clinic network', port: 0, bindHost: '127.0.0.1', beaconPort: 0, announce: [] });
    const id = hubMod.identity();
    const base = 'https://127.0.0.1:' + st.port;
    const req = (path, opts = {}) => lan.request(base + path, { pin: id.pin, ...opts });
    const auth = (key) => ({ authorization: 'Bearer ' + key, 'content-type': 'application/json' });
    const h = await req('/health');
    const hj = JSON.parse(h.text);
    check('clinic network hub: /health over HTTPS is this worker.js\'s own answer (service, version, seq)',
      h.status === 200 && hj.ok === true && hj.service === 'mmw-sync' && hj.version === '1.10.0' && hj.seq === true);
    check('clinic network hub: the key is one the host made — long, and plain letters, numbers and dashes',
      /^[A-Z2-9]{5}(-[A-Z2-9]{5}){4}$/.test(id.key) && id.key !== CLINIC_KEY);
    const ev = { entity: 'event', uid: 'evt-hub', event_uid: null, updated_at: '2026-10-01T00:00:00.000Z@h', data: { name: 'Hub Clinic', active: 1 } };
    const pt = { entity: 'patient', uid: 'pt-hub', event_uid: 'evt-hub', updated_at: '2026-10-01T00:00:01.000Z@h', data: { first_name: 'Rosa', last_name: 'Hub' } };
    const push = await req('/v1/push', { method: 'POST', headers: auth(id.key), body: JSON.stringify({ device_id: 'hub-test', rows: [ev, pt] }) });
    const pull = await req('/v1/pull?since=&limit=10', { headers: auth(id.key) });
    const pj = JSON.parse(pull.text);
    check('clinic network hub: a push is stored and comes back from a pull, by the delivery counter',
      push.status === 200 && JSON.parse(push.text).applied === 2 && pull.status === 200
      && pj.rows.map((r) => r.uid).join() === 'evt-hub,pt-hub' && pj.mode === 'seq' && pj.cursor === '2');
    // The survey totals: the copy a push replaces is not left in the host's
    // log file, where two copies could be compared (secure_delete clears it in
    // the database file itself).
    const walOf = () => { try { return statSync(join(dir, hubMod.HUB_FILE + '-wal')).size; } catch (_) { return 0; } };
    const tallyRow = (n, at) => ({ entity: 'survey_tally', uid: 'tally-hub', event_uid: 'evt-hub', patient_uid: null, updated_at: at,
      data: { device: 'hub-test', responses: n, counts: JSON.stringify({ first_time: { yes: n } }) } });
    const walBefore = walOf();
    await req('/v1/push', { method: 'POST', headers: auth(id.key), body: JSON.stringify({ device_id: 'hub-test', rows: [tallyRow(1, '2026-10-01T00:00:02.000Z@h')] }) });
    const pushT = await req('/v1/push', { method: 'POST', headers: auth(id.key), body: JSON.stringify({ device_id: 'hub-test', rows: [tallyRow(2, '2026-10-01T00:00:03.000Z@h')] }) });
    check('clinic network hub: after a push of survey totals the host\'s log file is cleared, so no earlier copy is left beside the new one',
      walBefore > 0 && pushT.status === 200 && JSON.parse(pushT.text).applied === 1 && walOf() === 0);
    const wrong = await req('/v1/pull?since=&limit=10', { headers: auth('not the key') });
    check('clinic network hub: a wrong key is refused exactly as online (401 unauthorized)', wrong.status === 401 && JSON.parse(wrong.text).error === 'unauthorized');
    const form = await req('/checkin/evt-hub');
    check('clinic network hub: the online pre-registration form is not served on the clinic network, for an open event the worker itself would serve',
      form.status === 404 && /not available on the clinic network/.test(form.text) && !/<form/i.test(form.text));
    let refused = null;
    try { await req('/health', { pin: 'ab'.repeat(32) }); } catch (e) { refused = e; }
    check('clinic network hub: a connection whose certificate is not the pinned one is refused before any request', !!refused && refused.pinMismatch === true);
    const proof = await lan.learnPin(base, id.key);
    let badProof = null;
    try { await lan.learnPin(base, 'WRONG-KEYXX-XXXXX-XXXXX-XXXXX'); } catch (e) { badProof = e; }
    // A failed proof is its own reason, not the host refusing the key: a
    // look-alike listed under the clinic's name fails it the same way.
    check('clinic network hub: joining without a code, the host proves it holds the key — and a wrong key gets no pin, told as a proof that failed',
      proof.pin === id.pin && proof.hostId === id.hostId && !!badProof && badProof.noProof === true && lan.classify(badProof) === 'no_proof');

    // v0.0.23: the key as typed from the host's screen — capitals, spaces
    // and dashes do not matter.
    const hello = async () => JSON.parse((await req('/lan/hello?nonce=' + '0123456789abcdef'.repeat(2))).text);
    const messy = id.key.toLowerCase().replace(/-/g, ' ');
    const proofMessy = await lan.learnPin(base, ' ' + messy + ' ');
    const h1 = await hello();
    check('clinic network hub: the key typed in small letters, with spaces for dashes, still proves the host — and a host with a key the app made answers laptops on 0.0.22 too',
      proofMessy.pin === id.pin && typeof h1.proof === 'string' && typeof h1.proof2 === 'string' && lan.canonKey(messy) === id.key);

    // v0.0.24: the short clinic key people type (joincode.js). The host
    // and the laptop show each other they hold it without sending it; the
    // network's password then comes sealed. Nothing a look-alike or a
    // listener sees lets a guess be tested offline.
    const J = requireApp('../src/main/joincode.js');
    const code0 = hubMod.status().joinCode;
    check('v0.0.24 clinic network hub: a new host has a six-digit clinic key, shown as 482-913',
      /^\d{3}-\d{3}$/.test(code0) && h1.join === J.VERSION);
    const paired = await lan.pairWithCode(base, ' ' + code0.replace('-', ' ') + ' ');
    check('v0.0.24 clinic network hub: typed with a space for the dash, the clinic key joins — the laptop learns the host\'s certificate and receives the network\'s password, which it never typed',
      paired.pin === id.pin && paired.hostId === id.hostId && paired.key === id.key && paired.name === 'Test clinic network');
    const wrongDigit = code0.slice(0, 6) + String((Number(code0.slice(-1)) + 1) % 10);
    let wrongCode = null;
    try { await lan.pairWithCode(base, wrongDigit); } catch (e) { wrongCode = e; }
    check('v0.0.24 clinic network hub: a wrong clinic key is told as such, and brings no password',
      !!wrongCode && wrongCode.wrongCode === true && lan.classify(wrongCode) === 'wrong_code' && /did not accept that clinic key/.test(lan.explain(wrongCode, '127.0.0.1')));
    let otherHost = null;
    try { await lan.pairWithCode(base, code0, { expectHost: 'some-other-host' }); } catch (e) { otherHost = e; }
    check('v0.0.24 clinic network hub: a host that is not the one chosen from the list is refused before the exchange', !!otherHost && otherHost.pinMismatch === true);
    const longTyped = await lan.pairWithCode(base, id.key.toLowerCase());
    check('v0.0.24 clinic network hub: the long key a 0.0.23 host showed, typed in full, still joins by the old proof (no wrong try counted)',
      longTyped.pin === id.pin && longTyped.hostId === id.hostId && longTyped.key === undefined && hubMod.status().joinFailures === 1);
    // A forged first message: not a group element, refused before any work.
    const bad1 = await req('/lan/join1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ X: '01' }) });
    const badGet = await req('/lan/join1');
    const bad2 = await req('/lan/join2', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sid: 'nope', cA: 'x' }) });
    check('v0.0.24 clinic network hub: a forged exchange is refused — a value outside the group, a GET, an unknown session',
      bad1.status === 400 && badGet.status === 405 && bad2.status === 403 && !/sealed/.test(bad2.text));

    // Changing the clinic key: the next laptop types the new one; laptops
    // already joined (they hold the network's password) are not signed out.
    let tooShort = null;
    try { hubMod.setJoinCode('12'); } catch (e) { tooShort = e.message; }
    const set = hubMod.setJoinCode(' 2468 ');
    const pairedNew = await lan.pairWithCode(base, '2-4-6-8');
    let pairedOld = null;
    try { await lan.pairWithCode(base, code0); } catch (e) { pairedOld = e; }
    const stillIn = await req('/v1/pull?since=&limit=1', { headers: auth(id.key) });
    check('v0.0.24 clinic network hub: a clinic key the clinic chooses (4 or more) works at once, the old one no longer joins, too short is refused — and the laptops already joined stay joined',
      /at least 4 numbers or letters/.test(tooShort || '') && set === '2468' && hubMod.status().joinCode === '2468'
      && pairedNew.key === id.key && !!pairedOld && pairedOld.wrongCode === true && stillIn.status === 200);
    const made = hubMod.setJoinCode('');
    check('v0.0.24 clinic network hub: left blank, a new six-digit clinic key is made', /^\d{3}-\d{3}$/.test(made) && made === hubMod.status().joinCode);

    // A network password chosen by hand in 0.0.23: the host stops giving the
    // join proofs it could be guessed from offline, and that key becomes the
    // clinic key, which is what the clinic already types.
    const chosen = hubMod.setKey('  Sandy   Clinic Day 2026 ');
    const h2 = await hello();
    let oldProof = null;
    try { await lan.learnPin(base, 'SANDY CLINIC  day 2026'); } catch (e) { oldProof = e; }
    const withOwn = await req('/v1/pull?since=&limit=1', { headers: auth(chosen) });
    const withOld = await req('/v1/pull?since=&limit=1', { headers: auth(id.key) });
    check('v0.0.24 clinic network hub: with a network password chosen by hand (0.0.23), the host gives neither old join proof — nothing to guess it from offline — and the password itself still syncs',
      chosen === 'sandy clinic day 2026' && h2.proof2 === undefined && h2.proof === undefined && h2.join === J.VERSION
      && !!oldProof && withOwn.status === 200 && withOld.status === 401);
    const remade = hubMod.setKey('');
    const h3 = await hello();
    check('v0.0.24 clinic network hub: a new long password brings the old proofs back for laptops still on 0.0.22 / 0.0.23',
      /^[A-Z2-9]{5}(-[A-Z2-9]{5}){4}$/.test(remade) && remade !== id.key && typeof h3.proof === 'string' && typeof h3.proof2 === 'string');

    // Guessing: each try is one guess, and the host stops taking them.
    hubMod._resetJoinLimits();
    const realCode = hubMod.status().joinCode;
    const wrongOf = (i) => String((Number(J.canonCode(realCode)) + 1 + i) % 1000000).padStart(6, '0');
    let lastWrong = null;
    for (let i = 0; i < hubMod.JOIN_TRIES_PER_ADDRESS; i++) { try { await lan.pairWithCode(base, wrongOf(i)); } catch (e) { lastWrong = e; } }
    let limited = null;
    try { await lan.pairWithCode(base, realCode); } catch (e) { limited = e; }
    check('v0.0.24 clinic network hub: after ' + hubMod.JOIN_TRIES_PER_ADDRESS + ' wrong tries from one laptop the host takes no more for a while — not even the right key — and says to wait or paste the connection code',
      !!lastWrong && lastWrong.wrongCode === true && !!limited && limited.tooMany === true && limited.retryAfter > 0
      && lan.classify(limited) === 'too_many' && /Wait five minutes/.test(lan.explain(limited, 'x')) && /connection code/.test(lan.explain(limited, 'x')));
    check('v0.0.24 clinic network hub: the host\'s Cloud tab counts the wrong tries at once (the laptop says its check failed)', hubMod.status().joinFailures === hubMod.JOIN_TRIES_PER_ADDRESS);
    hubMod._resetJoinLimits();
    check('v0.0.24 clinic network hub: and once that is over, the right key joins', (await lan.pairWithCode(base, realCode)).key === remade);
    // Refused the password many times from one address: with a password the
    // app made (far too long to guess) nothing is held back — a laptop left
    // syncing with an old one must still get in with the new one — but a
    // password chosen by hand is refused unchecked from that address.
    const fakeReq = (a) => ({ socket: { remoteAddress: a } });
    for (let i = 0; i < hubMod.AUTH_FAILS_PER_ADDRESS; i++) hubMod._noteAuthFail(fakeReq('192.168.1.77'));
    const madeLimited = hubMod._authLimited(fakeReq('192.168.1.77'));
    hubMod.setKey('hand chosen password 1');
    // .78 is a laptop the password let in lately.
    hubMod._noteGoodAddress(fakeReq('192.168.1.78'));
    for (let i = 0; i < hubMod.AUTH_FAILS_PER_ADDRESS; i++) hubMod._noteAuthFail(fakeReq('192.168.1.77'));
    check('v0.0.24 clinic network hub: an address refused a hand-chosen password ' + hubMod.AUTH_FAILS_PER_ADDRESS + ' times in ten minutes is refused without a check (a laptop the password let in, and the host itself, are not) — and one the app made is never held back',
      madeLimited === false && hubMod._authLimited(fakeReq('::ffff:192.168.1.77')) === true && hubMod._authLimited(fakeReq('192.168.1.78')) === false && hubMod._authLimited(fakeReq('127.0.0.1')) === false);
    check('v0.0.24 clinic network hub: and the host\'s card counts the sync requests refused that password, from every address',
      hubMod.status().authFailures === hubMod.AUTH_FAILS_PER_ADDRESS && hubMod.status().handChosen === true);
    // One device taking many addresses: each new one had its own budget.
    hubMod._resetJoinLimits();
    hubMod._noteGoodAddress(fakeReq('10.0.0.250'));
    for (let i = 0; i < hubMod.AUTH_FAILS_ALL; i++) hubMod._noteAuthFail(fakeReq('10.0.0.' + i));
    check('v0.0.24 clinic network hub: past ' + hubMod.AUTH_FAILS_ALL + ' refusals from all addresses together, an address the password has not let in lately is refused unchecked — one that it has is still checked',
      hubMod._authLimited(fakeReq('10.0.0.200')) === true && hubMod._authLimited(fakeReq('10.0.0.5')) === true
      && hubMod._authLimited(fakeReq('10.0.0.250')) === false && hubMod._authLimited(fakeReq('127.0.0.1')) === false);
    hubMod._resetJoinLimits();
    // "Make a new password" on the host's card: the same clinic key, a long
    // password made by the app (ipc hub:setJoinCode with signOutOthers).
    const codeBefore = hubMod.status().joinCode;
    const flagged = hubMod.status().handChosen;
    hubMod.setJoinCode(codeBefore);
    const renewed = hubMod.setKey('');
    check('v0.0.24 clinic network hub: a hand-chosen password is flagged on the host\'s card, and "Make a new password" keeps the clinic key, makes a long password, and clears its limits',
      flagged === true && /^[A-Z2-9]{5}(-[A-Z2-9]{5}){4}$/.test(renewed) && hubMod.status().handChosen === false && hubMod.status().joinCode === codeBefore
      && hubMod._authLimited(fakeReq('192.168.1.77')) === false);
    await hubMod.stop();
    await hubMod.erase();
  } finally {
    hubMod.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }

  // v0.0.24: a host made before this build, whose network password was
  // chosen by hand in 0.0.23, keeps it — and that is its clinic key, so the
  // clinic types what it already knows. One the app made gets a new key.
  for (const [label, key, expect] of [['chosen by hand', 'sandy clinic day 2026', (c) => c === 'sandy clinic day 2026'],
    ['made by the app', 'ABCDE-FGHJK-LMNPQ-RSTUV-WXYZ2', (c) => /^\d{3}-\d{3}$/.test(c)]]) {
    const dir2 = mkdtempSync(join(tmpdir(), 'mmw-hub-old-'));
    try {
      const Database = requireApp('better-sqlite3');
      const { cert, key: pk } = hubMod.makeCertificate();
      const f = new Database(join(dir2, hubMod.HUB_FILE));
      f.exec('CREATE TABLE IF NOT EXISTS hub_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
      const put = f.prepare('INSERT INTO hub_meta (k, v) VALUES (?, ?)');
      [['host_id', 'old-host'], ['cert', cert], ['private_key', pk], ['key', key], ['created_at', '2026-11-01T00:00:00.000Z']].forEach(([k, v]) => put.run(k, v));
      f.close();
      hubMod.init(dir2);
      const c = hubMod.status().joinCode;
      // Nothing changes by itself at start-up: a laptop still on 0.0.23
      // stays joined. A hand-chosen password is flagged on the host's card.
      check(`v0.0.24 clinic network hub: a host from 0.0.23 with a network password ${label} is given its clinic key (${label === 'chosen by hand' ? 'that password, flagged to be replaced' : 'a new six-digit one'}) and keeps its password`,
        expect(c) && hubMod.status().joinCode === c && hubMod.identity().key === key && hubMod.status().handChosen === (label === 'chosen by hand'));
    } finally {
      hubMod.shutdown();
      rmSync(dir2, { recursive: true, force: true });
    }
  }
}

// cloud/migrations/0001_init.sql against the schema the Worker makes for
// itself on its first request: the same tables, columns, indexes and counter,
// so a database made from the file is one the Worker takes as it is.
async function migrationChecks() {
  const Database = requireApp('better-sqlite3');
  const sqlFile = readFileSync(new URL('./migrations/0001_init.sql', import.meta.url), 'utf8');
  const shape = (s) => {
    const tables = s.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => r.name);
    return {
      tables,
      columns: tables.map((t) => [t, s.prepare(`PRAGMA table_info(${t})`).all()]),
      indexes: s.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
        .map((i) => ({ ...i, cols: s.prepare(`PRAGMA index_info(${i.name})`).all().map((c) => c.name) })),
      counter: s.prepare('SELECT id, v FROM sync_seq ORDER BY id').all(),
    };
  };
  // What the Worker makes on an empty database (a fresh copy of it, as a new
  // deployment is).
  const viaWorker = new Database(':memory:');
  const w1 = await hubMod.loadWorker();
  const first = await w1.fetch(new Request('https://sync.example.com/v1/pull?since=0&limit=5', { headers: { authorization: 'Bearer ' + CLINIC_KEY } }),
    { CLINIC_KEY, DB: hubMod.d1(viaWorker) }, {});
  // What the migration file makes on an empty database.
  const viaFile = new Database(':memory:');
  viaFile.exec(sqlFile);
  const a = shape(viaWorker), b = shape(viaFile);
  check('migration: cloud/migrations/0001_init.sql makes the same schema the Worker makes for itself — tables, columns, indexes and the delivery counter',
    first.status === 200 && JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(b.tables) === '["sync_rows","sync_seq"]'
    && b.indexes.some((i) => i.name === 'idx_sync_seq') && JSON.stringify(b.counter) === '[{"id":1,"v":0}]');
  // A Worker started on a database made from the file finds it complete: it
  // runs none of its own schema statements, and a push and a pull work.
  const ran = [];
  const d1File = hubMod.d1(viaFile);
  const watched = { ...d1File, prepare: (sql) => { ran.push(sql); return d1File.prepare(sql); } };
  const w2 = await hubMod.loadWorker();
  const pushed = await w2.fetch(new Request('https://sync.example.com/v1/push', { method: 'POST',
    headers: { authorization: 'Bearer ' + CLINIC_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ device_id: 'mig', rows: [{ entity: 'event', uid: 'evt-mig', event_uid: null, updated_at: '2026-12-01T00:00:00.000Z@m', data: { name: 'Migrated' } }] }) }),
  { CLINIC_KEY, DB: watched }, {});
  const pulled = await w2.fetch(new Request('https://sync.example.com/v1/pull?since=0&limit=5', { headers: { authorization: 'Bearer ' + CLINIC_KEY } }), { CLINIC_KEY, DB: watched }, {});
  const pj = await pulled.json();
  check('migration: a Worker on a database made from the file runs none of its own CREATE/ALTER statements, and stores and delivers rows from 1',
    pushed.status === 200 && !ran.some((q) => /^\s*(CREATE|ALTER)\b/i.test(q)) && pj.ok === true && pj.rows.length === 1 && pj.rows[0].uid === 'evt-mig' && pj.cursor === '1');
  // And the file applied again — or to a database the Worker made and has
  // used — changes nothing: not the rows, and not the counter, even where it
  // has moved past the highest row's number.
  const pushedW = await w1.fetch(new Request('https://sync.example.com/v1/push', { method: 'POST',
    headers: { authorization: 'Bearer ' + CLINIC_KEY, 'content-type': 'application/json' },
    body: JSON.stringify({ device_id: 'mig', rows: [{ entity: 'event', uid: 'evt-w', event_uid: null, updated_at: '2026-12-01T00:00:00.000Z@w', data: { name: 'Worker made' } }] }) }),
  { CLINIC_KEY, DB: hubMod.d1(viaWorker) }, {});
  viaFile.prepare('UPDATE sync_seq SET v = v + 5 WHERE id = 1').run();
  viaWorker.prepare('UPDATE sync_seq SET v = v + 5 WHERE id = 1').run();
  const before = [shape(viaFile), shape(viaWorker)].map((x) => JSON.stringify(x));
  viaFile.exec(sqlFile);
  viaWorker.exec(sqlFile);
  check('migration: applying the file again, or to a database the Worker made and has used, changes nothing (rows kept, the counter keeps its place)',
    pushedW.status === 200 && JSON.stringify(shape(viaFile)) === before[0] && JSON.stringify(shape(viaWorker)) === before[1]
    && JSON.stringify(shape(viaFile).counter) === '[{"id":1,"v":6}]' && JSON.stringify(shape(viaWorker).counter) === '[{"id":1,"v":6}]'
    && viaFile.prepare('SELECT COUNT(*) AS n FROM sync_rows').get().n === 1 && viaWorker.prepare('SELECT COUNT(*) AS n FROM sync_rows').get().n === 1);
  viaWorker.close(); viaFile.close();
}

async function run() {
  await main();
  if (!existsSync(APP_PATH)) {
    console.log('SKIP: the clinic network checks — this is the cloud/ folder on its own, without the app');
  } else {
    try { hubMod = requireApp('../src/main/hub.js'); } catch (e) { hubMod = null; }
    check('clinic network: the host (src/main/hub.js) loads, with its D1 over better-sqlite3', !!hubMod && typeof hubMod.d1 === 'function' && typeof hubMod.loadWorker === 'function');
  }
  if (hubMod) {
    D1_MODE.kind = 'sqlite';
    passLabel = '[clinic network D1] ';
    activeWorker = await hubMod.loadWorker();
    await main();
    passLabel = '';
    await hubChecks();
    await migrationChecks();
  }
  // --- summary ---
  summarised = true;
  console.log('');
  if (failures) {
    console.log(failures + ' check(s) FAILED');
    process.exit(1);
  } else {
    console.log('All checks passed');
    process.exit(0);
  }
}

// A check left waiting on something that never comes empties Node's event
// loop, and Node then exits — with code 0, as if every check had passed.
process.on('exit', (code) => {
  if (code === 0 && !summarised) {
    console.log('FAIL: the checks stopped before the end (a check was left waiting)');
    process.exitCode = 1;
  }
});
let summarised = false;

run().catch((e) => {
  console.error('Test harness crashed:', e);
  process.exit(1);
});

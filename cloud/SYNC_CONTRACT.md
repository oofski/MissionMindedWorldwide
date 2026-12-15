# Mission Minded Worldwide — Cloud Sync Contract (v1.1.0)

The Cloudflare Worker + D1 is a **shared queue brain**. Each clinic station runs the
Electron app and syncs the active event's patient-flow rows through the Worker so the
queue moves through live across devices. Offline-first: sync is OFF by default; the app
works locally and re-syncs when reconnected.

## Identity & conflict model
- Every syncable row carries a stable **`uid`** (UUID v4) — the cloud identity. Local
  SQLite integer PKs stay for local foreign keys; the cloud keys everything by `uid`.
- Foreign keys travel as **parent uids**: `patient.event_uid`, and
  `triage/treatment/consent/xray.patient_uid`.
- Conflict resolution = **Last-Write-Wins by `updated_at`** (ISO-8601 UTC string). The
  Worker only overwrites a stored row when the incoming `updated_at` is `>=` the stored one.
- Accountability names are **denormalized** into `data` (e.g. `vitals_by_name`) so other
  devices display "who did what" without syncing user accounts.
- **A lock is sticky (v0.0.15, app side).** A `treatment` row that arrives unlocked
  (`locked` 0) lifts a lock the laptop holds only when it carries an `unlocked_at` later
  than that lock (`locked_at`, or `completed_at` for a record locked before v0.0.15) —
  an administrator's unlock, which always stamps one. Any other unlocked copy (a laptop
  that saved the chart before the sign-off reached it, or one still on v0.0.14) was
  edited from the chart as it stood before the lock, so NONE of it applies — not the
  sign-off columns, and not the notes, procedures, provider name or signature either:
  the signed record stays whole and is pushed back just above the stamp of the copy it
  refused, so it wins everywhere. A copy that arrives LOCKED is refused the same way
  when the last lock or unlock it knows of (`locked_at` or `completed_at`, and
  `unlocked_at`) comes before the last one the laptop holds — a copy from an earlier
  sign-off, which would otherwise erase an administrator's unlock and the amendment
  made after it (and re-signed, or still open). Of two sign-offs neither laptop knew
  of, the later one stands. `lock_history` is never replaced by an arriving copy: the
  two trails are merged (every entry once, in time order), and a merged row is pushed
  back like any other the laptop did not take whole. A clinic-backup restore applies
  the same rules; for a record whose signed chart it keeps, it also keeps what the lock
  protects — the patient's stage and check-out, identity and histories, and the triage
  row — and restores only the contact details.
- **A stage that did not change is not stamped (v0.0.15, app side).** A save that leaves
  a patient's `status` as it was changes nothing that syncs, so it no longer re-stamps
  the patient row: a local-only stamp outranked, and so refused, a peer's newer copy
  (a visit completed at another station stayed "in treatment" on the laptop that had
  saved the chart before the sign-off arrived).
- **An omitted key is not a cleared one (v0.0.15, Worker side).** The app always sends
  every column it knows, with `null` for one it has no value for, so a key missing from
  a pushed live row means only that the sender's build does not have that column. The
  Worker keeps such keys from the stored live copy of the row, so a laptop still on an
  older build cannot strip newer columns from the cloud copy (and from every laptop that
  later pulls it). Only for the entities a newer build added columns to (`event`,
  `triage`, `treatment`), and from the push's own stamp lookup, so it costs no extra
  read; other rows (x-ray images, consent signatures) are stored as sent. When a column
  is added to another entity, that entity joins the Worker's list. An explicit `null`
  still clears. Deletions are never merged: a
  tombstone is pushed with `data: {}` precisely to scrub the patient's details from the
  server, and a row revived after a deletion holds exactly what the restore sent.

## Entities (sync `entity` values)
`event`, `patient`, `triage`, `treatment`, `consent`, `xray`, `survey`, `user`, `report`,
`inv_item`, `inv_move` — and, from app 0.0.24 (server 1.9.0):
- `survey_tally` — one laptop's running totals of the exit survey for one event, with
  **no patient**: `event_uid` set, `patient_uid` null, data `{ device, responses, counts }`
  (`counts` is `{ question: { answer: n } }` as JSON, always in the survey's own question
  and answer order — never the order answers arrived in). Only the laptop it belongs to
  writes it; reports add every laptop's. No row holds a patient's answers apart from the
  others' — though a laptop that has taken a single survey for an event holds a total of
  one. A tally only grows, so a laptop refuses a copy with fewer responses than its own,
  whatever its stamp. A copy restored from a clinic backup keeps the stamp it came with,
  followed by `~` and its response count (so of two copies with one stamp the fuller wins,
  and the owner's next stamp still beats it) — or sorts just above the clinic's deletion,
  when a deleted clinic is restored. The patient's
  own `survey` row then says only that it was answered (its `version` ends in `+anon`) and
  carries no answers.
- `presence` — an account signed in on a laptop: data `{ user_uid, device, computer,
  signed_in_at, last_seen, signed_out_at }`, no parent. Read by the sign-in screen to warn
  that an account is in use on another laptop.
- `event` data gains `slots` — `{ start, end, per_hour }` as JSON, or null — the online
  pre-registration form's arrival times (one an hour from `start`, before `end`, on each
  day of the event from `start_date` to `end_date`: the days not yet over, 31 at most).
  A pre-registration then carries `demographics.prereg_slot` (`"2026-12-05T09:00"`), and
  the form refuses an hour that has `per_hour` already. Once an event's `end_date` is over
  the form says the clinic has closed (410). An event with only a `start_date`, that day
  over, keeps its form open with no arrival times: it may be a clinic of several days made
  by an app before 0.0.24, which had no End date. The app needs a `start_date` for slots.
The server stores any entity as sent; these need no server change, except the form's time
slots (1.9.0).

From app 0.0.25 (server 1.10.0):
- `reg_switch` — registration closed or open for one event (the administrator's kill
  switch): `event_uid` set, `patient_uid` null, data `{ closed: 0|1, note, changed_by_name,
  changed_at, decided_at, reopens }`. Its uid is the event's with `regswitch:` before it,
  so a switch thrown on any laptop is one record everywhere. A change is stamped when it
  is made (not at the next sync), at least the millisecond after the copy it changed;
  `decided_at` is that stamp, and a reopen's `reopens` names the close (its `decided_at`)
  it undoes. Last-write-wins by stamp, except that it leans to closed: a reopen that does
  not name the close a laptop holds never undoes it — the laptop keeps the close and
  sends it back out above the reopen, in the same sync cycle — and a close is undone
  only by the reopen that names it. So two administrators who had not heard of each
  other's change leave registration closed, whatever their clocks say. The server
  stores it like any row (it reads only `closed` and `note`). A switch re-thrown after its clinic was deleted and restored goes
  with `undelete: true`. The shipped sample event (whose uid every laptop shares) never
  sends a deletion of its switch. A laptop updated to a build that knows more kinds of
  record than its last one re-reads the server once (its cursor goes back to the
  start), so rows its older build skipped reach it.

From app 0.0.26 (no server change):
- `event` data gains `walkin_health` — who asks a walk-in the health questions: null (the
  nurse at Vitals: check-in takes only the basics) or `"checkin"` (the patient answers
  the whole questionnaire at check-in). A laptop from before 0.0.26 sends the event
  without it, and the server keeps the value it has (omitted keys are kept for events).
- A walk-in registered that way carries `demographics.health_questions: "vitals"`, with an
  empty `medical_history` and only `visit_type` / `may_need_extraction` in
  `dental_history` until the nurse asks the rest; the app will not route the patient on
  from Vitals until both histories are complete. Nothing new for the server.
  It is its own record, not a column of the event, so a newer copy of the event (its
  name, its date) can never reopen registration. The app refuses a new check-in or a new
  visit while it says closed; the server (1.10.0) reads it by uid on every
  pre-registration request and, while closed, answers the form with "registration is
  closed" (403) and refuses the sign-up (403 `{ ok:false, closed:true }`).

## Row envelope (used by both push and pull)
```json
{
  "entity": "patient",
  "uid": "8f...uuid",
  "event_uid": "1a...uuid",      // required for patient; null for event
  "patient_uid": "8f...uuid",    // required for triage/treatment/consent/xray
  "deleted": 0,                   // 1 = tombstone
  "updated_at": "2026-07-04T03:31:07.000Z",
  "data": { /* entity fields as JSON, incl. denormalized *_by_name */ }
}
```

## HTTP API (Worker)
Base URL = the deployed Worker, e.g. `https://mmw-sync.<subdomain>.workers.dev`.

- `GET /health` → `{ ok:true, service:"mmw-sync", version:"1.10.0", seq:true, time:"<iso>" }`
  (no auth — used by the app's "Test connection").
- **Auth (all other routes):** header `Authorization: Bearer <CLINIC_KEY>`. The Worker
  compares against the `CLINIC_KEY` secret (constant-time). Mismatch → `401 {ok:false,error}`.
- `POST /v1/push` — body `{ device_id, rows: [<envelope>...] }`.
  Upserts each row into D1 with LWW, keeping the stored live row's keys that a live
  incoming row omits (see above).
  → `{ ok:true, applied:<n>, skipped:<n>, refused:[{uid, entity, reason:"too large"}], time:"<iso>" }`.
  - **refused (v1.8.0):** a row whose data is over D1's 2 MB limit cannot be stored. It is
    refused on its own (counted in `skipped`) and the rest of the push is stored. The app
    (v0.0.21+) names such rows on its Cloud tab.
  - **Partial push (v1.8.0):** D1 allows 50 queries a request on the free plan, so a push is
    read and written a batch at a time, in at most 30 statements. A push needing more saves
    what fits and answers `503 { ok:false, partial:true, written:<n>, error }`. The app sends
    the same rows again; those already stored are skipped (LWW), so every try gets further.
  - Rows are numbered (`seq`) inside the same transaction that writes them, and LWW and the
    sticky deletion are checked again as each row is written (an upsert with a `WHERE`).
    So a pull never sees a number before its row exists, and two laptops pushing the same
    record at once cannot put an older copy, or a live copy over a deletion, on top.
  - The app (v0.0.21+) sends about 3 MB of row data a push at most (always at least one row).
- `GET /v1/pull?since=<cursor>&event_uid=<uid>&limit=500` — returns rows with
  `seq > since` (optionally scoped to `event_uid`), ordered by `seq` asc.
  → `{ ok:true, rows:[<envelope>...], cursor:"<seq>", more:false, mode:"seq" }`.
  `cursor` = the last `seq` returned (or `since` when empty); the app stores it and
  passes it as the next `since`. `more:true` when the limit was hit, or (v1.8.0) when the
  page was cut short at about 4 MB of row data — always at least one row — so a laptop
  catching up on X-rays is not sent them in one answer (app pulls again).
  The filter is the bare `seq > ?` (v1.8.0), so it seeks `idx_sync_seq`: a check with
  nothing new reads about 2 rows instead of every row the server holds.

  **Delivery order is the server's counter, never a clock (v1.5.0).** `seq` is assigned
  by the Worker on every write. Ordering by `updated_at` was unsafe: a row can reach the
  cloud with an *older* stamp than rows already delivered — a check-in made while a laptop
  was offline (its original edit time is deliberately preserved for fair LWW), or any write
  from a laptop whose clock is behind. A timestamp high-water cursor steps straight over
  those rows and never returns them, so a patient could be permanently visible on one
  laptop and missing on another. `seq` cannot be back-dated, so a late arrival is still
  delivered to every device that hasn't reached it.

  `updated_at` is unchanged and still decides last-write-wins — it answers "who edited
  last", which is a different question from "what has this device already been given".

  **Rolling updates:** a `since` that is a number (or empty) selects seq mode; a legacy
  `<iso>@<device>` cursor is served exactly as before (`mode:"time"`), so laptops can be
  updated one at a time. `GET /health` reports `seq:true` on a seq-capable server; the app
  uses that to switch its cursor over once, which also re-reads anything it had skipped.

## D1 schema
One table `sync_rows` (generic, so new fields never need a migration):
```sql
CREATE TABLE IF NOT EXISTS sync_rows (
  uid         TEXT PRIMARY KEY,
  entity      TEXT NOT NULL,
  event_uid   TEXT,
  patient_uid TEXT,
  deleted     INTEGER NOT NULL DEFAULT 0,
  updated_at  TEXT NOT NULL,         -- device stamp; decides last-write-wins
  data        TEXT NOT NULL,         -- JSON string of the envelope.data
  seq         INTEGER                -- server delivery counter; decides pull order
);
CREATE INDEX IF NOT EXISTS idx_sync_updated ON sync_rows(updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_event   ON sync_rows(event_uid, updated_at);
CREATE INDEX IF NOT EXISTS idx_sync_entity  ON sync_rows(entity);
CREATE INDEX IF NOT EXISTS idx_sync_seq     ON sync_rows(seq);
-- The counter itself. A push moves it on by its n rows and writes them, numbered
-- counter - n + 1 … counter, in one transaction (D1 batch).
CREATE TABLE IF NOT EXISTS sync_seq (id INTEGER PRIMARY KEY, v INTEGER NOT NULL);
```
The Worker migrates an existing database on its own (adds `seq`, backfills it from each
row's insertion order, seeds the counter), so a redeploy needs no CLI step.

## App side (already implemented in src/main/cloud.js + db.js)
- Settings (in local `settings` table): `cloud_url`, `cloud_key`, `cloud_enabled` ('1'/'0'),
  `cloud_device_id` (uuid), `cloud_cursor` (iso), `cloud_last_push` (iso), `cloud_last_ok` (iso).
- `db.collectSyncRows(sinceIso)` → envelopes for locally-changed rows.
- `db.applyRemoteRows(rows)` → upserts remote envelopes into local SQLite (remapping parent
  uids → local ids, preferring denormalized names), never echoing them back as dirty.
- Engine loop (main process): push dirty → pull deltas → apply, every ~4s when enabled.

# Mission Minded — quick start for a clinic day (app 0.0.27)

The one page to hand whoever sets the laptops up. The details are in
[CLOUD_SETUP.md](CLOUD_SETUP.md).

## 1. Which version is this?
There are two version numbers, and they are **separate**:

| What | Looks like | Where you see it |
|---|---|---|
| **The app** on each laptop | `0.0.27` | Bottom of the sidebar: **App 0.0.27** |
| **The sync server** (internet or clinic network) | `1.10.0` | Admin → Cloud says when it needs updating |

So "0.0.22" and "1.7"/"1.8"/"1.9" are not two versions of the same thing: the first
is an app, the second a server. What matters is that **every laptop runs the same
app version** — check the sidebar on each before the clinic opens.

## 2. Updating
- When a new version is out, a blue banner at the top of every screen says so:
  **A new version of Mission Minded is ready** → **Update now** → **Download**.
- When it has downloaded, the banner says **Restart & install** (an administrator
  presses it). The records stay as they are.
- On a Mac, download the new version from the releases page and drag it to
  Applications, replacing the old copy.
- With no internet: put the installer on a USB stick, press the **App 0.0.27** button
  (top right, or the bottom of the sidebar) and use **From USB / folder**.
- After the app is updated, Admin → Cloud may offer **Update the sync server** —
  do that too (internet server only; it needs a Cloudflare token, as at setup).

## 3. Connecting the laptops
**With internet (the internet server).** Set it up once (Admin → Cloud → Internet
server → *Set up the sync server*). On every other laptop paste the **connection
code** (Admin → Cloud → Show connection code on a connected laptop).

**No internet (the clinic network).** Any Wi-Fi router, no internet needed.
1. On the laptop that stays on all day: Admin → Cloud → **Clinic network (no
   internet)** → **Host the clinic network**. Its card shows the **clinic key** in
   large numbers, like **482-913**.
2. On each other laptop, on the same Wi-Fi: Admin → Cloud → Clinic network →
   **Choose** the clinic → type the clinic key → **Join**. (Spaces and dashes do not
   matter.)
3. **How do I know a laptop is in?** The sidebar says **Clinic network: connected —
   Synced … min ago**, and its Cloud tab says **"You're in"**. The host lists it under
   *Laptops connected now*.
4. **Not joining?** It is almost always the Wi-Fi: every laptop on the router's own
   network (not a guest network or a phone hotspot), the router's *AP / client
   isolation* **off**, and on the host Windows set to a **Private network** with the
   app allowed through the firewall. **Test the clinic network** says which.
5. The host can **Change the clinic key**; laptops already joined stay joined. If a
   laptop is lost, tick *Also make every other laptop join again*.

Every laptop must run **0.0.24 or later** to join with the short key (or paste the
connection code). A host whose key was chosen by hand in 0.0.23 keeps that key as its
clinic key, and the laptops already joined stay joined. Its card then offers **Make a new
password**: press it once every laptop runs 0.0.24 — they join again once, typing the
same clinic key.

## 4. Pre-registration (internet server only)
- Admin → **Events** → **Pre-reg link**: copy the link, or let patients scan the **QR
  code**; **Print a sign with the QR code** prints a door sign in English and Spanish.
  A new event shows its link and QR code as soon as it is created.
- **Time slots** (Edit event → *Pre-registration time slots*): patients choose the hour
  they will arrive, and each hour takes at most so many (for example 8 an hour,
  8:00 to 12:00). Arrivals shows each patient's time, in that order. Walk-ins are not
  counted.
- Time slots need the event's **Start date** — and, for a clinic of several days, its
  **End date**: the times are offered on each day, and after the End date the link says
  the clinic has closed. The Events list marks an event whose date has passed.
- The link does not work on the clinic network, which has no internet.

## 4a. Closing registration (the kill switch)
When the clinic cannot take more patients, an administrator closes registration:
**Close registration** on the dashboard (or Admin → **Events**, on the clinic's row).
You can add a short **message for patients** ("We are full for today").

- **On every laptop:** no new check-in — front desk or kiosk — and no new visit for a
  returning patient. The check-in buttons say *Registration closed*, the kiosk shows
  a closed screen (in English, Spanish and Russian), and the dashboard and Arrivals
  say who closed it and when.
- **Online:** the pre-registration form says registration is closed, with the message,
  and takes no sign-ups — once the switch reaches the internet server, and only if it
  runs 1.10.0 (Admin → Cloud offers the update). The clinic network has no online
  form: a switch thrown there reaches the form when a laptop that has it connects to
  the internet server.
- **Still works:** patients already checked in carry on, and patients who
  pre-registered can still be confirmed in Arrivals.
- **Reopen registration** (the banner, or Admin → Events) undoes it.

How it reaches the other laptops: it applies on the laptop where it is pressed at
once. Laptops on the **internet server** or the **clinic network** (no internet) follow
within seconds. A laptop with **no connection at all** cannot hear about it — it follows
as soon as it connects again, so keep every laptop connected, or close registration
on that laptop too. If two administrators change it on laptops that had not heard of
each other's change — one closes while another, not knowing, reopens — **registration
stays closed**, whatever the laptops' clocks say; an administrator then reopens it,
knowing. A reopen made after hearing of a close always undoes it.

Every laptop must run **0.0.25 or later** — an older one does not know the switch. On its first
start, an updated laptop reads the clinic from the server once more (it may take a
minute), so a switch thrown while it was still on 0.0.24 reaches it too.

## 5. Wristbands
Admin → **Events** → **Wristband labels on this laptop**: choose the band or label the
printer holds (1 × 11 in band, 2 × 1 in label, … or a size in mm) and the printer
(203 dpi for most wristband printers). **Print a test band** and scan it. Set the
printer itself to the same label size and to 100% (no "fit to page"). The barcode
holds only the patient's **six-digit wristband number** printed beside it (Code 128 —
not a UPC), never the name or date of birth.

## 6. At Dental Triage
- **Add filling / Add extraction** for each tooth, and mark each **This visit** or
  **Future visit**. A future one is kept for the patient's next clinic, where the
  chart shows it under *Still to do from an earlier visit*.
- **Move Patient to Treatment Waiting** is for a filling, an extraction or other work
  at a treatment chair. A patient who needs only a **cleaning** goes to the hygienist:
  press **Send to the hygienist** (beside it), or choose it when Move to Treatment
  Waiting asks — it can also finish the visit there when nothing more is needed. The
  hygienist completes a cleaning on the **Cleanings** screen; a cleaning patient
  tapped on the Dashboard opens there.
- The *Treatment waiting* list is in the order patients were moved there, says what
  each needs (Filling / Extraction), and filters to only fillings or only extractions.

## 6a. Walk-ins: the nurse asks the health questions at Vitals
- A patient registered **on site** (the check-in screen, or **Returning patient**)
  gives only the basics there: name, contact details, what they need today and the
  consent. The front desk is not asked to take a medical history.
- At **Vitals** the patient is marked **Health Qs**, and the screen shows **Health
  questions — ask the patient**: press **Ask now** for the medical history and then the
  dental history (the same questions as the check-in form). The patient cannot be
  signed off until both are done, and their vitals recorded.
- Patients who **pre-register online** answer the questions themselves, as before.
- **Update the Vitals laptops before (or with) the check-in laptops.** A Vitals laptop
  still on 0.0.25 does not know about the health questions: it neither shows them nor
  holds the sign-off, so a walk-in checked in on 0.0.26 could be sent on with no
  medical history.
- For a self-service kiosk where patients answer for themselves, an administrator sets
  Admin → Events → (edit the event) → **Health questions for walk-ins are asked by** →
  *The patient, at check-in*.

## 6b. Who waited longest
- Every queue — Vitals, Dental Triage, Cleanings, Check-Out and each column of the
  Dashboard — lists the **longest wait first: the top of the list goes next**. A new
  patient joins at the bottom.
- Each row shows when the patient **arrived** and a **wait timer** that keeps counting
  (amber after 30 minutes, red after an hour). A pre-registered patient's clock starts
  when the front desk confirms them, not when they filled the form in.
- The screens refresh themselves at most every 30 seconds, and never while someone is
  typing a name, choosing from a list, or has a window open — a search is not wiped.

## 6c. The station screens
Since 0.0.27 each station's chart is a short walk-through. The questions and fields are
the ones they were; what changed is the layout, and where some buttons sit.
- **Numbered steps**, in the order the work is done. The **bar across the top** starts
  with the patient's name, stays in view as you scroll and jumps to a step when tapped
  (the names on it are below). A chart always opens at the top.
- **Dental Triage** — Review, Examine, Treatment, Referral & notes, Sign off. Review
  starts with **Health at a glance**; the full history is folded inside it (tap to open;
  it can still be corrected there). *Visit & treatment plan* is now **Visit**; X-rays are
  under **Referral & notes**; **More options** is under Sign off.
- **Cleanings** — Review, Cleaning, Teeth, Sign off. Health at a glance first, the full
  history open under it as before. **Save cleaning** and **Mark cleaning complete** are in
  the bar at the foot of the screen; **Transfer to Dental Triage** stays by the status.
- **Vitals** — Vitals, Health history (**Health questions** for a walk-in), Sign off. The
  wristband and **Print wristband** are in the small **Wristband** chip under the status.
- **Check-Out** — Review, Exit survey, After-care, Check out. **Verify & dismiss
  patient** is in the bar at the foot, with the reason it is waiting beside it: tap the
  reason to go to the exit survey. A survey taken from the record brings the record back
  at After-care (the queue's own survey tick still goes back to the list).
- **Check-in kiosk** — the steps are named across the top; a patient can tap a finished
  step to go back, and nothing they answered is lost.

## 7. The exit survey is anonymous
The answers are never saved with the patient's name or record — each laptop only adds
them to its running totals for the clinic, which the reports add up. The survey says so
to the patient, in English and Spanish. A survey answered that way cannot be reopened.
The totals are for the clinic's report: someone who looked at them just before and just
after one patient's survey could still work out that patient's answers, so don't watch
the survey numbers live during the clinic.
Update **every** laptop: one still on an older version would show such a survey as
answered with no answers, and let it be taken again.

## 8. One account per person
Signing in with an account that is in use on another laptop shows a warning. Give each
volunteer their own account (Admin → Staff & roles), so the record says who did what.

## 9. Tablets and iPads
Mission Minded is a **desktop app**: it runs on **Windows** and **Mac** laptops, and on
**Windows tablets** (a Surface, for example), which can be used as the check-in kiosk.
It **cannot be installed on an iPad, iPhone or Android tablet** — Apple and Google only
allow their own app stores' apps there, and the app keeps the clinic's records in a
database on the laptop itself. What an iPad *can* do, with internet: open the online
**pre-registration link** in Safari, so patients fill the form in at the door. There is
no offline iPad check-in.

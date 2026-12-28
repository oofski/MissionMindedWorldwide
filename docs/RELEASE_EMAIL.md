# Release email

Every time **Build Desktop Apps** publishes a new version, it emails a short
note to the people you choose. The note gives:

- the version and build, in the subject: *New version of Mission Minded: v0.0.27 (build 35)*
- what has changed: the **New in this build** part of the release notes, as plain text
- the link to the release, and how the laptops update (Windows offers it in a
  banner; Macs download it from the link)

So whatever goes under **New in this build** in
`.github/workflows/build-windows.yml` is what the email says.

This repository is public, so the address it goes to and the mail account
that sends it are **not** written anywhere in it. They are repository
secrets, which only people who manage the repository can set, and which the
run logs never show. Until they are set, nothing is sent: the release still
publishes, and its run shows a notice saying which secrets are missing.

## Set it up (once)

You need a mail account that can send through SMTP with a password. Then, on
GitHub: the repository → **Settings → Secrets and variables → Actions → New
repository secret**, and add each of these:

| Secret | What to put in it |
| --- | --- |
| `RELEASE_EMAIL_TO` | The address to tell. For several, separate them with commas. |
| `SMTP_SERVER` | The mail server — see below. |
| `SMTP_PORT` | `465` (the default if you leave this out) or `587`. |
| `SMTP_USERNAME` | The sending account's sign-in, usually its full email address. |
| `SMTP_PASSWORD` | Its password. For Google, an *app password* — see below. |
| `RELEASE_EMAIL_FROM` | The From address. Leave it out to send from `SMTP_USERNAME`; set it when that is not an email address (sending services). Most mail servers only allow an address the account owns. |

Type the password into GitHub's secret form only — never into a chat, an
issue or a file.

### Google Workspace or Gmail

- `SMTP_SERVER`: `smtp.gmail.com`, `SMTP_PORT`: `465`
- `SMTP_USERNAME`: the full address of the account that sends it.
- `SMTP_PASSWORD`: an **app password**, not the account's normal password.
  Turn on 2-Step Verification for that account, then create one at
  myaccount.google.com → Security → **App passwords** (16 letters; the spaces
  don't matter). On Google Workspace an administrator may have to allow app
  passwords first.

### Microsoft 365 / Outlook

- `SMTP_SERVER`: `smtp.office365.com`, `SMTP_PORT`: `587`
- The mailbox needs **Authenticated SMTP** turned on (Microsoft 365 admin
  center → Users → the user → Mail → Manage email apps).
- Microsoft has been switching off password sign-in for sending this way. If
  the test below says the sign-in was refused although the password is right,
  use a Google account or a sending service instead.

### A sending service

Services such as Brevo, Mailgun, SendGrid or Amazon SES give you an SMTP
server, a username and a key: put them in `SMTP_SERVER`, `SMTP_USERNAME` and
`SMTP_PASSWORD`, with port `465` or `587`. Their username is often not an
email address (SendGrid's is `apikey`), so also set `RELEASE_EMAIL_FROM` to a
sender address you have verified with the service.

## Test it

**Actions → Test the release email → Run workflow.** It sends the email for
the latest published version, marked *[Test]*, without releasing anything.
Open the run: **Release email sent to 1 recipient** means it went; a red run
means it did not. Otherwise
the run says why — a missing secret, a refused sign-in (`535`), a refused
address (`550`) — in its own words, so that the public log never shows an
address, the password, or anything the mail server said about itself.

Each person on the list gets their own copy, addressed to them alone, so
nobody sees who else it went to.

## How it works

- `scripts/release-email.mjs` writes and sends the email. It uses only
  Node.js's own modules — nothing is downloaded to send it, so the password
  goes to the mail server and nowhere else. It only signs in over an encrypted
  connection whose certificate checks out.
- The **release** job of `build-windows.yml` runs it right after publishing,
  with the runner's own Node.js. These steps cannot fail a release: by then
  the release is out, so a mail problem shows as a warning on the run instead.
- `.github/workflows/release-email-test.yml` is the test run above.
- `node scripts/release-email.mjs --dry-run`, with `RELEASE_TAG` and
  `RELEASE_NOTES_FILE` set, prints the email instead of sending it.
- `node scripts/test-release-email.mjs` sends it to a pretend mail server on
  your own machine and checks what arrives (needs `openssl`).

## Without any setup

Anyone with a GitHub account can also get GitHub's own email for each
release: open the repository, **Watch → Custom → Releases → Apply**.

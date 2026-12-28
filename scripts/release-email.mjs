#!/usr/bin/env node
// Emails a short note when a new version of Mission Minded is published: the
// version, and what is new in it.
//
// The release job of .github/workflows/build-windows.yml runs this right after
// it publishes a release; .github/workflows/release-email-test.yml runs it by
// hand to check the setup. The repository is public, so nothing in it says who
// the email goes to or how it is sent: that comes from the repository's Actions
// secrets (Settings → Secrets and variables → Actions):
//   RELEASE_EMAIL_TO    who to tell — several addresses separated by commas
//   SMTP_SERVER         the mail server: smtp.gmail.com (Google Workspace),
//                       smtp.office365.com (Microsoft 365), …
//   SMTP_PORT           465 (encrypted from the start; the default) or 587 (STARTTLS)
//   SMTP_USERNAME       the mail account that sends it
//   SMTP_PASSWORD       its password — for Google, an app password
//   RELEASE_EMAIL_FROM  optional From address; the sending account by default
// and from the release itself: RELEASE_TAG ("v0.0.27-build.35"), RELEASE_URL,
// and its notes — read from GitHub (RELEASE_ID, or "latest"; GITHUB_REPOSITORY;
// GITHUB_TOKEN), or from a file (RELEASE_NOTES_FILE).
//
// With the secrets not set it sends nothing and says so. The Actions log of a
// public repository is public, so all it ever prints is its own sentences —
// never an address, the password, or what Node or the mail server said.
// It uses only Node's own net and tls modules — no package is installed to
// send it, so the password goes to the mail server and nowhere else — and it
// will not send the password over a connection that is not encrypted.
//
//   node scripts/release-email.mjs --dry-run   prints the email instead of sending it
//   node scripts/release-email.mjs --test      sends it marked as a test

import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const APP = 'Mission Minded';

/* ---------------- What the email says ---------------- */

// "v0.0.27-build.35" → { version: '0.0.27', build: '35' }.
export function parseTag(tag) {
  const t = String(tag || '').trim();
  const m = /^v?(\d+\.\d+\.\d+)(?:-build\.(\d+))?$/.exec(t);
  return m ? { version: m[1], build: m[2] || '' } : { version: t.replace(/^v/, ''), build: '' };
}

// Markdown, as the release notes are written, read as plain text. Emphasis
// can run over a line break (the notes are wrapped), never over a blank line.
function plain(md) {
  const span = (c) => `((?:[^${c}\\n]|\\n(?![ \\t]*\\n))+?)`;
  return md
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)')
    .replace(new RegExp(`\\*\\*(?=\\S)${span('*')}\\*\\*`, 'g'), '$1')
    .replace(new RegExp(`(^|[^\\w*])\\*(?=\\S)${span('*')}\\*(?![\\w*])`, 'gm'), '$1$2')
    .replace(new RegExp(`(^|[^\\w_])__?(?=\\S)${span('_')}__?(?![\\w_])`, 'gm'), '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/^(\s*)>\s?/gm, '$1');
}

// The "New in this build" section of the release notes, as plain text, kept
// short: the email says there is a new version, and the link has the rest.
export function whatsNew(body, { maxLines = 60 } = {}) {
  const lines = String(body || '').replace(/\r/g, '').split('\n');
  const start = lines.findIndex((l) => /^\s*#{2,4}\s+New in this build\b/i.test(l));
  if (start < 0) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^\s*#{1,4}\s/.test(lines[i])) { end = i; break; }
  const section = lines.slice(start + 1, end);
  const lead = (l) => l.match(/^ */)[0].length;
  const indent = Math.min(99, ...section.filter((l) => l.trim()).map(lead));
  const out = plain(section.map((l) => l.slice(Math.min(indent, lead(l)))).join('\n'))
    .replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim().split('\n');
  if (out.length <= maxLines) return out.join('\n');
  // Cut where an item or a paragraph starts, never halfway through one.
  let cut = maxLines;
  for (let i = maxLines; i > maxLines / 2; i--) {
    if (!out[i].trim() || /^\s*[-*+] /.test(out[i])) { cut = i; break; }
  }
  return out.slice(0, cut).join('\n').trimEnd() + '\n\n… and more — see the full notes at the link below.';
}

export function composeEmail({ tag, url = '', notes = '', test = false }) {
  const { version, build } = parseTag(tag);
  const name = `${APP} v${version}${build ? ` (build ${build})` : ''}`;
  const subject = `${test ? '[Test] ' : ''}New version of ${APP}: v${version}${build ? ` (build ${build})` : ''}`;
  const news = whatsNew(notes);
  const text = [
    test ? 'This is a test of the release email: it shows the latest version. Nothing new has been released.\n' : null,
    `${name} has been released.`,
    '',
    ...(news ? ['What has changed:', '', news, ''] : []),
    url ? `Download it, and read the full notes: ${url}` : null,
    'On Windows, each laptop offers the update itself the next time the app is opened (a banner at the top: Update now). On a Mac, download it from the link above.',
    '',
    `— ${APP}`,
  ].filter((l) => l !== null).join('\n');
  return { subject, text };
}

/* ---------------- Who it goes to, and how ---------------- */

const ADDRESS = /^[^\s@<>,;:"()[\]\\]+@[^\s@<>,;:"()[\]\\]+\.[^\s@<>,;:"()[\]\\]+$/;
const listOf = (v) => String(v || '').split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);

// Everything needed to send, from the environment, and what is missing.
export function readConfig(env = process.env) {
  const portText = String(env.SMTP_PORT || '').trim();
  const cfg = {
    to: listOf(env.RELEASE_EMAIL_TO),
    host: String(env.SMTP_SERVER || '').trim(),
    port: portText ? Number(portText) : 465,
    username: String(env.SMTP_USERNAME || '').trim(),
    password: String(env.SMTP_PASSWORD || ''),
    from: String(env.RELEASE_EMAIL_FROM || '').trim() || String(env.SMTP_USERNAME || '').trim(),
  };
  const missing = [];
  if (!cfg.to.length) missing.push('RELEASE_EMAIL_TO');
  if (!cfg.host) missing.push('SMTP_SERVER');
  if (!cfg.username) missing.push('SMTP_USERNAME');
  if (!cfg.password) missing.push('SMTP_PASSWORD');
  const problems = [];
  if (cfg.to.some((a) => !ADDRESS.test(a))) problems.push('RELEASE_EMAIL_TO holds something that is not an email address');
  if (cfg.username && !ADDRESS.test(cfg.from)) {
    problems.push(String(env.RELEASE_EMAIL_FROM || '').trim() ? 'RELEASE_EMAIL_FROM is not an email address'
      : 'SMTP_USERNAME is not an email address, so RELEASE_EMAIL_FROM has to say which address the email is from');
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 1 || cfg.port > 65535) problems.push('SMTP_PORT is not a port number');
  if (/[\r\n\0]/.test(cfg.host + cfg.username + cfg.password)) problems.push('a mail setting has a line break in it');
  return { ...cfg, missing, problems, ready: !missing.length && !problems.length };
}

// A header value with anything but plain ASCII, as RFC 2047 says.
const header = (v) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`);

// One message per recipient, each addressed to that person alone: nobody on
// the list is shown anyone else's address.
export function buildMessage({ from, to, subject, text, date = new Date() }) {
  const domain = (from.split('@')[1] || 'localhost').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
  const body = Buffer.from(text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n');
  return [
    `From: ${header(`${APP} updates`)} <${from}>`,
    `To: ${to}`,
    `Subject: ${header(subject)}`,
    `Date: ${date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
  ].join('\r\n');
}

/* ---------------- What goes in the (public) log ---------------- */

// The Actions log of a public repository is public. GitHub hides each secret's
// exact value there, but not what can be worked out from it: the mail server's
// IP address, the names on its certificate, the domain in a server's reply. So
// what is printed is only ever a sentence this script wrote: a SafeError's
// message, or a fixed sentence for an error code — never a message that came
// from Node or from the mail server.
export class SafeError extends Error {}

const BY_CODE = {
  ENOTFOUND: 'The mail server (SMTP_SERVER) could not be found. Check its name.',
  EAI_AGAIN: 'The mail server (SMTP_SERVER) could not be found. Check its name.',
  ECONNREFUSED: 'The mail server refused the connection. Check SMTP_SERVER and SMTP_PORT.',
  ETIMEDOUT: 'The mail server could not be reached. Check SMTP_SERVER and SMTP_PORT.',
  EHOSTUNREACH: 'The mail server could not be reached. Check SMTP_SERVER and SMTP_PORT.',
  ENETUNREACH: 'The mail server could not be reached. Check SMTP_SERVER and SMTP_PORT.',
  ECONNRESET: 'The mail server dropped the connection.',
  EPIPE: 'The mail server dropped the connection.',
  ERR_TLS_CERT_ALTNAME_INVALID: 'The mail server\'s certificate is not for the name in SMTP_SERVER. Use the server name your mail provider gives.',
  CERT_HAS_EXPIRED: 'The mail server\'s certificate has expired, so it was not sent the password.',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'The mail server\'s certificate is not trusted, so it was not sent the password.',
  SELF_SIGNED_CERT_IN_CHAIN: 'The mail server\'s certificate is not trusted, so it was not sent the password.',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'The mail server\'s certificate is not trusted, so it was not sent the password.',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'The mail server\'s certificate is not trusted, so it was not sent the password.',
  CERT_UNTRUSTED: 'The mail server\'s certificate is not trusted, so it was not sent the password.',
  EPROTO: 'An encrypted connection to the mail server could not be made. Check SMTP_PORT: 465 is encrypted from the start, 587 starts plain.',
};

export function publicMessage(e) {
  if (e instanceof SafeError) return e.message.replace(/[\r\n]+/g, ' ');
  const code = String((e && e.code) || '');
  if (BY_CODE[code]) return BY_CODE[code];
  if (/^ERR_SSL_|^ERR_TLS_/.test(code)) return BY_CODE.EPROTO;
  if (/^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return `Sending failed (${code}).`;
  const name = String((e && e.name) || '');
  return /^[A-Za-z]{0,40}Error$/.test(name) ? `Sending failed (${name}).` : 'Sending failed.';
}

// A mail server's reply, as it may be printed: its code and the enhanced
// status code ("535 5.7.8") — not its words, which can name a host or a domain.
const codeOf = (reply) => {
  const enhanced = (/^[245]\.\d{1,3}\.\d{1,3}\b/.exec(reply.text) || [])[0];
  return `${reply.code || 'no reply'}${enhanced ? ' ' + enhanced : ''}`;
};

/* ---------------- A small SMTP client (Node's own net/tls) ---------------- */

// The server's replies, one at a time. A reply is lines that start with a
// three-digit code; "250-" means more lines follow, "250 " is the last.
function replies(socket) {
  let buf = '';
  const waiting = [];
  const ready = [];
  let failed = null;
  const pump = () => {
    for (;;) {
      const lines = [];
      let rest = buf;
      let done = false;
      for (;;) {
        const nl = rest.indexOf('\n');
        if (nl < 0) break;
        const line = rest.slice(0, nl).replace(/\r$/, '');
        rest = rest.slice(nl + 1);
        lines.push(line);
        if (line[3] !== '-') { done = true; break; }
      }
      if (!done) return;
      buf = rest;
      const last = lines[lines.length - 1];
      const reply = { code: /^\d{3}/.test(last) ? Number(last.slice(0, 3)) : 0, text: lines.map((l) => l.slice(4)).join('\n') };
      if (waiting.length) waiting.shift().resolve(reply); else ready.push(reply);
    }
  };
  const onData = (d) => { buf += d.toString('utf8'); pump(); };
  const fail = (e) => { if (!failed) failed = e; while (waiting.length) waiting.shift().reject(failed); };
  socket.on('data', onData);
  socket.on('error', fail);
  socket.on('close', () => fail(new SafeError('The mail server closed the connection.')));
  return {
    next: () => (ready.length ? Promise.resolve(ready.shift())
      : failed ? Promise.reject(failed)
        : new Promise((resolve, reject) => waiting.push({ resolve, reject }))),
    detach: () => { socket.removeListener('data', onData); },
  };
}

export async function sendMail(cfg, { subject, text }, { timeoutMs = 30000, allowLocalTestServer = false } = {}) {
  const local = /^(127\.0\.0\.1|localhost|::1)$/.test(cfg.host);
  // Only a server on this machine (the tests' own) may skip proving who it is.
  const verify = !(allowLocalTestServer && local);
  const tlsOpts = { host: cfg.host, servername: net.isIP(cfg.host) ? undefined : cfg.host, rejectUnauthorized: verify, minVersion: 'TLSv1.2' };
  const implicit = cfg.port === 465;
  const timedOut = () => new SafeError('The mail server did not answer in time. Check SMTP_SERVER and SMTP_PORT.');
  let socket = implicit ? tls.connect({ ...tlsOpts, port: cfg.port }) : net.connect({ host: cfg.host, port: cfg.port });
  socket.setTimeout(timeoutMs, () => socket.destroy(timedOut()));
  let r = replies(socket);
  const ask = (line) => { if (line != null) socket.write(line + '\r\n'); return r.next(); };
  const say = async (line, expect, what) => {
    const reply = await ask(line);
    if (!expect.includes(reply.code)) throw new SafeError(`The mail server refused ${what} (${codeOf(reply)}).`);
    return reply;
  };
  const me = (os.hostname() || '').replace(/[^A-Za-z0-9.-]/g, '') || 'localhost';
  try {
    // On 465 the greeting comes only once the encrypted connection is made and
    // the server's certificate has been checked.
    await say(null, [220], 'the connection');
    let ehlo = await say(`EHLO ${me}`, [250], 'the greeting');
    if (!implicit) {
      // Never the password over a plain connection.
      if (!/^STARTTLS\b/im.test(ehlo.text)) {
        throw new SafeError('The mail server does not offer an encrypted connection (STARTTLS) on this port, so it was not sent the password. Use port 465, or a server that does.');
      }
      await say('STARTTLS', [220], 'to start encryption');
      r.detach();
      const plainSocket = socket;
      plainSocket.setTimeout(0);
      socket = tls.connect({ ...tlsOpts, socket: plainSocket });
      socket.setTimeout(timeoutMs, () => socket.destroy(timedOut()));
      r = replies(socket);
      await new Promise((resolve, reject) => { socket.once('secureConnect', resolve); socket.once('error', reject); });
      ehlo = await say(`EHLO ${me}`, [250], 'the greeting');
    }
    const auth = (/^AUTH[ =](.*)$/im.exec(ehlo.text) || [])[1] || '';
    const signIn = 'the sign-in (check SMTP_USERNAME and SMTP_PASSWORD)';
    if (/\bLOGIN\b/i.test(auth) && !/\bPLAIN\b/i.test(auth)) {
      await say('AUTH LOGIN', [334], 'the sign-in');
      await say(Buffer.from(cfg.username, 'utf8').toString('base64'), [334], signIn);
      await say(Buffer.from(cfg.password, 'utf8').toString('base64'), [235], signIn);
    } else {
      await say(`AUTH PLAIN ${Buffer.from(`\0${cfg.username}\0${cfg.password}`, 'utf8').toString('base64')}`, [235], signIn);
    }
    // One message each, so nobody sees the others' addresses. An address the
    // server refuses is skipped and counted; the rest are still sent.
    let sent = 0;
    const refused = [];
    for (const to of cfg.to) {
      await say(`MAIL FROM:<${cfg.from}>`, [250], 'the sender (the From address)');
      const rcpt = await ask(`RCPT TO:<${to}>`);
      if (rcpt.code !== 250 && rcpt.code !== 251) {
        refused.push(codeOf(rcpt));
        await say('RSET', [250], 'to start the next message');
        continue;
      }
      await say('DATA', [354], 'the message');
      // A line that starts with a dot gets a second one (RFC 5321 §4.5.2); the
      // message ends with a line holding only a dot.
      const data = buildMessage({ from: cfg.from, to, subject, text }).replace(/^\./gm, '..');
      socket.write(data + (data.endsWith('\r\n') ? '' : '\r\n') + '.\r\n');
      await say(null, [250], 'the message');
      sent++;
    }
    await say('QUIT', [221], 'to close').catch(() => {});
    if (refused.length) {
      throw new SafeError(`Sent to ${sent} of ${cfg.to.length}: the mail server refused ${refused.length === 1 ? 'one address' : `${refused.length} addresses`} in RELEASE_EMAIL_TO (${refused.join(', ')}).`);
    }
    return sent;
  } finally {
    socket.end();
  }
}

/* ---------------- The release ---------------- */

async function releaseNotes(env) {
  if (env.RELEASE_NOTES_FILE) {
    try { return fs.readFileSync(env.RELEASE_NOTES_FILE, 'utf8'); } catch (e) { throw new SafeError('RELEASE_NOTES_FILE could not be read.'); }
  }
  if (env.RELEASE_ID && env.GITHUB_REPOSITORY && env.GITHUB_TOKEN) {
    const which = env.RELEASE_ID === 'latest' ? 'latest' : encodeURIComponent(env.RELEASE_ID);
    let res;
    try {
      res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPOSITORY}/releases/${which}`, {
        headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'user-agent': 'release-email' },
      });
    } catch (e) { throw new SafeError('Could not reach GitHub to read the release notes.'); }
    if (!res.ok) throw new SafeError(`Could not read the release from GitHub (${res.status}).`);
    const rel = await res.json().catch(() => { throw new SafeError('GitHub sent back something that is not a release.'); });
    if (!env.RELEASE_TAG) env.RELEASE_TAG = rel.tag_name;
    if (!env.RELEASE_URL) env.RELEASE_URL = rel.html_url;
    return rel.body || '';
  }
  return '';
}

export async function main(argv, env = { ...process.env }, log = console.log) {
  const dry = argv.includes('--dry-run');
  const test = argv.includes('--test');
  const cfg = readConfig(env);
  if (!dry && !cfg.ready) {
    const why = cfg.missing.length ? `these repository secrets are not set: ${cfg.missing.join(', ')}` : cfg.problems.join('; ');
    // A release just notes it; the test run, whose whole point is the email, fails.
    log(`::${test ? 'error' : 'notice'} title=Release email not sent::No email was sent because ${why}. See docs/RELEASE_EMAIL.md.`);
    return test ? 1 : 0;
  }
  if (!dry && env.GITHUB_ACTIONS === 'true') {
    // GitHub hides each secret's whole value in the log; with several
    // addresses in one secret, each one needs hiding on its own.
    for (const a of new Set([...cfg.to, cfg.from, cfg.username])) if (a) log(`::add-mask::${a}`);
  }
  const notes = await releaseNotes(env);
  if (!env.RELEASE_TAG) throw new SafeError('There is no version to tell anyone about (RELEASE_TAG is not set).');
  const email = composeEmail({ tag: env.RELEASE_TAG, url: env.RELEASE_URL || '', notes, test });
  if (dry) {
    log(`Subject: ${email.subject}\n\n${email.text}`);
    return 0;
  }
  const sent = await sendMail(cfg, email, { allowLocalTestServer: env.RELEASE_EMAIL_LOCAL_TEST === '1' && !env.GITHUB_ACTIONS });
  log(`Release email sent to ${sent} recipient${sent === 1 ? '' : 's'}: ${email.subject}`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    console.log(`::warning title=Release email not sent::${publicMessage(e)}`);
    process.exit(1);
  });
}

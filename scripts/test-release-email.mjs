#!/usr/bin/env node
// Sends the release email to a pretend mail server on this machine and checks
// what arrives: on port 465 style (encrypted from the start) and on STARTTLS,
// signed in with PLAIN and with LOGIN, and that it refuses to send the password
// over a connection that is not encrypted. Needs openssl, for the pretend
// server's certificate.
//
//   node scripts/test-release-email.mjs

import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { sendMail, composeEmail, readConfig, main, publicMessage } from './release-email.mjs';

const results = [];
const check = (ok, what) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'release-email-'));
try {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
} catch (e) {
  console.log('SKIP openssl is not available to make a certificate for the pretend mail server');
  process.exit(0);
}
const creds = { key: fs.readFileSync(path.join(dir, 'key.pem')), cert: fs.readFileSync(path.join(dir, 'cert.pem')) };

// A pretend mail server. mode: 'implicit' (TLS from the start), 'starttls', or
// 'plain' (offers no encryption). auth: the methods it offers. greeting: what
// it says first. Each message it takes is kept in got.messages.
function fakeServer({ mode, auth = 'PLAIN LOGIN', user = 'sender@example.org', pass = 'app-password-123', reject = '', greeting = '220 localhost pretend ESMTP' }) {
  const got = { lines: [], data: '', authed: false, encrypted: false, rcpt: [], from: '', messages: [] };
  let current = { from: '', rcpt: [], data: '' };
  const serve = (sock, encrypted, greet = true) => {
    let buf = '';
    let inData = false;
    let loginStep = 0;
    let loginUser = '';
    const send = (s) => sock.write(s + '\r\n');
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (inData) {
          if (line === '.') { inData = false; got.messages.push(current); current = { from: '', rcpt: [], data: '' }; send('250 2.0.0 queued'); }
          else { const l = line.replace(/^\.\./, '.') + '\r\n'; got.data += l; current.data += l; }
          continue;
        }
        got.lines.push(line);
        const up = line.toUpperCase();
        if (loginStep === 1) { loginUser = Buffer.from(line, 'base64').toString(); loginStep = 2; send('334 UGFzc3dvcmQ6'); continue; }
        if (loginStep === 2) {
          loginStep = 0;
          const ok = loginUser === user && Buffer.from(line, 'base64').toString() === pass;
          got.authed = ok; send(ok ? '235 2.7.0 ok' : '535 5.7.8 bad credentials'); continue;
        }
        if (up.startsWith('EHLO')) {
          const ext = [];
          if (mode === 'starttls' && !encrypted) ext.push('STARTTLS');
          if (encrypted || mode === 'plain') ext.push(`AUTH ${auth}`);
          sock.write(['250-localhost hello', ...ext.map((e) => `250-${e}`), '250 8BITMIME'].join('\r\n') + '\r\n');
        } else if (up === 'STARTTLS') {
          send('220 2.0.0 go ahead');
          sock.removeAllListeners('data');
          const secure = new tls.TLSSocket(sock, { isServer: true, ...creds });
          serve(secure, true, false);
          got.encrypted = true;
          return;
        } else if (up.startsWith('AUTH PLAIN ')) {
          const [, u, p] = Buffer.from(line.slice(11), 'base64').toString().split('\0');
          got.authed = u === user && p === pass;
          send(got.authed ? '235 2.7.0 ok' : '535 5.7.8 bad credentials');
        } else if (up === 'AUTH LOGIN') { loginStep = 1; send('334 VXNlcm5hbWU6'); }
        else if (up.startsWith('MAIL FROM:')) { got.from = current.from = line.slice(10); send('250 ok'); }
        else if (up.startsWith('RCPT TO:')) {
          const a = line.slice(8);
          if (reject && a.includes(reject)) send(`550 5.1.1 ${a}: Recipient address rejected by mx1.private-clinic.example`);
          else { got.rcpt.push(a); current.rcpt.push(a); send('250 ok'); }
        } else if (up === 'RSET') { current = { from: '', rcpt: [], data: '' }; send('250 ok'); }
        else if (up === 'DATA') { inData = true; send('354 go on'); }
        else if (up === 'QUIT') { send('221 bye'); sock.end(); }
        else send('502 not here');
      }
    });
    // After STARTTLS the client speaks first (EHLO again); no second greeting.
    if (greet) send(greeting);
  };
  const server = mode === 'implicit'
    ? tls.createServer(creds, (s) => { got.encrypted = true; serve(s, true); })
    : net.createServer((s) => serve(s, false));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, got })));
}

const email = composeEmail({
  tag: 'v0.0.27-build.35',
  url: 'https://example.org/releases/v0.0.27',
  notes: '## Title\n\n### New in this build\n\n**App 0.0.27.**\n\n- Charts are *easier* to walk through.\n.leading dot line\n- Ünïcode — fine\n\n### Signing in\nadmin/admin',
});
const base = { username: 'sender@example.org', password: 'app-password-123', from: 'sender@example.org', to: ['one@example.org', 'two@example.org'] };
const decode = (data) => {
  const [head, body] = data.split('\r\n\r\n');
  return { head, text: Buffer.from(body.replace(/\r\n/g, ''), 'base64').toString('utf8') };
};

// 1. Encrypted from the start; PLAIN sign-in. The client only treats port 465
// that way, so the pretend server's port is passed off as 465 through a relay.
{
  const s = await fakeServer({ mode: 'implicit' });
  const relay = net.createServer((c) => { const u = net.connect(s.port, '127.0.0.1'); c.pipe(u).pipe(c); c.on('error', () => {}); u.on('error', () => {}); });
  let port465 = 465;
  const ok465 = await new Promise((resolve) => { relay.once('error', () => resolve(false)); relay.listen(465, '127.0.0.1', () => resolve(true)); });
  if (!ok465) { console.log('SKIP port 465 is not free here (or needs more rights): the encrypted-from-the-start test'); port465 = 0; }
  if (port465) {
    let err = null;
    await sendMail({ ...base, host: '127.0.0.1', port: 465 }, email, { allowLocalTestServer: true }).catch((e) => { err = e; });
    const msgs = s.got.messages.map((x) => ({ ...x, ...decode(x.data) }));
    const m = msgs[0] || { head: '', text: '' };
    check(!err && s.got.encrypted && s.got.authed && s.got.rcpt.length === 2 && s.got.from === '<sender@example.org>',
      `port 465: encrypted, signed in, both recipients${err ? ' — ' + err.message : ''}`);
    check(msgs.length === 2 && msgs.every((x, i) => x.rcpt.length === 1 && x.rcpt[0] === `<${base.to[i]}>`
      && new RegExp(`^To: ${base.to[i].replace('.', '\\.')}$`, 'm').test(x.head) && !x.head.includes(base.to[1 - i])),
      'one copy each, addressed to that person alone: nobody sees who else it went to');
    check(/^Subject: New version of Mission Minded: v0\.0\.27 \(build 35\)$/m.test(m.head)
      && /Content-Transfer-Encoding: base64/.test(m.head), 'the message has the subject and a base64 body');
    check(m.text.includes('Mission Minded v0.0.27 (build 35) has been released.') && m.text.includes('Charts are easier to walk through.')
      && m.text.includes('.leading dot line') && m.text.includes('Ünïcode — fine') && !m.text.includes('admin/admin')
      && m.text.includes('https://example.org/releases/v0.0.27'), 'the body is the version, what is new (only that section), and the link — intact');
  }
  relay.close(); s.server.close();
}

// 2. STARTTLS on another port; the server offers only LOGIN.
{
  const s = await fakeServer({ mode: 'starttls', auth: 'LOGIN' });
  let err = null;
  await sendMail({ ...base, host: '127.0.0.1', port: s.port }, email, { allowLocalTestServer: true }).catch((e) => { err = e; });
  const authBeforeTls = s.got.lines.slice(0, s.got.lines.findIndex((l) => l.toUpperCase() === 'STARTTLS')).some((l) => /^AUTH/i.test(l));
  check(!err && s.got.encrypted && s.got.authed && !authBeforeTls && s.got.lines.includes('AUTH LOGIN'),
    `STARTTLS: encryption first, then LOGIN sign-in${err ? ' — ' + err.message : ''}`);
  s.server.close();
}

// 3. A server that offers no encryption: no password is sent, and it says why.
{
  const s = await fakeServer({ mode: 'plain' });
  let err = null;
  await sendMail({ ...base, host: '127.0.0.1', port: s.port }, email, { allowLocalTestServer: true }).catch((e) => { err = e; });
  check(!!err && /does not offer an encrypted connection/.test(err.message) && !s.got.lines.some((l) => /^AUTH/i.test(l)) && !s.got.data,
    'no encryption offered: the password is never sent, nothing is sent, and the reason is given');
  s.server.close();
}

// 4. Wrong password: refused, and the error shows neither password nor address.
{
  const s = await fakeServer({ mode: 'starttls' });
  let err = null;
  await sendMail({ ...base, password: 'wrong-pass', host: '127.0.0.1', port: s.port }, email, { allowLocalTestServer: true }).catch((e) => { err = e; });
  check(!!err && /refused the sign-in \(check SMTP_USERNAME and SMTP_PASSWORD\)/.test(err.message) && !err.message.includes('wrong-pass') && !s.got.data,
    'wrong password: refused, nothing sent, and the error does not repeat the password');
  s.server.close();
}

// 5. A refused recipient: the server's reply quotes the address; the error does not.
{
  const s = await fakeServer({ mode: 'starttls', reject: 'two@' });
  let err = null;
  await sendMail({ ...base, host: '127.0.0.1', port: s.port }, email, { allowLocalTestServer: true }).catch((e) => { err = e; });
  const said = publicMessage(err);
  check(!!err && s.got.messages.length === 1 && s.got.messages[0].rcpt[0] === '<one@example.org>'
    && /^Sent to 1 of 2: the mail server refused one address in RELEASE_EMAIL_TO \(550 5\.1\.1\)\.$/.test(said),
    `a refused address: the others still get it, and the log gives only the code — no address, no server name (${said})`);
  s.server.close();
}

// 6. The server's certificate is checked unless it is this machine's test server.
{
  const s = await fakeServer({ mode: 'starttls' });
  let err = null;
  await sendMail({ ...base, host: '127.0.0.1', port: s.port }, email).catch((e) => { err = e; });
  check(!!err && !s.got.authed && !s.got.lines.some((l) => /^AUTH/i.test(l)) && /certificate is not trusted/.test(publicMessage(err)),
    'a server whose certificate cannot be trusted gets no password, and the log says only that');
  s.server.close();
}

// 7. The whole command, as Actions runs it: secrets missing → a notice, exit 0,
// nothing printed that names anyone.
{
  const out = [];
  const code = await main([], { RELEASE_TAG: 'v0.0.27-build.35' }, (l) => out.push(l));
  check(code === 0 && out.length === 1 && /^::notice .*RELEASE_EMAIL_TO, SMTP_SERVER, SMTP_USERNAME, SMTP_PASSWORD/.test(out[0]),
    'secrets not set: one notice naming the missing secrets, and success');
  const outT = [];
  const codeT = await main(['--test'], { RELEASE_TAG: 'v0.0.27-build.35' }, (l) => outT.push(l));
  check(codeT === 1 && outT.length === 1 && /^::error /.test(outT[0]), 'the test run with secrets not set fails, so it cannot look like it worked');
  const s = await fakeServer({ mode: 'starttls' });
  const out2 = [];
  const notes = path.join(dir, 'notes.md');
  fs.writeFileSync(notes, '### New in this build\n- One thing.\n');
  const code2 = await main([], {
    RELEASE_EMAIL_TO: 'one@example.org,two@example.org', SMTP_SERVER: '127.0.0.1', SMTP_PORT: String(s.port),
    SMTP_USERNAME: 'sender@example.org', SMTP_PASSWORD: 'app-password-123', RELEASE_TAG: 'v0.0.27-build.35',
    RELEASE_NOTES_FILE: notes, RELEASE_EMAIL_LOCAL_TEST: '1',
  }, (l) => out2.push(l));
  check(code2 === 0 && s.got.messages.length === 2 && out2.join('\n') === 'Release email sent to 2 recipients: New version of Mission Minded: v0.0.27 (build 35)',
    'configured: sent, and the log says only how many it went to');
  s.server.close();
  check(readConfig({ RELEASE_EMAIL_TO: 'a@b.org', SMTP_SERVER: 's.org', SMTP_USERNAME: 'u@b.org', SMTP_PASSWORD: 'p' }).port === 465, 'the port is 465 unless SMTP_PORT says otherwise');
}

// 8. What goes in the public log is never Node's or the server's own words.
{
  const s = await fakeServer({ mode: 'starttls', greeting: '421 mx1.private-clinic.example Service not available' });
  let err = null;
  await sendMail({ ...base, host: '127.0.0.1', port: s.port }, email, { allowLocalTestServer: true }).catch((e) => { err = e; });
  s.server.close();
  const said = publicMessage(err);
  check(said === 'The mail server refused the connection (421).', `a server that names itself in its reply: the log gives only the code (${said})`);

  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const closedPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  let err2 = null;
  await sendMail({ ...base, host: '127.0.0.1', port: closedPort }, email, { allowLocalTestServer: true, timeoutMs: 5000 }).catch((e) => { err2 = e; });
  const said2 = publicMessage(err2);
  check(!!err2 && /127\.0\.0\.1|\d{4,5}/.test(err2.message) && said2 === 'The mail server refused the connection. Check SMTP_SERVER and SMTP_PORT.',
    `nothing listening: the log says so without the server's address or port (${said2})`);

  const altname = Object.assign(new Error("Hostname/IP does not match certificate's altnames: Host: smtp.x. is not in the cert's altnames: DNS:mail.private-clinic.example"), { code: 'ERR_TLS_CERT_ALTNAME_INVALID' });
  const odd = Object.assign(new Error('something at 203.0.113.7 broke'), { code: 'lower case?' });
  check(!/private-clinic/.test(publicMessage(altname)) && /not for the name in SMTP_SERVER/.test(publicMessage(altname))
    && publicMessage(odd) === 'Sending failed (Error).' && publicMessage(new TypeError('x 203.0.113.7')) === 'Sending failed (TypeError).',
    'a certificate for other names, or an error nobody planned for: the log never repeats its message');
}

fs.rmSync(dir, { recursive: true, force: true });
const failed = results.filter((ok) => !ok).length;
console.log(`\n=== ${failed ? failed + ' FAILURES' : 'ALL ' + results.length + ' CHECKS PASSED'} ===`);
process.exit(failed ? 1 : 0);

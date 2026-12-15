import { el, clear, toast, modal } from './dom.js';
import { t, setLang } from './i18n.js';
import { store } from './store.js';
import { api } from './api.js';
import { icon } from './icons.js';
import { renderLogin } from './views/login.js';
import { renderSetup } from './views/setup.js';
import { renderKiosk } from './views/kiosk.js';
import { renderArrivals } from './views/arrivals.js';
import { renderDashboard } from './views/dashboard.js';
import { renderProvider } from './views/provider.js';
import { renderRecords } from './views/records.js';
import { renderReports } from './views/reports.js';
import { renderAdmin } from './views/admin.js';
import { renderInventory } from './views/inventory.js';
import { renderEmt } from './views/emt.js';
import { renderCheckout } from './views/checkout.js';
import { renderHygienist } from './views/hygienist.js';
import { renderManagement } from './views/management.js';
import { installInteractionWatch, screenBusy, liveWait, keepScroll, LIVE_RETRY_MS } from './liveRefresh.js';
import { startWaitTicker } from './waitTimes.js';

const appRoot = document.getElementById('app');

// v1.0.9 flow: check-in -> queue -> EMT station (vitals + routing) -> Dentist
// (planning + fillings/extractions) or Hygienist (cleaning) -> Check-Out.
// The separate Triage station is gone; legacy 'triage' accounts work the EMT
// station so no existing login loses access on update.
// The sidebar is organised into two modules: CLINIC (running the clinic day to
// day) and ADMIN (accounts, data, system). Each former Admin tab is now its own
// accessible sidebar item under the right module. `module` drives the grouping;
// order within a module follows insertion order below.
const VIEWS = {
  // ---- Top-level (always visible) ----
  dashboard: { render: renderDashboard, roles: ['admin', 'doctor', 'triage', 'emt', 'checkout', 'hygienist', 'registration'], icon: 'dashboard', label: () => t('nav.dashboard'), module: 'top' },
  // ---- Clinic (collapsible) — the day-to-day stations ----
  arrivals: { render: renderArrivals, roles: ['admin', 'registration', 'emt', 'triage'], icon: 'checkCircle', label: () => 'Arrivals', module: 'clinic' },
  emt: { render: renderEmt, roles: ['admin', 'emt', 'triage'], icon: 'syringe', label: () => t('nav.emt'), module: 'clinic' },
  hygienist: { render: renderHygienist, roles: ['admin', 'hygienist'], icon: 'sparkle', label: () => t('nav.hygienist'), module: 'clinic' },
  provider: { render: renderProvider, roles: ['admin', 'doctor'], icon: 'tooth', label: () => t('nav.provider'), module: 'clinic' },
  checkout: { render: renderCheckout, roles: ['admin', 'checkout'], icon: 'checkCircle', label: () => t('nav.checkout'), module: 'clinic' },
  records: { render: renderRecords, roles: ['admin', 'doctor', 'checkout'], icon: 'records', label: () => t('nav.records'), module: 'clinic' },
  reports: { render: renderReports, roles: ['admin', 'doctor'], icon: 'reports', label: () => t('nav.reports'), module: 'clinic' },
  // ---- Admin (collapsible) — management & system ----
  management: { render: renderManagement, roles: ['admin'], icon: 'admin', label: () => 'Management', module: 'admin' },
  staff: { render: (c, p) => renderAdmin(c, { ...p, section: 'staff' }), roles: ['admin'], icon: 'users', label: () => 'Staff & roles', module: 'admin' },
  // Every clinical role can reach Supplies: a count only stays true if the
  // person who took the last box can say so without finding an administrator.
  inventory: { render: renderInventory, roles: ['admin', 'doctor', 'triage', 'emt', 'checkout', 'hygienist', 'registration'], icon: 'pill', label: () => 'Supplies', module: 'admin' },
  events: { render: (c, p) => renderAdmin(c, { ...p, section: 'events' }), roles: ['admin'], icon: 'calendar', label: () => 'Events', module: 'admin' },
  cloud: { render: (c, p) => renderAdmin(c, { ...p, section: 'cloud' }), roles: ['admin'], icon: 'globe', label: () => 'Cloud', module: 'admin' },
  data: { render: (c, p) => renderAdmin(c, { ...p, section: 'data' }), roles: ['admin'], icon: 'database', label: () => 'Backup & Export', module: 'admin' },
  audit: { render: (c, p) => renderAdmin(c, { ...p, section: 'audit' }), roles: ['admin'], icon: 'clipboard', label: () => 'Audit log', module: 'admin' },
};

// Collapsible sidebar groups. A group auto-expands when it holds the active view;
// otherwise its open/closed state is remembered per device.
const NAV_MODULES = [['clinic', 'Clinic'], ['admin', 'Admin']];
const NAV_STATE_KEY = 'ch.nav.groups';
function navGroupsState() { try { return JSON.parse(window.localStorage.getItem(NAV_STATE_KEY) || '{}'); } catch (_) { return {}; } }
function saveNavGroupsState(s) { try { window.localStorage.setItem(NAV_STATE_KEY, JSON.stringify(s)); } catch (_) { /* ignore */ } }

// Views call ctx.setDetail(true) when they open a patient detail and
// ctx.setDetail(false) when they return to their list, so cloud-sync
// auto-refresh never repaints over an open chart. (Internal detail() calls
// don't go through navigate(), so params.id alone can't tell us.)
let detailOpen = false;
const ctx = {
  navigate,
  // Lets the staff screen clear the shipped-password warning the moment it is
  // no longer true, instead of leaving it up until the next sign-in.
  refreshSecurity: () => refreshSecurity(),
  toast: (m, k) => toast(m, k),
  store,
  // Closing a patient detail also has to clear the id we navigated in with.
  // The EMT, hygienist and check-out screens return to their queue by calling
  // their own queue() rather than navigate(), so lastNav.params.id stayed set
  // and the live-refresh guard below bailed out for the rest of the session —
  // those queues silently stopped updating, including for deletions.
  setDetail: (v) => {
    detailOpen = !!v;
    if (!detailOpen && lastNav.params && lastNav.params.id) lastNav = { name: lastNav.name, params: {} };
  },
};

// App version + offline-update state, shown in any view.
const appInfo = { version: '', hasUpdate: false, latest: null, checked: false };
// v0.0.24: a new version found online, said on every screen until it is
// installed — it used to be heard only while the Updates window was open,
// so a laptop could sit a version behind for weeks.
const onlineUpdate = { status: '', version: '', percent: 0, dismissed: false, checked: false };
if (api.onUpdateEvent) {
  try {
    api.onUpdateEvent((s) => {
      if (!s) return;
      if (s.status === 'available' || s.status === 'downloading' || s.status === 'downloaded') {
        onlineUpdate.status = s.status; onlineUpdate.version = s.version || onlineUpdate.version; onlineUpdate.percent = s.percent || 0;
        paintUpdateBanner();
      }
    });
  } catch (_) { /* no updater here */ }
}
export function updateBannerText(u, current, isAdmin) {
  if (!u || !u.status || !u.version || u.version === current) return null;
  if (u.status === 'downloaded') {
    return { text: `Mission Minded ${u.version} is downloaded. Restart the app to finish updating — the records stay as they are.`,
      action: isAdmin ? 'Restart & install' : null, note: isAdmin ? '' : 'Ask an administrator to restart and install it.' };
  }
  if (u.status === 'downloading') return { text: `Downloading Mission Minded ${u.version}… ${u.percent || 0}%`, action: null, note: '' };
  return { text: `A new version of Mission Minded is ready: ${u.version} (this laptop has ${current || 'an older one'}). Updating takes a minute, and the records stay as they are.`,
    action: 'Update now', note: '' };
}
function paintUpdateBanner() {
  const slot = document.getElementById('update-banner-slot');
  if (!slot) return;
  const isAdmin = !!(store.user && store.user.role === 'admin');
  const b = onlineUpdate.dismissed ? null : updateBannerText(onlineUpdate, appInfo.version, isAdmin);
  if (!b) { slot.replaceChildren(); return; }
  slot.replaceChildren(el('div', { class: 'banner banner--info update-banner' }, [
    icon('update', { size: 16 }),
    el('span', {}, [b.text, b.note ? ' ' + b.note : '']),
    b.action ? el('button', { class: 'btn btn--sm btn--primary', onClick: async () => {
      if (onlineUpdate.status === 'downloaded') { try { await api.installOnline(); } catch (e) { toast(e.message, 'error'); } }
      else openUpdateModal();
    } }, [b.action]) : null,
    onlineUpdate.status === 'available' ? el('button', { class: 'btn btn--sm btn--ghost', title: 'Remind me next time', onClick: () => { onlineUpdate.dismissed = true; paintUpdateBanner(); } }, ['Later']) : null,
  ]));
}
// Once a session, after sign-in: ask GitHub (quietly) whether there is one.
async function checkOnlineQuietly() {
  if (onlineUpdate.checked || !api.checkOnline) return;
  onlineUpdate.checked = true;
  try {
    const r = await api.checkOnline();
    if (r && r.hasUpdate && r.latestVersion && !onlineUpdate.status) {
      onlineUpdate.status = 'available'; onlineUpdate.version = r.latestVersion; paintUpdateBanner();
    }
  } catch (_) { /* offline: the banner waits for a check that works */ }
}
// Whether the machine is still on the password it shipped with. Re-read after
// sign-in and on every repaint request, so the warning below disappears as soon
// as somebody actually changes it rather than lingering until a restart.
const security = { defaultAdmin: false };
async function refreshSecurity() {
  try {
    const r = await api.needsSetup();
    const was = security.defaultAdmin;
    security.defaultAdmin = !!(r && r.defaultAdmin);
    // Repaint only on a change, so this never fights with a view mid-edit.
    if (was !== security.defaultAdmin && store.user) navigate(lastNav.name, lastNav.params);
  } catch (_) { /* leave the last known state */ }
}

let lastNav = { name: 'dashboard', params: {} };
// Queue/list screens safe to auto-refresh when cloud sync pulls new data. Detail
// screens (params.id set) are never auto-refreshed so a clinician mid-edit is
// never interrupted.
const LIVE_VIEWS = new Set(['dashboard', 'emt', 'provider', 'hygienist', 'checkout', 'records', 'management']);

// The sidebar's sync badge (see renderShell): painted now, then every 20
// seconds while it is on screen.
export function syncBadgeText(st) {
  if (!st || !st.configured) return { tone: 'off', text: 'Not connected', sub: 'Records stay on this laptop' };
  // The clinic network (v0.0.17) syncs the same way; it is named for what
  // it is, since there is no internet "cloud" in it.
  const via = st.kind === 'lan' ? 'Clinic network' : 'Cloud';
  if (!st.online) return { tone: 'off', text: `${via}: paused`, sub: 'Sync is switched off' };
  if (st.lastError) return { tone: 'warn', text: `${via}: not reaching it`, sub: 'Trying again — records are kept' };
  if (!st.lastOk) return { tone: 'warn', text: `${via}: connecting…`, sub: '' };
  const mins = Math.max(0, Math.round((Date.now() - new Date(st.lastOk).getTime()) / 60000));
  return { tone: 'ok', text: `${via}: connected`, sub: isNaN(mins) ? '' : (mins < 1 ? 'Synced just now' : `Synced ${mins} min ago`) };
}
function paintSyncBadge(badge) {
  if (!api.cloudStatus) return;
  const colour = { ok: 'var(--success, #2f8f66)', warn: 'var(--warning, #b7791f)', off: 'var(--text-subtle)' };
  const once = () => api.cloudStatus().then((st) => {
    const b = syncBadgeText(st);
    badge.dataset.tone = b.tone;
    badge.title = st && st.lanName && st.kind === 'lan' ? `${b.text} — ${st.lanName}` : b.text;
    badge.replaceChildren(el('span', { class: 'offline-dot', style: `background:${colour[b.tone]}` }),
      el('span', { class: 'sync-badge-text' }, [el('span', {}, [b.text]), b.sub ? el('span', { class: 'sync-badge-sub' }, [b.sub]) : null]));
  }).catch(() => { /* leave it as it was */ });
  once();
  const timer = setInterval(() => {
    if (!badge.isConnected) { clearInterval(timer); return; }
    once();
  }, 20000);
  if (timer && timer.unref) timer.unref();
}

function navigate(name, params = {}) {
  if (name === 'setup') return renderFullscreen(renderSetup(ctx, params));
  if (name === 'login') return renderFullscreen(renderLogin(ctx));
  if (name === 'kiosk') return renderFullscreen(renderKiosk(ctx));

  if (!store.user) return navigate('login');
  const view = VIEWS[name];
  if (!view || !view.roles.includes(store.user.role)) {
    toast('You do not have access to that screen.', 'error');
    return navigate('dashboard');
  }
  lastNav = { name, params };
  detailOpen = !!(params && params.id); // a view entered with an id opens a detail
  // A screen just opened holds fresh data: the next background repaint is
  // counted from now (v0.0.26).
  live.pending = false;
  live.lastRepaint = Date.now();
  renderShell(name, view.render(ctx, params));
}

// v1.1.0: when cloud sync pulls new data, refresh the current list view so the
// queue visibly "moves through" across stations without a manual refresh.
// v0.0.26: calmly (liveRefresh.js). A sync cycle runs every few seconds, and
// each one that brought anything used to repaint the screen there and then —
// the list jumped every 5 to 15 seconds and a name typed into the search was
// thrown away. Now the changes are noted, and the screen is repainted once,
// at most every 30 seconds, when nobody has touched it for a little while and
// nothing on it would be lost.
const live = { pending: false, lastRepaint: Date.now(), timer: null };
installInteractionWatch();
function liveRepaintable() {
  if (!store.user || !LIVE_VIEWS.has(lastNav.name)) return false;
  // The check-in kiosk is up (full screen; lastNav still names the screen it
  // was opened from): repainting that screen threw a patient out of the form
  // whenever anything synced in from another station.
  if (appRoot.className === 'app-fullscreen') return false;
  // Never repaint over an open patient detail/chart (whether reached by nav or
  // an internal detail() call) — the queue reloads when it is gone back to.
  if (detailOpen || (lastNav.params && lastNav.params.id)) return false;
  const view = VIEWS[lastNav.name];
  return !!(view && view.roles.includes(store.user.role));
}
function scheduleLive(ms) {
  if (live.timer) clearTimeout(live.timer);
  live.timer = setTimeout(runLive, ms);
  if (live.timer && typeof live.timer.unref === 'function') live.timer.unref();
}
function runLive() {
  live.timer = null;
  if (!live.pending) return;
  if (!liveRepaintable()) { live.pending = false; return; }
  const wait = liveWait(Date.now(), live.lastRepaint);
  if (wait > 0) { scheduleLive(wait); return; }
  // Only hold off when there is something to LOSE: a dialog, a field being
  // typed in, a search typed and left, names offered to pick from. (An empty
  // scan box with the cursor parked in it is not one — the three station
  // queues autofocus theirs.)
  if (screenBusy(document)) { scheduleLive(LIVE_RETRY_MS); return; }
  live.pending = false;
  live.lastRepaint = Date.now();
  const before = appRoot.querySelector('.main-scroll');
  const top = before ? before.scrollTop : 0;
  renderShell(lastNav.name, VIEWS[lastNav.name].render(ctx, lastNav.params));
  keepScroll(appRoot.querySelector('.main-scroll'), top);
}
if (api.onCloudChanged) {
  api.onCloudChanged(() => {
    live.pending = true;
    if (!live.timer) scheduleLive(0);
  });
}
// The running wait timers on the queues and the board (waitTimes.js).
startWaitTicker();

function renderFullscreen(node) {
  clear(appRoot);
  appRoot.className = 'app-fullscreen';
  appRoot.append(node);
}

function initials(name) {
  return (name || '?').split(/\s+/).slice(0, 2).map((w) => w[0] || '').join('').toUpperCase();
}

let shellActive = 'dashboard';
let shellContent = null;
function renderShell(active, contentNode) {
  // A background refresh repaints the whole shell. Without this the queue you
  // were part-way down jumps back to the top every few seconds.
  const prevScroll = (() => {
    const el0 = appRoot.querySelector('.main-scroll');
    return el0 ? el0.scrollTop : 0;
  })();
  const sameView = shellActive === active;
  clear(appRoot);
  appRoot.className = 'app-shell';
  shellActive = active; shellContent = contentNode;

  const navButton = (name, v) => el('button', {
    class: 'nav-item' + (name === active ? ' nav-item--on' : ''),
    onClick: () => navigate(name),
  }, [el('span', { class: 'nav-icon' }, [icon(v.icon, { size: 18 })]), el('span', {}, [v.label()])]);

  const navItems = [];
  // Top-level items (Dashboard) are always visible.
  Object.entries(VIEWS)
    .filter(([, v]) => v.module === 'top' && v.roles.includes(store.user.role))
    .forEach(([name, v]) => navItems.push(navButton(name, v)));

  // Collapsible modules (Clinic / Admin). A group auto-opens when it holds the
  // active view; otherwise its open/closed state is remembered per device.
  const groupState = navGroupsState();
  for (const [mod, label] of NAV_MODULES) {
    const items = Object.entries(VIEWS).filter(([, v]) => v.module === mod && v.roles.includes(store.user.role));
    if (!items.length) continue;
    const hasActive = items.some(([name]) => name === active);
    const open = hasActive || groupState[mod] === true; // default collapsed unless saved-open or holds the active view
    navItems.push(el('button', {
      class: 'nav-group' + (open ? ' nav-group--open' : ''),
      onClick: () => { const s = navGroupsState(); s[mod] = !open; saveNavGroupsState(s); renderShell(shellActive, shellContent); },
    }, [el('span', {}, [label]), icon('chevron', { size: 14 })]));
    if (open) items.forEach(([name, v]) => navItems.push(navButton(name, v)));
  }

  // Live sync badge. v0.0.24: "How do I know I'm in?" — it says so in plain
  // words (connected / not reaching it / not connected), keeps itself up to
  // date, and takes an administrator to the Cloud tab.
  const cloudBadge = el('button', {
    type: 'button', class: 'offline-badge sync-badge',
    onClick: () => { if (store.user && store.user.role === 'admin') navigate('cloud'); },
  }, [el('span', { class: 'offline-dot' }), 'Cloud sync']);
  paintSyncBadge(cloudBadge);

  const verChip = el('button', {
    id: 'ver-chip',
    class: 'ver-chip' + (appInfo.hasUpdate ? ' ver-chip--update' : ''),
    onClick: openUpdateModal,
    title: 'Version & updates',
  }, [
    el('span', { class: 'ver-label' }, [appInfo.hasUpdate ? 'Update available' : `App ${appInfo.version || '…'}`]),
    icon('update', { size: 14 }),
  ]);

  const sidebar = el('aside', { class: 'sidebar' }, [
    el('div', { class: 'sidebar-brand' }, [
      el('img', { src: '../../assets/icon.png', class: 'brand-mark', alt: '' }),
      el('div', {}, [el('div', { class: 'brand-name' }, ['Mission Minded']), el('div', { class: 'brand-sub' }, ['FREE CLINICS'])]),
    ]),
    el('nav', { class: 'nav' }, navItems),
    el('div', { class: 'sidebar-foot' }, [
      cloudBadge,
      verChip,
    ]),
  ]);

  const topbar = el('header', { class: 'topbar' }, [
    el('div', { class: 'topbar-event' }, [
      el('span', { class: 'te-label' }, ['Active event']),
      el('strong', {}, [store.event ? store.event.name : 'No event']),
    ]),
    el('div', { class: 'topbar-right' }, [
      // Always-available update control
      el('button', {
        id: 'update-btn',
        class: 'btn btn--ghost btn--sm' + (appInfo.hasUpdate ? ' btn--soft' : ''),
        onClick: openUpdateModal,
        title: 'Check for updates',
      }, [icon('update', { size: 15 }), el('span', { class: 'upd-label' }, [appInfo.hasUpdate ? 'Update' : `App ${appInfo.version || '…'}`])]),
      el('div', { class: 'topbar-divider' }),
      el('div', { class: 'topbar-user' }, [
        el('div', { class: 'user-meta' }, [
          el('strong', {}, [store.user.full_name]),
          el('span', { class: 'pill pill--info' }, [t(`roles.${store.user.role}`)]),
        ]),
        el('div', { class: 'avatar' }, [initials(store.user.full_name)]),
        el('button', { class: 'btn btn--ghost btn--sm', onClick: logout, title: t('nav.logout') }, [icon('logout', { size: 15 })]),
      ]),
    ]),
  ]);

  // The app ships with a known administrator password so a laptop is usable out
  // of the box. That is a real exposure on a machine holding patient records, so
  // it says so on every screen until it is fixed — administrators get the route
  // to the fix, everyone else gets something to escalate.
  const defaultPwWarning = security.defaultAdmin
    ? el('div', { class: 'banner banner--alert default-pw-banner' }, [
        icon('lock', { size: 16 }),
        el('span', {}, ['This computer is still using the administrator password it shipped with. Anyone who knows it can open every patient record here.']),
        store.user.role === 'admin'
          ? el('button', { class: 'btn btn--sm', onClick: () => navigate('staff') }, ['Change it'])
          : null,
      ])
    : null;

  const main = el('main', { class: 'main' }, [
    topbar,
    el('div', { class: 'main-scroll' }, [el('div', { id: 'update-banner-slot' }), defaultPwWarning, contentNode].filter(Boolean)),
  ]);
  appRoot.append(sidebar, main);

  // Restore only when staying on the same screen — navigating somewhere new
  // should start at the top, as it would in any application.
  if (sameView && prevScroll) {
    const scroller = main.querySelector('.main-scroll');
    if (scroller) scroller.scrollTop = prevScroll;
  }

  // Silent offline update check once per session; patches the labels in place.
  if (store.user && !appInfo.checked) refreshAppInfo(true).then(updateVersionUI);
  else updateVersionUI();
}

// Patch the version/update labels in place without re-rendering the view.
function updateVersionUI() {
  const chip = document.getElementById('ver-chip');
  if (chip) {
    chip.classList.toggle('ver-chip--update', appInfo.hasUpdate);
    const lbl = chip.querySelector('.ver-label');
    if (lbl) lbl.textContent = appInfo.hasUpdate ? 'Update available' : `App ${appInfo.version || '…'}`;
  }
  const btn = document.getElementById('update-btn');
  if (btn) {
    btn.classList.toggle('btn--soft', appInfo.hasUpdate);
    const lbl = btn.querySelector('.upd-label');
    if (lbl) lbl.textContent = appInfo.hasUpdate ? 'Update' : `App ${appInfo.version || '…'}`;
  }
  paintUpdateBanner();
}

/* ---------------- Offline updates (reachable from any view) ---------------- */

let refreshing = false;
async function refreshAppInfo(silent = true) {
  if (refreshing) return;
  refreshing = true;
  try {
    const info = await api.appVersion();
    appInfo.version = info.version;
    if (silent) {
      const res = await api.checkUpdate({}); // scan default locations + USB drives, no dialog
      appInfo.hasUpdate = res.hasUpdate;
      appInfo.latest = res.latest;
      appInfo.checked = true;
    }
  } catch (e) { /* offline / not signed in — ignore */ } finally { refreshing = false; }
}

async function openUpdateModal() {
  const isAdmin = store.user && store.user.role === 'admin';
  const body = el('div', { class: 'update-card' });

  /* ---- Online auto-update section ---- */
  const onlineStatus = el('div', { class: 'update-status' }, [icon('info', { size: 16 }), el('span', {}, ['Checking online…'])]);
  const onlineActions = el('div', { class: 'action-row' });
  const onlineSection = el('div', {}, [
    el('div', { class: 'field-label' }, ['Online (recommended)']),
    onlineStatus, onlineActions,
  ]);

  function setOnline(node, cls) { clear(onlineStatus); onlineStatus.className = 'update-status' + (cls ? ' ' + cls : ''); onlineStatus.append(node); }

  async function checkOnline() {
    setOnline(el('span', {}, [icon('info', { size: 16 }), ' Checking GitHub for updates…']));
    clear(onlineActions);
    try {
      const res = await api.checkOnline();
      if (res.supported === false) {
        setOnline(el('span', {}, [icon('info', { size: 16 }), ' ' + (res.reason || 'Online updates unavailable here.')]));
        onlineActions.append(el('span', { class: 'subtle small' }, ['Use the installed app (not portable) for auto-updates.']));
        return;
      }
      if (res.error) { setOnline(el('span', {}, [icon('alert', { size: 16 }), ' ' + res.error])); return; }
      if (res.hasUpdate) {
        appInfo.hasUpdate = true; appInfo.version = res.currentVersion; updateVersionUI();
        setOnline(el('span', {}, [icon('checkCircle', { size: 16 }), ` Update available: v${res.latestVersion}`]), 'update-found');
        onlineActions.append(el('button', { class: 'btn btn--primary', onClick: startDownload }, [icon('download', { size: 16 }), `Download v${res.latestVersion}`]));
      } else {
        setOnline(el('span', {}, [icon('checkCircle', { size: 16 }), " You're on the latest version."]));
        onlineActions.append(el('button', { class: 'btn btn--ghost', onClick: checkOnline }, [icon('refresh', { size: 16 }), 'Check again']));
      }
    } catch (e) { setOnline(el('span', {}, [icon('alert', { size: 16 }), ' ' + e.message])); }
  }

  async function startDownload() {
    clear(onlineActions);
    setOnline(el('span', {}, [icon('download', { size: 16 }), ' Downloading update… 0%']));
    try { await api.downloadOnline(); } catch (e) { setOnline(el('span', {}, [icon('alert', { size: 16 }), ' ' + e.message])); }
  }

  // Live progress / state from the main process.
  const unsub = api.onUpdateEvent((s) => {
    if (s.status === 'downloading') setOnline(el('span', {}, [icon('download', { size: 16 }), ` Downloading update… ${s.percent || 0}%`]));
    else if (s.status === 'downloaded') {
      setOnline(el('span', {}, [icon('checkCircle', { size: 16 }), ` Update v${s.version} ready to install`]), 'update-found');
      clear(onlineActions);
      if (isAdmin) onlineActions.append(el('button', { class: 'btn btn--success', onClick: async () => { try { await api.installOnline(); } catch (e) { toast(e.message, 'error'); } } }, [icon('refresh', { size: 16 }), 'Restart & install']));
      else onlineActions.append(el('span', { class: 'subtle small' }, ['Ask an administrator to install.']));
    } else if (s.status === 'available') {
      appInfo.hasUpdate = true; updateVersionUI();
    } else if (s.status === 'error' && s.error) setOnline(el('span', {}, [icon('alert', { size: 16 }), ' ' + s.error]));
  });

  /* ---- Offline USB fallback ---- */
  const usbStatus = el('div', { class: 'update-status' });
  const usbActions = el('div', { class: 'action-row' });
  function paintUsb(res) {
    clear(usbStatus); clear(usbActions);
    if (res && res.hasUpdate && res.latest) {
      usbStatus.className = 'update-status update-found';
      usbStatus.append(icon('checkCircle', { size: 16 }), el('span', {}, [`Found v${res.latest.version} on drive`]));
      if (isAdmin) usbActions.append(el('button', { class: 'btn btn--primary', onClick: async () => { try { await api.installUpdate(res.latest.path); toast('Launching installer…', 'success'); } catch (e) { toast(e.message, 'error'); } } }, [icon('download', { size: 16 }), `Install v${res.latest.version}`]));
    } else {
      usbStatus.className = 'update-status';
      usbStatus.append(icon('info', { size: 16 }), el('span', {}, ['No installer found on USB / chosen folder.']));
    }
    usbActions.append(
      el('button', { class: 'btn btn--ghost', onClick: () => checkUsb({}) }, [icon('refresh', { size: 16 }), 'Re-scan drives']),
      el('button', { class: 'btn btn--ghost', onClick: () => checkUsb({ choose: true }) }, [icon('upload', { size: 16 }), 'Choose folder…']),
    );
  }
  async function checkUsb(opts) {
    clear(usbStatus); usbStatus.className = 'update-status'; usbStatus.append(icon('info', { size: 16 }), el('span', {}, ['Scanning…']));
    try { const res = await api.checkUpdate(opts); paintUsb(res); } catch (e) { clear(usbStatus); usbStatus.append(icon('alert', { size: 16 }), el('span', {}, [e.message])); }
  }

  body.append(
    el('p', {}, [el('strong', {}, [`Mission Minded app ${appInfo.version || ''}`]), el('br'), el('span', { class: 'subtle small' }, ['The app checks GitHub for new versions and installs them for you — no manual download. A USB/folder option is available when offline.'])]),
    // v0.0.24: the two version numbers, told apart.
    el('p', { class: 'subtle small version-note', style: 'margin:0 0 12px' }, [
      `${appInfo.version || 'This'} is the app's version — the same on every laptop once each is updated. The sync server has its own, separate number (1.x, like 1.10.0): Admin → Cloud says when it needs updating too.`,
    ]),
    onlineSection,
    el('div', { class: 'login-divider', style: 'margin:16px 0' }, [el('span', {}, ['offline option'])]),
    el('div', {}, [el('div', { class: 'field-label' }, ['From USB / folder']), usbStatus, usbActions]),
  );

  checkOnline();
  paintUsb(null);
  await modal({ title: 'Software updates', body, confirmText: t('common.close') });
  if (unsub) unsub();
}

async function logout() {
  await api.logout();
  store.setUser(null);
  setLang('en');
  navigate('login');
}

// Expose for the login view to trigger an update-info refresh after sign-in.
ctx.afterLogin = async () => { await Promise.all([refreshAppInfo(true), refreshSecurity()]); updateVersionUI(); checkOnlineQuietly(); };

// Boot. A fresh install ships with the bootstrap administrator already seeded,
// so this normally goes straight to sign-in. Setup is still the destination for
// a machine that genuinely has no account — one reset with Admin > Reset this
// computer and not yet restarted. If the check itself fails, fall through to
// sign-in rather than stranding the user on a blank screen.
setLang('en');
api.needsSetup()
  .then((r) => navigate(r && r.needsSetup ? 'setup' : 'login'))
  .catch(() => navigate('login'));
api.appVersion().then((i) => { appInfo.version = i.version; }).catch(() => {});

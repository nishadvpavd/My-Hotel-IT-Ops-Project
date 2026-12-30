import { $, api, dialog, field, html, onSubmit, options, show, toast, whenSignedOut } from './ui.js';
import { assets, devices, importPage, overview, software, unknownDevices, vlans } from './inventory.js';
import { alertSettings } from './alert-settings.js';
import { audit, keys, branches, organisations, users } from './admin.js';

const root = $('#app');
export const state = { me: null, branches: [], branchId: '' };

/* page: [title, screen, roles that see it, whether the branch choice applies] */
const ALL = ['org_admin', 'manager', 'technician', 'viewer'], MANAGE = ['org_admin', 'manager'], ADMIN = ['org_admin'];
const PAGES = {
  overview: ['Overview', overview, ALL], assets: ['Assets', assets, ALL, true], vlans: ['VLAN map', vlans, ALL, true], devices: ['Monitored devices', devices, ALL, true], software: ['New software', software, ALL, true], network: ['Unknown devices', unknownDevices, ALL, true],
  alerts: ['Alert settings', alertSettings, MANAGE, true],
  import: ['Import', importPage, MANAGE], keys: ['Agent keys', keys, MANAGE], branches: ['Branches', branches, ADMIN], users: ['Users', users, ADMIN], audit: ['Audit log', audit, ADMIN],
  organisations: ['Organisations', organisations, ['platform_admin']]
};

const theme = t => { document.documentElement.dataset.theme = t; try { localStorage.setItem('itops_theme', t); } catch {} };
try { theme(localStorage.getItem('itops_theme') || 'light'); } catch {}

whenSignedOut(() => { if (state.me) { state.me = null; $('#dialog').close(); signIn('Your session has ended. Please sign in again.'); } });

function signIn(message = '') {
  let org = ''; try { org = localStorage.getItem('itops_org') || ''; } catch {}
  show(root, html`<div class="signin"><form><div><h1>IT Operations Console</h1><p class="sub">Sign in to your hotel or hotel group.</p></div>
    ${field('Organisation ID', 'organisation', org, { autocomplete: 'organization', autocapitalize: 'characters' })}
    ${field('User ID', 'username', '', { autocomplete: 'username', autocapitalize: 'none', required: true })}
    ${field('Password', 'password', '', { type: 'password', autocomplete: 'current-password', required: true })}
    <div class="error" role="alert">${message}</div><button type="submit" class="btn primary">Sign in</button></form></div>`);
  onSubmit($('form', root), f => api('POST', '/login', f).then(() => f), f => {
    try { localStorage.setItem('itops_org', f.organisation.trim().toUpperCase()); } catch {}
    location.hash = '';
    return start();
  });
}

const newPassword = html`${field('New password', 'next', '', { type: 'password', autocomplete: 'new-password', required: true, minlength: 12, hint: 'At least 12 characters. Three or four unrelated words work well.' })}
  ${field('New password again', 'again', '', { type: 'password', autocomplete: 'new-password', required: true })}`;
const passwordFields = html`${field('Current password', 'current', '', { type: 'password', autocomplete: 'current-password', required: true })}${newPassword}`;
const sendPassword = f => { if (f.next !== f.again) throw new Error('The two new passwords are not the same.'); return api('POST', '/password', { current: f.current, next: f.next }); };

function firstPassword() {
  show(root, html`<div class="signin"><form><div><h1>Choose your password</h1><p class="sub">You signed in with a temporary password.</p></div>${passwordFields}
    <div class="error" role="alert"></div><button type="submit" class="btn primary">Save and continue</button></form></div>`);
  onSubmit($('form', root), async f => sendPassword(f), start);
}

function firstUse() {
  show(root, html`<div class="signin"><form><div><h1>Set up the console</h1><p class="sub">Create the platform administrator, who adds the hotels.</p></div>
    ${field('Setup code', 'code', '', { type: 'password', autocomplete: 'off', required: true, hint: 'The SETUP_CODE you saved in Cloudflare.' })}
    ${field('Your name', 'displayName', '', { autocomplete: 'name', required: true })}${field('User ID', 'username', '', { autocomplete: 'username', autocapitalize: 'none', required: true })}${newPassword}
    <div class="error" role="alert"></div><button type="submit" class="btn primary">Create administrator</button></form></div>`);
  onSubmit($('form', root), async f => { if (f.next !== f.again) throw new Error('The two new passwords are not the same.'); return api('POST', '/setup', f); }, start);
}

async function start() {
  try { state.me = await api('GET', '/me'); } catch (e) {
    if (e.status !== 401) return signIn(e.message);
    return (await api('GET', '/setup').catch(() => ({}))).needed ? firstUse() : signIn();
  }
  if (state.me.mustChangePassword) return firstPassword();
  if (state.me.organisation) await loadBranches();
  frame();
  await route();
}

export async function loadBranches() {
  if (state.branches.length === 1) state.branchId = '';               // it was the only choice, not the person's choice
  state.branches = (await api('GET', '/branches')).filter(b => b.active);
  if (!state.branches.some(b => b.id === state.branchId)) state.branchId = '';
  if (state.branches.length === 1) state.branchId = state.branches[0].id;
  if ($('.shell')) frame();
}

function frame() {
  const { me } = state, org = me.organisation;
  show(root, html`<div class="shell"><aside class="side"><div class="side-brand">IT Operations Console<span>${org ? org.name : 'Platform administration'}</span></div>
    <nav>${Object.entries(PAGES).filter(([, p]) => p[2].includes(me.role)).map(([key, p]) => html`<a href="#${key}">${p[0]}</a>`)}</nav>
    <div class="side-foot"><span>Signed in as <b>${me.displayName}</b></span><button data-act="theme">Light / dark</button><button data-act="password">Change password</button><button data-act="out">Sign out</button><span>Developed by Nishad VP</span></div></aside>
    <main><div class="top"><button class="btn menu">Menu</button>${state.branches.length > 1 && html`<label id="branch-pick"><span>Branch</span><select>${options([['', 'All branches'], ...state.branches.map(b => [b.id, b.name])], state.branchId)}</select></label>`}</div><div id="page"></div></main></div>`);
  $('#branch-pick select')?.addEventListener('change', e => { state.branchId = e.target.value; route(); });
  $('.menu').addEventListener('click', e => { e.stopPropagation(); $('.side').classList.toggle('open'); });
  $('main').addEventListener('click', () => $('.side').classList.remove('open'));
  $('.side-foot').addEventListener('click', async e => {
    const act = e.target.dataset.act;
    if (act === 'theme') theme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
    if (act === 'password') dialog({ title: 'Change password', body: html`<div class="stack">${passwordFields}</div>`, send: async f => sendPassword(f), done: () => toast('Password changed. Other devices were signed out.') });
    if (act === 'out') { try { await api('POST', '/logout', {}); } catch {} state.me = null; state.branches = []; state.branchId = ''; signIn(); }
  });
  mark();
}

const current = () => { const k = location.hash.slice(1); return PAGES[k]?.[2].includes(state.me.role) ? k : Object.keys(PAGES).find(p => PAGES[p][2].includes(state.me.role)); };
function mark() {
  for (const a of document.querySelectorAll('.side nav a')) { if (a.hash === '#' + current()) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current'); }
  if ($('#branch-pick')) $('#branch-pick').hidden = !PAGES[current()][3];
}

let turn = 0;
export async function route() {
  if (!state.me) return;
  const key = current(), mine = ++turn;
  mark(); $('.side')?.classList.remove('open');
  // Each screen draws into its own element, so a slow answer for an old screen cannot replace a newer one.
  const page = document.createElement('div');
  try { await PAGES[key][1](page); }
  catch (e) { if (!state.me) return; show(page, html`<div class="error" role="alert">${e.message}</div>`); }
  if (mine === turn && $('#page')) $('#page').replaceChildren(page);
}
addEventListener('hashchange', route);
start();

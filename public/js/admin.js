import { $, api, dialog, field, fmtTime, html, pill, select, show, showSecret, toast } from './ui.js';
import { loadBranches, route, state } from './main.js';

const head = (title, text, button) => html`<div class="head"><div><h1>${title}</h1><p>${text}</p></div>${button && html`<div class="actions"><button class="btn primary" id="add">${button}</button></div>`}</div>`;
const table = (heads, rows, empty) => html`<div class="panel">${rows.length ? html`<div class="scroll"><table><thead><tr>${heads.map(h => html`<th>${h}</th>`)}</tr></thead><tbody>${rows}</tbody></table></div>` : html`<div class="empty">${empty}</div>`}</div>`;
const edit = id => html`<button class="btn small" data-id="${id}">Edit</button>`;
const wire = (page, attr, fn) => { for (const b of page.querySelectorAll(`[data-${attr}]`)) b.addEventListener('click', () => fn(b.dataset[attr])); };
const onOff = (active, off = 'Switched off') => active ? pill('ok', 'Active') : pill('', off);
const activeBox = (active, label) => html`<label class="check wide"><input type="checkbox" name="active"${active && html` checked`}> ${label}</label>`;

/* ---------- organisations: platform administrator only ---------- */
const KINDS = [['chain', 'Hotel chain, several branches'], ['standalone', 'Standalone hotel, one branch']];
export async function organisations(page) {
  const rows = await api('GET', '/platform/organisations');
  show(page, html`${head('Organisations', 'Each hotel chain or standalone hotel has its own users and records.', 'Add organisation')}
    ${table(['Organisation', 'ID', 'Type', 'Branches', 'Users', 'Status', ''], rows.map(o => html`<tr><td><b>${o.name}</b></td><td class="mono">${o.code}</td><td>${o.kind === 'chain' ? 'Chain' : 'Standalone'}</td><td>${o.branches}</td><td>${o.users}</td><td>${onOff(o.active, 'Suspended')}</td><td class="end">${edit(o.id)}</td></tr>`), 'No organisations yet. Add the first hotel chain or standalone hotel.')}`);
  $('#add', page).addEventListener('click', () => dialog({
    title: 'Add organisation', submit: 'Create',
    body: html`<div class="grid">${select('Type', 'kind', KINDS, 'chain', { wide: true })}${field('Organisation name', 'name', '', { required: true })}
      ${field('Organisation ID', 'code', '', { required: true, hint: 'Users type this when they sign in, for example SEAVIEW.' })}
      ${field('First branch name', 'branchName', '', { wide: true, hint: 'Leave empty to use the organisation name.' })}
      ${field('Administrator name', 'adminName', '', { required: true })}${field('Administrator user ID', 'adminUsername', '', { required: true, autocomplete: 'off' })}</div>`,
    send: f => api('POST', '/platform/organisations', f),
    done: r => showSecret('Organisation created', `Give these to the administrator. Organisation ID: ${r.code}. User ID: ${r.username}. Temporary password:`, r.temporaryPassword, route)
  }));
  wire(page, 'id', id => {
    const o = rows.find(x => x.id === id);
    const form = dialog({
      title: o.name,
      body: html`<div class="grid">${field('Organisation name', 'name', o.name, { required: true })}${select('Type', 'kind', KINDS, o.kind)}${activeBox(o.active, 'Active. Clear this to stop all of its users and agents.')}
        <div class="wide stack"><span class="sub">Administrators</span>${o.admins.map(a => html`<div class="panel-head"><span>${a.displayName} <span class="mono sub">${a.username}</span></span><button type="button" class="btn small" data-reset="${a.id}">Reset password</button></div>`)}</div></div>`,
      send: f => api('PATCH', '/platform/organisations/' + id, { name: f.name, kind: f.kind, active: f.active === 'on' }),
      done: () => { toast('Organisation saved'); return route(); }
    });
    wire(form, 'reset', async uid => {
      if (!confirm('Give this administrator a new temporary password?')) return;
      try { showSecret('New temporary password', 'The old password no longer works.', (await api('POST', `/platform/organisations/${id}/admins/${uid}/reset-password`, {})).temporaryPassword); } catch (e) { $('.error', form).textContent = e.message; }
    });
  });
}

/* ---------- branches ---------- */
export async function branches(page) {
  const rows = await api('GET', '/branches'), chain = state.me.organisation.kind === 'chain';
  show(page, html`${head('Branches', chain ? 'The hotels in your group.' : 'A standalone hotel has one branch.', chain && 'Add branch')}
    ${table(['Branch', 'Code', 'City', 'Country', 'Currency', 'Status', ''], rows.map(b => html`<tr><td><b>${b.name}</b></td><td class="mono">${b.code}</td><td>${b.city || '—'}</td><td>${b.country || '—'}</td><td>${b.currency}</td><td>${onOff(b.active)}</td><td class="end">${edit(b.id)}</td></tr>`), 'No branches yet.')}`);
  const open = b => dialog({
    title: b ? b.name : 'Add branch',
    body: html`<div class="grid">${field('Branch name', 'name', b?.name, { required: true })}${field('Branch code', 'code', b?.code, { required: true, hint: 'A short code, for example KWI-01.' })}${field('City', 'city', b?.city)}${field('Country', 'country', b?.country)}
      ${field('Currency', 'currency', b?.currency ?? 'KWD', { maxlength: 3 })}${b && activeBox(b.active, 'Active. Clear this to hide the branch and stop its agents. Its records are kept.')}</div>`,
    send: f => b ? api('PUT', '/branches/' + b.id, { ...f, active: f.active === 'on' }) : api('POST', '/branches', f),
    done: async () => { toast('Branch saved'); await loadBranches(); await route(); }
  });
  $('#add', page)?.addEventListener('click', () => open(null));
  wire(page, 'id', id => open(rows.find(b => b.id === id)));
}

/* ---------- users ---------- */
const ROLES = [['org_admin', 'Administrator: everything, in every branch'], ['manager', 'Manager: edit, delete, import and agent keys'], ['technician', 'Technician: add and edit records'], ['viewer', 'Viewer: read only']];
const roleName = r => ROLES.find(x => x[0] === r)[1].split(':')[0];
export async function users(page) {
  const rows = await api('GET', '/users'), names = Object.fromEntries((await api('GET', '/branches')).map(b => [b.id, b.name]));
  show(page, html`${head('Users', `Everyone signs in with the organisation ID ${state.me.organisation.code} and their own user ID and password.`, 'Add user')}
    ${table(['Name', 'User ID', 'Role', 'Branches', 'Last sign-in', 'Status', ''], rows.map(u => html`<tr><td><b>${u.displayName}</b></td><td class="mono">${u.username}</td><td>${roleName(u.role)}</td><td>${u.allBranches ? 'All branches' : u.branchIds.map(i => names[i]).join(', ')}</td><td>${fmtTime(u.lastLoginAt)}</td><td>${onOff(u.active)}</td><td class="end">${edit(u.id)}</td></tr>`), 'No users yet.')}`);
  const open = u => {
    const form = dialog({
      title: u ? u.displayName : 'Add user', danger: u && u.id !== state.me.id && 'Reset password',
      body: html`<div class="grid">${field('Name', 'displayName', u?.displayName, { required: true })}${u ? field('User ID', '', u.username, { disabled: true }) : field('User ID', 'username', '', { required: true, autocomplete: 'off', hint: 'For example ahmed.k or an email address.' })}
        ${select('Role', 'role', ROLES, u?.role ?? 'technician', { wide: true })}
        <fieldset class="checks wide" id="scope"><legend>Branches</legend><label class="check"><input type="checkbox" name="allBranches"${u?.allBranches && html` checked`}> All branches, including new ones</label>
          ${state.branches.map(b => html`<label class="check"><input type="checkbox" name="branch" value="${b.id}"${(u ? u.branchIds.includes(b.id) : state.branches.length === 1) && html` checked`}> ${b.name}</label>`)}</fieldset>
        ${u && activeBox(u.active, 'Active. Clear this to stop the user from signing in.')}</div>`,
      send: f => {
        const body = { displayName: f.displayName, username: f.username, role: f.role, allBranches: f.allBranches === 'on', branchIds: [...form.querySelectorAll('[name=branch]:checked')].map(x => x.value), active: f.active === 'on' };
        return u ? api('PUT', '/users/' + u.id, body) : api('POST', '/users', body);
      },
      done: r => u ? (toast('User saved'), route()) : showSecret('User added', `Give these to the user. Organisation ID: ${state.me.organisation.code}. User ID: ${r.username}. Temporary password:`, r.temporaryPassword, route),
      onDanger: async () => {
        if (!confirm('Give this user a new temporary password?')) return false;
        const r = await api('POST', `/users/${u.id}/reset-password`, {});
        showSecret('New temporary password', 'The old password no longer works.', r.temporaryPassword);
        return false;
      }
    });
    const role = form.elements.role, scope = () => { $('#scope', form).hidden = role.value === 'org_admin'; };
    role.addEventListener('change', scope); scope();
  };
  $('#add', page).addEventListener('click', () => open(null));
  wire(page, 'id', id => open(rows.find(u => u.id === id)));
}

/* ---------- agent keys ---------- */
export async function keys(page) {
  const rows = await api('GET', '/agent-keys');
  show(page, html`${head('Agent keys', 'A key lets one monitoring agent or network collector report for one branch. It cannot read any records.', 'Create key')}
    ${table(['Name', 'Branch', 'Key', 'Created', 'Last used', 'Status', ''], rows.map(k => html`<tr><td><b>${k.name}</b></td><td>${k.branchName}</td><td class="mono">${k.hint}</td><td>${fmtTime(k.createdAt)}</td><td>${fmtTime(k.lastUsedAt)}</td><td>${onOff(!k.revokedAt)}</td><td class="end">${!k.revokedAt && html`<button class="btn small danger" data-off="${k.id}">Switch off</button>`}</td></tr>`), 'No keys yet.')}`);
  $('#add', page).addEventListener('click', () => dialog({
    title: 'Create agent key', submit: 'Create',
    body: html`<div class="grid">${select('Branch', 'branchId', state.branches.map(b => [b.id, b.name]), state.branchId, { wide: true })}${field('Name', 'name', '', { wide: true, required: true, hint: 'Where it will run, for example Server room collector.' })}</div>`,
    send: f => api('POST', '/agent-keys', f), done: r => showSecret('Agent key', 'Enter this key in the agent or collector.', r.key, route)
  }));
  wire(page, 'off', async id => {
    if (!confirm(`Switch off "${rows.find(k => k.id === id).name}"? Whatever uses this key stops reporting. This cannot be undone.`)) return;
    try { await api('DELETE', '/agent-keys/' + id); route(); } catch (e) { toast(e.message); }
  });
}

/* ---------- audit log ---------- */
function detail(d) {
  if (d.changes) return Object.entries(d.changes).map(([k, [from, to]]) => html`<div>${k.replaceAll('_', ' ')}: ${from ?? '' ? from : '(empty)'} → ${to ?? '' ? to : '(empty)'}</div>`);
  if (d.assets) return `${d.assets.added} assets and ${d.vlans.added} VLANs added, ${d.assets.updated + d.vlans.updated} overwritten`;
  return d.role ? roleName(d.role) : '';
}
export async function audit(page) {
  let rows = await api('GET', '/audit');
  const draw = more => {
    show(page, html`${head('Audit log', 'Who changed what. Entries cannot be edited here.')}
      ${table(['Time', 'User', 'Action', 'Record', 'Branch', 'Details'], rows.map(l => html`<tr><td>${fmtTime(l.at)}</td><td>${l.userName}</td><td>${l.action}</td><td>${l.record}</td><td>${l.branchName || '—'}</td><td class="sub">${detail(l.detail)}</td></tr>`), 'Nothing yet.')}${more && html`<button class="btn" id="more">Show older</button>`}`);
    $('#more', page)?.addEventListener('click', async () => {
      try { const next = await api('GET', '/audit?before=' + rows.at(-1).id); rows = rows.concat(next); draw(next.length === 100); } catch (e) { toast(e.message); }
    });
  };
  draw(rows.length === 100);
}

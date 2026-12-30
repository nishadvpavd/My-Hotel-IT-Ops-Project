import { $, ago, api, area, dialog, field, fmtDate, fmtTime, html, options, pill, select, show, suggest, toast } from './ui.js';
import { route, state } from './main.js';

const CATEGORIES = ['Desktop', 'Laptop', 'Printer', 'Server', 'Network - Firewall', 'Network - Switch', 'Network - AP', 'IP Phone', 'Voice / CUCM', 'PMS / POS', 'Tablet', 'UPS', 'Peripheral', 'Guest Room - IPTV', 'Guest Room - Door Lock', 'Kiosk / Signage', 'CCTV', 'Software License', 'Other'];
const STATUSES = ['Active', 'In Stock', 'In Repair', 'Spare', 'Retired', 'Disposed', 'Lost / Stolen'];
const DEPARTMENTS = ['Front Office', 'F&B', 'Housekeeping', 'Engineering', 'Finance', 'Sales', 'HR', 'IT', 'Security', 'Banquet', 'Kitchen', 'Back Office', 'Server Room'];
const TYPES = [['Hardware', 'Hardware'], ['Software', 'Applications & services'], ['Licence', 'Licences'], ['Virtual', 'Virtual servers']];
const merge = (a, b) => [...new Set([...a, ...b])];
const can = { edit: () => state.me.role !== 'viewer', manage: () => ['org_admin', 'manager'].includes(state.me.role) };
const allBranches = () => state.branches.length > 1 && !state.branchId;
const branchField = () => state.branches.length > 1 && select('Branch', 'branchId', [...(state.branchId ? [] : [['', 'Choose a branch']]), ...state.branches.map(b => [b.id, b.name])], state.branchId, { wide: true });
const withBranch = f => { const branchId = f.branchId ?? state.branches[0]?.id; if (!branchId) throw new Error('Choose a branch.'); return { ...f, branchId }; };
const head = (title, text, buttons) => html`<div class="head"><div><h1>${title}</h1><p>${text}</p></div><div class="actions">${buttons}</div></div>`;

/* ---------- overview ---------- */
export async function overview(page) {
  const [rows, alerts] = await Promise.all([api('GET', '/overview'), api('GET', '/alerts')]), sum = k => rows.reduce((t, r) => t + r[k], 0);
  const stat = (n, label, kind) => html`<div class="stat ${n ? kind : ''}"><b>${n.toLocaleString('en')}</b><span>${label}</span></div>`;
  show(page, html`${head('Overview', rows.length > 1 ? `${rows.length} branches you can see.` : rows[0]?.name ?? 'No branch yet.')}
    <div class="stats">${stat(alerts.filter(a => a.level === 'crit').length, 'High alerts', 'crit')}${stat(alerts.filter(a => a.level === 'warn').length, 'Warnings', 'warn')}
      ${stat(sum('unreachable') + sum('silent'), 'Devices without connection', 'crit')}${stat(sum('online'), 'Devices online')}
      ${stat(sum('warrantySoon'), 'Warranties ending in 60 days', 'warn')}${stat(sum('assets'), 'Assets in service')}</div>
    ${sum('devices') > 0 && html`<div class="panel"><div class="panel-head"><h2>Alerts now</h2><span class="sub">Checked at ${new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}, updates every minute</span></div>
      ${!alerts.length ? html`<div class="empty">Nothing is wrong with the monitored devices.</div>` : html`<div class="scroll"><table><thead><tr><th>Level</th><th>Device</th><th>Branch</th><th>What is wrong</th><th>Last report</th></tr></thead>
      <tbody>${alerts.slice(0, 100).map(a => html`<tr><td>${pill(a.level, LEVEL[a.level])}</td><td><b>${a.name}</b><div class="sub">${a.kind}</div></td><td>${a.branchName}</td><td>${a.text}</td><td title="${fmtTime(a.lastReportAt)}">${ago(a.lastReportAt)}</td></tr>`)}</tbody></table></div>`}
      ${alerts.length > 100 && html`<p class="panel-body sub">The first 100 of ${alerts.length} are shown. Monitored devices shows them all.</p>`}</div>`}
    <div class="panel"><div class="scroll"><table><thead><tr><th>Branch</th><th class="num">Assets</th><th class="num">VLANs</th><th class="num">Warranty ending</th><th class="num">Warranty ended</th><th>Monitored devices</th></tr></thead>
    <tbody>${rows.map(r => html`<tr><td><button class="link" data-id="${r.id}">${r.name}</button><div class="sub">${[r.code, r.city].filter(Boolean).join(' · ')}</div></td>
      <td class="num">${r.assets}</td><td class="num">${r.vlans}</td><td class="num">${r.warrantySoon}</td><td class="num">${r.warrantyEnded}</td>
      <td>${!r.devices && html`<span class="sub">None yet</span>`} ${r.unreachable > 0 && pill('crit', `${r.unreachable} not reachable`)} ${r.silent > 0 && pill('warn', `${r.silent} not reporting`)} ${r.online > 0 && pill('ok', `${r.online} online`)} ${r.off > 0 && pill('', `${r.off} switched off`)}</td></tr>`)}</tbody></table></div></div>`);
  for (const b of page.querySelectorAll('[data-id]')) b.addEventListener('click', () => {
    state.branchId = b.dataset.id;
    if ($('#branch-pick select')) $('#branch-pick select').value = b.dataset.id;
    location.hash = 'assets';
  });
  // The timer ends with this page: it only renews a page that is still on the screen, and that page starts its own.
  const again = () => setTimeout(() => { if (!page.isConnected) return; if (document.hidden || $('#dialog').open) again(); else route(); }, 60_000);
  again();
}

/* ---------- assets ---------- */
const view = { type: 'Hardware', q: '', category: '', status: '', page: 0 };
const statusPill = s => pill({ Active: 'ok', 'In Repair': 'warn', 'Lost / Stolen': 'crit' }[s] || '', s);
function warranty(d) {
  if (!d) return '—';
  const days = Math.round((new Date(d) - new Date(new Date().toDateString())) / 86400000);
  return html`${fmtDate(d)} ${days < 0 ? pill('crit', 'Ended') : days <= 60 && pill('warn', `${days} days`)}`;
}

export async function assets(page) {
  const choices = await api('GET', '/asset-choices');
  const categories = merge(CATEGORIES, choices.category), statuses = merge(STATUSES, choices.status), departments = merge(DEPARTMENTS, choices.department);
  if (!categories.includes(view.category)) view.category = '';
  view.page = 0;
  show(page, html`${head('IT assets', 'Hardware, software and licences.', can.edit() && html`<button class="btn primary" id="add">Add asset</button>`)}
    <div class="tabs">${TYPES.map(([t, l]) => html`<button data-type="${t}" aria-pressed="${t === view.type}">${l}</button>`)}</div>
    <div class="panel"><div class="panel-head"><div class="filters"><input type="search" placeholder="Search name, tag, serial, IP…" aria-label="Search assets" value="${view.q}">
      <select id="cat" aria-label="Category">${options([['', 'All categories'], ...categories], view.category)}</select>
      <select id="stat" aria-label="Status">${options([['', 'In service'], ['all', 'Every status'], ...statuses], view.status)}</select></div><span class="sub" id="count"></span></div><div id="list"></div></div>`);
  let latest = 0;
  const load = async () => {
    const mine = ++latest;
    const q = new URLSearchParams({ type: view.type, q: view.q, category: view.category, status: view.status, page: view.page, branchId: state.branchId });
    let r;
    try { r = await api('GET', '/assets?' + q); } catch (e) { if (mine === latest) show($('#list', page), html`<div class="error">${e.message}</div>`); return; }
    if (mine !== latest) return;
    if (!r.rows.length && view.page > 0) { view.page--; return load(); }
    const hw = view.type === 'Hardware' || view.type === 'Virtual';
    $('#count', page).textContent = r.total === 1 ? '1 record' : `${r.total.toLocaleString('en')} records`;
    show($('#list', page), !r.rows.length ? html`<div class="empty">No assets match. ${can.manage() && 'You can add one, or bring in your records on the Import page.'}</div>` : html`
      <div class="scroll"><table><thead><tr><th>Name</th>${allBranches() && html`<th>Branch</th>`}<th>Category</th>${hw ? html`<th>Serial no.</th><th>IP address</th><th>Location</th>` : html`<th>Vendor</th><th>Version</th>`}<th>Department</th><th>Status</th><th>${hw ? 'Warranty' : 'Renewal'}</th></tr></thead>
      <tbody>${r.rows.map(a => html`<tr><td><button class="link" data-id="${a.id}">${a.name}</button><div class="sub mono">${a.assetTag}</div></td>${allBranches() && html`<td>${a.branchName}</td>`}
        <td>${a.category}<div class="sub">${a.subcategory}</div></td>${hw ? html`<td class="mono">${a.serial || '—'}</td><td class="mono">${a.ip || '—'}${a.vlan && html`<div class="sub">VLAN ${a.vlan.vid}</div>`}</td><td>${a.location || '—'}${a.floor && html`<div class="sub">Floor ${a.floor}</div>`}</td>`
          : html`<td>${a.vendor || '—'}</td><td>${a.version || '—'}</td>`}
        <td>${a.department || '—'}</td><td>${statusPill(a.status)}</td><td>${warranty(a.warrantyEnd)}</td></tr>`)}</tbody></table></div>
      ${r.total > r.pageSize && html`<div class="pager"><button class="btn small" data-go="-1" ${view.page === 0 && html`disabled`}>Previous</button><span>Page ${view.page + 1} of ${Math.ceil(r.total / r.pageSize)}</span><button class="btn small" data-go="1" ${(view.page + 1) * r.pageSize >= r.total && html`disabled`}>Next</button></div>`}`);
    for (const b of page.querySelectorAll('[data-id]')) b.addEventListener('click', () => assetDialog(r.rows.find(a => a.id === b.dataset.id), { categories, statuses, departments }, load));
    for (const b of page.querySelectorAll('[data-go]')) b.addEventListener('click', () => { view.page += +b.dataset.go; load(); });
  };
  const filter = (key, value) => { view[key] = value; view.page = 0; load(); };
  let timer;
  $('input[type=search]', page).addEventListener('input', e => { clearTimeout(timer); timer = setTimeout(() => filter('q', e.target.value.trim()), 250); });
  $('#cat', page).addEventListener('change', e => filter('category', e.target.value));
  $('#stat', page).addEventListener('change', e => filter('status', e.target.value));
  for (const b of page.querySelectorAll('[data-type]')) b.addEventListener('click', () => {
    for (const o of page.querySelectorAll('[data-type]')) o.setAttribute('aria-pressed', o === b);
    filter('type', b.dataset.type);
  });
  $('#add', page)?.addEventListener('click', () => assetDialog(null, { categories, statuses, departments }, load));
  await load();
}

function assetDialog(a, lists, reload) {
  const x = a || { type: view.type, status: 'Active', category: '', qty: 1, specs: [] };
  const only = (types, content) => html`<div data-types="${types}" class="grid wide">${content}</div>`;
  const form = dialog({
    title: a ? a.name : 'Add asset', submit: 'Save', danger: a && can.manage() && 'Delete',
    body: html`${a && html`<p class="sub">${a.branchName} · last changed ${fmtTime(a.updatedAt)}</p><br>`}<div class="grid">${!a && branchField()}
      ${field('Name', 'name', x.name, { wide: true, required: true })}
      ${select('Section', 'type', TYPES, x.type)}${select('Status', 'status', merge(lists.statuses, [x.status]), x.status)}
      ${field('Category', 'category', x.category, { list: 'cats' })}${field('Sub-category', 'subcategory', x.subcategory)}
      ${field('Department', 'department', x.department, { list: 'depts' })}${field('Assigned to', 'assignedTo', x.assignedTo)}
      ${only('Hardware Virtual', html`${field('IP address', 'ip', x.ip, { placeholder: '10.10.20.21' })}${field('Location', 'location', x.location)}`)}
      ${only('Hardware', html`${field('Asset tag', 'assetTag', x.assetTag)}${field('Serial no.', 'serial', x.serial)}${field('Manufacturer', 'manufacturer', x.manufacturer)}${field('Model', 'model', x.model)}
        ${field('Floor', 'floor', x.floor)}${field('Quantity', 'qty', x.qty, { type: 'number', min: 1 })}`)}
      ${only('Hardware Virtual', html`${field('Operating system', 'os', x.os)}${field('CPU cores', 'vcpu', x.vcpu)}${field('RAM (GB)', 'ramGb', x.ramGb)}${field('Storage (GB)', 'diskGb', x.diskGb)}`)}
      ${only('Software Licence', html`${field('Vendor', 'vendor', x.vendor)}${field('Version', 'version', x.version)}${field('Seats', 'seats', x.seats)}${field('Seats in use', 'seatsUsed', x.seatsUsed)}`)}
      ${field('Purchase date', 'purchaseDate', x.purchaseDate, { type: 'date' })}${field('Warranty / renewal date', 'warrantyEnd', x.warrantyEnd, { type: 'date' })}
      ${field('End of vendor support', 'eosDate', x.eosDate, { type: 'date' })}${field('Cost', 'cost', x.cost, { type: 'number', min: 0, step: 'any' })}${field('PO / invoice no.', 'poNumber', x.poNumber)}
      ${area('Notes', 'notes', x.notes)}
      ${x.specs.length > 0 && html`<div class="wide"><span class="sub">Specifications from the old console</span><ul class="plain">${x.specs.map(s => html`<li>${s.k}: ${s.v}</li>`)}</ul></div>`}</div>
      ${suggest('cats', lists.categories)}${suggest('depts', lists.departments)}`,
    send: f => a ? api('PATCH', '/assets/' + a.id, { ...f, recordVersion: a.recordVersion }) : api('POST', '/assets', withBranch(f)),
    done: () => { toast(a ? 'Asset saved' : 'Asset added'); return reload(); },
    onDanger: async () => {
      if (!confirm(`Delete "${a.name}"? For equipment that left service, set its status to Retired or Disposed instead.`)) return false;
      await api('DELETE', '/assets/' + a.id); toast('Asset deleted'); reload();
    }
  });
  // Fields of other sections are hidden but still sent, so changing the section never loses what was recorded.
  const sections = () => { for (const el of form.querySelectorAll('[data-types]')) el.hidden = !el.dataset.types.split(' ').includes(form.elements.type.value); };
  form.elements.type.addEventListener('change', sections); sections();
  if (!can.edit()) readOnly(form);
}
function readOnly(form) {
  for (const el of form.querySelectorAll('input,select,textarea')) el.disabled = true;
  $('[type=submit]', form).remove(); $('[data-cancel]', form).textContent = 'Close';
}

/* ---------- VLANs ---------- */
export async function vlans(page) {
  const rows = await api('GET', '/vlans?' + new URLSearchParams({ branchId: state.branchId }));
  show(page, html`${head('VLAN map', 'Network segments per branch. Subnets are checked for overlaps.', can.edit() && html`<button class="btn primary" id="add">Add VLAN</button>`)}
    ${!rows.length ? html`<div class="panel empty">No VLANs recorded yet.</div>` : html`<div class="vlans">${rows.map(v => html`<div class="vlan"><span class="pill">VLAN ${v.vid}</span><h3>${v.name}</h3>
      ${allBranches() && html`<span class="sub">${v.branchName}</span>`}<span class="mono">${v.subnet || 'No subnet'}</span>${v.overlaps.length > 0 && pill('crit', `Overlaps VLAN ${v.overlaps.join(', ')}`)}
      <p class="sub">${v.notes}</p><span class="sub">${v.assets === 1 ? '1 asset' : `${v.assets} assets`} in this subnet</span>${can.edit() && html`<div class="actions"><button class="btn small" data-id="${v.id}">Edit</button></div>`}</div>`)}</div>`}`);
  $('#add', page)?.addEventListener('click', () => vlanDialog(null));
  for (const b of page.querySelectorAll('[data-id]')) b.addEventListener('click', () => vlanDialog(rows.find(v => v.id === b.dataset.id)));
}
function vlanDialog(v) {
  dialog({
    title: v ? `VLAN ${v.vid}` : 'Add VLAN', danger: v && can.manage() && 'Delete',
    body: html`<div class="grid">${!v && branchField()}${field('VLAN ID', 'vid', v?.vid, { type: 'number', min: 1, max: 4094, required: true })}${field('Subnet', 'subnet', v?.subnet, { placeholder: '10.10.20.0/24' })}
      ${field('Name / purpose', 'name', v?.name, { wide: true, required: true })}${area('Notes', 'notes', v?.notes)}</div>`,
    send: async f => {
      const save = extra => v ? api('PUT', '/vlans/' + v.id, { ...f, ...extra, recordVersion: v.recordVersion }) : api('POST', '/vlans', { ...withBranch(f), ...extra });
      try { return await save(); }
      catch (e) { if (e.code !== 'confirm') throw e; return confirm(`${e.message}\n\nSave anyway?`) ? save({ confirmed: true }) : false; }
    },
    done: () => { toast('VLAN saved'); return route(); },
    onDanger: async () => { if (!confirm(`Delete VLAN ${v.vid} "${v.name}"?`)) return false; await api('DELETE', '/vlans/' + v.id); toast('VLAN deleted'); route(); }
  });
}

/* ---------- monitored devices ---------- */
const DEVICE = { online: ['ok', 'Online'], unreachable: ['crit', 'Not reachable'], silent: ['warn', 'Not reporting'], off: ['', 'Switched off'] };
const LEVEL = { crit: 'High', warn: 'Warning' };
const usable = n => typeof n === 'number';
const share = (used, total) => total ? Math.round(used / total * 100) : null;
function readings({ disks = [], memory, supplies = [], latencyMs, lossPercent, dropsLastHour }, online) {
  const out = disks.filter(d => d.totalBytes && d.freeBytes !== null).map(d => `${d.name} ${share(d.totalBytes - d.freeBytes, d.totalBytes)}% full`);
  if (memory?.totalBytes && memory.usedBytes !== null) out.push(`RAM ${share(memory.usedBytes, memory.totalBytes)}% used`);
  supplies.filter(s => s.percent !== null).forEach(s => out.push(`${s.name} ${s.percent}% left`));
  if (online && usable(latencyMs)) out.push(`Answers in ${latencyMs < 1 ? 'under 1' : Math.round(latencyMs)} ms`);
  if (online && lossPercent > 0) out.push(`${lossPercent}% of checks lost`);
  if (dropsLastHour > 0) out.push(`Connection lost ${dropsLastHour === 1 ? 'once' : `${dropsLastHour} times`} in the last hour`);
  return out.length ? out.map(x => html`<div>${x}</div>`) : '—';
}
export async function devices(page) {
  const rows = await api('GET', '/devices?' + new URLSearchParams({ branchId: state.branchId }));
  // Devices with the most serious problems come first.
  const weight = d => d.alerts.some(a => a.level === 'crit') ? 0 : d.alerts.length ? 1 : 2, abnormal = rows.filter(d => d.alerts.length).length;
  rows.sort((a, b) => weight(a) - weight(b));
  show(page, html`${head('Monitored devices', 'The latest report from agents and network collectors.', html`${abnormal > 0 && html`<label class="check"><input type="checkbox" id="abnormal"> Only the ${abnormal} with a problem</label>`}${can.manage() && html`<button class="btn" id="list">Device list for a collector</button>`}<button class="btn" id="refresh">Refresh</button>`)}
    <div class="panel">${!rows.length ? html`<div class="empty">No device has reported yet. ${can.manage() && html`Create a key under <a href="#keys">Agent keys</a> for each agent or collector.`}</div>` : html`<div class="scroll"><table>
      <thead><tr><th>Device</th>${allBranches() && html`<th>Branch</th>`}<th>Status</th><th>Address</th><th>Readings</th><th>Last report</th><th>Asset record</th></tr></thead>
      <tbody>${rows.map(d => html`<tr data-abnormal="${d.alerts.length ? 1 : 0}"><td><button class="link" data-open="${d.id}">${d.hostname || d.uid}</button><div class="sub">${[d.kind, d.manufacturer, d.model].filter(Boolean).join(' · ')}</div><div class="sub">${d.os}</div></td>${allBranches() && html`<td>${d.branchName}</td>`}
        <td>${pill(...DEVICE[d.status])}${d.status !== 'online' && html`<div class="sub">${d.lastReachableAt ? 'Last online ' + ago(d.lastReachableAt) : 'Never online'}</div>`}${problems(d)}</td>
        <td class="mono">${d.ip || '—'}<div class="sub mono">${d.mac}</div></td><td>${readings(d.readings, d.status === 'online')}</td><td title="${fmtTime(d.lastReportAt)}">${ago(d.lastReportAt)}</td>
        <td>${d.assetId ? html`${d.assetName}<div class="sub mono">${d.assetTag}</div>` : can.edit() ? html`<button class="btn small" data-add="${d.id}">Add to assets</button>` : 'None'}
          ${can.manage() && d.status !== 'online' && html`<div><button class="btn small" data-remove="${d.id}">Remove</button></div>`}</td></tr>`)}</tbody></table></div>`}</div>`);
  $('#abnormal', page)?.addEventListener('change', e => { for (const tr of page.querySelectorAll('[data-abnormal="0"]')) tr.hidden = e.target.checked; });
  for (const b of page.querySelectorAll('[data-open]')) b.addEventListener('click', () => deviceDetails(rows.find(d => d.id === b.dataset.open)).catch(e => toast(e.message)));
  $('#refresh', page).addEventListener('click', route);
  $('#list', page)?.addEventListener('click', listDialog);
  for (const b of page.querySelectorAll('[data-remove]')) b.addEventListener('click', async () => {
    if (!confirm('Remove this device from monitoring? Its asset record stays. If an agent or collector still reports on it, it comes back.')) return;
    b.disabled = true;
    try { await api('DELETE', '/devices/' + b.dataset.remove); toast('Device removed'); route(); } catch (e) { b.disabled = false; toast(e.message); }
  });
  for (const b of page.querySelectorAll('[data-add]')) b.addEventListener('click', async () => {
    b.disabled = true;
    try { await api('POST', `/devices/${b.dataset.add}/asset`, {}); toast('Asset added'); route(); } catch (e) { b.disabled = false; toast(e.message); }
  });
}

/** Makes the file that tells a collector what to check. */
function listDialog() {
  let form;
  // Networks to watch for unknown devices, from the VLAN map. Nobody but the hotel knows which ones are for guests, so none is chosen in advance.
  const networks = async () => {
    const el = $('#nets', form), branchId = form.elements.branchId?.value ?? state.branches[0]?.id;
    show(el, '');
    if (!branchId) return;
    const list = (await api('GET', '/vlans?' + new URLSearchParams({ branchId }))).filter(v => +v.subnet?.split('/')[1] >= 16 && +v.subnet.split('/')[1] <= 30);
    if ((form.elements.branchId?.value ?? branchId) !== branchId) return;
    show(el, html`<fieldset class="checks"><legend>Also watch these networks for unknown devices</legend>
      ${list.map(v => html`<label class="check"><input type="checkbox" name="net" data-name="${v.name}" data-ip="${v.subnet}"> VLAN ${v.vid}, ${v.name} <span class="sub mono">${v.subnet}</span></label>`)}
      <p class="sub">${list.length ? 'Choose staff and equipment networks. Leave guest networks out, because every guest’s phone there is unknown.' : 'Add your networks with their subnets on the VLAN map first.'}</p></fieldset>`);
  };
  dialog({
    title: 'Device list for a collector', submit: 'Download',
    body: html`<div class="stack"><p>A collector is the monitoring agent on one PC or server in the branch that is always on. It checks the connection of printers, switches, access points, phones, cameras and other devices, and reads printer toner.</p>
      <p>The list holds the assets in service that have an IP address. You can add or remove lines in Excel. Put it in the same folder as itops-agent.exe on that PC and open the program.</p>
      <div class="grid">${branchField()}</div><div id="nets"></div></div>`,
    ready: f => { form = f; f.elements.branchId?.addEventListener('change', networks); networks(); },
    send: async f => {
      const { branchId } = withBranch(f), chosen = [...form.querySelectorAll('[name=net]:checked')].map(x => x.dataset), rows = await api('GET', '/device-list?' + new URLSearchParams({ branchId }));
      if (!rows.length && !chosen.length) throw new Error('No asset of this branch has an IP address yet. Add the addresses under Assets first.');
      // A name that starts like a formula would be run by Excel.
      const cell = x => `"${String(x).replace(/^[=+\-@\s]+/, '').replaceAll('"', '""')}"`;
      const lines = [...rows, ...chosen.map(n => ({ id: '', name: n.name, type: 'network', ip: n.ip }))];
      const text = ['id,name,type,ip,port', ...lines.map(r => [r.id, r.name.slice(0, 90), r.type, r.ip, ''].map(cell).join(','))].join('\r\n') + '\r\n';
      const link = document.createElement('a');
      link.href = URL.createObjectURL(new Blob(['\ufeff' + text], { type: 'text/csv' }));
      link.download = `itops-devices-${state.branches.find(b => b.id === branchId).code.toLowerCase()}.csv`;
      link.click(); setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
      return [`${rows.length} ${rows.length === 1 ? 'device' : 'devices'}`, chosen.length && `${chosen.length} ${chosen.length === 1 ? 'network' : 'networks'}`].filter(Boolean).join(' and ');
    },
    done: what => toast(`${what} in the list`)
  });
}

const problems = d => {
  const list = d.alerts.filter(a => a.code !== 'connection');
  return html`${list.slice(0, 4).map(a => html`<div>${pill(a.level + ' long', a.text)}</div>`)}${list.length > 4 && html`<div class="sub">and ${list.length - 4} more</div>`}`;
};
const yes = (x, good, bad) => x === undefined || x === null ? 'Not known' : x ? good : bad;
function condition({ system: s, uptimeSeconds, cpuPercent, disks = [] }) {
  const n = (x, unit) => x === undefined || x === null ? 'Not known' : `${x}${unit}`, list = x => !x ? 'Not known' : x.length ? x.join(', ') : 'None';
  const heat = disks.filter(d => d.temperatureC || d.wearPercent).map(d => `${d.name} ${[d.temperatureC && `${d.temperatureC} °C`, d.wearPercent && `${d.wearPercent}% worn`].filter(Boolean).join(', ')}`);
  return [['Processor', n(cpuPercent, '% busy')], ['Running for', uptimeSeconds ? `${Math.floor(uptimeSeconds / 86400)} days ${Math.floor(uptimeSeconds % 86400 / 3600)} hours` : 'Not known'],
    ['Disk health', disks.some(d => d.health) ? disks.filter(d => d.health).map(d => `${d.name} ${d.health}`).join(', ') : 'Not known'], ...(heat.length ? [['Disk temperature and wear', heat.join('; ')]] : []),
    ...(!s ? [] : [['Antivirus', s.antivirus ? `${s.antivirus.name}: ${s.antivirus.enabled ? 'on' : 'switched off'}${s.antivirus.enabled && s.antivirus.upToDate === false ? ', out of date' : ''}` : 'Not known'],
      ['Firewall', yes(s.firewallOff && !s.firewallOff.length, 'On', `Off for ${s.firewallOff?.join(', ')}`)], ['Security updates missing', n(s.missingUpdates, '')], ['Last search for updates', s.updateCheckDays === 0 ? 'Today' : n(s.updateCheckDays, ' days ago')],
      ['Restart needed', yes(s.restartPending, 'Yes', 'No')], ['Stopped services', list(s.stoppedServices)], ['Unexpected restarts, 7 days', n(s.unexpectedRestarts7d, '')],
      ['Disk errors, 24 hours', n(s.diskErrors24h, '')], ['Hardware errors, 24 hours', n(s.hardwareErrors24h, '')]])];
}
async function deviceDetails(d) {
  const software = await api('GET', `/devices/${d.id}/software`);
  const table = (kind, title, origin) => { const rows = software.filter(s => s.kind === kind);
    return rows.length > 0 && html`<details><summary>${title} (${rows.length})</summary><div class="scroll"><table><thead><tr><th>Name</th><th>Version</th><th>${origin}</th></tr></thead>
      <tbody>${rows.map(s => html`<tr><td>${s.name}${!s.baseline && html`<div class="sub">Since ${fmtTime(s.firstSeenAt)}</div>`}</td><td>${s.version || '—'}</td><td>${s.origin || '—'}</td></tr>`)}</tbody></table></div></details>`; };
  dialog({ title: d.hostname || d.uid, submit: 'Close', cancel: '', body: html`<div class="stack"><p class="sub">${[d.branchName, d.os, d.inventory.osVersion, d.manufacturer, d.model, d.serial].filter(Boolean).join(' · ')}</p>
    ${d.alerts.length ? html`<ul class="plain">${d.alerts.map(a => html`<li>${pill(a.level, LEVEL[a.level])} ${a.text}</li>`)}</ul>` : html`<p>${pill('ok', 'Normal')} Nothing is wrong with this device.</p>`}
    ${d.source === 'agent' && html`<table><tbody>${condition(d.readings).map(([k, x]) => html`<tr><th>${k}</th><td>${x}</td></tr>`)}</tbody></table>`}
    ${table('program', 'Programs', 'Maker')}${table('service', 'Windows services', 'File')}</div>` });
}

/* ---------- new programs and services ---------- */
const KIND = { program: 'Program', service: 'Service' };
export async function software(page) {
  const { unknown, approved } = await api('GET', '/software?' + new URLSearchParams({ branchId: state.branchId }));
  const what = s => html`<td><b>${s.name}</b><div class="sub">${s.origin}</div></td><td>${KIND[s.kind]}</td>${allBranches() && html`<td>${s.branchName}</td>`}`, where = allBranches() && html`<th>Branch</th>`;
  show(page, html`${head('New software', 'Programs and services that appeared after a computer’s first report. An approval counts for the whole hotel.', can.edit() && unknown.length > 1 && html`<button class="btn" id="all">Approve all ${unknown.length}</button>`)}
    <div class="panel"><div class="panel-head"><h2>Not approved</h2></div>${!unknown.length ? html`<div class="empty">Nothing new has appeared.</div>` : html`<div class="scroll"><table>
      <thead><tr><th>Name</th><th>Type</th>${where}<th>Computers</th><th>First seen</th><th></th></tr></thead>
      <tbody>${unknown.map((s, i) => html`<tr>${what(s)}<td>${s.names.slice(0, 5).join(', ')}${s.computers > 5 && ` and ${s.computers - Math.min(5, s.names.length)} more`}</td><td title="${fmtTime(s.firstSeenAt)}">${ago(s.firstSeenAt)}</td>
        <td>${can.edit() && html`<button class="btn small" data-approve="${i}">Approve</button>`}</td></tr>`)}</tbody></table></div>`}</div>
    ${approved.length > 0 && html`<div class="panel"><div class="panel-head"><h2>Approved</h2></div><div class="scroll"><table><thead><tr><th>Name</th><th>Type</th>${where}<th>Approved by</th><th></th></tr></thead>
      <tbody>${approved.map((s, i) => html`<tr>${what(s)}<td>${s.approvedBy}<div class="sub">${fmtTime(s.approvedAt)}</div></td><td>${can.edit() && html`<button class="btn small" data-withdraw="${i}">Withdraw</button>`}</td></tr>`)}</tbody></table></div></div>`}`);
  const send = async (button, path, list, message) => {
    button.disabled = true;
    try { await api('POST', path, { items: list.map(({ branchId, kind, key }) => ({ branchId, kind, key })) }); toast(message); route(); } catch (e) { button.disabled = false; toast(e.message); }
  };
  for (const b of page.querySelectorAll('[data-approve]')) b.addEventListener('click', () => send(b, '/software/approve', [unknown[b.dataset.approve]], 'Approved for this hotel'));
  for (const b of page.querySelectorAll('[data-withdraw]')) b.addEventListener('click', () => send(b, '/software/withdraw', [approved[b.dataset.withdraw]], 'Approval withdrawn'));
  $('#all', page)?.addEventListener('click', () => dialog({ title: `Approve all ${unknown.length}?`, body: html`<p>Every program and service in this list will count as known in its hotel.</p>`, submit: 'Approve all',
    send: () => api('POST', '/software/approve', { items: unknown.map(({ branchId, kind, key }) => ({ branchId, kind, key })) }), done: route }));
}

/* ---------- unknown devices on the network ---------- */
export async function unknownDevices(page) {
  const { networks, unknown, known } = await api('GET', '/network-devices?' + new URLSearchParams({ branchId: state.branchId }));
  // Phones and laptops can make up an address for each network. It says so in the first byte.
  const made = d => parseInt(d.mac.slice(0, 2), 16) & 2, where = allBranches() && html`<th>Branch</th>`, branch = d => allBranches() && html`<td>${d.branchName}</td>`;
  const what = d => html`<td><b>${d.name || d.ip}</b><div class="sub mono">${d.mac}</div>${made(d) > 0 && html`<div class="sub">Made-up address, usual for phones and laptops on Wi-Fi</div>`}</td>${branch(d)}
    <td class="mono">${d.ip}<div class="sub">${d.network}</div>${d.assetName && html`<div class="sub">Address of asset ${d.assetName}</div>`}</td>`;
  show(page, html`${head('Unknown devices', 'Devices that appeared on a watched network and that nobody approved. An approval counts for that hotel.', can.edit() && unknown.length > 1 && html`<button class="btn" id="all">Approve all ${unknown.length}</button>`)}
    <div class="panel"><div class="panel-head"><h2>Not approved</h2></div>${!unknown.length ? html`<div class="empty">${networks.length ? 'No unknown device has appeared.' : html`No network is watched yet. ${can.manage() && html`Under <a href="#devices">Monitored devices</a>, open “Device list for a collector” and choose the networks to watch.`}`}</div>` : html`<div class="scroll"><table>
      <thead><tr><th>Device</th>${where}<th>Address</th><th>First seen</th><th>Last seen</th><th></th></tr></thead>
      <tbody>${unknown.map(d => html`<tr>${what(d)}<td title="${fmtTime(d.firstSeenAt)}">${ago(d.firstSeenAt)}</td><td title="${fmtTime(d.lastSeenAt)}">${ago(d.lastSeenAt)}</td>
        <td>${can.edit() && html`<button class="btn small" data-approve="${d.id}">Approve</button>`}</td></tr>`)}</tbody></table></div>`}</div>
    ${networks.length > 0 && html`<div class="panel"><div class="panel-head"><h2>Watched networks</h2></div><div class="scroll"><table><thead><tr><th>Network</th>${where}<th>Devices found</th><th>Last look</th></tr></thead>
      <tbody>${networks.map(n => html`<tr><td><b>${n.name}</b><div class="sub mono">${n.cidr}</div></td>${branch(n)}<td>${n.found}${n.learning && html`<div class="sub">Everything found until ${fmtTime(new Date(+new Date(n.firstSeenAt) + 86400_000))} counts as known</div>`}
        ${n.found === 0 && html`<div class="sub">The PC is not in this network, and no switch or firewall in its device list told it which devices are there</div>`}</td><td title="${fmtTime(n.lastReportAt)}">${ago(n.lastReportAt)}</td></tr>`)}</tbody></table></div></div>`}
    ${known.length > 0 && html`<div class="panel"><div class="panel-head"><h2>Known</h2><span class="sub">Look through this list once, because it holds everything found in the first day</span></div><div class="scroll"><table><thead><tr><th>Device</th>${where}<th>Address</th><th>Known because</th><th>Last seen</th><th></th></tr></thead>
      <tbody>${known.map(d => html`<tr>${what(d)}<td>${d.approvedAt ? html`Approved by ${d.approvedBy}<div class="sub">${fmtTime(d.approvedAt)}</div>` : d.baseline ? 'Found in the first day' : 'It has the agent'}</td><td title="${fmtTime(d.lastSeenAt)}">${ago(d.lastSeenAt)}</td>
        <td>${can.edit() && (d.approvedAt || d.baseline) && html`<button class="btn small" data-withdraw="${d.id}">Not known</button>`}</td></tr>`)}</tbody></table></div></div>`}`);
  const send = async (button, path, id, message) => {
    button.disabled = true;
    try { await api('POST', path, { ids: [id] }); toast(message); route(); } catch (e) { button.disabled = false; toast(e.message); }
  };
  for (const b of page.querySelectorAll('[data-approve]')) b.addEventListener('click', () => send(b, '/network-devices/approve', b.dataset.approve, 'Approved for this hotel'));
  for (const b of page.querySelectorAll('[data-withdraw]')) b.addEventListener('click', () => send(b, '/network-devices/withdraw', b.dataset.withdraw, 'Marked as unknown'));
  const first = unknown.slice(0, 1000);
  $('#all', page)?.addEventListener('click', () => dialog({ title: `Approve all ${first.length}?`, body: html`<p>Every device in this list will count as known in its hotel.</p>`, submit: 'Approve all',
    send: () => api('POST', '/network-devices/approve', { ids: first.map(d => d.id) }), done: route }));
}

/* ---------- import ---------- */
export async function importPage(page) {
  show(page, html`${head('Import from the old console', 'Brings assets and VLANs from the offline console into one branch.')}
    <div class="panel panel-body"><form class="stack"><p>In the old console, open Setup as administrator and use “Export unencrypted backup”. Choose that file here. You will see what it holds before anything is saved. Delete the file afterwards, because anyone can read it.</p>
      <div class="grid">${branchField()}<label class="field wide"><span>Backup file</span><input type="file" name="file" accept=".json,application/json" required></label></div>
      <label class="check"><input type="checkbox" name="updateExisting"> Also overwrite records that were imported before with the values in this file</label>
      <div class="error" role="alert"></div><div><button type="submit" class="btn">Check the file</button></div></form></div><div id="result"></div>`);
  const form = $('form', page), out = $('#result', page), error = $('.error', page);
  const clear = () => { show(out, ''); error.textContent = ''; };
  form.addEventListener('input', clear);
  form.addEventListener('submit', async e => {
    e.preventDefault(); clear();
    const button = $('[type=submit]', form); button.disabled = true;
    try {
      const file = form.elements.file.files[0];
      let data; try { data = JSON.parse(await file.text()); } catch { throw new Error('This file is not a backup from the IT Operations Console.'); }
      const body = withBranch({ branchId: form.elements.branchId?.value, updateExisting: form.elements.updateExisting.checked, data });
      const r = await api('POST', '/import/console', { ...body, preview: true });
      report(out, r, state.branches.find(b => b.id === body.branchId).name);
      $('#go', out)?.addEventListener('click', async b => {
        b.target.disabled = true;
        try { report(out, await api('POST', '/import/console', { ...body, preview: false })); form.reset(); } catch (x) { error.textContent = x.message; b.target.disabled = false; }
      });
    } catch (x) { error.textContent = x.message; } finally { button.disabled = false; }
  });
}
function report(out, r, branch) {
  const line = (name, c) => html`<tr><td>${name}</td><td class="num">${c.added}</td><td class="num">${c.updated}</td><td class="num">${c.unchanged}</td><td class="num">${c.skipped}</td></tr>`;
  const any = r.assets.added + r.assets.updated + r.vlans.added + r.vlans.updated;
  show(out, html`<div class="panel"><div class="panel-head"><h2>${r.preview ? `What will be imported into ${branch}` : 'Import finished'}</h2>${r.preview && any > 0 && html`<button class="btn primary" id="go">Import now</button>`}</div>
    <div class="scroll"><table><thead><tr><th></th><th class="num">New</th><th class="num">Overwritten</th><th class="num">Already here</th><th class="num">Skipped</th></tr></thead><tbody>${line('Assets', r.assets)}${line('VLANs', r.vlans)}</tbody></table></div>
    <div class="panel-body stack">${r.licenceKeysLeftOut > 0 && html`<p class="note">${r.licenceKeysLeftOut} licence keys are left out, because the online console has no protected place for them yet. Keep them in the old console.</p>`}
      ${r.notImported.length > 0 && html`<p>Not moved yet: ${r.notImported.map(m => `${m.count} ${m.label}`).join(', ')}. Keep using the old console for these.</p>`}
      ${r.warnings.length > 0 && html`<div><b>${r.warnings.length} to check</b><ul class="plain">${r.warnings.slice(0, 200).map(w => html`<li>${w}</li>`)}</ul>${r.warnings.length > 200 && html`<p class="sub">Only the first 200 are shown.</p>`}</div>`}</div></div>`);
}

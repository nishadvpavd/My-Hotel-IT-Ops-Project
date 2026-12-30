import { $, api, dialog, fmtTime, html, options, pill, show, toast } from './ui.js';
import { route, state } from './main.js';

const LEVELS = [['standard', 'Standard'], ['crit', 'Always high'], ['warn', 'Always warning'], ['off', 'Off']];
const STATUS = { waiting: ['warn', 'Waiting'], sent: ['ok', 'Sent'], failed: ['crit', 'Not sent'], sample: ['', 'Test copy, not sent'] };

export async function alertSettings(page) {
  const { service, catalogue, branches, emails } = await api('GET', '/alert-settings');
  const here = x => !state.branchId || x.branchId === state.branchId, rows = branches.filter(here), sent = emails.filter(here);
  show(page, html`<div class="head"><div><h1>Alert settings</h1><p>Each hotel has its own alert rules and its own list of people who get high alerts by email.</p></div></div>
    ${service === 'off' && html`<p class="note spaced">Emails are not sent yet, because the email service is not set up on this server. You can already enter the addresses and rules.</p>`}
    ${service === 'sample' && html`<p class="note spaced">This is the test copy. It lists the emails below and sends nothing.</p>`}
    <div class="panel"><div class="scroll"><table><thead><tr><th>Hotel</th><th>Email for high alerts</th><th>Alert rules</th><th></th></tr></thead>
      <tbody>${rows.map(b => html`<tr><td><b>${b.branchName}</b></td><td>${b.emailOn ? pill('ok', 'On') : pill('', 'Off')}${b.recipients.map(r => html`<div class="sub">${r}</div>`)}</td>
        <td>${b.changed ? `${b.changed} changed` : 'Standard'}</td><td class="end">${b.emailOn && service !== 'off' && html`<button class="btn small" data-test="${b.branchId}">Send test</button> `}<button class="btn small" data-edit="${b.branchId}">Edit</button></td></tr>`)}</tbody></table></div></div>
    <div class="panel"><div class="panel-head"><h2>Latest emails</h2></div>${!sent.length ? html`<div class="empty">No alert emails yet.</div>` : html`<div class="scroll"><table>
      <thead><tr><th>Time</th><th>Hotel</th><th>To</th><th>Subject</th><th>Status</th></tr></thead>
      <tbody>${sent.map(e => html`<tr><td>${fmtTime(e.createdAt)}</td><td>${e.branchName}</td><td>${e.recipient}</td><td>${e.subject}</td><td>${pill(...STATUS[e.status])}${e.error && html`<div class="sub">${e.error}</div>`}</td></tr>`)}</tbody></table></div>`}</div>`);
  for (const b of page.querySelectorAll('[data-edit]')) b.addEventListener('click', () => edit(branches.find(x => x.branchId === b.dataset.edit), catalogue));
  for (const b of page.querySelectorAll('[data-test]')) b.addEventListener('click', async () => {
    b.disabled = true;
    try {
      const failed = (await api('POST', `/alert-settings/${b.dataset.test}/test`, {})).filter(r => r.error);
      toast(failed.length ? `Not sent to ${failed.map(f => f.recipient).join(', ')}. See the list below.` : service === 'sample' ? 'The test is in the list below. The test copy sends nothing.' : 'Test sent. Check the inbox and the spam folder.');
      route();
    } catch (e) { toast(e.message); b.disabled = false; }
  });
}

function edit(b, catalogue) {
  const limit = (id, at, label, l) => html`<label class="limit"><span>${label}</span><input type="number" name="${id}.${at}" value="${b.rules[id][at]}" min="0" max="${at === 'wait' ? 1440 : 1000}" step="any" aria-label="${catalogue[id].label}: ${label}, ${l.unit}"></label>`;
  const form = dialog({
    title: `Alerts of ${b.branchName}`,
    body: html`<div class="stack"><div class="stack tight">
        <label class="check"><input type="checkbox" name="emailOn"${b.emailOn && html` checked`}> Send high alerts by email</label>
        <label class="field"><span>Email addresses</span><textarea name="recipients" rows="3" placeholder="it.manager@example.com">${b.recipients.join('\n')}</textarea><small>One on each line, up to 10. Test them with "Send test" after saving.</small></label></div>
      <div><h3>Alert rules</h3><p class="sub">Only high alerts are emailed. Leave a limit empty to never reach that level.</p></div>
      <div class="rules">${Object.entries(catalogue).map(([id, { label, normally, limits: l, wait }]) => { const r = b.rules[id]; return html`<div class="rule" data-rule="${id}">
        <div class="what"><b>${label}</b><div class="sub">${l ? `Limits in ${l.unit}, alert when ${l.bad}` : `Standard: ${normally}`}</div></div>
        <select name="${id}.level" aria-label="${label}: level">${options(LEVELS, r.level)}</select>
        ${l && html`<div class="limits">${limit(id, 'warn', 'Warning', l)}${limit(id, 'crit', 'High', l)}</div>`}
        ${wait !== undefined && html`<div class="limits">${limit(id, 'wait', 'Wait, minutes', { unit: 'minutes' })}</div>`}
        <label class="check"><input type="checkbox" name="${id}.email"${r.email && html` checked`}> Email</label></div>`; })}</div>
      <button type="button" class="link" id="reset">Set all rules back to standard</button></div>`,
    send: f => api('PUT', '/alert-settings/' + b.branchId, {
      emailOn: f.emailOn === 'on', recipients: f.recipients.split(/[\s,;]+/).filter(Boolean),
      rules: Object.fromEntries(Object.entries(catalogue).map(([id, { limits, wait }]) => [id, { level: f[id + '.level'], email: f[id + '.email'] === 'on', ...(limits && { warn: f[id + '.warn'], crit: f[id + '.crit'] }), ...(wait !== undefined && { wait: f[id + '.wait'] }) }]))
    }),
    done: () => { toast('Alert settings saved'); return route(); }
  });
  // Shows only what has an effect: no limits or email choice for a rule that is off, and no email choice for one that is never high.
  const draw = () => {
    for (const id of Object.keys(catalogue)) {
      const level = form.elements[id + '.level'].value, box = $(`[data-rule="${id}"]`, form);
      if ($('.limits', box)) $('.limits', box).hidden = level === 'off';
      form.elements[id + '.email'].closest('label').classList.toggle('unused', level === 'off' || level === 'warn' || (level === 'standard' && catalogue[id].normally === 'warning'));
    }
  };
  form.addEventListener('change', draw); draw();
  $('#reset', form).addEventListener('click', () => {
    for (const [id, { limits, wait }] of Object.entries(catalogue)) {
      form.elements[id + '.level'].value = 'standard'; form.elements[id + '.email'].checked = true;
      if (limits) for (const at of ['warn', 'crit']) form.elements[`${id}.${at}`].value = limits[at] ?? '';
      if (wait !== undefined) form.elements[id + '.wait'].value = wait;
    }
    form.dispatchEvent(new Event('input')); draw();
  });
}

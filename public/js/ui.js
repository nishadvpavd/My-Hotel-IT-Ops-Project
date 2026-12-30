/* Small helpers shared by every screen. `html` escapes every value, so records can never inject markup. */
class Safe { constructor(s) { this.s = s; } toString() { return this.s; } }
const escape = x => String(x ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const render = x => x instanceof Safe ? x.s : Array.isArray(x) ? x.map(render).join('') : x === false || x == null ? '' : escape(x);
export const html = (parts, ...values) => new Safe(parts.reduce((out, p, i) => out + render(values[i - 1]) + p));
export const show = (el, content) => { el.innerHTML = render(content); };
export const $ = (sel, root = document) => root.querySelector(sel);

export class ApiError extends Error { constructor(status, body) { super(body.error || 'The server did not answer properly.'); this.status = status; this.code = body.code; } }
let onSignedOut = () => {};
export const whenSignedOut = fn => { onSignedOut = fn; };
export async function api(method, path, body) {
  let res;
  try {
    res = await fetch('/api' + path, { method, headers: { 'X-ITOps': '1', ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
  } catch { throw new ApiError(0, { error: 'The server cannot be reached. Check your connection and try again.' }); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/login') onSignedOut();
    throw new ApiError(res.status, data);
  }
  return data;
}

let toastTimer;
export function toast(message) {
  const t = $('#toast');
  t.textContent = message; t.classList.add('on');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 4000);
}

export const formData = form => Object.fromEntries(new FormData(form));

/** Sends a form once, shows any error in it, and calls `done` with the answer. */
export function onSubmit(form, send, done) {
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const button = $('[type=submit]', form), error = $('.error', form);
    error.textContent = ''; button.disabled = true;
    try { await done(await send(formData(form))); }
    catch (x) { error.textContent = x.message; }
    finally { button.disabled = false; }
  });
}

/** Opens the dialog with a form. `send` returning false keeps it open. */
export function dialog({ title, body, submit = 'Save', danger, onDanger, cancel = 'Cancel', send, done, ready }) {
  const d = $('#dialog');
  show(d, html`<form><h2>${title}</h2>${body}<div class="error" role="alert"></div>
    <div class="dialog-actions">${danger && html`<button type="button" class="btn danger" data-danger>${danger}</button>`}
      ${cancel && html`<button type="button" class="btn" data-cancel>${cancel}</button>`}<button type="submit" class="btn primary">${submit}</button></div></form>`);
  const form = $('form', d);
  const close = () => { if (d.open) d.close(); };
  let dirty = false;
  form.addEventListener('input', () => { dirty = true; });
  const leave = () => { if (!dirty || !send || confirm('Close without saving your changes?')) close(); };
  $('[data-cancel]', d)?.addEventListener('click', leave);
  d.oncancel = e => { e.preventDefault(); if (cancel) leave(); };
  $('[data-danger]', d)?.addEventListener('click', async () => {
    try { if (await onDanger() !== false) close(); } catch (x) { $('.error', d).textContent = x.message; }
  });
  onSubmit(form, send || (async () => ({})), async result => { if (result === false) return; close(); await done?.(result); });
  ready?.(form);
  if (!d.open) d.showModal();
  return form;
}

/** Shows a password or key that the server will never show again. */
export const showSecret = (title, intro, secret, after) => dialog({
  title, cancel: null, submit: 'I have saved it', done: after,
  body: html`<div class="stack"><p>${intro}</p><div class="secret">${secret}</div><p class="note">This is shown only once.</p></div>`
});

export const field = (label, name, value, { wide, hint, type = 'text', ...attrs } = {}) => html`<label class="field ${wide && 'wide'}"><span>${label}</span>
  <input name="${name}" type="${type}" value="${value}"${Object.entries(attrs).map(([k, v]) => v !== false && html` ${k}="${v === true ? '' : v}"`)}>${hint && html`<small>${hint}</small>`}</label>`;
export const area = (label, name, value) => html`<label class="field wide"><span>${label}</span><textarea name="${name}" rows="3">${value}</textarea></label>`;
/** options: values, or [value, label] pairs */
export const options = (list, selected) => list.map(o => { const [v, l] = Array.isArray(o) ? o : [o, o]; return html`<option value="${v}"${v === selected && html` selected`}>${l}</option>`; });
export const select = (label, name, list, selected, { wide, hint } = {}) => html`<label class="field ${wide && 'wide'}"><span>${label}</span><select name="${name}">${options(list, selected)}</select>${hint && html`<small>${hint}</small>`}</label>`;
export const suggest = (id, list) => html`<datalist id="${id}">${list.map(x => html`<option value="${x}">`)}</datalist>`;
export const pill = (kind, text) => html`<span class="pill ${kind}">${text}</span>`;

export const fmtDate = d => d ? new Date(d.length === 10 ? d + 'T00:00:00' : d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
export const fmtTime = d => d ? new Date(d).toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—';
export function ago(d) {
  const min = Math.round((Date.now() - new Date(d)) / 60000);
  return min < 1 ? 'just now' : min < 60 ? `${min} min ago` : min < 2880 ? `${Math.round(min / 60)} h ago` : `${Math.round(min / 1440)} days ago`;
}

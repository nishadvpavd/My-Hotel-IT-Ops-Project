import { ASSET_FIELDS, insertAsset } from './assets.js';
import * as v from './validate.js';

const MODULES = { ipAssignments: 'IP and DID assignments', amc: 'AMC and contracts', cases: 'support cases', purchases: 'purchases', projects: 'projects',
  access: 'user access records', accessCards: 'access cards', mailboxes: 'mailboxes', lines: 'ISP lines', vendors: 'vendors', consumables: 'consumables',
  hoSystems: 'head office register entries', customModules: 'custom modules', changes: 'changes', checkRuns: 'routine checks' };
const list = x => (Array.isArray(x) ? x : []).filter(r => r && typeof r === 'object' && !Array.isArray(r));

/** Removes control characters that PostgreSQL cannot store, at any depth. */
const cleanDeep = x => typeof x === 'string' ? v.clean(x)
  : Array.isArray(x) ? x.map(cleanDeep)
  : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).map(([k, y]) => [v.clean(k), cleanDeep(y)])) : x;

/**
 * Loads assets and VLANs from an unencrypted backup of the offline console into one branch.
 * Records keep their console id, so importing the same file twice does not make copies.
 * Values that cannot be stored in their field are kept in the notes and listed in `warnings`.
 */
export async function importConsole(db, orgId, branchId, data, { updateExisting, preview }) {
  if (data && typeof data === 'object' && data.secured === true && data.payload) {
    throw v.bad('This backup is encrypted. In the console, sign in as administrator, open Setup and use "Export unencrypted backup", then import that file.');
  }
  if (!data || typeof data !== 'object' || (!Array.isArray(data.assets) && !Array.isArray(data.vlans))) {
    throw v.bad('This file is not a backup from the IT Operations Console.');
  }
  const warnings = [];
  const result = { preview, assets: { added: 0, updated: 0, unchanged: 0, skipped: 0 }, vlans: { added: 0, updated: 0, unchanged: 0, skipped: 0 },
    licenceKeysLeftOut: 0, notImported: [], warnings };

  const known = async table => new Map((await db.query(`SELECT legacy_id, id FROM ${table} WHERE branch_id = $1 AND legacy_id IS NOT NULL`, [branchId])).rows.map(r => [r.legacy_id, r.id]));
  const seen = new Set();
  const legacyId = (r, counts, what) => {
    const id = v.clean(r.id);
    if (!id || seen.has(what + id)) { counts.skipped++; warnings.push(`${what} "${v.clean(r.name)}": skipped, its record id is ${id ? 'repeated' : 'missing'}.`); return null; }
    seen.add(what + id);
    return id;
  };

  const existingAssets = await known('assets');
  for (const raw of list(data.assets)) {
    const id = legacyId(raw, result.assets, 'Asset');
    if (!id) continue;
    const { id: _, licenseKey, ...a } = cleanDeep(raw);
    if (licenseKey) result.licenceKeysLeftOut++;
    const existing = existingAssets.get(id);
    if (existing && !updateExisting) { result.assets.unchanged++; continue; }
    const { columns, details, problems } = convertAsset(a);
    problems.forEach(p => warnings.push(`Asset "${columns.name}": ${p}`));
    if (existing) {
      result.assets.updated++;
      if (!preview) {
        const names = Object.keys(columns);
        await db.query(`UPDATE assets SET ${names.map((n, i) => `${n} = $${i + 3}`).join(', ')}, details = details || $2, version = version + 1, updated_at = now() WHERE id = $1`,
          [existing, details, ...Object.values(columns)]);
      }
    } else {
      result.assets.added++;
      if (!preview) await insertAsset(db, orgId, branchId, columns, details, { legacy_id: id });
    }
  }

  const existingVlans = await known('vlans');
  for (const raw of list(data.vlans)) {
    const id = legacyId(raw, result.vlans, 'VLAN');
    if (!id) continue;
    const vid = Number(raw.vid), name = v.clean(raw.name) || `VLAN ${raw.vid}`;
    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) { result.vlans.skipped++; warnings.push(`VLAN "${name}": skipped, "${v.clean(raw.vid)}" is not a VLAN ID from 1 to 4094.`); continue; }
    const existing = existingVlans.get(id);
    if (existing && !updateExisting) { result.vlans.unchanged++; continue; }
    let net = null, notes = v.clean(raw.notes);
    try { net = v.subnet(raw.subnet); } catch (e) { notes = `${notes}\nSubnet in the old console: ${v.clean(raw.subnet)}`.trim(); warnings.push(`VLAN "${name}": ${e.message} It was kept in the notes.`); }
    if (existing) {
      result.vlans.updated++;
      if (!preview) await db.query('UPDATE vlans SET vid=$2, name=$3, subnet=$4, notes=$5, version=version+1, updated_at=now() WHERE id=$1', [existing, vid, name, net, notes]);
    } else {
      result.vlans.added++;
      if (!preview) await db.query('INSERT INTO vlans (org_id, branch_id, legacy_id, vid, name, subnet, notes) VALUES ($1,$2,$3,$4,$5,$6,$7)', [orgId, branchId, id, vid, name, net, notes]);
    }
  }

  for (const [key, label] of Object.entries(MODULES)) {
    const n = list(data[key]).length;
    if (n) result.notImported.push({ label, count: n });
  }
  return result;
}

function convertAsset(a) {
  const columns = {}, details = {}, problems = [], keep = [];
  const input = { ...a, name: v.clean(a.name) || '(unnamed)', status: v.clean(a.status) || 'Active' };
  if (!['Hardware', 'Software', 'Licence', 'Virtual'].includes(input.type)) input.type = 'Hardware';
  for (const [field, [column, check]] of Object.entries(ASSET_FIELDS)) {
    if (field === 'notes') continue;
    const x = input[field] ?? '';
    try { columns[column] = check(x); }
    catch (e) {
      const value = typeof x === 'object' ? JSON.stringify(x) : String(x);
      problems.push(`${e.message} It was kept in the notes.`);
      keep.push(`${field} in the old console: ${value}`);
      columns[column] = field === 'name' ? value.slice(0, 300) : field === 'status' ? 'Active' : field === 'qty' ? 1
        : ['ip', 'cost', 'purchaseDate', 'warrantyEnd', 'eosDate'].includes(field) ? null : '';
    }
  }
  columns.notes = [v.clean(a.notes), ...keep].filter(Boolean).join('\n');
  // Everything else the console knows is kept for the modules that move online later.
  for (const [k, x] of Object.entries(a)) {
    if (ASSET_FIELDS[k] || x === '' || x === null || (Array.isArray(x) && !x.length)) continue;
    details[k] = x;
  }
  return { columns, details, problems };
}

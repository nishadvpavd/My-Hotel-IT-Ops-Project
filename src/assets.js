import * as v from './validate.js';

/** API field name (as in the offline console) -> column and check. */
const short = label => x => v.text(x, label);
export const ASSET_FIELDS = {
  type: ['type', x => v.oneOf(x, ['Hardware', 'Software', 'Licence', 'Virtual'], 'Section')],
  name: ['name', x => v.text(x, 'Name', { required: true, max: 300 })],
  category: ['category', short('Category')],
  subcategory: ['subcategory', short('Sub-category')],
  status: ['status', x => v.text(x, 'Status', { required: true, max: 60 })],
  assetTag: ['asset_tag', short('Asset tag')],
  serial: ['serial', short('Serial no.')],
  manufacturer: ['manufacturer', short('Manufacturer')],
  model: ['model', short('Model')],
  department: ['department', short('Department')],
  location: ['location', short('Location')],
  floor: ['floor', short('Floor')],
  assignedTo: ['assigned_to', short('Assigned to')],
  ip: ['ip', x => v.ip(x)],
  vendor: ['vendor', short('Vendor')],
  version: ['app_version', short('Version')],
  poNumber: ['po_number', short('PO / invoice no.')],
  qty: ['qty', x => v.number(x, 'Quantity', { min: 1, max: 100000, whole: true }) ?? 1],
  cost: ['cost', x => v.number(x, 'Cost')],
  purchaseDate: ['purchase_date', x => v.date(x, 'Purchase date')],
  warrantyEnd: ['warranty_end', x => v.date(x, 'Warranty end date')],
  eosDate: ['eos_date', x => v.date(x, 'End of support')],
  notes: ['notes', x => v.text(x, 'Notes', { max: 10000 })]
};
/** Fields kept in assets.details that the online form can change. Imports may hold more. */
export const DETAIL_FIELDS = { os: 'Operating system', vcpu: 'CPU', ramGb: 'RAM', diskGb: 'Storage', seats: 'Seats', seatsUsed: 'Seats in use' };
export const RETIRED = ['Retired', 'Disposed', 'Lost / Stolen'];

/** Checks the fields that were sent and returns { columns, details }. */
export function readAsset(body) {
  const columns = {}, details = {};
  for (const [field, [column, check]] of Object.entries(ASSET_FIELDS)) {
    if (body[field] !== undefined) columns[column] = check(body[field]);
  }
  for (const [field, label] of Object.entries(DETAIL_FIELDS)) {
    if (body[field] !== undefined) details[field] = v.text(body[field], label);
  }
  return { columns, details };
}

export function assetJson(r) {
  const out = { id: r.id, branchId: r.branch_id, branchName: r.branch_name, recordVersion: r.version, updatedAt: r.updated_at,
    vlan: r.vlan_vid ? { vid: r.vlan_vid, name: r.vlan_name } : null };
  for (const [field, [column]] of Object.entries(ASSET_FIELDS)) out[field] = r[column];
  for (const field of Object.keys(DETAIL_FIELDS)) out[field] = r.details[field] ?? '';
  out.specs = Array.isArray(r.details.specs) ? r.details.specs : [];
  return out;
}

export async function insertAsset(db, orgId, branchId, columns, details, extra = {}) {
  const row = { ...columns, details, ...extra, org_id: orgId, branch_id: branchId };
  const names = Object.keys(row);
  const { rows: [r] } = await db.query(
    `INSERT INTO assets (${names.join(', ')}) VALUES (${names.map((_, i) => '$' + (i + 1)).join(', ')}) RETURNING id`, Object.values(row));
  return r.id;
}

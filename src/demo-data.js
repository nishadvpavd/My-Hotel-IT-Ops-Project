// Made-up hotels and devices for the test copy. Nothing here is a real hotel.
import { asTenant, pool, transaction } from './db.js';
import { importConsole } from './import.js';
import { hashPassword } from './secrets.js';

export const DEMO_PASSWORD = 'try-the-console';
const day = n => new Date(Date.now() + n * 86400_000).toISOString().slice(0, 10);

const HOTELS = [
  { code: 'SEAVIEW', name: 'Seaview Hotels (sample)', kind: 'chain', branches: [['CITY', 'Seaview City', 'Kuwait City', 1], ['BEACH', 'Seaview Beach', 'Salmiya', 2], ['AIRPORT', 'Seaview Airport', 'Farwaniya', 3]] },
  { code: 'PALM', name: 'Palm Hotel (sample)', kind: 'standalone', branches: [['MAIN', 'Palm Hotel', 'Fahaheel', 4]] }
];

function records(n) {
  const ip = (vlan, host) => `10.${n}.${vlan}.${host}`;
  const hw = (id, name, category, department, location, address, more = {}) => ({ id: `demo-${id}`, type: 'Hardware', name, category, department, location, ip: address,
    assetTag: `IT-${n}${String(id).padStart(3, '0')}`, serial: `DEMO-${n}-${id}`, status: 'Active', purchaseDate: day(-700), warrantyEnd: day(395 - id * 30), ...more });
  return {
    vlans: [[10, 'Back office'], [20, 'Front desk'], [21, 'Restaurant tills'], [30, 'Phones'], [60, 'Cameras'], [99, 'Management']]
      .map(([vid, name]) => ({ id: `demo-v${vid}`, vid, name, subnet: `10.${n}.${vid}.0/24` })),
    assets: [
      hw(1, 'Main firewall', 'Network - Firewall', 'IT', 'Server Room', ip(99, 1)), hw(2, 'Core switch', 'Network - Switch', 'IT', 'Server Room', ip(99, 2)),
      hw(3, 'File server', 'Server', 'IT', 'Server Room', ip(10, 10), { os: 'Windows Server 2022', ramGb: '32', diskGb: '2000' }),
      hw(4, 'Front desk PC 1', 'Desktop', 'Front Office', 'Lobby', ip(20, 21)), hw(5, 'Front desk PC 2', 'Desktop', 'Front Office', 'Lobby', ip(20, 22), { status: 'In Repair' }),
      hw(6, 'Front desk printer', 'Printer', 'Front Office', 'Lobby', ip(20, 40)), hw(7, 'Restaurant till', 'PMS / POS', 'F&B', 'Restaurant', ip(21, 15)),
      hw(8, 'Old laptop', 'Laptop', 'Sales', 'Sales office', '', { status: 'Retired' }),
      { id: 'demo-20', type: 'Software', name: 'Hotel management system', category: 'PMS / POS', vendor: 'Example Software', version: 'Cloud', status: 'Active', warrantyEnd: day(200) },
      { id: 'demo-21', type: 'Licence', name: 'Office licences', category: 'Software License', vendor: 'Example Software', seats: '25', seatsUsed: '22', status: 'Active', warrantyEnd: day(45) }
    ],
    devices: [
      ['firewall', 1, 'firewall', ip(99, 1), true, {}], ['switch', 2, 'core-switch', ip(99, 2), true, n === 3 ? { latencyMs: 41, lossPercent: 35, dropsLastHour: 1 } : { latencyMs: 0.6, lossPercent: 0, dropsLastHour: 0 }],
      ['server', 3, 'FILE-SRV', ip(10, 10), true, { disks: [{ name: 'C:', totalBytes: 5e11, freeBytes: n === 1 ? 3e10 : 2.2e11 }, { name: 'D:', totalBytes: 2e12, freeBytes: 9e11 }], memory: { totalBytes: 34e9, usedBytes: n === 2 ? 32e9 : 15e9 } }],
      ['computer', 4, 'FRONTDESK-1', ip(20, 21), true, { disks: [{ name: 'C:', totalBytes: 25e10, freeBytes: 12e10 }], memory: { totalBytes: 17e9, usedBytes: 9e9 } }],
      ['printer', 6, 'lobby-printer', ip(20, 40), n !== 3, { supplies: [{ name: 'Black toner', percent: n === 1 ? 7 : 64 }] }],
      ['pos', 7, 'till-1', ip(21, 15), n !== 2, {}], ['access-point', null, 'ap-floor-3', ip(99, 33), true, {}]
    ]
  };
}

export async function fillDemo() {
  if ((await pool.query('SELECT 1 FROM users LIMIT 1')).rowCount) return;
  const hash = await hashPassword(DEMO_PASSWORD);
  const made = [];
  await transaction(async db => {
    const user = (org, username, name, role) => db.query(`INSERT INTO users (org_id, username, display_name, password_hash, role, all_branches, must_change_password)
      VALUES ($1, $2, $3, $4, $5, $6, false)`, [org, username, name, hash, role, role !== 'platform_admin']);
    await user(null, 'platform', 'Platform administrator', 'platform_admin');
    for (const h of HOTELS) {
      const { rows: [o] } = await db.query('INSERT INTO organisations (code, name, kind) VALUES ($1, $2, $3) RETURNING id', [h.code, h.name, h.kind]);
      await user(o.id, 'admin', 'Sample administrator', 'org_admin');
      await user(o.id, 'viewer', 'Sample viewer', 'viewer');
      for (const [code, name, city, n] of h.branches) {
        const { rows: [b] } = await db.query("INSERT INTO branches (org_id, code, name, city, country) VALUES ($1, $2, $3, $4, 'Kuwait') RETURNING id", [o.id, code, name, city]);
        made.push([o.id, b.id, n]);
      }
    }
  });
  for (const [orgId, branchId, n] of made) {
    await asTenant({ orgId, branchIds: [branchId] }, async db => {
      const { devices, ...data } = records(n);
      await importConsole(db, orgId, branchId, data, { updateExisting: false, preview: false });
      for (const [kind, asset, hostname, ip, reachable, readings] of devices) {
        await db.query(`INSERT INTO devices (org_id, branch_id, uid, source, kind, hostname, ip, reachable, readings, last_reachable_at, asset_id)
          VALUES ($1, $2, $3, 'collector', $4, $5, $6, $7, $8, now() - interval '3 hours', (SELECT id FROM assets WHERE branch_id = $2 AND legacy_id = $9))`,
          [orgId, branchId, 'demo:' + hostname, kind, hostname, ip, reachable, readings, 'demo-' + asset]);
      }
      await db.query(`INSERT INTO watched_networks (org_id, branch_id, cidr, name, found, first_seen_at) VALUES ($1, $2, $3, 'Front desk', 3, now() - interval '20 days')`, [orgId, branchId, `10.${n}.20.0/24`]);
      await db.query(`INSERT INTO network_devices (org_id, branch_id, mac, ip, name, baseline, first_seen_at)
        SELECT $1, $2, mac, ip, name, baseline, now() - CASE WHEN baseline THEN interval '20 days' ELSE interval '2 hours' END FROM jsonb_to_recordset($3) AS x(mac text, ip inet, name text, baseline boolean)`,
        [orgId, branchId, JSON.stringify([['21', 'frontdesk-1', true], ['40', 'lobby-printer', true], ['187', '', n !== 2]].map(([host, name, baseline], i) => ({ mac: `00:00:5E:00:53:${n}${i}`, ip: `10.${n}.20.${host}`, name, baseline })))]);
    });
  }
}

/** No agent runs in the test copy, so the sample devices are kept up to date here. One is left silent to show how that looks. */
export const keepDemoDevicesOnline = () => pool.query(`WITH n AS (UPDATE network_devices SET last_seen_at = now() WHERE mac LIKE '00:00:5E:00:53:%' RETURNING branch_id),
  w AS (UPDATE watched_networks SET last_report_at = now() WHERE branch_id IN (SELECT branch_id FROM n) AND cidr <<= '10.0.0.0/13' AND name = 'Front desk')
  UPDATE devices SET
    last_report_at = CASE WHEN uid = 'demo:ap-floor-3' THEN now() - interval '2 hours' ELSE now() END,
    last_reachable_at = CASE WHEN uid = 'demo:ap-floor-3' THEN now() - interval '2 hours' WHEN reachable THEN now() ELSE last_reachable_at END
  WHERE uid LIKE 'demo:%'`);

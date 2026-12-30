// Usage: npm run create-platform-admin -- <user-id> "<name>"
// Creates the platform administrator, or gives an existing one a new temporary password.
import { migrate, pool } from '../db.js';
import { hashPassword, temporaryPassword } from '../secrets.js';
import { readUsername } from '../routes/platform.js';

const [id, name] = process.argv.slice(2);
if (!id) { console.error('Usage: npm run create-platform-admin -- <user-id> "<name>"'); process.exit(1); }
const username = readUsername(id);
await migrate();
const password = temporaryPassword();
const { rows: [u] } = await pool.query(`
  INSERT INTO users (username, display_name, password_hash, role) VALUES ($1, $2, $3, 'platform_admin')
  ON CONFLICT (lower(username)) WHERE org_id IS NULL
  DO UPDATE SET password_hash = excluded.password_hash, must_change_password = true, failed_logins = 0, locked_until = NULL
  RETURNING id`, [username, name || username, await hashPassword(password)]);
await pool.query('DELETE FROM sessions WHERE user_id = $1', [u.id]);
console.log(`\nPlatform administrator: ${username}\nTemporary password:     ${password}\n\nLeave the organisation ID empty when you sign in. You will choose your own password then.`);
await pool.end();

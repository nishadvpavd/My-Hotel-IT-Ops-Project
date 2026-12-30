// Modules, not .sql files, so that the same code runs on Cloudflare, which has no file system.
// Never change a migration that has been released. Add a new one.
import base from './001_base.js';
import signInFailures from './002_sign_in_failures.js';
import alertEmails from './003_alert_emails.js';
import unreachableSince from './004_unreachable_since.js';
import software from './005_software.js';
import alertEmailsDelete from './006_alert_emails_delete.js';
import networkDevices from './007_network_devices.js';

export const migrations = [['001_base', base], ['002_sign_in_failures', signInFailures], ['003_alert_emails', alertEmails],
  ['004_unreachable_since', unreachableSince], ['005_software', software], ['006_alert_emails_delete', alertEmailsDelete], ['007_network_devices', networkDevices]];

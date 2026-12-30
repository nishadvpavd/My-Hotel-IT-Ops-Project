import { config } from './config.js';

/** Sends one plain-text email through Cloudflare Email Service. On Workers through the EMAIL binding, which needs no password, elsewhere through its web API with a token from the server's settings. */
export class MailError extends Error {
  /** permanent: trying again cannot help, because the address or the message is refused. */
  constructor(message, permanent = false) { super(message); this.permanent = permanent; }
}

let binding;                                                          // env.EMAIL on Cloudflare Workers
export const useMailBinding = b => { binding = b; };

/** ready: emails are sent. sample: the test copy only lists them. off: the service is not set up. */
export function mailState() {
  const { from, accountId, token, sample } = config.mail;
  if (from && (binding || (accountId && token))) return 'ready';
  return sample ? 'sample' : 'off';
}

const REASONS = {
  suppressed: ['This address does not accept our emails: earlier ones bounced or were marked as spam.', true],
  plan: ['This address is not allowed on the current Cloudflare plan. It needs Workers Paid, or a verified address.', true],
  invalid: ['The email service refused the address or the message.', true],
  sender: ['The sending domain is not set up in Cloudflare Email Service yet.'],
  access: ['Cloudflare refused the API token or the account ID.'],
  suspended: ['Cloudflare has paused email sending for this account.'],
  busy: ['The sending limit of the email service is reached.'],
  other: ['The email service did not accept the email.']
};
const CODES = {
  E_RECIPIENT_SUPPRESSED: 'suppressed', E_RECIPIENT_PLAN_RESTRICTED: 'plan', E_RECIPIENT_NOT_ALLOWED: 'plan', E_VALIDATION_ERROR: 'invalid',
  E_SENDER_NOT_VERIFIED: 'sender', E_SENDER_DOMAIN_NOT_AVAILABLE: 'sender', E_SENDER_DOMAIN_NOT_CONFIGURED: 'sender', E_EMAIL_SENDING_NOT_READY: 'sender',
  E_ACCOUNT_SUSPENDED: 'suspended', E_RATE_LIMIT_EXCEEDED: 'busy', E_DAILY_LIMIT_EXCEEDED: 'busy',
  10205: 'suppressed', 10208: 'plan', 10001: 'invalid', 10202: 'invalid', 10204: 'sender', 10206: 'sender', 10207: 'suspended', 10203: 'suspended',
  10101: 'access', 10102: 'access', 10103: 'access', 10105: 'access', 10004: 'busy'
};
const refused = code => new MailError(...REASONS[CODES[code] ?? 'other']);

export async function sendMail({ to, subject, text }) {
  const { from, accountId, token, apiUrl } = config.mail;
  if (binding) {
    try { await binding.send({ from, to, subject, text }); }
    catch (e) { console.error('Email not sent:', e.code || e.name); throw refused(e.code); }
    return;
  }
  let res, answer;
  try {
    res = await fetch(`${apiUrl}/accounts/${encodeURIComponent(accountId)}/email/sending/send`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ from, to, subject, text }) });
    answer = await res.json();
  } catch (e) {
    console.error('Email not sent:', e.name);
    throw new MailError('The email service cannot be reached.');
  }
  if (!res.ok || !answer.success) {
    const code = answer.errors?.[0]?.code;
    console.error('Email not sent:', res.status, code);
    throw refused(code);
  }
  if (answer.result?.suppressed_recipients?.length) throw refused(10205);
  if (answer.result?.permanent_bounces?.length) throw new MailError('The address does not exist or refused the email.', true);
}

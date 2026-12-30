const env = process.env;

export const config = {
  databaseUrl: env.DATABASE_URL || 'postgres://localhost:5432/itops',
  databaseConnections: Number(env.DATABASE_CONNECTIONS) || 15,
  port: Number(env.PORT) || 8080,
  // Cookies are marked Secure unless this is switched off for a test on http://localhost.
  secureCookies: env.INSECURE_COOKIES !== '1',
  // Number of reverse proxies in front of the app, so the real client address is used for sign-in limits.
  trustProxy: Number(env.TRUST_PROXY) || 0,
  // Header that holds the real client address. Only the Cloudflare entry point sets this, because others could forge it.
  clientAddressHeader: '',
  // Lets the first platform administrator be created in the browser. Stops working once one exists.
  setupCode: env.SETUP_CODE || '',
  // Alert emails, through Cloudflare Email Service. See docs/alert-emails.md. The token is not used on Cloudflare itself.
  mail: {
    from: env.ALERT_EMAIL_FROM || '',
    accountId: env.CLOUDFLARE_ACCOUNT_ID || '',
    token: env.CLOUDFLARE_EMAIL_TOKEN || '',
    apiUrl: 'https://api.cloudflare.com/client/v4',
    consoleUrl: env.CONSOLE_URL || '',                                // put in the emails as a link
    sample: false                                                     // the test copy: list the emails, send nothing
  },
  sessionHours: 12,
  // How often agents are told to report, and how long without a report before a device is shown as silent.
  reportIntervalSeconds: 300,
  silentAfterSeconds: 900
};

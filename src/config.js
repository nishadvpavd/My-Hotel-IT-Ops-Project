const env = process.env;

export const config = {
  databaseUrl: env.DATABASE_URL || 'postgres://localhost:5432/itops',
  port: Number(env.PORT) || 8080,
  // Cookies are marked Secure unless this is switched off for a test on http://localhost.
  secureCookies: env.INSECURE_COOKIES !== '1',
  // Number of reverse proxies in front of the app, so the real client address is used for sign-in limits.
  trustProxy: Number(env.TRUST_PROXY) || 0,
  sessionHours: 12,
  // How often agents are told to report, and how long without a report before a device is shown as silent.
  reportIntervalSeconds: 300,
  silentAfterSeconds: 900
};

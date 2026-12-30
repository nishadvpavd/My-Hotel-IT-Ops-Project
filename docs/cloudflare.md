# Put the console on Cloudflare

The application runs on Cloudflare Workers. The records are kept in a PostgreSQL database that you create from the Cloudflare dashboard. The database is run by PlanetScale and billed on your Cloudflare invoice.

Never put a password, API token or setup code in this repository or in a chat. The steps below only enter them in Cloudflare.

## Cost

| | Per month |
| --- | --- |
| Workers Paid plan | $5. The free plan allows 10 ms of processor time per request, which is too little to check a password safely. |
| PostgreSQL, one server (PS-5) | $5 |
| PostgreSQL, three servers (PS-5) | $15 instead of $5. It keeps working if one server fails. |

These are the prices for US East in December 2026, before tax. Other regions differ, so check the price shown when you create the database. Heavy use can cost more: see [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) and [PlanetScale pricing](https://planetscale.com/docs/postgres/pricing).

## Steps

1. **Plan.** In the Cloudflare dashboard, move Workers to the Paid plan.
2. **Database.** Open Hyperdrive and create a PlanetScale database. Choose **Postgres** and the region nearest to your hotels. The database is billed every day until you delete it.
3. **Hyperdrive.** Finish the Hyperdrive configuration for that database and turn query caching **off**, so nobody sees old records. Copy the configuration's **ID**.
4. **ID in the code.** Put the ID in `wrangler.jsonc` in place of the zeros. The ID is not a secret.
5. **Application.** Under Workers, create an application from this GitHub repository. Keep `npx wrangler deploy` as the deploy command. After that, every merge to `main` goes live by itself.
6. **Setup code.** In the application's settings, add a **secret** named `SETUP_CODE` with a long random value, 12 characters at least.
7. **First sign-in.** Open the application's address. Enter the setup code and create the platform administrator. Then delete the `SETUP_CODE` secret. The code also stops working by itself once an administrator exists.
8. **Your own address.** Add your domain to the application under Domains, if you have one in Cloudflare.

The database tables are created and updated on the first request after a new version goes live.

9. **Alert emails.** Optional: follow [alert-emails.md](alert-emails.md). It needs a domain in your Cloudflare account.

## Check after the first start

- Open `/healthz` on the address. It answers `{"ok":true}` when the database can be reached. If not, check the ID in step 4.
- In the PlanetScale dashboard, check that backups are listed, and try restoring one before you rely on it.

## Try the Cloudflare version on your own machine

```sh
export CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgres://user:password@localhost:5432/itops_test
npx wrangler dev --port 8787
curl 'http://localhost:8787/cdn-cgi/handler/scheduled'      # runs the alert emails, which otherwise happens every minute
TEST_SERVER=http://localhost:8787 TEST_DATABASE_URL=$CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE node --test test/separation.test.js
```

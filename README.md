# Hotel IT Operations Console, online

One online console for hotel chains with several branches and for standalone hotels. Each organisation has its own users, passwords and records.

## What is here

- **Organisations, branches and users.** A chain has many branches. A standalone hotel has one. Users sign in with an organisation ID, a user ID and a password.
- **Overview** of all branches a user can see.
- **Assets and VLANs**, with import from the offline console (version 3.7).
- **Monitored devices** and an [API for agents and collectors](docs/agent-api.md). The [agent](agent/README.md) runs on PCs and servers. On one computer in each branch it also checks the connection of printers, switches, access points, phones, cameras and other devices, and reads printer toner.
- **Alerts** on the overview for full, hot, worn or failing disks, high memory and processor use, lost and unstable connections, low toner, printer errors, antivirus, firewall, missing updates, stopped services, unexpected restarts and hardware errors.
- **New software.** Programs and services that appear on a computer are shown until someone approves them for the hotel.
- **Unknown devices.** The same computer can watch the hotel's own networks. A device that appears there is shown until someone approves it. Guest networks are left out.
- **Alert settings for each hotel:** which alerts are on, their limits and level, and who gets [high alerts by email](docs/alert-emails.md).
- **Audit log** of every change.

Not online yet: disposal, projects, contracts, purchases, consumables, cases, access, IP and phone records, lines, roster, vault, reports, spreadsheet export, automatic asset tag numbers. Keep using the offline console for these.

| Role | Can do |
| --- | --- |
| Platform administrator | Create and suspend organisations, reset their administrators' passwords. Sees no hotel records. |
| Administrator | Everything in the organisation, in every branch |
| Manager | Edit, delete, import, manage agent keys and alert settings in their branches |
| Technician | Add and edit records in their branches |
| Viewer | Read their branches |

A manager, technician or viewer can be given chosen branches or all branches.

## Try it on a Windows PC

The test copy is a zip file with everything inside, including sample hotels. Extract it, open **Start**, and sign in with the details in **READ ME**. It is only for testing. `scripts/windows-test-copy.sh IT-Ops-Console-Test.zip` builds it, and every run of the tests on GitHub keeps one for 7 days.

## Put it online

- **On Cloudflare:** follow [docs/cloudflare.md](docs/cloudflare.md).
- **On your own Linux server** with Docker and a domain name that points to it:

```sh
cp .env.example .env          # set DOMAIN and POSTGRES_PASSWORD
docker compose up -d --build
docker compose exec app node src/cli/create-platform-admin.js your-id "Your Name"
```

Open `https://` followed by your domain. Sign in with the organisation ID left empty, choose your password, and add the first organisation. Running the last command again resets the platform administrator's password. On your own server, back up the database every day and keep a copy on another machine:

```sh
docker compose exec -T db pg_dump -U itops -Fc itops > itops-$(date +%F).dump
```

## Work on it

Needs Node.js 22 and PostgreSQL 15 or newer. The database user must be allowed to create roles, or the role `itops_tenant` must exist already and be granted to it.

```sh
npm ci
createdb itops && createdb itops_test
DATABASE_URL=postgres://localhost/itops npm run create-platform-admin -- your-id
DATABASE_URL=postgres://localhost/itops INSECURE_COOKIES=1 npm start     # http://localhost:8080
TEST_DATABASE_URL=postgres://localhost/itops_test npm test               # empties itops_test
```

`INSECURE_COOKIES=1` is only for trying it on your own machine without HTTPS.

## How records are kept apart

Hotel requests run in the database as the role `itops_tenant`, with the user's organisation and branches set for that transaction (`asTenant` in `src/db.js`). PostgreSQL row-level security then hides everything else, even if a query forgets a filter. A new table that holds hotel records needs `org_id`, `branch_id`, a grant and a policy like those in `src/migrations/001_base.sql`, and a check in `test/separation.test.js`.

**Never commit hotel records, backups or passwords to this repository.**

> **Archived 29 December 2026. Do not follow.** The IONOS server and the mycarboy.in subdomain are no longer available. SRC now deploys to Render: see [DEPLOYMENT.md](../../DEPLOYMENT.md).
> The old Vercel rewrite destination was `https://api-src.mycarboy.in/api/:path*`.

# Sri Ranga Complex deployment handoff

## Goal

Deploy SRC on the existing MYCARBOY IONOS Ubuntu server and connect it to the SRC frontend on Vercel. Preserve the existing MYCARBOY services while adding SRC as a separate application.

## Addresses and repositories

| Item | Value |
| --- | --- |
| IONOS server IP | 87.106.99.55 |
| SRC frontend | https://sri-ranga-complex.vercel.app |
| Intended SRC API hostname | api-src.mycarboy.in |
| SRC backend internal port | 5011 |
| Backend repository | https://github.com/darshanscodesoftwares/stayvenue-backend.git |
| Frontend repository | https://github.com/darshanscodesoftwares/stayvenue-frontend.git |
| Backend implementation commit | c816930 |
| Frontend integration commit | abf70d7 |
| Production branch | main |

Hostinger manages the domain registration or DNS. Confirm the authoritative nameservers before editing DNS.

Credentials previously shared in the conversation need rotation. Obtain current credentials privately. Keep passwords, tokens, private keys and environment secrets out of Git and terminal transcripts.

## Current implementation

- The backend uses Express, TypeScript and PostgreSQL.
- The package supports Node.js 22.13 or later in the 22.x line, or Node.js 24 and later. Confirm the installed runtime satisfies package.json.
- The frontend uses backend mode for production builds.
- The frontend sends requests to its own /api/v1 path. Its vercel.json forwards /api/* to https://api-src.mycarboy.in/api/*.
- Backend sessions use an HttpOnly, Secure production cookie with SameSite=Strict and path /api/v1. Test the Vercel proxy with login, reload and logout.
- Migration 007 adds booking policy snapshots, cancellation settlements and refund limits. Apply all migrations before starting the updated API.
- The local API test covered cancellation, issued invoice linkage, refund limits and duplicate refund retries.
- Additional live validation is required for deployed workflows, reporting reconciliation and backups. Partial cancellations and formal invoice adjustment documents remain follow-up work.

## Inspect the server first

Check the current Nginx sites, service manager, applications and occupied ports. Confirm Node.js, npm, PostgreSQL, available memory and storage. Confirm port 5011 is free before assigning it.

Record the existing MYCARBOY health check and verify it again after each infrastructure change. Plan an SRC directory, SRC service identity, SRC database and database user separately from MYCARBOY. Use the existing service manager if appropriate.

The previous server notes mention MYCARBOY on port 5000 and an existing api.mycarboy.in certificate. Verify their current configuration. Provision HTTPS for the SRC hostname.

## Backend checkout and environment

Clone the backend into its own directory, for example /var/www/src/backend. If it is already cloned, inspect its branch and local changes, then pull main without discarding server changes.

Create a private .env inside the backend directory. If a local-development .env was copied there, update it with the server values below. Restrict access to the service identity.

```dotenv
NODE_ENV=production
PORT=5011
APP_NAME=SRI RANGA COMPLEX
FRONTEND_URL=https://sri-ranga-complex.vercel.app

DB_HOST=127.0.0.1
DB_PORT=5432
DB_USER=src_app
DB_PASSWORD=REPLACE_WITH_SERVER_SRC_DATABASE_PASSWORD
DB_NAME=src

JWT_SECRET=REPLACE_WITH_NEW_RANDOM_SECRET
JWT_EXPIRES_IN=1d
```

The database name src and user src_app are examples. Substitute the actual dedicated SRC database and user. Set DB_HOST and DB_PORT to their actual locations. The JWT secret must contain at least 32 bytes. Generate a new random value on the server and store it privately.

Keep .env out of version control. The production environment file is local to the server.

## Install and initialise

From the backend directory, run these commands in order after checking out main and preparing PostgreSQL.

```sh
npm ci
npm run build
npm run migrate
```

The migration command uses tsx, which is currently a development dependency. Keep development dependencies installed for this deployment sequence.

For an existing database, take a backup first. Migration 007 is additive but also updates the booking summary view. Confirm migration completion before restarting SRC.

Create the first administrator through npm run admin:create with privately supplied ADMIN_NAME, ADMIN_EMAIL and ADMIN_PASSWORD. The password must be 12–72 bytes. Review src/database/scripts/createAdmin.ts before running it against an existing account.

Use real SRC administrator credentials. Sample credentials from the browser demo are separate from database-backed accounts.

Start the application through a persistent service manager using npm start or node dist/server.js. Set the working directory to the backend folder so dotenv can load .env. Configure automatic restart and startup on server reboot.

Check the local API.

```sh
curl --fail http://127.0.0.1:5011/api/v1/health
```

The health endpoint alone does not prove database access. Verify authenticated operations as well.

## DNS, Nginx and HTTPS

1. Confirm the subdomain api-src.mycarboy.in is available for this use.
2. Add an A record named api-src pointing to 87.106.99.55 in the authoritative DNS zone.
3. Add an SRC-specific Nginx server block for api-src.mycarboy.in.
4. Proxy the API paths to http://127.0.0.1:5011, preserving /api/v1 in the request.
5. Forward Host, X-Real-IP, X-Forwarded-For and X-Forwarded-Proto appropriately. Configure the proxy chain with the existing authentication and rate limits in mind.
6. Allow the configured logo upload request size. The API accepts a JSON body up to 300 KB, including base64 logo data.
7. Test Nginx configuration before reloading.
8. Provision a trusted HTTPS certificate for api-src.mycarboy.in and verify renewal.
9. Keep SRC's port 5011 accessible through the proxy as intended. Review external firewall exposure for that new port.

After HTTPS is ready, test https://api-src.mycarboy.in/api/v1/health and recheck MYCARBOY.

## Vercel configuration

In the SRC project's Production environment variables, set the following values. Existing dashboard variables override the committed production file, so review them explicitly.

```dotenv
VITE_DEMO_MODE=false
VITE_API_BASE_URL=/api/v1
```

Redeploy after changing environment variables.

Confirm vercel.json contains the API rewrite before the single-page application fallback. The frontend's /api/v1/health URL should return API JSON.

Verify sign-in through the Vercel frontend, then refresh and sign out. Confirm the browser receives the session cookie and sends it back through the same-origin proxy. If sign-in fails, inspect cookie forwarding, Origin checks and the proxy response before changing security settings.

## Acceptance checks

- SRC API health works locally, over its HTTPS hostname and through the Vercel frontend.
- Login, reload, session expiry and logout work.
- Business details, logo and cancellation policy save correctly.
- Customers can be created without an email address.
- Rooms can be created with an inline type and selected for bookings.
- Booking availability blocks conflicts and cancellation releases reservations.
- Room, party hall and combined bookings use custom pricing correctly.
- Pending, confirmed, check-in and checkout statuses behave correctly.
- Payments, invoices and receipts reflect database records.
- Test free, late and after-arrival cancellation with draft and issued invoices.
- The cancellation statement reflects the final charge and refund.
- Refunds cannot exceed the settlement excess, including retries and concurrent requests.
- Collecting an unpaid cancellation charge respects the final settlement.
- Invoice and reporting figures are reconciled for cancelled bookings.
- Restarting SRC preserves data and restores service.
- MYCARBOY remains healthy.

Use identified test records during validation and keep them separate from real customer records.

## Backups and future migration

Agree the off-server backup destination and retention with the owner. Use storage controlled by SRC.

Back up the dedicated SRC PostgreSQL database automatically, initially daily unless the owner requires a shorter recovery interval. Include any application files found outside the database. Store encrypted backups outside the MYCARBOY server and keep encryption keys separately.

Record backup failures and verify a restore into a separate test database. Confirm customers, bookings, invoices, payments, settings and logos restore correctly. Record the service, Nginx, DNS and environment requirements so SRC can move to its own server later.

Before migration to a new server, restore and test SRC there, plan the final data transfer and DNS switch, and verify the final backup and service health.

## Deployment record

Update this document or the frontend DEMO-PRODUCTION-TRACKER.md with the actual directory, service name, installed versions, database name, certificate renewal status, backup destination, restore-test date and validation results. Keep secrets in their private stores.

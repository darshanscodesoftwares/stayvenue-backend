# StayVenue backend

StayVenue manages lodging, party venues, customer records, bookings, invoices, payments, expenses, and reports. The API runs on Express, TypeScript, and PostgreSQL. PDFKit generates A4 invoices and payment receipts.

## Local setup

Use Node.js 22.13+ from the 22.x line or Node.js 24+, npm, and PostgreSQL with the `btree_gist` extension available.

1. Start PostgreSQL. Create a database named `stayvenue` with your PostgreSQL client or run `createdb stayvenue` as a PostgreSQL role allowed to create a database.
2. Install dependencies and copy the environment template.

   ```sh
   npm ci
   cp .env.example .env
   ```

3. Set `DB_USER` to your local PostgreSQL role. Set `DB_PASSWORD` if the server requires one. The defaults are `localhost:5432` and database `stayvenue`. Generate a random signing key with `openssl rand -hex 32` and put it in `JWT_SECRET` in `.env`.
4. Apply the migrations.

   ```sh
   npm run migrate
   ```

   The migration runner applies files in order and records their checksums in `schema_migrations`. The migration role must be able to create tables and enable `btree_gist`. If a managed database restricts extensions, enable it with the database administrator first.

5. Create the first administrator. Use a password of at least 12 characters and at most 72 UTF-8 bytes. The following uses a hidden password prompt in Bash or Zsh.

   ```sh
   read -rs ADMIN_PASSWORD
   ADMIN_NAME='Your name' ADMIN_EMAIL='you@example.com' ADMIN_PASSWORD="$ADMIN_PASSWORD" npm run admin:create
   unset ADMIN_PASSWORD
   ```

6. Optionally load sample rooms, venues, services, customers, a combined reservation, and example financial activity into a **demo database** with `npm run seed:demo`. Start the API.

   ```sh
   npm run dev
   ```

The API listens at <http://localhost:5011/api/v1>. Open the frontend at <http://localhost:5188> and sign in with the account you created. The health check at `GET /api/v1/health` still works without PostgreSQL or a JWT secret.

| Environment                                               | Purpose                                                                                                           |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`, `PORT`, `APP_NAME`                            | Server mode, port, and health response display name.                                                              |
| `FRONTEND_URL`                                            | Allowed browser origin. Defaults to `http://localhost:5188`.                                                      |
| `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME` | PostgreSQL connection settings.                                                                                   |
| `JWT_SECRET`, `JWT_EXPIRES_IN`                            | Signing key of at least 32 bytes. Session duration defaults to `1d` and accepts durations from `1m` through `7d`. |

Sessions use an HTTP-only, same-site cookie and a revocable server-side record. Keep the deployed UI and API same-site and serve them over HTTPS in production. Admins manage staff, settings, and inventory definitions. Staff manage daily bookings and payments, issue invoices, and update operational room status. Invoice cancellation and refunds require administrator access.

## Checks and production build

```sh
npm run typecheck
npm run lint
npm run format:check
npm run build
NODE_ENV=production npm start
```

Use a disposable local development database for the workflow check. This check creates records and expects the initial INR settings. Run it with the API already started. Set `STAYVENUE_TEST_EMAIL` and `STAYVENUE_TEST_PASSWORD` for its disposable administrator, then run `npm run test:workflow`. Output PDFs are generated in memory.

## Structure

- `src/config` validates runtime options.
- `src/database` holds the pool, transaction support, SQL migrations, and setup scripts.
- `src/modules` groups routes and business logic for authentication, catalog, bookings, billing, payments, and reporting.
- `src/middleware` standardizes error handling and request logging.
- `src/routes` mounts versioned endpoints, including the public health route.
- `tests/workflow.mjs` exercises the API against a running local instance.

See the [Phase 2 workflow notes](docs/workflows/phase-2.md) for billing behavior, assumptions, and client decisions.

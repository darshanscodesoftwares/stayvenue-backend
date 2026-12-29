# Deploying SRC

- Frontend: Vercel, https://sri-ranga-complex.vercel.app
- Backend: Render free web service `sri-ranga-complex-api`
- Database: Render free PostgreSQL `src-db`

[render.yaml](render.yaml) defines the backend and database.

## First deployment

1. In Render, choose **New > Blueprint** and connect the `stayvenue-backend` repository.
2. Enter `ADMIN_EMAIL` and `ADMIN_PASSWORD` (12-72 bytes) when asked. Do not use the demo login.
3. Apply. Startup runs the migrations, creates the administrator if there is none, then starts the API.
4. Open `https://<service>.onrender.com/api/v1/health`.
5. Render may add a suffix to the hostname. If it is not `sri-ranga-complex-api.onrender.com`, change the first rewrite in the frontend `vercel.json`.
6. Deploy the frontend, then test sign-in, refresh, a booking, an invoice PDF and sign-out.

After the first sign-in, `ADMIN_PASSWORD` can be removed from the Render environment.

## Free tier limits

- The service sleeps after 15 minutes without traffic. The next request takes about a minute.
- The database expires 30 days after creation. Render deletes it 14 days later unless it is upgraded.
- Free databases have no Render backups. Use `pg_dump` with the external database URL before the expiry date, and regularly once real data is entered.
- There is no shell, which is why migrations run at startup.

Upgrade the database before relying on it for real bookings.

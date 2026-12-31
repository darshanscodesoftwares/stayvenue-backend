import { app } from './app.js';
import { env } from './config/env.js';
import { closeDatabasePool } from './database/pool.js';
import { createDueBills } from './modules/rentals/rentals.js';

const server = app.listen(env.PORT, () => {
  console.info(
    `${env.APP_NAME} API listening on port ${env.PORT} (${env.NODE_ENV})`,
  );
});

server.on('error', (error) => {
  console.error('HTTP server failed', error.message);
  process.exitCode = 1;
});

// Free hosting sleeps when unused, so this also runs each time the server wakes.
async function billRentals() {
  try {
    const created = await createDueBills();
    if (created) console.info(`Created ${created} rental draft bills`);
  } catch (error) {
    console.error('Automatic rental bills failed', error);
  }
}

server.once('listening', () => {
  void billRentals();
  setInterval(() => void billRentals(), 15 * 60_000).unref();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
});

let shuttingDown = false;

function shutdown(signal: NodeJS.Signals) {
  if (shuttingDown) {
    return;
  }

  shuttingDown = true;
  console.info(`Received ${signal}. Closing the HTTP server.`);

  const shutdownTimeout = setTimeout(() => {
    console.error('Shutdown did not complete within 10 seconds');
    process.exit(1);
  }, 10_000);
  shutdownTimeout.unref();

  server.close(async (serverError) => {
    try {
      await closeDatabasePool();

      if (serverError) {
        throw serverError;
      }

      console.info('Shutdown complete');
    } catch (error) {
      console.error('Shutdown failed', error);
      process.exitCode = 1;
    } finally {
      clearTimeout(shutdownTimeout);
    }
  });
}

import { performance } from 'node:perf_hooks';
import type { RequestHandler } from 'express';

export const requestLogger: RequestHandler = (req, res, next) => {
  const start = performance.now();

  res.once('finish', () => {
    console.info(
      JSON.stringify({
        event: 'http_request',
        method: req.method,
        route: req.route?.path ?? null,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - start),
      }),
    );
  });

  next();
};

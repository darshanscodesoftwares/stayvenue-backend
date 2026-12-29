import cors from 'cors';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import helmet from 'helmet';
import { env } from './config/env.js';
import { errorHandler, notFound } from './middleware/errorHandler.js';
import { requestLogger } from './middleware/requestLogger.js';
import { rateLimitKey } from './modules/auth/auth.js';
import { apiV1 } from './routes/index.js';
import { errorResponse } from './utils/apiResponse.js';

export const app = express();

app.disable('x-powered-by');
app.use(requestLogger);
app.use(helmet());
app.use(cors({ origin: env.FRONTEND_URL, credentials: true }));
app.use(
  '/api/v1',
  rateLimit({
    windowMs: 60_000,
    // Signed-in devices also save records for offline use after a refresh.
    limit: (req) => (rateLimitKey(req).startsWith('session:') ? 400 : 120),
    keyGenerator: rateLimitKey,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: (req) =>
      req.path === '/health' && (req.method === 'GET' || req.method === 'HEAD'),
    handler: (_req, res) =>
      res.status(429).json(errorResponse('RATE_LIMITED', 'Too many requests')),
  }),
  express.json({ limit: '300kb' }),
  apiV1,
);
app.use(notFound);
app.use(errorHandler);

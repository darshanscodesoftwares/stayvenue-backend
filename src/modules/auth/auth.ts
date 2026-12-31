import bcrypt from 'bcrypt';
import { Router } from 'express';
import type { Request, RequestHandler } from 'express';
import jwt from 'jsonwebtoken';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { env } from '../../config/env.js';
import {
  checkVersion,
  deviceDetails,
  onceTransaction,
} from '../../database/idempotency.js';
import { audit, db, one, transaction } from '../../database/query.js';
import { errorResponse } from '../../utils/apiResponse.js';
import { ApiError, email, name, paramId, send } from '../../utils/http.js';

export type Account = {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'staff';
  active: boolean;
};
export const password = z
  .string()
  .min(12)
  .max(72)
  .refine(
    (value) => Buffer.byteLength(value) <= 72,
    'Password must contain at most 72 bytes',
  );

const cookieName = 'stayvenue_session';
const cookieOptions = {
  httpOnly: true,
  sameSite: 'strict' as const,
  secure: env.NODE_ENV === 'production',
  path: '/api/v1',
};
const dummyHash = bcrypt.hash('unused-account-' + crypto.randomUUID(), 12);

function secret() {
  const configured = process.env.JWT_SECRET;
  if (!configured || Buffer.byteLength(configured) < 32) {
    throw new ApiError(
      503,
      'AUTH_UNCONFIGURED',
      'Set JWT_SECRET to a random secret of at least 32 bytes and restart the API.',
    );
  }
  return configured;
}

function lifetime() {
  const raw = process.env.JWT_EXPIRES_IN ?? '1d';
  const match = /^(\d+)([mhd])$/.exec(raw);
  const units: Record<string, number> = { m: 60, h: 3600, d: 86400 };
  const seconds = Number(match?.[1]) * (units[match?.[2] ?? ''] ?? 0);
  if (!Number.isInteger(seconds) || seconds < 60 || seconds > 604800) {
    throw new ApiError(
      503,
      'AUTH_UNCONFIGURED',
      'Set JWT_EXPIRES_IN to a duration between 1m and 7d.',
    );
  }
  return seconds;
}

function tokenSession(req: Request): string | undefined {
  const prefix = cookieName + '=';
  const token = req.headers.cookie
    ?.split(';')
    .map((entry) => entry.trim())
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length);
  if (!token) return;
  const signingKey = secret();
  try {
    const payload = jwt.verify(token, signingKey, {
      algorithms: ['HS256'],
      issuer: 'stayvenue',
      audience: 'stayvenue-web',
    });
    if (typeof payload === 'object' && z.uuid().safeParse(payload.jti).success)
      return payload.jti;
  } catch {
    return;
  }
}

/**
 * Whose request allowance to use. Everyone reaches the API through the same
 * proxies, so signed-in people are told apart by their session, not address.
 */
export function rateLimitKey(req: Request) {
  const session = tokenSession(req);
  return session
    ? 'session:' + session
    : 'address:' + ipKeyGenerator(req.ip ?? '');
}

export const checkOrigin: RequestHandler = (req, _res, next) => {
  const origin = req.get('origin');
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
    origin &&
    origin !== env.FRONTEND_URL
  ) {
    throw new ApiError(403, 'ORIGIN_DENIED', 'Request origin is not allowed.');
  }
  next();
};

export const authenticate: RequestHandler = async (req, res, next) => {
  const session = tokenSession(req);
  if (!session)
    throw new ApiError(401, 'SIGN_IN_REQUIRED', 'Please sign in to continue.');
  const result = await db().query<Account>(
    `SELECT u.id, u.name, u.email, u.role, u.active
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.id = $1 AND s.expires_at > now() AND u.active`,
    [session],
  );
  const user = result.rows[0];
  if (!user)
    throw new ApiError(
      401,
      'SESSION_EXPIRED',
      'Your session has expired. Please sign in again.',
    );
  res.locals.user = user;
  res.set('Cache-Control', 'no-store');
  next();
};

export function account(res: { locals: Record<string, unknown> }) {
  return res.locals.user as Account;
}

export const adminOnly: RequestHandler = (_req, res, next) => {
  if (account(res).role !== 'admin')
    throw new ApiError(
      403,
      'ADMIN_REQUIRED',
      'Administrator access is required.',
    );
  next();
};

export const authRouter = Router();
const loginLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 15,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  // Failed attempts count per account, so one person cannot lock out the rest.
  keyGenerator: (req) => {
    const address = email.safeParse((req.body as { email?: unknown })?.email);
    return address.success
      ? 'account:' + address.data
      : 'address:' + ipKeyGenerator(req.ip ?? '');
  },
  handler: (_req, res) =>
    res
      .status(429)
      .json(
        errorResponse(
          'RATE_LIMITED',
          'Too many sign-in attempts. Try again later.',
        ),
      ),
});

authRouter.post('/login', loginLimit, async (req, res) => {
  const input = z
    .object({ email, password: z.string().min(1).max(128) })
    .parse(req.body);
  const signingKey = secret();
  const seconds = lifetime();
  const result = await db().query<Account & { password_hash: string }>(
    'SELECT id, name, email, role, active, password_hash FROM users WHERE email = $1',
    [input.email],
  );
  const record = result.rows[0];
  const matches = await bcrypt.compare(
    input.password,
    record?.password_hash ?? (await dummyHash),
  );
  if (!record?.active || !matches || Buffer.byteLength(input.password) > 72) {
    throw new ApiError(
      401,
      'INVALID_CREDENTIALS',
      'Check your email and password.',
    );
  }
  const { id, name, email: address, role, active } = record;
  const session = await transaction(async (client) => {
    const current = await client.query(
      'SELECT id FROM users WHERE id=$1 AND active AND password_hash=$2 AND role=$3 FOR SHARE',
      [id, record.password_hash, role],
    );
    if (!current.rowCount) {
      throw new ApiError(
        401,
        'INVALID_CREDENTIALS',
        'Check your email and password.',
      );
    }
    await client.query('DELETE FROM sessions WHERE expires_at <= now()');
    return one<{ id: string }>(
      client,
      "INSERT INTO sessions(user_id, expires_at) VALUES ($1, now() + ($2::integer * interval '1 second')) RETURNING id",
      [id, seconds],
    );
  });
  const token = jwt.sign({}, signingKey, {
    algorithm: 'HS256',
    issuer: 'stayvenue',
    audience: 'stayvenue-web',
    subject: id,
    jwtid: session.id,
    expiresIn: seconds,
  });
  res.cookie(cookieName, token, { ...cookieOptions, maxAge: seconds * 1000 });
  res.set('Cache-Control', 'no-store');
  send(res, { id, name, email: address, role, active });
});
authRouter.get('/session', authenticate, (_req, res) =>
  send(res, account(res)),
);
authRouter.post('/logout', async (req, res) => {
  const session = tokenSession(req);
  if (session)
    await db().query('DELETE FROM sessions WHERE id = $1', [session]);
  res.clearCookie(cookieName, cookieOptions);
  send(res, { signedOut: true });
});

const staffSchema = z.object({
  name,
  email,
  password,
  role: z.enum(['admin', 'staff']).default('staff'),
});
export const staffRouter = Router();
staffRouter.use(adminOnly);
staffRouter.get('/', async (_req, res) => {
  const result = await db().query<Account>(
    'SELECT id,name,email,role,active,updated_at FROM users ORDER BY name,id',
  );
  send(res, result.rows);
});
staffRouter.post('/', async (req, res) => {
  const input = staffSchema.parse(req.body);
  const hash = await bcrypt.hash(input.password, 12);
  const result = await transaction(async (client) => {
    const user = await one<Account>(
      client,
      'INSERT INTO users(name,email,password_hash,role) VALUES ($1,$2,$3,$4) RETURNING id,name,email,role,active',
      [input.name, input.email, hash, input.role],
    );
    await audit(client, account(res).id, 'created', 'user', user.id, {
      role: user.role,
    });
    return user;
  });
  send(res, result, 201);
});
staffRouter.patch('/:id', async (req, res) => {
  const userId = paramId(req);
  const author = account(res);
  const input = z
    .object({
      name,
      email,
      password: password.optional(),
      role: z.enum(['admin', 'staff']),
      active: z.boolean(),
    })
    .parse(req.body);
  if (userId === author.id && (input.role !== 'admin' || !input.active)) {
    throw new ApiError(
      409,
      'SELF_ADMIN_REQUIRED',
      'You cannot deactivate or demote your own administrator account.',
    );
  }
  const { base_updated_at } = deviceDetails(req.body);
  const hash = input.password ? await bcrypt.hash(input.password, 12) : null;
  const user = await onceTransaction(req, author.id, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(629273505)');
    const current = await one<Account>(
      client,
      'SELECT role,active FROM users WHERE id=$1',
      [author.id],
    );
    if (!current.active || current.role !== 'admin') {
      throw new ApiError(
        403,
        'ADMIN_REQUIRED',
        'Administrator access is required.',
      );
    }
    const prior = await one<Account>(
      client,
      'SELECT id,role,active FROM users WHERE id=$1 FOR UPDATE',
      [userId],
    );
    await checkVersion(client, 'users', userId, base_updated_at);
    const updated = await one<Account>(
      client,
      `UPDATE users SET name=$2,email=$3,role=$4,active=$5,password_hash=coalesce($6,password_hash),updated_at=now()
      WHERE id=$1 RETURNING id,name,email,role,active,updated_at`,
      [userId, input.name, input.email, input.role, input.active, hash],
    );
    if (hash || prior.role !== input.role || !input.active)
      await client.query('DELETE FROM sessions WHERE user_id=$1', [userId]);
    await audit(client, author.id, 'updated', 'user', userId, {
      role: updated.role,
      active: updated.active,
      passwordReset: Boolean(hash),
    });
    return updated;
  });
  send(res, user);
});

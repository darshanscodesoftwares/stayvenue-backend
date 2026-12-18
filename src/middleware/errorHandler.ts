import { STATUS_CODES } from 'node:http';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { errorResponse } from '../utils/apiResponse.js';
import { ApiError } from '../utils/http.js';

export const notFound: RequestHandler = (_req, res) => {
  res.status(404).json(errorResponse('NOT_FOUND', 'Endpoint not found'));
};

export const errorHandler: ErrorRequestHandler = (
  error: unknown,
  _req,
  res,
  next,
) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof ApiError) {
    res.status(error.status).json(errorResponse(error.code, error.message));
    return;
  }
  if (error instanceof ZodError) {
    const issue = error.issues[0];
    const field = issue?.path.join('.');
    res
      .status(422)
      .json(
        errorResponse(
          'VALIDATION',
          field
            ? `${field}: ${issue?.message}`
            : (issue?.message ?? 'Invalid input'),
        ),
      );
    return;
  }
  const code =
    error && typeof error === 'object' && 'code' in error
      ? error.code
      : undefined;
  if (code === '23P01' || code === '23505') {
    res
      .status(409)
      .json(
        code === '23P01'
          ? errorResponse(
              'BOOKING_CONFLICT',
              'This room or venue already has a reservation during that time.',
            )
          : errorResponse(
              'DUPLICATE_RECORD',
              'A record with those details already exists.',
            ),
      );
    return;
  }
  if (
    code === '23503' ||
    code === '23514' ||
    code === '22003' ||
    code === '22008'
  ) {
    res
      .status(422)
      .json(
        errorResponse(
          'INVALID_RECORD',
          'Check the selected records, dates, and amounts.',
        ),
      );
    return;
  }
  const status =
    error && typeof error === 'object' && 'status' in error
      ? error.status
      : undefined;
  if (
    typeof status === 'number' &&
    Number.isInteger(status) &&
    status >= 400 &&
    status < 500
  ) {
    res
      .status(status)
      .json(
        errorResponse(
          'REQUEST_ERROR',
          STATUS_CODES[status] ?? 'Invalid request',
        ),
      );
    return;
  }
  if (process.env.NODE_ENV === 'development')
    console.error('Unhandled request error', error);
  else
    console.error(
      'Unhandled request error',
      error instanceof Error ? error.name : typeof error,
      code,
    );
  res
    .status(500)
    .json(errorResponse('INTERNAL_ERROR', 'Internal server error'));
};

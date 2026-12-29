import {
  authenticate,
  authRouter,
  checkOrigin,
  staffRouter,
} from '../modules/auth/auth.js';
import { settingsRouter } from '../modules/settings/settings.js';
import { bookingRouter } from '../modules/bookings/bookings.js';
import { invoiceRouter } from '../modules/invoices/invoices.js';
import { paymentRouter } from '../modules/payments/payments.js';
import { catalogRouter } from '../modules/rooms/catalog.js';
import { analyticsRouter } from '../modules/dashboard/analytics.js';
import { rentalRouter } from '../modules/rentals/rentals.js';
import { deletionRouter } from '../modules/deletion/deletion.js';
import { offlineRouter } from '../modules/offline/snapshot.js';

import { Router } from 'express';
import { env } from '../config/env.js';
import { successResponse } from '../utils/apiResponse.js';

export const apiV1 = Router();

apiV1.get('/health', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(successResponse({ status: 'ok', app: env.APP_NAME }));
});

apiV1.use(checkOrigin);
apiV1.use('/auth', authRouter);
apiV1.use(authenticate);
apiV1.use(deletionRouter);
apiV1.use('/staff', staffRouter);
apiV1.use('/settings', settingsRouter);
apiV1.use('/bookings', bookingRouter);
apiV1.use('/invoices', invoiceRouter);
apiV1.use('/payments', paymentRouter);
apiV1.use('/rentals', rentalRouter);
apiV1.use('/offline', offlineRouter);
apiV1.use(catalogRouter, analyticsRouter);

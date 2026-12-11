import express from 'express';
import cors from 'cors';
import { accountsRoutes } from './accounts';
import { catalogRoutes } from './catalogRoutes';
import { portfolioRoutes } from './portfolio';
import { conceptOrderRoutes, conceptDiscoveryRoutes } from './conceptOrders';
import { rentalRoutes } from './rentals';
import { yearbookRoutes } from './yearbook';
import { albumRoutes, sharedAlbumRoutes } from './albums';
import { deliveryRoutes } from './deliveries';
import { staffRoutes } from './staff';
import { analyticsRoutes } from './analytics';
import { shootFeedRoutes } from './shootFeed';
import { publicRoutes, availabilityRoutes } from './public';
import { packageContentRoutes } from './packageContent';
import { feedbackRoutes } from './feedback';
import { saleProposalRoutes } from './saleProposals';
import { paymentRoutes } from './sepay';
import { backgroundRoutes, queuedAlbumRoutes } from './jobs';
import { sqlError } from './http';
import { packageMediaDirectory } from '../services/packageMedia';
import { printCatalogMediaDirectory } from '../services/printStorage';
import { sqlPrintCatalogRoutes } from './printCatalog';
import { sqlPrintOrderRoutes } from './printOrders';

export function createSqlApp() {
  const app = express();
  app.disable('x-powered-by');
  if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
  const origins = process.env.CORS_ORIGIN;
  app.use(
    cors(
      origins
        ? { origin: origins.split(',').map((value) => value.trim()), credentials: true }
        : process.env.NODE_ENV === 'production'
          ? { origin: false }
          : undefined,
    ),
  );
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    });
    next();
  });
  app.use((req, res, next) => {
    if (
      process.env.MYSQL_MAINTENANCE_MODE === 'true' &&
      req.path.startsWith('/api/') &&
      !['/api/health', '/api/payments/sepay/webhook'].includes(req.path) &&
      req.method !== 'OPTIONS'
    ) {
      res.status(503).set('Retry-After', '60').json({
        success: false,
        message: 'Hệ thống đang chuyển dữ liệu. Vui lòng giữ nội dung và thử lại sau.',
        data: null,
      });
      return;
    }
    next();
  });
  app.use('/api/payments', paymentRoutes());
  app.use(express.json({ limit: '3mb' }));
  app.use(
    '/api/media/packages',
    express.static(packageMediaDirectory(), {
      dotfiles: 'deny',
      index: false,
      maxAge: '1y',
      immutable: true,
    }),
  );
  app.use(
    '/api/media/print-catalog',
    express.static(printCatalogMediaDirectory(), {
      dotfiles: 'deny',
      index: false,
      maxAge: '1y',
      immutable: true,
    }),
  );
  const accounts = accountsRoutes(),
    catalog = catalogRoutes(),
    yearbook = yearbookRoutes(),
    staff = staffRoutes(),
    analytics = analyticsRoutes();
  app.use('/api/auth', accounts.auth);
  app.use('/api/users', accounts.users);
  app.use('/api/roles', accounts.roles);
  app.use('/api/account-requests', accounts.accountRequests);
  app.use('/api/sales/order-proposals', saleProposalRoutes());
  app.use('/api/photographers', portfolioRoutes());
  app.use('/api/photographers', availabilityRoutes());
  app.use('/api/concepts', conceptDiscoveryRoutes());
  app.use('/api/concepts', catalog.concepts);
  for (const [base, service] of [
    ['/api/bookings', 'yearbook'],
    ['/api/concept-orders', 'concept'],
  ] as const) {
    app.use(base + '/:id/album', queuedAlbumRoutes(service));
    app.use(base + '/:id/album', albumRoutes(service));
    app.use(base + '/:id/delivery', deliveryRoutes(service));
  }
  app.use('/api/public/albums/:publicId', sharedAlbumRoutes('yearbook'));
  app.use('/api/public/concept-albums/:publicId', sharedAlbumRoutes('concept'));
  app.use('/api/workflows', shootFeedRoutes());
  app.use('/api/workflows', yearbook.workflows);
  app.use('/api/bookings', yearbook.bookings);
  app.use('/api/public/member-intake', yearbook.memberIntake);
  app.use('/api/concept-orders', conceptOrderRoutes());
  app.use('/api/rentals', rentalRoutes());
  app.use('/api/public', publicRoutes());
  app.use('/api/customers', staff.customers);
  app.use('/api/students', staff.students);
  app.use('/api/schedules', staff.schedules);
  app.use('/api/categories', staff.categories);
  app.use('/api/transactions', staff.transactions);
  app.use('/api/packages', packageContentRoutes());
  app.use('/api/packages', catalog.packages);
  app.use('/api/costumes', catalog.costumes);
  app.use('/api/costume-types', catalog.types);
  app.use('/api/dashboard', analytics.dashboard);
  app.use('/api/reports', analytics.reports);
  app.use('/api/feedbacks', feedbackRoutes());
  app.use('/api/background-jobs', backgroundRoutes());
  app.use('/api/print-catalog', sqlPrintCatalogRoutes());
  app.use('/api/print-orders', sqlPrintOrderRoutes());
  app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));
  app.use(sqlError);
  return app;
}

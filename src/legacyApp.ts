import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import path from 'path';
import connectDB from './config/db';
import authRoutes from './routes/auth';
import categoryRoutes from './routes/categories';
import costumeRoutes from './routes/costumes';
import costumeTypeRoutes from './routes/costumeTypes';
import customerRoutes from './routes/customers';
import feedbackRoutes from './routes/feedbacks';
import packageRoutes from './routes/packages';
import publicRoutes from './routes/public';
import scheduleRoutes from './routes/schedules';
import studentRoutes from './routes/students';
import transactionRoutes from './routes/transactions';
import userRoutes from './routes/users';
import roleRoutes from './routes/roles';
import dashboardRoutes from './routes/dashboard';
import accountRequestRoutes from './routes/accountRequests';
import bookingRoutes from './routes/bookings';
import workflowRoutes from './routes/workflows';
import rentalRoutes from './routes/rentals';
import reportRoutes from './routes/reports';
import photographerRoutes from './routes/photographerAvailability';
import photographerPortfolioRoutes from './routes/photographerPortfolio';
import paymentRoutes from './routes/payments';
import conceptRoutes from './routes/concepts';
import conceptOrderRoutes, { publicConceptAlbums } from './routes/conceptOrders';
import printCatalogRoutes from './routes/printCatalog';
import printOrderRoutes from './routes/printOrders';
import { expireConceptOrders } from './services/conceptBooking';
import { expirePrintOrders } from './services/printOrders';
import { ensureDefaultPrintCatalog } from './services/printCatalog';
import { printCatalogMediaDirectory } from './services/printStorage';
import PrintMaterial from './models/PrintMaterial';
import PrintSize from './models/PrintSize';
import PrintFrame from './models/PrintFrame';
import PrintGlass from './models/PrintGlass';
import PrintProduct from './models/PrintProduct';
import PrintUploadFile from './models/PrintUploadFile';
import PrintGiftEntitlement from './models/PrintGiftEntitlement';
import PrintOrder from './models/PrintOrder';
import PrintOrderItem from './models/PrintOrderItem';
import PrintOrderStatusHistory from './models/PrintOrderStatusHistory';
import PrintPayment from './models/PrintPayment';
import ShippingInformation from './models/ShippingInformation';
import Concept from './models/Concept';
import ConceptDetail from './models/ConceptDetail';
import PhotographerProfile from './models/PhotographerProfile';
import ConceptOrder from './models/ConceptOrder';
import ConceptAlbum from './models/ConceptAlbum';
import ConceptPhoto from './models/ConceptPhoto';
import { startBookingExpiry } from './services/bookingExpiry';
import { packageMediaDirectory } from './services/packageMedia';
import { emailConfig, startEmailWorker } from './services/email';
import EmailOutbox from './models/EmailOutbox';
import BookingDeliveryPhoto from './models/BookingDeliveryPhoto';
import { ensureDeliveryStorage } from './services/bookingDelivery';
import BookingAlbum from './models/BookingAlbum';
import BookingAlbumPhoto from './models/BookingAlbumPhoto';
import BookingAlbumSelection from './models/BookingAlbumSelection';
import { initializeJobRuntime } from './services/jobQueue';
import BackgroundOperation from './models/BackgroundOperation';
import backgroundJobsRoutes from './routes/backgroundJobs';

const envFile = '.env';
dotenv.config({ path: path.resolve(__dirname, '..', envFile) });

const app = express();

const corsOrigin = process.env.CORS_ORIGIN;
app.disable('x-powered-by');
if (process.env.NODE_ENV === 'production') app.set('trust proxy', 1);
app.use(
  cors(
    corsOrigin
      ? { origin: corsOrigin.split(',').map((origin) => origin.trim()), credentials: true }
      : process.env.NODE_ENV === 'production'
        ? { origin: false }
        : undefined,
  ),
);
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});
app.use('/api/payments', paymentRoutes);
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

app.use('/api/auth', authRoutes);
app.use('/api/account-requests', accountRequestRoutes);
app.use('/api/workflows', workflowRoutes);
app.use('/api/rentals', rentalRoutes);
app.use('/api/bookings', bookingRoutes);
app.use('/api/concepts', conceptRoutes);
app.use('/api/concept-orders', conceptOrderRoutes);
app.use('/api/public/concept-albums', publicConceptAlbums);
app.use('/api/customers', customerRoutes);
app.use('/api/schedules', scheduleRoutes);
app.use('/api/transactions', transactionRoutes);
app.use('/api/categories', categoryRoutes);
app.use('/api/users', userRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/photographers', photographerPortfolioRoutes);
app.use('/api/photographers', photographerRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/packages', packageRoutes);
app.use('/api/costumes', costumeRoutes);
app.use('/api/costume-types', costumeTypeRoutes);
app.use('/api/public', publicRoutes);
app.use('/api/feedbacks', feedbackRoutes);
app.use('/api/dashboard', dashboardRoutes);
app.use('/api/reports', reportRoutes);
app.use('/api/background-jobs', backgroundJobsRoutes);
app.use('/api/print-catalog', printCatalogRoutes);
app.use('/api/print-orders', printOrderRoutes);

app.get('/api/health', (_req, res) => res.json({ status: 'ok' }));

// Global error handler
app.use((err: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err.stack);
  res.status(500).json({ message: 'Internal server error' });
});

const PORT = Number(process.env.PORT) || 5000;

connectDB().then(async () => {
  await initializeJobRuntime();
  await BackgroundOperation.init();
  emailConfig();
  await EmailOutbox.init();
  await ensureDeliveryStorage();
  await BookingDeliveryPhoto.init();
  await BookingAlbum.init();
  await BookingAlbumPhoto.init();
  await BookingAlbumSelection.init();
  for (const model of [
    Concept,
    ConceptDetail,
    PhotographerProfile,
    ConceptOrder,
    ConceptAlbum,
    ConceptPhoto,
    PrintMaterial,
    PrintSize,
    PrintFrame,
    PrintGlass,
    PrintProduct,
    PrintUploadFile,
    PrintGiftEntitlement,
    PrintOrder,
    PrintOrderItem,
    PrintOrderStatusHistory,
    PrintPayment,
    ShippingInformation,
  ])
    await model.init();
  await ensureDefaultPrintCatalog().catch((e) =>
    console.error('[Print catalog init]', (e as Error).message),
  );
  let expiring = false;
  const tick = async () => {
    if (expiring) return;
    expiring = true;
    try {
      await expireConceptOrders();
      await expirePrintOrders();
    } catch (e) {
      console.error('[Concept expiry]', (e as Error).message);
    } finally {
      expiring = false;
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), 60000);
  timer.unref();
  startBookingExpiry();
  startEmailWorker();
  const host =
    process.env.SEPAY_ENABLED === 'true' && process.env.SEPAY_MODE === 'sandbox'
      ? '127.0.0.1'
      : '0.0.0.0';
  app.listen(PORT, host, () => console.log(`Server running on port ${PORT}`));
});

export default app;

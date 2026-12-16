import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import dotenv from 'dotenv';
import { connectDB } from './config/db.js';
import { errorHandler } from './middleware/error.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

// Middleware
app.use(helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" }
}));
app.use(cors({
    origin: process.env.FRONTEND_URL || 'http://localhost:5173',
    credentials: true
}));
app.use(morgan('dev'));
app.use(express.json({ verify: (req, res, buf) => { (req as any).rawBody = buf; } }));
app.use(cookieParser());

import { syncPermissions } from './utils/syncPermissions.js';

// Database
connectDB().then(async () => {
    // Session-assertion secret validation (design §3, secret-key segregation):
    // TELEGRAM_SESSION_SECRET is MANDATORY and has NO fallback to
    // TELEGRAM_HANDOFF_SECRET / JWT_SECRET / any default. Fail fast at
    // startup — a missing secret must not silently degrade to a weaker
    // signing key.
    const { validateSessionSecretConfigured } = await import('./services/telegramSession.service.js');
    if (!validateSessionSecretConfigured()) {
        console.error('[session-assertion] TELEGRAM_SESSION_SECRET is not configured. '
            + 'Session assertions cannot be signed and there is no fallback secret. Refusing to start.');
        process.exit(1);
    }

    syncPermissions();
    // B2: registry integrity pin + issue reconciler (design §4.7, §9.10).
    // The reconciler is a backend timer — recovery never depends on
    // Telegram re-delivery. It does NOT create production indexes
    // (autoIndex is disabled in production via config/db.ts).
    console.log(`[B2] command registry fingerprint: ${registryFingerprint()}`);
    startIssueReconciler({ intervalMs: 30_000 });

    // Session-assertion registry cleanup (audit-retention principle): a
    // timer marks expired assertions as revoked (reason 'expired') but
    // NEVER deletes records. Marking is safe under autoIndex-disabled
    // production config — no index creation happens here.
    const { sweepExpiredSessions } = await import('./services/telegramSession.service.js');
    const sessionSweepTimer = setInterval(async () => {
        try {
            const n = await sweepExpiredSessions();
            if (n > 0) console.log(`[session-assertion] swept ${n} expired assertion(s)`);
        } catch (err) {
            console.error('[session-assertion] sweep failed:', err);
        }
    }, 30_000);
    sessionSweepTimer.unref();
});

import userRoutes from './routes/user.routes.js';
import departmentRoutes from './routes/department.routes.js';
import jobTitleRoutes from './routes/jobTitle.routes.js';
import inventoryRoutes from './routes/inventory.routes.js';
import categoryRoutes from './routes/category.routes.js';
import maintenanceRoutes from './routes/maintenance.routes.js';
import disposalRoutes from './routes/disposal.routes.js';
import dashboardRoutes from './routes/dashboard.routes.js';
import { locationRoutes } from './routes/location.routes.js';
import { locationTypeRoutes } from './routes/locationType.routes.js';
import databaseRoutes from './routes/database.routes.js';
import assetTemplateRoutes from './routes/assetTemplate.routes.js';
import auditLogRoutes from './routes/auditLog.routes.js';
import telegramPairingRoutes from './routes/telegramPairing.routes.js';
import telegramWebhookRoutes from './routes/telegramWebhook.routes.js';
import telegramIhsRoutes from './routes/telegramIhs.routes.js';
import { startIssueReconciler } from './services/issueReconciler.service.js';
import { registryFingerprint } from './config/commandRegistry.js';

// Routes
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

import vendorRoutes from './routes/vendor.routes.js';

import authRoutes from './routes/auth.routes.js';
app.use('/api/v1/auth', authRoutes);

app.use('/api/v1/users', userRoutes);
app.use('/api/v1/departments', departmentRoutes);
app.use('/api/v1/job-titles', jobTitleRoutes);
app.use('/api/v1/categories', categoryRoutes);
app.use('/api/v1/inventory', inventoryRoutes);
app.use('/api/v1/maintenance', maintenanceRoutes);
app.use('/api/v1/disposal', disposalRoutes);

import branchRoutes from './routes/branch.routes.js';
app.use('/api/v1/branches', branchRoutes);

app.use('/api/v1/dashboard', dashboardRoutes);
app.use('/api/v1/locations', locationRoutes);
app.use('/api/v1/location-types', locationTypeRoutes);
app.use('/api/v1/database', databaseRoutes);
app.use('/api/v1/asset-templates', assetTemplateRoutes);
app.use('/api/v1/audit-logs', auditLogRoutes);
app.use('/api/v1', telegramPairingRoutes);
app.use('/api/v1', telegramWebhookRoutes);
// B2 IHT gateway: /telegram/action, /telegram/session/assert (design §8)
app.use('/api/v1', telegramIhsRoutes);
app.use('/api/v1/vendors', vendorRoutes);

import supplyRoutes from './routes/supply.routes.js';
app.use('/api/v1/supplies', supplyRoutes);

import unitRoutes from './routes/unit.routes.js';
app.use('/api/v1/units', unitRoutes);

import eventRoutes from './routes/event.routes.js';
app.use('/api/v1/events', eventRoutes);

import rentalRoutes from './routes/rental.routes.js';
app.use('/api/v1/rentals', rentalRoutes);

import assignmentRoutes from './routes/assignment.routes.js';
app.use('/api/v1/assignments', assignmentRoutes);

import transferRoutes from './routes/transfer.routes.js';
app.use('/api/v1/transfers', transferRoutes);

import uploadRoutes from './routes/upload.routes.js';
import importExportRoutes from './routes/importExport.routes.js';
import searchRoutes from './routes/search.routes.js';
import path from 'path';

import rolePermissionRoutes from './routes/rolePermission.routes.js';
import toolsRoutes from './routes/tools.routes.js';

app.use('/api/v1/upload', uploadRoutes); // Register upload routes
app.use('/api/v1/data', importExportRoutes); // Register import/export routes
app.use('/api/v1/search', searchRoutes); // Register search routes
app.use('/api/v1/role-permissions', rolePermissionRoutes); // Register role permissions routes
app.use('/api/v1/tools', toolsRoutes); // Register tools routes

import stockOpnameRoutes from './routes/stockOpname.routes.js';
app.use('/api/v1/stock-opname', stockOpnameRoutes);

import reportRoutes from './routes/report.routes.js';
app.use('/api/v1/reports', reportRoutes);

import notificationRoutes from './routes/notification.routes.js';
app.use('/api/v1/notifications', notificationRoutes);

// Serve uploaded files statically
app.use('/uploads', express.static(path.join(process.cwd(), 'uploads')));

// Error Handling
app.use(errorHandler);

app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});

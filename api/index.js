const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const session = require('express-session');
const cookieParser = require('cookie-parser');
const cors = require('cors');
const helmet = require('helmet');
const path = require('path');

// Load environment variables
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
if (process.env.SHOPIFY_API_KEY) process.env.SHOPIFY_API_KEY = process.env.SHOPIFY_API_KEY.trim();
if (process.env.SHOPIFY_API_SECRET) process.env.SHOPIFY_API_SECRET = process.env.SHOPIFY_API_SECRET.trim();
if (process.env.SHOPIFY_APP_URL) process.env.SHOPIFY_APP_URL = process.env.SHOPIFY_APP_URL.trim();
if (process.env.SESSION_SECRET) process.env.SESSION_SECRET = process.env.SESSION_SECRET.trim();
for (const key of Object.keys(process.env)) {
  if (
    key.startsWith('POSTGRES_') ||
    key.startsWith('PG') ||
    key === 'DATABASE_URL' ||
    key === 'DATABASE_URL_UNPOOLED'
  ) {
    const v = process.env[key];
    if (typeof v === 'string') process.env[key] = v.trim();
  }
}

require('@shopify/shopify-api/adapters/node');

const {
  Session,
  ApiVersion,
  DeliveryMethod,
  GraphqlQueryError,
  HttpResponseError,
} = require('@shopify/shopify-api');
const { shopifyApp } = require('@shopify/shopify-app-express');
const {
  applyShopifyDeploymentEnv,
  resolveShopifyHostName,
} = require('../lib/resolve-shopify-hostname');
const { configureSessionStorage } = require('../lib/configure-session-storage');
const { configureStaffStore } = require('../lib/staff-store');
const { createCommissionsUnlock } = require('../lib/commissions-unlock');
const { configureCompanyMetrics, normalizeShop } = require('../lib/company-metrics');
const { shopifyGraphql, uniqueErrorMessages } = require('../lib/shopify-gql');
const { createSidekickRouter } = require('../lib/sidekick');
const {
  createReportingRouter,
  createReportingService,
  configuredKeys: configuredReportingKeys,
} = require('../lib/reporting-api');
const { createOAuthRouter, createTokenService, configureOAuthStore } = require('../lib/mcp-oauth');
const { createMcpRouter } = require('../lib/mcp-server');
const {
  parseStartDate,
  applyStartDateChange,
  carryStartDateHistory,
  latestStartDateChange,
} = require('../lib/assignment-start-date');

applyShopifyDeploymentEnv();

// Simple in-memory cache with TTL for commission data
// Stores expensive query results (commission calculations) for 5 minutes
class CommissionCache {
  constructor(ttlMs = 5 * 60 * 1000) {
    this.cache = new Map();
    this.ttlMs = ttlMs;
  }

  makeKey(shopId, staffId) {
    return `commission:${shopId}:${staffId}`;
  }

  get(shopId, staffId) {
    const key = this.makeKey(shopId, staffId);
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return entry.data;
  }

  set(shopId, staffId, data) {
    const key = this.makeKey(shopId, staffId);
    this.cache.set(key, {
      data,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  clear(shopId, staffId) {
    if (staffId) {
      this.cache.delete(this.makeKey(shopId, staffId));
    } else {
      // Clear all for a shop
      const prefix = `commission:${shopId}:`;
      for (const key of this.cache.keys()) {
        if (key.startsWith(prefix)) {
          this.cache.delete(key);
        }
      }
    }
  }
}

const commissionCache = new CommissionCache();

// Input validation helpers to prevent common attacks and data issues
const validators = {
  email: (value) => {
    if (typeof value !== 'string') return false;
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && value.length <= 255;
  },

  string: (value, minLen = 1, maxLen = 1000) => {
    if (typeof value !== 'string') return false;
    return value.length >= minLen && value.length <= maxLen;
  },

  number: (value, min = -Infinity, max = Infinity) => {
    const num = Number(value);
    return !isNaN(num) && num >= min && num <= max;
  },

  id: (value) => {
    if (typeof value !== 'string') return false;
    return /^[a-zA-Z0-9_\-:.]+$/.test(value) && value.length <= 255;
  },

  pin: (value) => {
    return /^\d{4}$/.test(String(value || ''));
  },

  role: (value) => {
    return ['manager', 'rep'].includes(value);
  },

  commissionTier: (value) => {
    const num = Number(value);
    return !isNaN(num) && num >= 0 && num <= 100;
  },
};

function formatShopifyClientError(err) {
  if (err instanceof GraphqlQueryError) {
    const gqlErrs = err.body?.errors?.graphQLErrors;
    if (Array.isArray(gqlErrs) && gqlErrs.length > 0) {
      return uniqueErrorMessages(gqlErrs);
    }
  }
  if (err instanceof HttpResponseError && err.response?.body && typeof err.response.body === 'object') {
    try {
      const b = err.response.body;
      const gql = b.errors?.graphQLErrors;
      if (Array.isArray(gql) && gql.length > 0) {
        return uniqueErrorMessages(gql);
      }
    } catch (_) {
      /* ignore */
    }
  }
  return err.message || String(err);
}

function sendShopifyApiError(res, err) {
  const message = formatShopifyClientError(err);
  const lower = message.toLowerCase();
  const accessDenied =
    lower.includes('access denied') ||
    lower.includes('not authorized') ||
    lower.includes('must be installed on a shopify plus') ||
    lower.includes('shopify plus') && lower.includes('required') ||
    lower.includes('advanced') && lower.includes('store') ||
    /doesn't have a valid/i.test(message) ||
    (lower.includes('permission') && lower.includes('required'));

  const status = accessDenied ? 403 : 502;
  res.status(status).json({
    error: message,
    code: accessDenied ? 'SHOPIFY_ACCESS_DENIED' : 'SHOPIFY_API_ERROR',
  });
}

const app = express();
const isProduction = process.env.NODE_ENV === 'production';
const publicDir = path.join(process.cwd(), 'public');

function injectShopifyApiKeyMeta(html) {
  const apiKey = process.env.SHOPIFY_API_KEY || '';
  const safe = apiKey.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const mapboxToken = process.env.MAPBOX_PUBLIC_TOKEN || process.env.MAPBOX_ACCESS_TOKEN || '';
  const safeMapbox = mapboxToken.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  if (!html.includes('<head>')) return html;
  const embeddedHead = [
    `<meta name="shopify-api-key" content="${safe}">`,
    `<meta name="mapbox-token" content="${safeMapbox}">`,
    '<script src="https://cdn.shopify.com/shopifycloud/app-bridge.js"></script>',
  ].join('\n');
  return html.replace('<head>', `<head>\n${embeddedHead}\n`);
}

function sendAppHtmlFile(res, filename) {
  const filePath = path.join(publicDir, filename);
  const html = fs.readFileSync(filePath, 'utf8');
  const mtime = fs.statSync(filePath).mtimeMs;
  res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=300');
  res.setHeader('ETag', `"${filename}-${mtime}"`);
  res.type('html').send(injectShopifyApiKeyMeta(html));
}

app.set('trust proxy', 1);

// Security middleware
app.use(helmet({
  contentSecurityPolicy: false,
  frameguard: false,
}));

// The reporting API (/api/reporting) sets its own CORS policy: closed to
// browsers unless REPORTING_API_CORS_ORIGINS lists an origin. The app-wide
// `cors()` would answer every origin with `*`, so it skips that path.
// The MCP connector (/mcp, /oauth/*) sets its own too.
const appCors = cors();
app.use((req, res, next) => {
  const p = req.path || '';
  if (p.startsWith('/api/reporting/') || p === '/mcp' || p.startsWith('/oauth/')) return next();
  return appCors(req, res, next);
});
app.use(cookieParser());

function isShopifyWebhookRequest(req) {
  const path = req.path || '';
  const url = req.originalUrl || req.url || '';
  return path === '/webhooks' || url.split('?')[0] === '/webhooks';
}

// Shopify HMAC validation needs the raw webhook body. express.json() would
// consume the stream first and break /webhooks.
app.use((req, res, next) => {
  if (isShopifyWebhookRequest(req)) return next();
  express.json()(req, res, next);
});
app.use((req, res, next) => {
  if (isShopifyWebhookRequest(req)) return next();
  express.urlencoded({ extended: true })(req, res, next);
});

// Request logging middleware for debugging and monitoring
app.use((req, res, next) => {
  const start = Date.now();
  const originalSend = res.send;

  res.send = function(data) {
    const duration = Date.now() - start;
    const statusCode = res.statusCode;
    const method = req.method;
    const path = req.path;
    const query = Object.keys(req.query).length ? `?${new URLSearchParams(req.query)}` : '';
    const level = statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
    console.log(`[${level}] ${method} ${path}${query} ${statusCode} ${duration}ms`);
    res.send = originalSend;
    return originalSend.call(this, data);
  };

  next();
});

// Fail fast instead of hanging for the full Vercel maxDuration (300s).
// Production logs showed the embedded app's "/" route stall for the entire
// 300 seconds and come back as a 504 when the Postgres session lookup hit a
// connection hiccup (Neon compute slow to wake, transient network blip) —
// the merchant just sees a blank iframe for five minutes. This guard sends a
// prompt, retryable error well before that so Shopify Admin / the client can
// recover in seconds instead. It doesn't fix a slow/hung DB call itself, but
// bounds how long the merchant waits to find out something went wrong.
const REQUEST_TIMEOUT_MS = 20000;
// Commission rollups legitimately fan out to Shopify per assigned company.
// Keep them well under Vercel's 300s cap, but don't treat a 20s aggregation
// as a hung request the way we do for "/" / session lookups.
const COMMISSION_AGGREGATION_TIMEOUT_MS = 55000;
// The rollup cron has no merchant waiting on it, so the guard exists only to
// stay inside Vercel's 300s maxDuration. Giving it the 55s merchant budget was
// actively harmful: the chunk's own 50s work window plus its final writes ran
// past the guard, the 503 froze the invocation, and the run's cursor was lost.
// Sized against vercel.json's 300s maxDuration, not against each other by
// accident: the chunk stops paging at 240s, leaving 30s to write its terminal
// status before the guard fires and another 30s before Vercel hard-kills the
// invocation. The cron runs once a day (08:00 UTC). A per-minute schedule
// keeps Neon from scaling to zero and burns the free-plan compute allowance.
// claimBackfill's lease plus the per-page heartbeat still stop a second
// invocation from paging the same cursor.
const METRICS_CRON_TIMEOUT_MS = 270000;
const METRICS_CRON_WORK_MS = 240000;

function isMetricsCronRequest(req) {
  return req.path === '/api/metrics/cron-backfill';
}

function isCommissionAggregationRequest(req) {
  const p = req.path || '';
  if (req.method === 'POST' && p === '/api/metrics/backfill') return true;
  if (req.method !== 'GET') return false;
  if (p === '/api/commissions') return true;
  if (p === '/api/reports/commissions' || p === '/api/reports/commissions/export.csv') return true;
  if (p.startsWith('/api/analytics')) return true;
  if (p.startsWith('/api/reporting/')) return true;
  // MCP tool calls run the same reporting queries.
  if (req.method === 'POST' && p === '/mcp') return true;
  return (
    p.startsWith('/api/commissions/') &&
    p !== '/api/commissions/access' &&
    !p.includes('/pin')
  );
}

app.use((req, res, next) => {
  let timeoutMs = REQUEST_TIMEOUT_MS;
  if (isMetricsCronRequest(req)) timeoutMs = METRICS_CRON_TIMEOUT_MS;
  else if (isCommissionAggregationRequest(req)) timeoutMs = COMMISSION_AGGREGATION_TIMEOUT_MS;
  const timer = setTimeout(() => {
    if (!res.headersSent) {
      console.error(`[timeout-guard] ${req.method} ${req.originalUrl} exceeded ${timeoutMs}ms`);
      res.status(503).json({ error: 'Temporarily unavailable, please retry.', code: 'TIMEOUT_GUARD' });
    }
  }, timeoutMs);
  timer.unref?.();
  res.on('finish', () => clearTimeout(timer));
  res.on('close', () => clearTimeout(timer));
  next();
});

const {
  shopifySessionStorage,
  expressSessionStore,
  backend: sessionBackend,
  hasPersistentStorage,
} = configureSessionStorage({ Session, isProduction });

// Express session setup
app.use(session({
  store: expressSessionStore,
  secret: process.env.SESSION_SECRET || 'your-session-secret',
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: isProduction,
    sameSite: isProduction ? 'none' : 'lax',
    httpOnly: true,
    maxAge: 24 * 60 * 60 * 1000,
  },
}));

const hostName = resolveShopifyHostName();
if (!hostName) {
  throw new Error(
    'Shopify API: hostName is empty in production. Set SHOPIFY_APP_URL to your deployed origin (https://your-app.vercel.app) — required for hosted apps per Shopify deployment docs — or set SHOPIFY_HOSTNAME. Vercel: also set VERCEL_URL-backed preview or use SHOPIFY_APP_URL explicitly.',
  );
}

const hostScheme =
  process.env.HOST?.startsWith('https') ? 'https'
    : process.env.NODE_ENV === 'production' ? 'https'
      : 'http';

// Single Shopify initialization — shopifyApp() expects an api config object, not a shopifyApi() instance
const shopifyAppInstance = shopifyApp({
  api: {
    apiKey: process.env.SHOPIFY_API_KEY || 'dummy_key',
    apiSecretKey: process.env.SHOPIFY_API_SECRET || 'dummy_secret',
    scopes: [
      'read_companies',
      'write_companies',
      'read_customers',
      'write_customers',
      'read_orders',
      'read_all_orders',
      'read_metaobjects',
      'write_metaobjects',
    ],
    hostName,
    hostScheme,
    apiVersion: ApiVersion.October24,
    isEmbeddedApp: true,
  },
  auth: {
    path: '/auth',
    callbackPath: '/auth/callback',
  },
  webhooks: {
    path: '/webhooks',
  },
  sessionStorage: shopifySessionStorage,
});

const shopify = shopifyAppInstance.api;

const ensureInstalledOnShop = shopifyAppInstance.ensureInstalledOnShop();
const validateAuthenticatedSession = shopifyAppInstance.validateAuthenticatedSession();
const shopifyCspHeaders = shopifyAppInstance.cspHeaders();

app.get(shopifyAppInstance.config.auth.path, shopifyAppInstance.auth.begin());
app.get(
  shopifyAppInstance.config.auth.callbackPath,
  shopifyAppInstance.auth.callback(),
  shopifyAppInstance.redirectToShopifyOrAppRoot(),
);

// Routes (before static — do not let express.static answer `/` with public/index.html; we inject App Bridge meta)
app.get('/test-ui', (req, res) => sendAppHtmlFile(res, 'index.html'));
app.get('/test-ui/reports', (req, res) => sendAppHtmlFile(res, 'reports.html'));
app.get('/test-ui/analytics', (req, res) => sendAppHtmlFile(res, 'analytics.html'));

function sendAppPage(filename) {
  return (req, res) => {
    try {
      sendAppHtmlFile(res, filename);
    } catch (error) {
      console.error('Error loading app page', filename, error);
      res.status(500).send('Internal server error');
    }
  };
}

app.get('/exitiframe', (req, res) => {
  const redirectUri = req.query.redirectUri;
  if (!redirectUri) {
    return res.status(400).send('No redirectUri provided');
  }

  const safeRedirectUri = decodeURIComponent(redirectUri);

  let url;
  try {
    // Support both absolute URLs and relative paths by using the request's origin as fallback base
    url = new URL(safeRedirectUri, `${req.protocol}://${req.get('host')}`);
  } catch (err) {
    console.error('[exitiframe] Failed to parse redirectUri:', safeRedirectUri, err);
    return res.status(400).send(`Invalid redirectUri format: "${safeRedirectUri}"`);
  }

  const hostname = url.hostname;
  const isShopify = hostname.endsWith('.myshopify.com') || hostname === 'admin.shopify.com';
  const isSelf = hostname === req.hostname || hostname === 'localhost';

  if (!isShopify && !isSelf) {
    console.warn('[exitiframe] Domain not allowed:', hostname);
    return res.status(400).send(`Invalid redirectUri: domain "${hostname}" is not allowed.`);
  }

  res.send(`
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>Redirecting...</title>
      <script>
        document.addEventListener("DOMContentLoaded", function() {
          const redirectUri = ${JSON.stringify(safeRedirectUri)};
          if (window.top !== window.self) {
            window.top.location.href = redirectUri;
          } else {
            window.location.href = redirectUri;
          }
        });
      </script>
    </head>
    <body>
      <p>Redirecting to Shopify authentication...</p>
    </body>
    </html>
  `);
});

// Embedded app home: only ensureInstalledOnShop (matches server.js). Session tokens
// are validated on /api/* via validateAuthenticatedSession + App Bridge Bearer JWT.
app.get(
  '/',
  ensureInstalledOnShop,
  shopifyCspHeaders,
  sendAppPage(process.env.APP_HOME_HTML || 'index.html'),
);
// Sidekick links open `app://crm?company=…` (see lib/sidekick.js). Same page as
// `/`; public/index.html reads the query and opens that account with any draft.
app.get(
  '/crm',
  ensureInstalledOnShop,
  shopifyCspHeaders,
  sendAppPage(process.env.APP_HOME_HTML || 'index.html'),
);
app.get('/reports', ensureInstalledOnShop, shopifyCspHeaders, sendAppPage('reports.html'));
app.get('/analytics', ensureInstalledOnShop, shopifyCspHeaders, sendAppPage('analytics.html'));
app.get('/api-keys', ensureInstalledOnShop, shopifyCspHeaders, sendAppPage('api-keys.html'));

const staffStore = configureStaffStore({ isProduction });

// GraphQL client from the shop's stored offline session (falls back to any
// stored session with a token). Used by webhooks/backfill and the reporting
// API, which have no merchant browser session.
async function getOfflineGraphqlClient(shopDomain) {
  if (!shopDomain || typeof shopifySessionStorage.findSessionsByShop !== 'function') return null;
  const sessions = await shopifySessionStorage.findSessionsByShop(shopDomain);
  const session = (sessions || []).find((s) => s?.accessToken && !s.isOnline)
    || (sessions || []).find((s) => s?.accessToken);
  if (!session) return null;
  return new shopify.clients.Graphql({ session });
}

const companyMetrics = configureCompanyMetrics({
  isProduction,
  getOfflineGraphqlClient,
});

function orderWebhookHandler() {
  return {
    deliveryMethod: DeliveryMethod.Http,
    callbackUrl: shopifyAppInstance.config.webhooks.path,
    callback: async (_topic, shop, body) => {
      const payload = typeof body === 'string' ? JSON.parse(body) : body;
      const result = await companyMetrics.ingestWebhook(shop, payload);
      if (result.applied) commissionCache.clear(shop);
    },
  };
}

// Refunds get their own topic because a money-only refund (no line items
// returned) never changes current_total_price and often never even fires
// orders/updated for third-party apps — so it's the only reliable way to
// net a refund out of a rep's commission revenue.
function refundWebhookHandler() {
  return {
    deliveryMethod: DeliveryMethod.Http,
    callbackUrl: shopifyAppInstance.config.webhooks.path,
    callback: async (_topic, shop, body) => {
      const payload = typeof body === 'string' ? JSON.parse(body) : body;
      const result = await companyMetrics.ingestRefund(shop, payload);
      if (result.applied) commissionCache.clear(shop);
    },
  };
}

app.post(
  shopifyAppInstance.config.webhooks.path,
  ...shopifyAppInstance.processWebhooks({
    webhookHandlers: {
      ORDERS_CREATE: orderWebhookHandler(),
      ORDERS_UPDATED: orderWebhookHandler(),
      ORDERS_CANCELLED: orderWebhookHandler(),
      REFUNDS_CREATE: refundWebhookHandler(),
    },
  }),
);

app.get('/api/health', async (req, res) => {
  const shop = String(req.query.shop || '').trim();
  let orderRollup = { enabled: companyMetrics.enabled, ready: false, status: companyMetrics.enabled ? 'unknown' : 'disabled' };
  if (companyMetrics.enabled && shop) {
    orderRollup = await companyMetrics.status(shop);
  } else if (companyMetrics.enabled) {
    orderRollup = { enabled: true, ready: false, status: 'pending' };
  }
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    hostName,
    sessionStorage: sessionBackend,
    persistentSessions: hasPersistentStorage,
    orderRollup,
    warning: isProduction && !hasPersistentStorage
      ? 'Set REDIS_URL (Upstash) or DATABASE_URL (Neon/Supabase Postgres) for production sessions.'
      : undefined,
  });
});

// Decode the App Bridge session token (already required by validateAuthenticatedSession)
// to get a stable per-user Shopify ID. Offline sessions carry no per-user info, so this
// JWT is the only reliable way to know *who* is making the request, not just *which shop*.
const getShopifyUserId = async (req) => {
  const match = req.headers.authorization?.match(/Bearer (.+)/);
  if (!match) return null;
  try {
    const payload = await shopify.session.decodeSessionToken(match[1]);
    return payload.sub || null;
  } catch (err) {
    console.warn('Failed to decode session token', err.message);
    return null;
  }
};

// Get current user from session
const getCurrentUser = async (req, res) => {
  const session = res.locals.shopify?.session;
  if (!session) return null;
  const shopifyUserId = await getShopifyUserId(req);
  return {
    shop: session.shop,
    id: session.id,
    shopifyUserId,
  };
};

// Check if user is manager
const isManager = async (user) => {
  if (!user?.shopifyUserId) return false;
  const staffRecord = await staffStore.findByShopifyUserId(user.shopifyUserId);
  return staffRecord?.role === 'manager';
};

// "Has this person entered their 4-digit code?" — remembered in the session
// cookie AND server-side against their Shopify session, because the embedded
// iframe's cookie is dropped by some browsers (see lib/commissions-unlock.js).
const commissionsUnlock = createCommissionsUnlock({
  staffStore,
  decodeSessionToken: (token) => shopify.session.decodeSessionToken(token),
});

// CRM writes (notes, sample boxes) need a claimed staff record (Isaac,
// 2026-11-11), so every note has a real author and only the team can write.
// Sends the 403 itself and returns null when the caller has no record.
const requireStaffWriter = async (req, res) => {
  const user = await getCurrentUser(req, res);
  const staff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
  if (!staff) {
    res.status(403).json({
      error: 'Only Wholesale CRM staff can save notes. Use "Link My Account" or ask a manager to add you as staff.',
      code: 'STAFF_REQUIRED',
    });
    return null;
  }
  return staff;
};

// Commissions show real pay figures, so viewing them needs a rep's own
// 4-digit code on top of Shopify login — see docs on the self-claim flow
// above staffStore.claim: identity there is self-asserted with no
// verification, so a PIN tied to the staff record (not the Shopify login)
// is what actually keeps someone from seeing another rep's numbers.
const PIN_MAX_ATTEMPTS = 5;
const { promisify } = require('util');
const scryptAsync = promisify(crypto.scrypt);

async function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await scryptAsync(pin, salt, 64);
  return `${salt}:${hash.toString('hex')}`;
}

async function verifyPinHash(pin, stored) {
  if (!stored) return false;
  const [salt, hash] = stored.split(':');
  if (!salt || !hash) return false;
  try {
    const candidate = await scryptAsync(pin, salt, 64);
    const a = Buffer.from(hash, 'hex');
    const b = candidate;
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

const getGraphqlClient = async (req, res) => {
  const sessionData = res.locals.shopify?.session;
  if (!sessionData) return null;
  return new shopify.clients.Graphql({ session: sessionData });
};

function decodeRouteParam(value) {
  if (!value || typeof value !== 'string') return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Lightweight single-company read, used only to check the current assignment
// before allowing a rep to self-assign/release (avoids re-fetching every
// company + its orders just to authorize one write).
const getCompanyAssignedStaff = async (client, companyId) => {
  const query = `
    query getCompanyAssignment($id: ID!) {
      company(id: $id) {
        id
        metafield(namespace: "clnf", key: "assigned_staff") {
          value
        }
      }
    }
  `;
  const data = await shopifyGraphql(client, query, { id: companyId }, 'fetch company assignment');
  const value = data?.company?.metafield?.value;
  if (!value) return null;
  try {
    return JSON.parse(value) || null;
  } catch (e) {
    return null;
  }
};

const getCompanyAssignedStaffId = async (client, companyId) => {
  const assigned = await getCompanyAssignedStaff(client, companyId);
  return assigned?.staffId || null;
};

// Same read plus the metafield's updatedAt, which stands in for `assignedAt`
// on assignments saved before that field existed (see enrichCompany).
const getCompanyAssignmentRecord = async (client, companyId) => {
  const query = `
    query getCompanyAssignmentRecord($id: ID!) {
      company(id: $id) {
        id
        metafield(namespace: "clnf", key: "assigned_staff") {
          value
          updatedAt
          compareDigest
        }
      }
    }
  `;
  const data = await shopifyGraphql(client, query, { id: companyId }, 'fetch company assignment record');
  const metafield = data?.company?.metafield;
  let assigned = null;
  try {
    assigned = metafield?.value ? JSON.parse(metafield.value) || null : null;
  } catch (e) {
    assigned = null;
  }
  return { assigned, updatedAt: metafield?.updatedAt || null, compareDigest: metafield?.compareDigest || null };
};

const companyMetafieldDefinitions = new Map([
  ['crm_notes', 'CRM notes'],
  ['sample_box', 'Sample box'],
]);
const confirmedCompanyMetafieldDefinitions = new Set();

async function ensureCompanyMetafieldDefinition(client, key) {
  const name = companyMetafieldDefinitions.get(key);
  const cacheKey = `${client?.session?.shop || 'unknown'}:${key}`;
  if (!name || confirmedCompanyMetafieldDefinitions.has(cacheKey)) return;

  const query = `
    query getCompanyMetafieldDefinition($key: String!) {
      metafieldDefinition(identifier: { namespace: "clnf", key: $key, ownerType: COMPANY }) {
        id
      }
    }
  `;
  const existing = await shopifyGraphql(
    client,
    query,
    { key },
    `get company metafield definition ${key}`,
  );
  if (!existing?.metafieldDefinition) {
    const mutation = `
      mutation createCompanyMetafieldDefinition($definition: MetafieldDefinitionInput!) {
        metafieldDefinitionCreate(definition: $definition) {
          createdDefinition {
            id
          }
          userErrors {
            code
            message
          }
        }
      }
    `;
    const created = await shopifyGraphql(client, mutation, {
      definition: {
        name,
        namespace: 'clnf',
        key,
        type: 'json',
        ownerType: 'COMPANY',
      },
    }, `create company metafield definition ${key}`);
    const errors = created?.metafieldDefinitionCreate?.userErrors || [];
    const unexpected = errors.filter((error) => error.code !== 'TAKEN');
    if (unexpected.length) {
      throw new Error(unexpected.map((error) => error.message).join('; '));
    }
  }
  confirmedCompanyMetafieldDefinitions.add(cacheKey);
}

// Metafields are written via the resource-agnostic metafieldsSet mutation.
// (companyUpdate's CompanyInput no longer accepts an `id` or `metafields` field.)
// `compareDigest` (optional, per value) makes Shopify refuse the write when
// the metafield changed since it was read; that throws with code STALE_OBJECT.
const setCompanyMetafields = async (client, companyId, values) => {
  await Promise.all(values.map(({ key }) => ensureCompanyMetafieldDefinition(client, key)));
  const mutation = `
    mutation setCompanyMetafields($metafields: [MetafieldsSetInput!]!) {
      metafieldsSet(metafields: $metafields) {
        metafields {
          id
          key
          value
        }
        userErrors {
          field
          message
          code
        }
      }
    }
  `;

  const data = await shopifyGraphql(client, mutation, {
    metafields: values.map(({ key, value, compareDigest }) => ({
      ownerId: companyId,
      namespace: 'clnf',
      key,
      type: 'json',
      value,
      ...(compareDigest ? { compareDigest } : {}),
    })),
  }, `set company metafields ${values.map(({ key }) => key).join(', ')}`);

  const userErrors = data?.metafieldsSet?.userErrors;
  if (userErrors && userErrors.length > 0) {
    const error = new Error(userErrors.map((e) => e.message).join('; '));
    if (userErrors.some((e) => e.code === 'STALE_OBJECT')) error.code = 'STALE_OBJECT';
    throw error;
  }
};

const setCompanyMetafield = (client, companyId, key, value) => (
  setCompanyMetafields(client, companyId, [{ key, value }])
);

// Helper: calculate days between orders and stats
const calculateOrderStats = (orderDates) => {
  if (!orderDates || orderDates.length === 0) {
    return { lastOrderDate: null, daysSinceLastOrder: null, avgDaysBetweenOrders: null };
  }

  const dates = orderDates.map(d => new Date(d)).sort((a, b) => b - a);
  const lastOrderDate = dates[0];
  const now = new Date();
  const daysSinceLastOrder = Math.floor((now - lastOrderDate) / (1000 * 60 * 60 * 24));

  let avgDaysBetweenOrders = null;
  if (dates.length >= 2) {
    const gaps = [];
    for (let i = 0; i < dates.length - 1; i++) {
      const gap = (dates[i] - dates[i + 1]) / (1000 * 60 * 60 * 24);
      gaps.push(gap);
    }
    avgDaysBetweenOrders = Math.round(gaps.reduce((a, b) => a + b, 0) / gaps.length);
  }

  return { lastOrderDate: lastOrderDate.toISOString(), daysSinceLastOrder, avgDaysBetweenOrders };
};

// Company.orders only lists orders whose purchasingEntity is the B2B company.
// Wholesale contacts often keep ordering as regular customers (draft invoices,
// online store), so Company.totalSpent / a contact's lastOrder can be populated
// while Company.orders is empty. Using only Company.orders for the CRM badge
// then shows "Never" next to a growing spend total.
const uniqueContactCustomers = (company) => {
  const raw = [
    company.mainContact?.customer,
    ...(company.contacts?.edges || []).map((edge) => edge?.node?.customer),
  ].filter(Boolean);
  const seen = new Set();
  const customers = [];
  for (const customer of raw) {
    const key = customer.id || `anon-${customers.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    customers.push(customer);
  }
  return customers;
};

const contactOrderStats = (company) => {
  const customers = uniqueContactCustomers(company);
  let maxOrders = 0;
  const lastOrderDates = [];
  for (const customer of customers) {
    const n = parseInt(customer.numberOfOrders, 10);
    if (Number.isFinite(n) && n > maxOrders) maxOrders = n;
    if (customer.lastOrder?.createdAt) lastOrderDates.push(customer.lastOrder.createdAt);
  }
  return { maxOrders, lastOrderDates };
};

// Fetch real companies with performance data.
//
// totalSpent/ordersCount come straight from Shopify's own Company aggregates —
// accurate regardless of order volume. An earlier version of this query tried
// to compute these itself via the top-level `orders(query: "company_id:X")`
// search filter, but `company_id` isn't a real order search field: Shopify
// silently ignored it and returned the shop's most recent orders overall for
// every company (hence identical "last order: today" results with numbers
// that weren't actually that company's).
//
// recentOrders (Company.orders) is scoped correctly by construction — it's a
// connection *on the company*, not a top-level search filter — and per
// shopify.dev's Order reference it needs `read_orders` OR read_marketplace_orders
// OR read_quick_sale (not all three; a prior version of this query added the
// latter two "in addition to" read_orders, which was never necessary and is
// what triggered an infinite reauth loop — see the revert of that change).
// read_orders is already in this app's scope list below and was never removed,
// so no scope/reauth change is needed for this field.
//
// Shopify GraphQL is one HTTP round-trip per query. Commissions used to
// await fetchCompanyRevenueSince sequentially and trip the timeout-guard.
// A small pool stays inside Shopify's leaky bucket while finishing in seconds.
const COMMISSION_SHOPIFY_CONCURRENCY = 5;

async function mapWithConcurrency(items, concurrency, mapper) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let next = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const i = next;
        next += 1;
        if (i >= items.length) return;
        results[i] = await mapper(items[i], i);
      }
    }),
  );
  return results;
}

// Contact customer.lastOrder fills in cadence when Company.orders is empty but
// the linked buyer accounts have real order history (see uniqueContactCustomers).
//
// Main contact first, then any other company contact, then the location phone.
// Company itself has no email; reps need the buyer they actually call.
const companyContactDetails = (company) => {
  const contacts = (company.contacts?.edges || [])
    .map((edge) => edge?.node)
    .filter((node) => node?.customer);
  contacts.sort((a, b) => Number(Boolean(b.isMainContact)) - Number(Boolean(a.isMainContact)));
  const email = contacts
    .map((contact) => (contact.customer.defaultEmailAddress?.emailAddress || '').trim())
    .find(Boolean) || '';
  const contactPhone = contacts
    .map((contact) => (contact.customer.defaultPhoneNumber?.phoneNumber || '').trim())
    .find(Boolean) || '';
  const location = company.locations?.edges?.[0]?.node;
  const locationPhone = (location?.phone || location?.shippingAddress?.phone || '').trim();
  return { email, phone: contactPhone || locationPhone };
};

// Everything a rep needs to reach a business, in one slim shape: each buyer
// contact (name, title, email, phone), the primary location's address/phone,
// and the headline email/phone. Powers both the Customers search (contact
// name / email / phone) and the drawer's "Contact information" section.
const companyContactInfo = (company) => {
  const nodes = (company.contacts?.edges || [])
    .map((edge) => edge?.node)
    .filter((node) => node?.customer);
  nodes.sort((a, b) => Number(Boolean(b.isMainContact)) - Number(Boolean(a.isMainContact)));
  const seen = new Set();
  const contacts = [];
  for (const node of nodes) {
    const customer = node.customer;
    const key = customer.id || customer.defaultEmailAddress?.emailAddress || contacts.length;
    if (seen.has(key)) continue;
    seen.add(key);
    const name = [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim()
      || (customer.displayName || '').trim();
    contacts.push({
      name,
      title: (node.title || '').trim(),
      email: (customer.defaultEmailAddress?.emailAddress || '').trim(),
      phone: (customer.defaultPhoneNumber?.phoneNumber || '').trim(),
      isMain: Boolean(node.isMainContact),
    });
  }
  const location = company.locations?.edges?.[0]?.node;
  const addr = location?.shippingAddress;
  const cityLine = [addr?.city, addr?.zoneCode].filter(Boolean).join(', ');
  const address = addr
    ? {
      lines: [addr.address1, addr.address2, [cityLine, addr.zip].filter(Boolean).join(' '), addr.country]
        .map((line) => (line || '').trim())
        .filter(Boolean),
      city: (addr.city || '').trim(),
      state: (addr.zoneCode || '').trim(),
      zip: (addr.zip || '').trim(),
    }
    : null;
  const locationPhone = (location?.phone || addr?.phone || '').trim();
  const headline = companyContactDetails(company);
  return {
    contacts,
    address: address && address.lines.length ? address : null,
    locationPhone,
    email: headline.email,
    phone: headline.phone,
  };
};

// `mode: 'commissions'` skips CRM-only fields (notes, spend stats) and keeps
// only assignment data plus the contact email and phone shown on each row.
// Commissions-mode company list (id, name, assignment, contact) is the slow
// part of every commissions call: ~15s of sequential Shopify paging, because
// rep assignments live in Shopify metafields. Three layers keep it off the
// request path:
//   1. in-memory copy per instance (5 min; cleared with commissionCache.clear)
//   2. a persisted snapshot in Postgres, shared by every instance and surviving
//      deploys; served instantly and refreshed in the background once it is
//      older than 5 min (hard cap 24h, after which we wait for a fresh fetch)
//   3. Shopify, only when neither exists
// Assignment writes patch the snapshot directly, so reassignments show at once.
const COMPANIES_COMMISSIONS_KEY = 'companies:commissions';
const COMPANIES_SNAPSHOT_FRESH_MS = 5 * 60 * 1000;
const COMPANIES_SNAPSHOT_MAX_MS = 24 * 60 * 60 * 1000;
const companiesCommissionsInflight = new Map();

async function refreshCommissionCompanies(client, shop, options) {
  const companies = await fetchAllCompaniesFromShopify(client, options);
  commissionCache.set(shop, COMPANIES_COMMISSIONS_KEY, companies);
  if (companyMetrics.enabled) {
    try {
      await companyMetrics.saveCompanySnapshot(shop, companies);
    } catch (err) {
      console.error('[commissions] saving company snapshot failed', err);
    }
  }
  return companies;
}

const fetchAllCompanies = async (client, options = {}) => {
  if (!client) return [];
  const shop = options.mode === 'commissions' && !options.onProgress ? shopFromClient(client) : null;
  if (!shop) return fetchAllCompaniesFromShopify(client, options);

  const cached = commissionCache.get(shop, COMPANIES_COMMISSIONS_KEY);
  if (cached) return cached;
  if (companiesCommissionsInflight.has(shop)) return companiesCommissionsInflight.get(shop);

  const pending = (async () => {
    let snapshot = null;
    if (companyMetrics.enabled) {
      try {
        snapshot = await companyMetrics.getCompanySnapshot(shop);
      } catch (err) {
        console.error('[commissions] reading company snapshot failed', err);
      }
    }
    const ageMs = snapshot ? Date.now() - snapshot.updatedAt.getTime() : Infinity;
    if (snapshot && ageMs < COMPANIES_SNAPSHOT_MAX_MS) {
      commissionCache.set(shop, COMPANIES_COMMISSIONS_KEY, snapshot.companies);
      if (ageMs >= COMPANIES_SNAPSHOT_FRESH_MS) {
        refreshCommissionCompanies(client, shop, options).catch((err) => {
          console.error('[commissions] background company refresh failed', err);
        });
      }
      return snapshot.companies;
    }
    return refreshCommissionCompanies(client, shop, options);
  })().finally(() => companiesCommissionsInflight.delete(shop));
  companiesCommissionsInflight.set(shop, pending);
  return pending;
};

// Sidekick needs answers in under a second, so it never waits on the ~15s
// Shopify company walk. It reads the in-memory list or the Postgres snapshot
// (refreshing a stale one in the background) and returns null when neither
// exists yet, after starting a background fetch for next time.
async function getCompanyListForSidekick(client, shop) {
  if (!client || !shop) return null;
  const cached = commissionCache.get(shop, COMPANIES_COMMISSIONS_KEY);
  if (cached) return cached;
  let snapshot = null;
  if (companyMetrics.enabled) {
    try {
      snapshot = await companyMetrics.getCompanySnapshot(shop);
    } catch (err) {
      console.error('[sidekick] reading company snapshot failed', err);
    }
  }
  const ageMs = snapshot ? Date.now() - snapshot.updatedAt.getTime() : Infinity;
  if (!snapshot || ageMs >= COMPANIES_SNAPSHOT_FRESH_MS) {
    if (!companiesCommissionsInflight.has(shop)) {
      // Commissions requests may await this same promise, so it must keep
      // its real result/rejection; logging and cleanup hang off side chains.
      const pending = refreshCommissionCompanies(client, shop, { mode: 'commissions' });
      companiesCommissionsInflight.set(shop, pending);
      pending
        .catch((err) => console.error('[sidekick] background company refresh failed', err))
        .finally(() => companiesCommissionsInflight.delete(shop));
    }
  }
  if (snapshot && ageMs < COMPANIES_SNAPSHOT_MAX_MS) {
    commissionCache.set(shop, COMPANIES_COMMISSIONS_KEY, snapshot.companies);
    return snapshot.companies;
  }
  return null;
}

const fetchAllCompaniesFromShopify = async (client, { mode = 'full', onProgress } = {}) => {
  if (!client) return [];
  const query = mode === 'commissions'
    ? `
    query getCompaniesForCommissions($first: Int!, $after: String) {
      companies(first: $first, after: $after) {
        edges {
          node {
            id
            name
            contacts(first: 5) {
              edges {
                node {
                  isMainContact
                  customer {
                    defaultEmailAddress {
                      emailAddress
                    }
                    defaultPhoneNumber {
                      phoneNumber
                    }
                  }
                }
              }
            }
            locations(first: 1) {
              edges {
                node {
                  phone
                  shippingAddress {
                    phone
                  }
                }
              }
            }
            recentOrders: orders(first: 1, reverse: true) {
              edges {
                node {
                  createdAt
                }
              }
            }
            assignedStaffMetafield: metafield(namespace: "clnf", key: "assigned_staff") {
              value
              updatedAt
            }
            sampleBoxMetafield: metafield(namespace: "clnf", key: "sample_box") {
              value
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  `
    : `
    query getCompanies($first: Int!, $after: String) {
      companies(first: $first, after: $after) {
        edges {
          node {
            id
            name
            externalId
            createdAt
            customerSince
            updatedAt
            totalSpent {
              amount
              currencyCode
            }
            ordersCount {
              count
            }
            recentOrders: orders(first: 10, reverse: true) {
              edges {
                node {
                  createdAt
                }
              }
            }
            mainContact {
              customer {
                id
                numberOfOrders
                lastOrder {
                  createdAt
                }
              }
            }
            contacts(first: 10) {
              edges {
                node {
                  isMainContact
                  title
                  customer {
                    id
                    firstName
                    lastName
                    displayName
                    defaultEmailAddress {
                      emailAddress
                    }
                    defaultPhoneNumber {
                      phoneNumber
                    }
                    numberOfOrders
                    lastOrder {
                      createdAt
                    }
                  }
                }
              }
            }
            locations(first: 1) {
              edges {
                node {
                  phone
                  shippingAddress {
                    address1
                    address2
                    city
                    zoneCode
                    zip
                    country
                    phone
                  }
                }
              }
            }
            metafield(namespace: "clnf", key: "crm_notes") {
              value
            }
            sampleBoxMetafield: metafield(namespace: "clnf", key: "sample_box") {
              value
            }
            assignedStaffMetafield: metafield(namespace: "clnf", key: "assigned_staff") {
              value
              updatedAt
            }
          }
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  `;

  const enrichCompany = (company) => {

    const totalSpend = parseFloat(company.totalSpent?.amount || '0') || 0;
    const companyOrderCount = company.ordersCount?.count || 0;
    const companyOrderDates = (company.recentOrders?.edges || [])
      .map((e) => e?.node?.createdAt)
      .filter(Boolean);
    const contacts = contactOrderStats(company);
    const orderCount = Math.max(companyOrderCount, contacts.maxOrders);
    const orderDates = [...companyOrderDates, ...contacts.lastOrderDates];
    const orderStats = calculateOrderStats(orderDates);
    const hasOrdered = orderCount > 0 || totalSpend > 0 || Boolean(orderStats.lastOrderDate);

    // Parse notes from metafield
    let notes = [];
    try {
      const notesValue = company.metafield?.value;
      if (notesValue) {
        notes = JSON.parse(notesValue);
        if (!Array.isArray(notes)) notes = [];
      }
    } catch (e) {
      console.warn('Failed to parse notes for company', company.id, e.message);
    }

    let sampleBox = { status: 'none' };
    try {
      const sampleBoxValue = company.sampleBoxMetafield?.value;
      if (sampleBoxValue) {
        const parsed = JSON.parse(sampleBoxValue);
        if (parsed && ['none', 'sent', 'received'].includes(parsed.status)) {
          sampleBox = parsed;
        }
      }
    } catch (e) {
      console.warn('Failed to parse sample box for company', company.id, e.message);
    }

    // Parse assigned rep from metafield (app-owned; Shopify's native staff
    // assignments require the protected read_users scope, which this app doesn't have)
    let assignedStaff = null;
    try {
      const assignedValue = company.assignedStaffMetafield?.value;
      if (assignedValue) {
        assignedStaff = JSON.parse(assignedValue);
        // Assignments written before commission math was tied to an assignment
        // date won't have `assignedAt` in the JSON. Fall back to the metafield's
        // own updatedAt (when Shopify last saw this assignment change) so those
        // reps aren't retroactively credited with the company's entire order
        // history — see fetchCompanyRevenueSince.
        if (assignedStaff && !assignedStaff.assignedAt) {
          assignedStaff.assignedAt = company.assignedStaffMetafield?.updatedAt || null;
        }
      }
    } catch (e) {
      console.warn('Failed to parse assigned staff for company', company.id, e.message);
    }

    company.performance = {
      totalSpend,
      orderCount,
      lastOrderDate: orderStats.lastOrderDate,
      daysSinceLastOrder: orderStats.daysSinceLastOrder,
      avgDaysBetweenOrders: orderStats.avgDaysBetweenOrders,
      avgOrderValue: orderCount > 0 ? totalSpend / orderCount : 0,
      hasOrdered,
    };

    company.notes = notes;
    company.sampleBox = sampleBox;
    company.assignedStaff = assignedStaff;
    company.contactInfo = companyContactInfo(company);

    return company;
  };

  let hasNextPage = true;
  let cursor = null;
  let page = 0;
  const all = [];

  // Ask Shopify for the real company total up front so the progress bar can
  // count loaded/total instead of guessing "one more page" forever. If the
  // count is unavailable the total stays 0 and the UI shows an honest
  // indeterminate bar rather than a made-up number.
  let totalCompanies = 0;
  if (typeof onProgress === 'function') {
    try {
      const countData = await shopifyGraphql(client, 'query CompaniesTotal { companiesCount { count } }', {}, 'companies count');
      const n = parseInt(countData?.companiesCount?.count, 10);
      if (Number.isFinite(n) && n > 0) totalCompanies = n;
    } catch (e) {
      console.warn('companiesCount unavailable for progress:', e.message);
    }
  }

  while (hasNextPage) {
    const data = await shopifyGraphql(client, query, { first: 50, after: cursor }, 'companies');
    const companiesData = data?.companies;
    if (!companiesData) {
      break;
    }
    const edges = companiesData.edges || [];
    const pageInfo = companiesData.pageInfo || { hasNextPage: false, endCursor: null };
    page += 1;

    // In commissions mode, skip expensive enrichment (notes, performance stats).
    // Keep id, name, assignment, and the contact email/phone shown under each company.
    if (mode === 'commissions') {
      all.push(...edges.map((edge) => {
        const company = edge.node;
        let assignedStaff = null;
        try {
          const assignedValue = company.assignedStaffMetafield?.value;
          if (assignedValue) {
            assignedStaff = JSON.parse(assignedValue);
            if (assignedStaff && !assignedStaff.assignedAt) {
              assignedStaff.assignedAt = company.assignedStaffMetafield?.updatedAt || null;
            }
          }
        } catch (e) {
          console.warn('Failed to parse assigned staff for company', company.id, e.message);
        }
        const contact = companyContactDetails(company);
        // Sample-box status rides along so Sidekick can list sample follow-ups
        // from the snapshot without paging Shopify.
        let sampleBox = { status: 'none' };
        try {
          const parsed = company.sampleBoxMetafield?.value ? JSON.parse(company.sampleBoxMetafield.value) : null;
          if (parsed && ['none', 'sent', 'received'].includes(parsed.status)) sampleBox = parsed;
        } catch (e) {
          console.warn('Failed to parse sample box for company', company.id, e.message);
        }
        return {
          id: company.id,
          name: company.name,
          assignedStaff,
          email: contact.email,
          phone: contact.phone,
          sampleBox,
        };
      }));
    } else {
      all.push(...edges.map((edge) => enrichCompany(edge.node)));
    }

    hasNextPage = Boolean(pageInfo.hasNextPage);
    cursor = pageInfo.endCursor || null;
    if (typeof onProgress === 'function') {
      onProgress({
        done: all.length,
        total: totalCompanies ? Math.max(totalCompanies, all.length) : 0,
        page,
        loaded: all.length,
        hasNextPage,
      });
    }
  }
  return all;
};

// Commission payouts are earned on a rep's *own* work, not whatever the
// company happened to spend before they were assigned. This walks the
// company's orders newest-first and sums only the ones placed on/after
// `sinceIso` (the assignment date), stopping as soon as it reaches an order
// older than that cutoff — no need to paginate further once we're past it.
// A null/undefined `sinceIso` (shouldn't normally happen — see enrichCompany's
// assignedAt backfill) falls back to lifetime revenue rather than crediting nothing.
//
// `untilIso`, when given, caps the other end (used for monthly reports, which
// need "this rep's revenue *during* July" rather than "since assignment to
// today"). Orders newer than `untilIso` are skipped, not treated as a stop
// condition — pagination continues past them until it reaches the window.
const fetchCompanyRevenueSince = async (client, companyId, sinceIso, untilIso = null) => {
  const sinceTime = sinceIso ? new Date(sinceIso).getTime() : null;
  const untilTime = untilIso ? new Date(untilIso).getTime() : null;
  const query = `
    query getCompanyOrdersSince($id: ID!, $first: Int!, $after: String) {
      company(id: $id) {
        orders(first: $first, after: $after, sortKey: CREATED_AT, reverse: true) {
          edges {
            node {
              createdAt
              currentTotalPriceSet {
                shopMoney {
                  amount
                }
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    }
  `;

  let cursor = null;
  let hasNextPage = true;
  let totalSpend = 0;
  let orderCount = 0;
  let lastOrderDate = null;

  while (hasNextPage) {
    const data = await shopifyGraphql(
      client,
      query,
      { id: companyId, first: 100, after: cursor },
      'company orders since assignment',
    );
    const ordersData = data?.company?.orders;
    if (!ordersData) break;

    for (const edge of ordersData.edges || []) {
      const createdAt = edge.node.createdAt;
      const createdTime = new Date(createdAt).getTime();
      if (sinceTime !== null && createdTime < sinceTime) {
        return { totalSpend, orderCount, lastOrderDate };
      }
      if (untilTime !== null && createdTime > untilTime) {
        continue;
      }
      totalSpend += parseFloat(edge.node.currentTotalPriceSet?.shopMoney?.amount || '0') || 0;
      orderCount += 1;
      if (!lastOrderDate || createdAt > lastOrderDate) lastOrderDate = createdAt;
    }

    hasNextPage = Boolean(ordersData.pageInfo?.hasNextPage);
    cursor = ordersData.pageInfo?.endCursor || null;
  }

  return { totalSpend, orderCount, lastOrderDate };
};

function shopFromClient(client) {
  return client?.session?.shop || null;
}

async function fetchCompaniesRevenueSince(client, jobs, onProgress) {
  const shop = shopFromClient(client);
  if (companyMetrics.enabled && shop && jobs.length) {
    try {
      if (await companyMetrics.isComplete(shop)) {
        const sums = await companyMetrics.sumJobs(shop, jobs);
        if (typeof onProgress === 'function') {
          onProgress({ phase: 'revenue', done: jobs.length, total: jobs.length });
        }
        return jobs.map((job) => sums.get(job.companyId) || {
          totalSpend: 0,
          orderCount: 0,
          lastOrderDate: null,
        });
      }
    } catch (err) {
      console.error('[company-metrics] rollup read failed, using Shopify', err);
    }
  }

  let completed = 0;
  return mapWithConcurrency(jobs, COMMISSION_SHOPIFY_CONCURRENCY, async (job) => {
    const result = await fetchCompanyRevenueSince(
      client,
      job.companyId,
      job.sinceIso,
      job.untilIso || null,
    );
    completed += 1;
    if (typeof onProgress === 'function') {
      onProgress({ done: completed, total: jobs.length });
    }
    return result;
  });
}

function wantsNdjson(req) {
  return String(req.headers.accept || '').includes('application/x-ndjson');
}

function writeNdjson(res, obj) {
  if (!res.headersSent) {
    res.status(200);
    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
  }
  res.write(`${JSON.stringify(obj)}\n`);
}

// API Endpoints
app.get('/api/companies', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });
    const stream = wantsNdjson(req);
    const companies = await fetchAllCompanies(client, {
      onProgress: stream
        ? (progress) => {
          writeNdjson(res, {
            type: 'progress',
            phase: 'companies',
            done: progress.done,
            total: progress.total,
            loaded: progress.loaded,
            label: progress.total > 0 ? 'Loading companies' : `Loaded ${progress.loaded} companies`,
          });
        }
        : undefined,
    });
    const payload = { edges: companies.map(c => ({ node: c })) };
    if (stream) {
      writeNdjson(res, { type: 'result', ...payload });
      res.end();
      return;
    }
    res.json(payload);
  } catch (error) {
    if (res.headersSent) {
      writeNdjson(res, { type: 'error', error: error.message || 'Request failed' });
      res.end();
      return;
    }
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/companies', error);
    res.status(500).json({ error: error.message });
  }
});

// Get notes for a specific company
app.get('/api/companies/:companyId/notes', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const companyId = decodeRouteParam(req.params.companyId);
    const query = `
      query getCompanyNotes($id: ID!) {
        company(id: $id) {
          id
          metafield(namespace: "clnf", key: "crm_notes") {
            value
          }
        }
      }
    `;

    const data = await shopifyGraphql(client, query, { id: companyId }, 'company notes');

    if (!data?.company) {
      return res.json({ notes: [] });
    }

    let notes = [];
    const metafield = data?.company?.metafield;
    if (metafield?.value) {
      try {
        notes = JSON.parse(metafield.value);
        if (!Array.isArray(notes)) notes = [];
      } catch (e) {
        console.warn('Failed to parse notes', e.message);
      }
    }

    res.json({ notes });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/companies/:companyId/notes', error);
    res.status(500).json({ error: error.message });
  }
});

// Add a note to a company
app.post('/api/companies/:companyId/notes', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const staff = await requireStaffWriter(req, res);
    if (!staff) return;

    const companyId = decodeRouteParam(req.params.companyId);
    const body = String(req.body?.body || '').trim();
    // Author comes from the staff record, not the request.
    const author = staff.name || staff.email || 'Sales Team';

    if (!body) {
      return res.status(400).json({ error: 'body required' });
    }
    if (body.length > 2000) {
      return res.status(400).json({ error: 'note must be 2000 characters or fewer' });
    }

    // Fetch existing notes
    const getQuery = `
      query getCompanyNotes($id: ID!) {
        company(id: $id) {
          id
          metafield(namespace: "clnf", key: "crm_notes") {
            value
          }
        }
      }
    `;

    const getData = await shopifyGraphql(client, getQuery, { id: companyId }, 'fetch company notes');

    let notes = [];
    const metafield = getData?.company?.metafield;
    if (metafield?.value) {
      try {
        notes = JSON.parse(metafield.value);
        if (!Array.isArray(notes)) notes = [];
      } catch (e) {
        notes = [];
      }
    }

    // Create new note
    const newNote = {
      id: `note_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      body,
      author,
      createdAt: new Date().toISOString()
    };

    notes.unshift(newNote);

    await setCompanyMetafield(client, companyId, 'crm_notes', JSON.stringify(notes));

    res.json({ note: newNote });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('POST /api/companies/:companyId/notes', error);
    res.status(500).json({ error: error.message });
  }
});

// Delete a note from a company
app.delete('/api/companies/:companyId/notes/:noteId', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    if (!(await requireStaffWriter(req, res))) return;

    const companyId = decodeRouteParam(req.params.companyId);
    const noteId = decodeRouteParam(req.params.noteId);

    // Fetch existing notes
    const getQuery = `
      query getCompanyNotes($id: ID!) {
        company(id: $id) {
          id
          metafield(namespace: "clnf", key: "crm_notes") {
            value
          }
        }
      }
    `;

    const getData = await shopifyGraphql(client, getQuery, { id: companyId }, 'fetch company notes');

    let notes = [];
    const metafield = getData?.company?.metafield;
    if (metafield?.value) {
      try {
        notes = JSON.parse(metafield.value);
        if (!Array.isArray(notes)) notes = [];
      } catch (e) {
        notes = [];
      }
    }

    // Remove the note
    notes = notes.filter(n => n.id !== noteId);

    await setCompanyMetafield(client, companyId, 'crm_notes', JSON.stringify(notes));

    res.json({ success: true });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('DELETE /api/companies/:companyId/notes/:noteId', error);
    res.status(500).json({ error: error.message });
  }
});

function parseSampleBox(value) {
  if (!value) return { status: 'none' };
  try {
    const parsed = JSON.parse(value);
    if (!parsed || !['none', 'sent', 'received'].includes(parsed.status)) {
      return { status: 'none' };
    }
    return parsed;
  } catch {
    return { status: 'none' };
  }
}

function parseOptionalTimestamp(value, fieldName) {
  if (!value) return null;
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error(`${fieldName} must be a valid date`);
  }
  return timestamp.toISOString();
}

app.get('/api/companies/:companyId/sample-box', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });
    const companyId = decodeRouteParam(req.params.companyId);
    const query = `
      query getCompanySampleBox($id: ID!) {
        company(id: $id) {
          id
          metafield(namespace: "clnf", key: "sample_box") {
            value
          }
        }
      }
    `;
    const data = await shopifyGraphql(client, query, { id: companyId }, 'company sample box');
    res.json({ sampleBox: parseSampleBox(data?.company?.metafield?.value) });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/companies/:companyId/sample-box', error);
    res.status(500).json({ error: error.message });
  }
});

app.put('/api/companies/:companyId/sample-box', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });
    const staff = await requireStaffWriter(req, res);
    if (!staff) return;
    const companyId = decodeRouteParam(req.params.companyId);
    const status = String(req.body?.status || '');
    if (!['none', 'sent', 'received'].includes(status)) {
      return res.status(400).json({ error: 'status must be none, sent, or received' });
    }

    const getQuery = `
      query getCompanySampleBoxAndNotes($id: ID!) {
        company(id: $id) {
          id
          sampleBox: metafield(namespace: "clnf", key: "sample_box") {
            value
          }
          notes: metafield(namespace: "clnf", key: "crm_notes") {
            value
          }
        }
      }
    `;
    const data = await shopifyGraphql(
      client,
      getQuery,
      { id: companyId },
      'fetch company sample box and notes',
    );
    if (!data?.company) {
      return res.status(404).json({ error: 'Company not found' });
    }

    const current = parseSampleBox(data.company.sampleBox?.value);
    const note = String(req.body?.note ?? req.body?.contents ?? '').trim();
    // Who sent it (and the auto-note author) comes from the staff record.
    const sentBy = String(staff.name || staff.email || req.body?.sentBy || '').trim();
    if (note.length > 500) {
      return res.status(400).json({ error: 'note must be 500 characters or fewer' });
    }
    if (sentBy.length > 120) {
      return res.status(400).json({ error: 'sentBy must be 120 characters or fewer' });
    }

    let sampleBox;
    try {
      const requestedSentAt = parseOptionalTimestamp(req.body?.sentAt, 'sentAt');
      const requestedReceivedAt = parseOptionalTimestamp(req.body?.receivedAt, 'receivedAt');
      const requestedFollowUpAt = parseOptionalTimestamp(req.body?.followUpDueAt, 'followUpDueAt');
      if (status === 'none') {
        sampleBox = { status: 'none' };
      } else if (status === 'sent') {
        sampleBox = {
          status,
          sentAt: requestedSentAt
            || (current.status === 'sent' ? current.sentAt : null)
            || new Date().toISOString(),
          receivedAt: null,
          ...(sentBy ? { sentBy } : {}),
          ...(note ? { note } : {}),
          ...(requestedFollowUpAt ? { followUpDueAt: requestedFollowUpAt } : {}),
        };
      } else {
        const sentAt = requestedSentAt || current.sentAt || null;
        const followUpDueAt = requestedFollowUpAt || current.followUpDueAt || null;
        sampleBox = {
          status,
          ...(sentAt ? { sentAt } : {}),
          receivedAt: requestedReceivedAt || new Date().toISOString(),
          ...(sentBy || current.sentBy ? { sentBy: sentBy || current.sentBy } : {}),
          ...(note || current.note ? { note: note || current.note } : {}),
          ...(followUpDueAt ? { followUpDueAt } : {}),
        };
      }
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const values = [{ key: 'sample_box', value: JSON.stringify(sampleBox) }];
    let autoNote = null;
    if (req.body?.appendNote) {
      let notes = [];
      try {
        notes = JSON.parse(data.company.notes?.value || '[]');
        if (!Array.isArray(notes)) notes = [];
      } catch {
        notes = [];
      }
      const action = status === 'sent'
        ? 'Sample box marked sent'
        : status === 'received'
          ? 'Sample box marked received'
          : 'Sample box status cleared';
      autoNote = {
        id: `note_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`,
        body: `${action}${note ? `: ${note}` : ''}`,
        author: sentBy || 'Sales Team',
        createdAt: new Date().toISOString(),
      };
      notes.unshift(autoNote);
      values.push({ key: 'crm_notes', value: JSON.stringify(notes) });
    }

    await setCompanyMetafields(client, companyId, values);
    res.json({ sampleBox, note: autoNote });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('PUT /api/companies/:companyId/sample-box', error);
    res.status(500).json({ error: error.message });
  }
});

function companyIntelligenceRanges(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const day = now.getUTCDate();
  const previousYear = year - 1;
  const previousMonthLastDay = new Date(Date.UTC(previousYear, month + 1, 0)).getUTCDate();
  const previousDay = Math.min(day, previousMonthLastDay);
  return {
    current: {
      startDate: `${year}-01-01`,
      endDate: new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10),
    },
    previous: {
      startDate: `${previousYear}-01-01`,
      endDate: new Date(Date.UTC(previousYear, month, previousDay)).toISOString().slice(0, 10),
    },
  };
}

app.get('/api/companies/:companyId/intelligence', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });
    const companyId = decodeRouteParam(req.params.companyId);

    const shop = shopFromClient(client);
    if (!companyMetrics.enabled || !shop) {
      return res.json({
        status: 'backfilling',
        source: 'rollup',
        message: 'Analytics still backfilling',
      });
    }
    const [complete, productsReady, progress] = await Promise.all([
      companyMetrics.isComplete(shop),
      companyMetrics.isProductsReady(shop),
      companyMetrics.backfillProgress(shop),
    ]);
    if (!complete || !productsReady) {
      return res.json({
        status: 'backfilling',
        source: 'rollup',
        message: 'Analytics still backfilling',
        backfill: progress,
      });
    }

    const ranges = companyIntelligenceRanges();
    const [current, previous, topProducts] = await Promise.all([
      companyMetrics.companyRange(
        shop,
        companyId,
        ranges.current.startDate,
        ranges.current.endDate,
      ),
      companyMetrics.companyRange(
        shop,
        companyId,
        ranges.previous.startDate,
        ranges.previous.endDate,
      ),
      companyMetrics.companyProductsRange(
        shop,
        companyId,
        ranges.current.startDate,
        ranges.current.endDate,
        8,
      ),
    ]);
    const deltaPercent = previous.revenue > 0
      ? parseFloat((((current.revenue - previous.revenue) / previous.revenue) * 100).toFixed(1))
      : null;
    res.json({
      status: 'ready',
      source: 'rollup',
      currencyCode: 'USD',
      currentPeriod: {
        ...ranges.current,
        revenue: current.revenue,
        orderCount: current.orderCount,
        companyCheckoutOrderCount: current.companyCheckoutOrderCount || 0,
        contactCheckoutOrderCount: current.contactCheckoutOrderCount || 0,
        contactCheckoutRevenue: current.contactCheckoutRevenue || 0,
      },
      previousPeriod: {
        ...ranges.previous,
        revenue: previous.revenue,
        orderCount: previous.orderCount,
        contactCheckoutOrderCount: previous.contactCheckoutOrderCount || 0,
        contactCheckoutRevenue: previous.contactCheckoutRevenue || 0,
      },
      contactCheckout: {
        orderCount: current.contactCheckoutOrderCount || 0,
        revenue: current.contactCheckoutRevenue || 0,
        hasContactCheckout: Boolean(current.hasContactCheckout),
      },
      deltaPercent,
      topProducts,
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    console.error('GET /api/companies/:companyId/intelligence', error);
    res.status(500).json({ error: error.message });
  }
});

// SIDEKICK ENDPOINTS
// Read-only data for the `wholesale-crm-tools` Sidekick extension. Auth is a
// session token from Shopify's extension sandbox (token exchange when no
// offline session is stored). See lib/sidekick.js and docs/SIDEKICK.md.
app.use('/api/sidekick', createSidekickRouter({
  shopify,
  sessionStorage: shopifySessionStorage,
  companyMetrics,
  staffStore,
  getCompanyList: getCompanyListForSidekick,
  intelligenceRanges: () => companyIntelligenceRanges(),
}));

// REPORTING API
// Read-only data for an external reporting agent/app, API-key gated
// (REPORTING_API_KEY). See lib/reporting-api.js and docs/REPORTING_API.md.
let reportingShopPromise = null;
async function resolveReportingShop() {
  const configured = String(process.env.REPORTING_SHOP || process.env.SHOPIFY_SHOP_DOMAIN || '').trim();
  if (configured) return normalizeShop(configured);
  if (!companyMetrics.enabled) return null;
  if (!reportingShopPromise) {
    reportingShopPromise = companyMetrics.listShops()
      .then((shops) => (shops.length === 1 ? shops[0] : null))
      .catch((err) => {
        console.error('[reporting] resolving shop failed', err);
        return null;
      })
      .then((shop) => {
        if (!shop) reportingShopPromise = null; // retry next request
        return shop;
      });
  }
  return reportingShopPromise;
}

const reportingDeps = {
  companyMetrics,
  staffStore,
  resolveShop: resolveReportingShop,
  getShopifyClient: getOfflineGraphqlClient,
  getCompanies: (client) => fetchAllCompanies(client, { mode: 'commissions' }),
  getCommissionReport: (client, month) => computeCommissionReport(client, month),
};

app.use('/api/reporting/v1', createReportingRouter(reportingDeps));

// MCP CONNECTOR
// Remote MCP server for Claude (custom connector): OAuth discovery, consent
// and token endpoints plus the Streamable HTTP endpoint at /mcp. Read only,
// same data as the reporting API, gated by REPORTING_API_KEY. See
// lib/mcp-server.js, lib/mcp-oauth.js and docs/MCP.md.
const mcpOAuthStore = configureOAuthStore({ isProduction });
const mcpTokens = createTokenService({ store: mcpOAuthStore });
app.use(createOAuthRouter({ store: mcpOAuthStore, tokens: mcpTokens }));
app.use('/mcp', createMcpRouter({
  service: createReportingService(reportingDeps),
  tokens: mcpTokens,
}));

// STAFF MANAGEMENT ENDPOINTS

// Get all staff (managers only) or current user's staff info
app.get('/api/staff', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const isUserManager = await isManager(user);

    if (isUserManager) {
      // Managers see all staff
      res.json({ staff: await staffStore.list() });
    } else {
      // Reps see only their own linked record, if any
      const staffMember = await staffStore.findByShopifyUserId(user?.shopifyUserId);
      res.json({ staff: staffMember ? [staffMember] : [] });
    }
  } catch (error) {
    console.error('GET /api/staff', error);
    res.status(500).json({ error: error.message });
  }
});

// Create/update staff member (managers only)
app.post('/api/staff', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!(await isManager(user))) {
      return res.status(403).json({ error: 'Only managers can manage staff' });
    }

    const { name, email, commissionTier, role, pin } = req.body;

    if (!validators.string(name, 1, 255) || !validators.email(email) ||
        !validators.commissionTier(commissionTier) || !validators.role(role)) {
      return res.status(400).json({ error: 'Invalid input: check name, email, commissionTier (0-100), and role (manager/rep)' });
    }

    if (pin !== undefined && pin !== null && pin !== '' && !validators.pin(pin)) {
      return res.status(400).json({ error: 'Starter code must be exactly 4 digits.' });
    }

    const existingList = await staffStore.list();
    const existing = existingList.find((s) => s.email === email);
    const record = await staffStore.upsert({
      id: existing?.id || `staff_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name,
      email,
      commissionTier,
      role,
      shopifyUserId: existing?.shopifyUserId || null,
      createdAt: existing?.createdAt || new Date().toISOString(),
    });

    // A manager can hand a rep a starter code (e.g. "your code is 4821") so
    // the first Commissions visit isn't a cold "set a code" prompt — the rep
    // can change it to something memorable later via /api/commissions/pin/change.
    // Blank/omitted leaves an existing code untouched (an edit-staff save
    // must not silently wipe a code the rep already set for themselves).
    if (pin !== undefined && pin !== null && pin !== '') {
      const pinHash = await hashPin(String(pin));
      await staffStore.forceSetPin(record.id, pinHash);
      await commissionsUnlock.revoke(record.id);
      record.hasPin = true;
    }

    res.json({ staff: record });
  } catch (error) {
    console.error('POST /api/staff', error);
    res.status(500).json({ error: error.message });
  }
});

// Delete staff member (managers only)
app.delete('/api/staff/:staffId', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!(await isManager(user))) {
      return res.status(403).json({ error: 'Only managers can manage staff' });
    }

    const { staffId } = req.params;
    const removed = await staffStore.remove(staffId);
    if (!removed) {
      return res.status(404).json({ error: 'Staff member not found' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error('DELETE /api/staff/:staffId', error);
    res.status(500).json({ error: error.message });
  }
});

// One-time bootstrap: the first authenticated user can claim the manager role
// while no manager exists yet. After that, admin management happens via the
// Staff Management UI.
app.post('/api/staff/claim-admin', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!user?.shopifyUserId) {
      return res.status(400).json({ error: 'Could not identify your Shopify account from this session.' });
    }
    if (await staffStore.hasManager()) {
      return res.status(409).json({ error: 'An admin has already been set up for this app. Ask them to add you as staff.' });
    }

    const { name } = req.body || {};
    const record = await staffStore.upsert({
      id: `staff_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name: name || 'Admin',
      email: '',
      commissionTier: 0,
      role: 'manager',
      shopifyUserId: user.shopifyUserId,
      createdAt: new Date().toISOString(),
    });

    res.json({ staff: record });
  } catch (error) {
    console.error('POST /api/staff/claim-admin', error);
    res.status(500).json({ error: error.message });
  }
});

// A manager adding a rep via POST /api/staff only knows their name/email —
// there's no scope-safe way for the app to look up which Shopify login that
// corresponds to, so the record is created with shopifyUserId unset. These two
// endpoints let the rep self-identify and link their own login to it, the same
// way claim-admin bootstraps the first manager.
app.get('/api/staff/unclaimed', validateAuthenticatedSession, async (req, res) => {
  try {
    const unclaimed = await staffStore.findUnclaimed();
    res.json({ staff: unclaimed.map((s) => ({ id: s.id, name: s.name, role: s.role })) });
  } catch (error) {
    console.error('GET /api/staff/unclaimed', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/staff/:staffId/claim', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!user?.shopifyUserId) {
      return res.status(400).json({ error: 'Could not identify your Shopify account from this session.' });
    }

    const already = await staffStore.findByShopifyUserId(user.shopifyUserId);
    if (already) {
      return res.status(409).json({ error: 'This Shopify login is already linked to a staff record.' });
    }

    const { staffId } = req.params;
    const record = await staffStore.claim(staffId, user.shopifyUserId);
    if (!record) {
      return res.status(409).json({ error: 'That staff record was not found or has already been claimed.' });
    }

    res.json({ staff: record });
  } catch (error) {
    console.error('POST /api/staff/:staffId/claim', error);
    res.status(500).json({ error: error.message });
  }
});

// Lightweight endpoint for the frontend to check role + whether admin bootstrap is needed
app.get('/api/session-info', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const isUserManager = await isManager(user);
    const hasAnyManager = await staffStore.hasManager();
    res.json({ isManager: isUserManager, hasAnyManager, shop: user?.shop || null });
  } catch (error) {
    console.error('GET /api/session-info', error);
    res.status(500).json({ error: error.message });
  }
});

// Assign (or clear) which staff member is responsible for a company.
// Managers can assign/reassign anyone. Reps can only claim an unassigned
// company for themselves, or release their own assignment.
app.post('/api/companies/:companyId/assignment', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const isUserManager = await isManager(user);
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const companyId = decodeRouteParam(req.params.companyId);
    const { staffId } = req.body;

    const currentAssignment = await getCompanyAssignedStaff(client, companyId);

    let assignedStaff = null;
    if (staffId) {
      const staffRecord = await staffStore.findById(staffId);
      if (!staffRecord) return res.status(400).json({ error: 'Unknown staff member' });
      // Only reset the commission clock when the rep actually changes — a
      // no-op re-save of the same rep must not zero out revenue they've
      // already earned credit for since their real assignment date.
      const assignedAt = currentAssignment?.staffId === staffId && currentAssignment?.assignedAt
        ? currentAssignment.assignedAt
        : new Date().toISOString();
      assignedStaff = { staffId: staffRecord.id, name: staffRecord.name, email: staffRecord.email, assignedAt };
      // Keep a manager's start-date audit trail when the same rep is re-saved
      // (the date itself is kept above); a new rep starts with no history.
      Object.assign(assignedStaff, carryStartDateHistory(currentAssignment, staffId));
    }

    if (!isUserManager) {
      const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
      if (!ownStaff) {
        return res.status(403).json({ error: 'Ask a manager to add you as staff before you can assign yourself to companies' });
      }
      if (staffId && staffId !== ownStaff.id) {
        return res.status(403).json({ error: 'You can only assign yourself' });
      }

      if (currentAssignment?.staffId && currentAssignment.staffId !== ownStaff.id) {
        return res.status(403).json({ error: 'This company is already assigned to another rep. Ask a manager to reassign it.' });
      }
    }

    await setCompanyMetafield(client, companyId, 'assigned_staff', JSON.stringify(assignedStaff));

    // Clear commission cache since assignment changed
    const shopId = res.locals.shopify?.session?.shop || 'unknown';
    commissionCache.clear(shopId);
    // Keep the persisted company snapshot in step so the change shows
    // immediately instead of after the next background refresh.
    const assignmentShop = shopFromClient(client);
    if (assignmentShop && companyMetrics.enabled) {
      try {
        await companyMetrics.patchCompanySnapshotAssignment(assignmentShop, companyId, assignedStaff);
      } catch (err) {
        console.error('[commissions] patching company snapshot failed', err);
      }
    }

    res.json({ success: true, assignedStaff });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('POST /api/companies/:companyId/assignment', error);
    res.status(500).json({ error: error.message });
  }
});

// Manager-only: move a rep's commission start date (Isaac, 2026-11-29), e.g.
// to credit an order a new account placed a few days before it was assigned.
// Same gate as Reports (manager + own 4-digit code this session), since it
// changes pay. Every change is recorded on the assignment (who, when, old
// date, new date) and shown on the commission report. `expectedStaffId` is the
// rep the manager was looking at, so a reassignment in between can't move the
// wrong rep's date.
app.post('/api/companies/:companyId/assignment/start-date', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!(await isManager(user))) {
      return res.status(403).json({ error: 'Only managers can change a commission start date.' });
    }
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before changing start dates.' });
    }
    if (!(await commissionsUnlock.isUnlocked(req, ownStaff))) {
      const pinInfo = await staffStore.getPinInfo(ownStaff.id);
      return res.status(403).json({
        error: pinInfo?.pinHash ? 'Enter your 4-digit code first.' : 'Set a 4-digit code first.',
        code: pinInfo?.pinHash ? 'PIN_REQUIRED' : 'PIN_NOT_SET',
      });
    }

    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const companyId = decodeRouteParam(req.params.companyId);
    const { startDate, expectedStaffId } = req.body || {};
    const parsed = parseStartDate(startDate);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const { assigned: currentAssignment, updatedAt, compareDigest } = await getCompanyAssignmentRecord(client, companyId);
    if (!expectedStaffId || !currentAssignment?.staffId || currentAssignment.staffId !== expectedStaffId) {
      return res.status(409).json({
        error: 'This company\'s rep has changed since the report loaded. Reload and try again.',
        code: 'ASSIGNMENT_CHANGED',
      });
    }

    const result = applyStartDateChange(currentAssignment, {
      startDateIso: parsed.iso,
      by: ownStaff,
      fallbackAssignedAt: updatedAt,
    });
    if (result.error) return res.status(result.status || 400).json({ error: result.error });

    // compareDigest: if someone reassigns the company between our read and
    // this write, Shopify refuses it instead of us writing the old rep back.
    try {
      await setCompanyMetafields(client, companyId, [{
        key: 'assigned_staff',
        value: JSON.stringify(result.assignedStaff),
        compareDigest,
      }]);
    } catch (err) {
      if (err.code === 'STALE_OBJECT') {
        return res.status(409).json({
          error: 'This company\'s assignment changed while saving. Reload and try again.',
          code: 'ASSIGNMENT_CHANGED',
        });
      }
      throw err;
    }
    console.log(`[commissions] start date for ${companyId} changed by staff ${ownStaff.id}: ${result.assignedStaff.assignedAtChanges[0].from} -> ${parsed.iso}`);

    const shopId = res.locals.shopify?.session?.shop || 'unknown';
    commissionCache.clear(shopId);
    const assignmentShop = shopFromClient(client);
    if (assignmentShop && companyMetrics.enabled) {
      try {
        await companyMetrics.patchCompanySnapshotAssignment(assignmentShop, companyId, result.assignedStaff);
      } catch (err) {
        console.error('[commissions] patching company snapshot failed', err);
      }
    }

    res.json({ success: true, assignedStaff: result.assignedStaff });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('POST /api/companies/:companyId/assignment/start-date', error);
    res.status(500).json({ error: error.message });
  }
});

// Tells the frontend which of the three Commissions gate states to show:
// no staff record yet, needs to set a code, needs to enter it, or already
// unlocked for this browser session.
app.get('/api/commissions/access', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.json({ hasStaffRecord: false, hasPin: false, unlocked: false, locked: false });
    }
    const pinInfo = await staffStore.getPinInfo(ownStaff.id);
    res.json({
      hasStaffRecord: true,
      hasPin: Boolean(pinInfo?.pinHash),
      unlocked: await commissionsUnlock.isUnlocked(req, ownStaff),
      locked: (pinInfo?.pinFailedAttempts || 0) >= PIN_MAX_ATTEMPTS,
    });
  } catch (error) {
    console.error('GET /api/commissions/access', error);
    res.status(500).json({ error: error.message });
  }
});

// First-time code set. Only succeeds while no code exists yet — changing an
// existing one requires a manager reset (POST /api/staff/:staffId/pin/reset),
// by design: no self-service "forgot code" flow.
app.post('/api/commissions/pin/set', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before setting a code.' });
    }

    const pin = String(req.body?.pin || '');
    if (!validators.pin(pin)) {
      return res.status(400).json({ error: 'Code must be exactly 4 digits.' });
    }

    const pinHash = await hashPin(pin);
    const didSet = await staffStore.setPin(ownStaff.id, pinHash);
    if (!didSet) {
      return res.status(409).json({ error: 'A code is already set. Ask a manager to reset it if you forgot yours.' });
    }

    await commissionsUnlock.markUnlocked(req, ownStaff);
    res.json({ success: true });
  } catch (error) {
    console.error('POST /api/commissions/pin/set', error);
    res.status(500).json({ error: error.message });
  }
});

// Verify an existing code to unlock Commissions for the rest of this
// browser session (the express-session cookie already expires after 24h,
// so there's no separate expiry to track here).
app.post('/api/commissions/pin/verify', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before entering a code.' });
    }

    const pinInfo = await staffStore.getPinInfo(ownStaff.id);
    if ((pinInfo?.pinFailedAttempts || 0) >= PIN_MAX_ATTEMPTS) {
      return res.status(423).json({ error: 'Too many incorrect attempts. Ask a manager to reset your code.' });
    }

    const pin = String(req.body?.pin || '');
    if (!validators.pin(pin)) {
      return res.status(400).json({ error: 'Invalid code format.' });
    }

    const ok = await verifyPinHash(pin, pinInfo?.pinHash);
    const attempts = await staffStore.recordPinAttempt(ownStaff.id, ok);

    if (!ok) {
      const remaining = Math.max(0, PIN_MAX_ATTEMPTS - attempts);
      return res.status(401).json({
        error: remaining > 0
          ? `Incorrect code. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`
          : 'Too many incorrect attempts. Ask a manager to reset your code.',
      });
    }

    await commissionsUnlock.markUnlocked(req, ownStaff);
    res.json({ success: true });
  } catch (error) {
    console.error('POST /api/commissions/pin/verify', error);
    res.status(500).json({ error: error.message });
  }
});

// Self-service change — lets a rep replace a manager-assigned starter code
// (or any existing code) with one of their own choosing, as long as they can
// prove the current one. Reuses the same failed-attempt counter as verify,
// so this can't be used as a side-channel to brute-force the current code.
app.post('/api/commissions/pin/change', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before changing your code.' });
    }

    const pinInfo = await staffStore.getPinInfo(ownStaff.id);
    if (!pinInfo?.pinHash) {
      return res.status(409).json({ error: 'No code is set yet — open Commissions to set one first.' });
    }
    if ((pinInfo.pinFailedAttempts || 0) >= PIN_MAX_ATTEMPTS) {
      return res.status(423).json({ error: 'Too many incorrect attempts. Ask a manager to reset your code.' });
    }

    const newPin = String(req.body?.newPin || '');
    if (!/^\d{4}$/.test(newPin)) {
      return res.status(400).json({ error: 'New code must be exactly 4 digits.' });
    }

    const currentPin = String(req.body?.currentPin || '');
    const ok = await verifyPinHash(currentPin, pinInfo.pinHash);
    if (!ok) {
      const attempts = await staffStore.recordPinAttempt(ownStaff.id, false);
      const remaining = Math.max(0, PIN_MAX_ATTEMPTS - attempts);
      return res.status(401).json({
        error: remaining > 0
          ? `Current code is incorrect. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`
          : 'Too many incorrect attempts. Ask a manager to reset your code.',
      });
    }

    const newPinHash = await hashPin(newPin);
    await staffStore.forceSetPin(ownStaff.id, newPinHash);
    await commissionsUnlock.markUnlocked(req, ownStaff);
    res.json({ success: true });
  } catch (error) {
    console.error('POST /api/commissions/pin/change', error);
    res.status(500).json({ error: error.message });
  }
});

// Manager-only: clears a staff member's code (e.g. they forgot it) so
// they're prompted to set a new one next time they open Commissions.
app.post('/api/staff/:staffId/pin/reset', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!(await isManager(user))) {
      return res.status(403).json({ error: 'Only managers can reset a staff code.' });
    }
    const didReset = await staffStore.resetPin(req.params.staffId);
    if (!didReset) {
      return res.status(404).json({ error: 'Staff member not found.' });
    }
    await commissionsUnlock.revoke(req.params.staffId);
    res.json({ success: true });
  } catch (error) {
    console.error('POST /api/staff/:staffId/pin/reset', error);
    res.status(500).json({ error: error.message });
  }
});

// Resolves a "YYYY-MM" query param to a calendar-month window. Reports are
// meant to be pulled on the 1st to look back at the month that just closed,
// so no param at all defaults to *last* month, not the current (still-open) one.
function resolveReportMonth(monthParam) {
  let year;
  let month; // 1-12
  if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
    [year, month] = monthParam.split('-').map(Number);
  } else {
    const now = new Date();
    year = now.getUTCFullYear();
    month = now.getUTCMonth(); // 0-based current month == 1-based previous month
    if (month === 0) {
      month = 12;
      year -= 1;
    }
  }
  const start = new Date(Date.UTC(year, month - 1, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month, 0, 23, 59, 59, 999));
  const monthStr = `${year}-${String(month).padStart(2, '0')}`;
  const label = start.toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  return { month: monthStr, label, start, end };
}

// Commissions tab uses the still-open UTC calendar month (same window as
// Reports when that month is selected).
function resolveCurrentMonth() {
  const now = new Date();
  const monthStr = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
  return resolveReportMonth(monthStr);
}

function effectiveSinceForPeriod(assignedAtIso, period) {
  const assignedAt = assignedAtIso ? new Date(assignedAtIso) : null;
  const effectiveSince = assignedAt && assignedAt > period.start ? assignedAt : period.start;
  if (effectiveSince > period.end) return null;
  return effectiveSince.toISOString();
}

function periodPayload(period) {
  return {
    month: period.month,
    label: period.label,
    start: period.start.toISOString(),
    end: period.end.toISOString(),
  };
}

async function fetchLifetimeAndMonthRevenues(client, commissionJobs, period, onProgress) {
  const lifetimeSpecs = commissionJobs.map((job) => ({
    companyId: job.company.id,
    sinceIso: job.assigned.assignedAt,
  }));

  const monthSpecs = [];
  for (let i = 0; i < commissionJobs.length; i += 1) {
    const job = commissionJobs[i];
    const sinceIso = effectiveSinceForPeriod(job.assigned.assignedAt, period);
    if (sinceIso) {
      monthSpecs.push({
        jobIndex: i,
        companyId: job.company.id,
        sinceIso,
        untilIso: period.end.toISOString(),
      });
    }
  }

  const totalSteps = lifetimeSpecs.length + monthSpecs.length;
  let done = 0;
  const bump = () => {
    done += 1;
    if (typeof onProgress === 'function') {
      onProgress({
        phase: 'revenue',
        done,
        total: totalSteps || 1,
        label: 'Calculating commissions',
      });
    }
  };

  const lifetimeRevenues = await fetchCompaniesRevenueSince(
    client,
    lifetimeSpecs,
    totalSteps
      ? () => bump()
      : undefined,
  );

  const monthRevenuesByJobIndex = new Array(commissionJobs.length).fill(null);
  if (monthSpecs.length) {
    const monthFetched = await fetchCompaniesRevenueSince(
      client,
      monthSpecs.map((s) => ({
        companyId: s.companyId,
        sinceIso: s.sinceIso,
        untilIso: s.untilIso,
      })),
      totalSteps
        ? () => bump()
        : undefined,
    );
    monthSpecs.forEach((spec, j) => {
      monthRevenuesByJobIndex[spec.jobIndex] = monthFetched[j];
    });
  }

  const emptyRevenue = { totalSpend: 0, orderCount: 0, lastOrderDate: null };
  return {
    lifetimeRevenues,
    monthRevenuesByJobIndex: monthRevenuesByJobIndex.map((r) => r || emptyRevenue),
  };
}

function aggregateCommissionsFromJobs(commissionJobs, lifetimeRevenues, monthRevenuesByJobIndex) {
  const commissionsMap = {};
  commissionJobs.forEach((job, i) => {
    const { company, assigned, staffRecord } = job;
    if (!commissionsMap[staffRecord.id]) {
      commissionsMap[staffRecord.id] = {
        staffId: staffRecord.id,
        name: staffRecord.name,
        email: staffRecord.email,
        commissionTier: staffRecord.commissionTier,
        companies: [],
        totalRevenue: 0,
        totalCommission: 0,
        lifetimeTotalRevenue: 0,
        lifetimeTotalCommission: 0,
      };
    }

    const lifetimeRevenue = lifetimeRevenues[i].totalSpend;
    const lifetimeCommission = (lifetimeRevenue * staffRecord.commissionTier) / 100;
    const monthRevenue = monthRevenuesByJobIndex[i].totalSpend;
    const monthCommission = (monthRevenue * staffRecord.commissionTier) / 100;

    commissionsMap[staffRecord.id].companies.push({
      companyId: company.id,
      companyName: company.name,
      email: company.email || '',
      phone: company.phone || '',
      revenue: monthRevenue,
      commission: monthCommission,
      lifetimeRevenue,
      lifetimeCommission,
      assignedAt: assigned.assignedAt || null,
      startDateChange: latestStartDateChange(assigned),
      lastOrderDate: company.performance?.lastOrderDate,
    });

    commissionsMap[staffRecord.id].totalRevenue += monthRevenue;
    commissionsMap[staffRecord.id].totalCommission += monthCommission;
    commissionsMap[staffRecord.id].lifetimeTotalRevenue += lifetimeRevenue;
    commissionsMap[staffRecord.id].lifetimeTotalCommission += lifetimeCommission;
  });

  const commissions = Object.values(commissionsMap);
  commissions.sort((a, b) => b.totalCommission - a.totalCommission);
  return commissions;
}

// Shared by the JSON and CSV report endpoints below. Reports are a
// manager-only, finance-facing view of everyone's pay, so — same as
// Commissions — the viewer (manager included) must have verified their own
// 4-digit code this session before any figures come back.
async function buildCommissionReport(req, res, monthParam, onProgress) {
  const user = await getCurrentUser(req, res);
  const isUserManager = await isManager(user);
  if (!isUserManager) {
    return { status: 403, error: 'Only managers can view commission reports.' };
  }

  const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
  if (!ownStaff) {
    return { status: 403, error: 'Ask a manager to add you as staff before viewing reports.' };
  }
  if (!(await commissionsUnlock.isUnlocked(req, ownStaff))) {
    const pinInfo = await staffStore.getPinInfo(ownStaff.id);
    return {
      status: 403,
      error: pinInfo?.pinHash ? 'Enter your 4-digit code to view reports.' : 'Set a 4-digit code to view reports.',
      code: pinInfo?.pinHash ? 'PIN_REQUIRED' : 'PIN_NOT_SET',
    };
  }

  const client = await getGraphqlClient(req, res);
  if (!client) return { status: 401, error: 'Unauthorized' };

  return { status: 200, ...(await computeCommissionReport(client, monthParam, onProgress)) };
}

// The month's commission math, shared by the Reports page (above, manager +
// PIN gated) and the reporting API (/api/reporting/v1/commissions, API-key
// gated), so both always show the same numbers. No access checks here.
async function computeCommissionReport(client, monthParam, onProgress) {
  const period = resolveReportMonth(monthParam);
  if (typeof onProgress === 'function') {
    onProgress({ phase: 'companies', done: 0, total: 1, label: 'Loading companies' });
  }
  const companies = await fetchAllCompanies(client, { mode: 'commissions' });
  if (typeof onProgress === 'function') {
    onProgress({ phase: 'companies', done: 1, total: 1, label: 'Loading companies' });
  }
  const allStaff = await staffStore.list();

  // Every staff member gets an entry — including reps with $0 this period —
  // so finance sees a complete roster rather than wondering if someone was
  // missed off the export.
  const repsMap = {};
  for (const staffRecord of allStaff) {
    repsMap[staffRecord.id] = {
      staffId: staffRecord.id,
      name: staffRecord.name,
      email: staffRecord.email,
      commissionTier: staffRecord.commissionTier,
      companies: [],
      totalRevenue: 0,
      totalCommission: 0,
    };
  }

  const reportJobs = [];
  for (const company of companies) {
    const assigned = company.assignedStaff;
    const rep = assigned?.staffId ? repsMap[assigned.staffId] : null;
    if (!rep) continue;

    const sinceIso = effectiveSinceForPeriod(assigned.assignedAt, period);
    if (!sinceIso) continue;

    reportJobs.push({
      company,
      assigned,
      rep,
      sinceIso,
      untilIso: period.end.toISOString(),
    });
  }

  if (typeof onProgress === 'function') {
    onProgress({
      phase: 'revenue',
      done: 0,
      total: reportJobs.length,
      label: 'Calculating commissions',
    });
  }
  const revenues = await fetchCompaniesRevenueSince(
    client,
    reportJobs.map((job) => ({
      companyId: job.company.id,
      sinceIso: job.sinceIso,
      untilIso: job.untilIso,
    })),
    typeof onProgress === 'function'
      ? (p) => onProgress({ phase: 'revenue', label: 'Calculating commissions', ...p })
      : undefined,
  );

  reportJobs.forEach((job, i) => {
    const revenue = revenues[i].totalSpend;
    const commission = (revenue * job.rep.commissionTier) / 100;

    job.rep.companies.push({
      companyId: job.company.id,
      companyName: job.company.name,
      revenue,
      commission,
      assignedAt: job.assigned.assignedAt || null,
      // Shown on the report so finance sees when a manager moved the date.
      startDateChange: latestStartDateChange(job.assigned),
    });
    job.rep.totalRevenue += revenue;
    job.rep.totalCommission += commission;
  });

  const reps = Object.values(repsMap).sort((a, b) => b.totalCommission - a.totalCommission);
  const totals = reps.reduce(
    (acc, r) => {
      acc.totalRevenue += r.totalRevenue;
      acc.totalCommission += r.totalCommission;
      return acc;
    },
    { totalRevenue: 0, totalCommission: 0 },
  );

  const shop = shopFromClient(client);
  const rollup = shop && companyMetrics.enabled
    ? await companyMetrics.status(shop)
    : { enabled: false, ready: false, status: 'disabled' };

  return {
    period: {
      month: period.month,
      label: period.label,
      start: period.start.toISOString(),
      end: period.end.toISOString(),
    },
    reps,
    totals,
    source: rollup.ready ? 'rollup' : 'shopify',
    rollup,
    generatedAt: new Date().toISOString(),
  };
}

app.get('/api/reports/commissions', validateAuthenticatedSession, async (req, res) => {
  try {
    const stream = wantsNdjson(req);
    const onProgress = stream
      ? (p) => writeNdjson(res, { type: 'progress', ...p })
      : undefined;
    const report = await buildCommissionReport(req, res, req.query.month, onProgress);
    if (report.status !== 200) {
      if (res.headersSent) {
        writeNdjson(res, { type: 'error', error: report.error, code: report.code });
        return res.end();
      }
      return res.status(report.status).json({ error: report.error, code: report.code });
    }
    const { status, ...body } = report;
    if (stream) {
      writeNdjson(res, { type: 'result', ...body });
      return res.end();
    }
    res.json(body);
  } catch (error) {
    if (res.headersSent) {
      writeNdjson(res, { type: 'error', error: error.message });
      return res.end();
    }
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/reports/commissions', error);
    res.status(500).json({ error: error.message });
  }
});

// App credentials for the admin team (API page). Public key = Shopify Client
// ID (SHOPIFY_API_KEY); private key = Client secret (SHOPIFY_API_SECRET);
// plus the Reporting API key(s) (REPORTING_API_KEY).
// Managers only, behind the same 4-digit code as Commissions/Reports.
app.get('/api/admin/api-keys', validateAuthenticatedSession, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const user = await getCurrentUser(req, res);
    if (!(await isManager(user))) {
      return res.status(403).json({ error: 'Only managers can view API keys.' });
    }
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before viewing API keys.' });
    }
    if (!(await commissionsUnlock.isUnlocked(req, ownStaff))) {
      const pinInfo = await staffStore.getPinInfo(ownStaff.id);
      return res.status(403).json({
        error: pinInfo?.pinHash ? 'Enter your 4-digit code to view API keys.' : 'Set a 4-digit code to view API keys.',
        code: pinInfo?.pinHash ? 'PIN_REQUIRED' : 'PIN_NOT_SET',
      });
    }
    console.log(`API keys viewed by staff ${ownStaff.id}`);
    res.json({
      publicKey: process.env.SHOPIFY_API_KEY || null,
      privateKey: process.env.SHOPIFY_API_SECRET || null,
      appUrl: process.env.SHOPIFY_APP_URL || null,
      // Reporting API (lib/reporting-api.js): one key, or old + new while rotating.
      reportingKeys: configuredReportingKeys(),
    });
  } catch (error) {
    console.error('GET /api/admin/api-keys', error);
    res.status(500).json({ error: error.message });
  }
});

// CSV rather than a server-rendered PDF: it's zero new dependencies (no
// headless-browser/PDF library to keep working on Vercel's serverless
// runtime), and it opens directly in whatever finance already uses
// (Excel/Sheets) instead of a fixed layout they'd have to re-key. The
// reports.html page itself is print-styled for a "Save as PDF" option
// when a formatted one-pager is what's actually wanted.
function csvField(value) {
  const str = String(value ?? '');
  return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

app.get('/api/reports/commissions/export.csv', validateAuthenticatedSession, async (req, res) => {
  try {
    const report = await buildCommissionReport(req, res, req.query.month);
    if (report.status !== 200) {
      return res.status(report.status).json({ error: report.error, code: report.code });
    }

    // Same caveat shown on the report page — the "Commission Rate %" column
    // below is each rep's tier as of *right now*, not a historical snapshot,
    // so a tier change after this period closed isn't reflected retroactively.
    const rows = [
      [`Note: Commission Rate % reflects each rep's tier as of ${new Date().toLocaleDateString('en-US')}, not necessarily what was in effect during ${report.period.label}.`],
      [],
      ['Rep', 'Email', 'Company', 'Revenue', 'Commission Rate %', 'Commission Owed', 'Assigned Since', 'Start Date Changed By', 'Changed On', 'Original Start Date'],
    ];
    const csvDate = (iso) => (iso ? new Date(iso).toLocaleDateString('en-US', { timeZone: 'UTC' }) : '');
    for (const rep of report.reps) {
      if (rep.companies.length === 0) {
        rows.push([rep.name, rep.email, '(no companies assigned)', '0.00', rep.commissionTier, '0.00', '', '', '', '']);
      } else {
        for (const c of rep.companies) {
          rows.push([
            rep.name,
            rep.email,
            c.companyName,
            c.revenue.toFixed(2),
            rep.commissionTier,
            c.commission.toFixed(2),
            csvDate(c.assignedAt),
            c.startDateChange?.byName || '',
            csvDate(c.startDateChange?.at),
            csvDate(c.startDateChange?.originalFrom),
          ]);
        }
      }
      rows.push([`${rep.name} — Total`, '', '', rep.totalRevenue.toFixed(2), '', rep.totalCommission.toFixed(2), '', '', '', '']);
    }
    rows.push(['GRAND TOTAL', '', '', report.totals.totalRevenue.toFixed(2), '', report.totals.totalCommission.toFixed(2), '', '', '', '']);

    const csv = rows.map((row) => row.map(csvField).join(',')).join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="commissions-${report.period.month}.csv"`);
    res.send(csv);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/reports/commissions/export.csv', error);
    res.status(500).json({ error: error.message });
  }
});

const MONTHLY_COMMISSION_WINDOW = 12;

// Trailing calendar months ending with the still-open current UTC month,
// oldest first.
function trailingMonthPeriods(count) {
  const now = new Date();
  const periods = [];
  for (let back = count - 1; back >= 0; back -= 1) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    periods.push(resolveReportMonth(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`));
  }
  return periods;
}

// Month-by-month earnings for the Commissions tab trend + heat strip. Same
// access rules as /api/commissions (own PIN unlocked; reps see only their own
// companies, managers see the team). Twelve months of per-company paging
// against Shopify is too slow to do on demand, so this only answers from the
// Neon rollup and reports `available: false` until that backfill is complete.
// Must stay registered before /api/commissions/:staffId.
app.get('/api/commissions/monthly', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const isUserManager = await isManager(user);
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before viewing commissions.' });
    }
    if (!(await commissionsUnlock.isUnlocked(req, ownStaff))) {
      const pinInfo = await staffStore.getPinInfo(ownStaff.id);
      return res.status(403).json({
        error: pinInfo?.pinHash ? 'Enter your 4-digit code to view commissions.' : 'Set a 4-digit code to view commissions.',
        code: pinInfo?.pinHash ? 'PIN_REQUIRED' : 'PIN_NOT_SET',
      });
    }

    const shop = shopFromClient(client);
    // Loading every company and summing 12 months is the slow part (~15s), and
    // history only changes when an order lands, so cache per viewer for 5 min.
    const monthlyCacheKey = `monthly:${isUserManager ? 'team' : ownStaff.id}`;
    const cachedMonthly = shop ? commissionCache.get(shop, monthlyCacheKey) : null;
    if (cachedMonthly) return res.json(cachedMonthly);

    const rollupReady = Boolean(shop && companyMetrics.enabled && await companyMetrics.isComplete(shop));
    if (!rollupReady) {
      return res.json({
        available: false,
        reason: 'Monthly history is still being prepared. It will appear once order history finishes syncing.',
        isManager: isUserManager,
      });
    }

    const companies = await fetchAllCompanies(client, { mode: 'commissions' });
    const allStaff = await staffStore.list();
    const staffById = new Map(allStaff.map((s) => [s.id, s]));

    const jobs = [];
    for (const company of companies) {
      const assigned = company.assignedStaff;
      if (!assigned?.staffId) continue;
      if (!isUserManager && assigned.staffId !== ownStaff.id) continue;
      const staffRecord = staffById.get(assigned.staffId);
      if (!staffRecord) continue;
      jobs.push({ company, assigned, staffRecord });
    }

    const periods = trailingMonthPeriods(MONTHLY_COMMISSION_WINDOW);
    const currentMonth = periods[periods.length - 1].month;
    // One query for the whole window instead of one per month.
    const revenueByCompany = await companyMetrics.monthlyRevenueByCompany(
      shop,
      jobs.map((job) => ({ companyId: job.company.id, sinceIso: job.assigned.assignedAt })),
      periods[0].start.toISOString(),
    );
    const rows = periods.map((period) => {
      const byStaff = new Map();
      for (const job of jobs) {
        const spend = revenueByCompany.get(job.company.id)?.get(period.month) || 0;
        if (!spend) continue;
        const entry = byStaff.get(job.staffRecord.id) || { revenue: 0, commission: 0 };
        entry.revenue += spend;
        entry.commission += (spend * job.staffRecord.commissionTier) / 100;
        byStaff.set(job.staffRecord.id, entry);
      }
      return { period, byStaff };
    });

    const monthMeta = (period) => ({
      month: period.month,
      label: period.start.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }),
      fullLabel: period.label,
      inProgress: period.month === currentMonth,
    });

    // Average only closed months from the first month with earnings, so a rep
    // who started mid-year isn't dragged down by months before they had any
    // companies.
    const summarize = (months) => {
      const firstActive = months.findIndex((m) => m.commission > 0);
      const closedActive = firstActive < 0 ? [] : months.slice(firstActive).filter((m) => !m.inProgress);
      const average = closedActive.length
        ? closedActive.reduce((sum, m) => sum + m.commission, 0) / closedActive.length
        : 0;
      const best = months.reduce((top, m) => (m.commission > (top?.commission || 0) ? m : top), null);
      return {
        months,
        total: months.reduce((sum, m) => sum + m.commission, 0),
        average,
        best: best ? { month: best.month, label: best.fullLabel, commission: best.commission } : null,
      };
    };

    const seriesFor = (staffIds) => summarize(rows.map(({ period, byStaff }) => {
      let revenue = 0;
      let commission = 0;
      for (const id of staffIds) {
        const e = byStaff.get(id);
        if (e) {
          revenue += e.revenue;
          commission += e.commission;
        }
      }
      return { ...monthMeta(period), revenue, commission };
    }));

    const visibleStaffIds = isUserManager ? allStaff.map((s) => s.id) : [ownStaff.id];
    const payload = {
      available: true,
      isManager: isUserManager,
      ...seriesFor(visibleStaffIds),
      generatedAt: new Date().toISOString(),
    };
    // Managers also get each rep's own series for the per-rep view.
    if (isUserManager) {
      payload.reps = allStaff
        .map((s) => ({ staffId: s.id, name: s.name, ...seriesFor([s.id]) }))
        .sort((x, y) => y.total - x.total);
    }
    if (shop) commissionCache.set(shop, monthlyCacheKey, payload);
    res.json(payload);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/commissions/monthly', error);
    res.status(500).json({ error: error.message });
  }
});

// Get commissions for a period (with role-based access)
app.get('/api/commissions', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const isUserManager = await isManager(user);
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    // Resolved up front for two reasons: (1) reps can only see their own
    // commissions, so companies not theirs are skipped before the expensive
    // per-company revenue-since-assignment fetch below runs; (2) commissions
    // show real pay figures, so *every* viewer — manager included — must
    // have verified their own 4-digit code this session (see
    // /api/commissions/pin/verify) before this endpoint returns anything.
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before viewing commissions.' });
    }
    if (!(await commissionsUnlock.isUnlocked(req, ownStaff))) {
      const pinInfo = await staffStore.getPinInfo(ownStaff.id);
      return res.status(403).json({
        error: pinInfo?.pinHash ? 'Enter your 4-digit code to view commissions.' : 'Set a 4-digit code to view commissions.',
        code: pinInfo?.pinHash ? 'PIN_REQUIRED' : 'PIN_NOT_SET',
      });
    }

    const stream = wantsNdjson(req);
    const onProgress = stream
      ? (p) => writeNdjson(res, { type: 'progress', ...p })
      : undefined;

    // Check cache for manager data (reps only see their own, no cache needed)
    const period = resolveCurrentMonth();
    const shopId = res.locals.shopify?.session?.shop || 'unknown';
    const cacheKey = `all:${period.month}`;
    if (isUserManager) {
      const cached = commissionCache.get(shopId, cacheKey);
      if (cached) {
        if (stream) {
          writeNdjson(res, { type: 'result', ...cached });
          return res.end();
        }
        return res.json(cached);
      }
    }

    // Fetch all companies with their app-owned rep assignment and revenue
    if (onProgress) onProgress({ phase: 'companies', done: 0, total: 1, label: 'Loading companies' });
    const companies = await fetchAllCompanies(client, { mode: 'commissions' });
    if (onProgress) onProgress({ phase: 'companies', done: 1, total: 1, label: 'Loading companies' });
    const allStaff = await staffStore.list();
    const staffById = new Map(allStaff.map((s) => [s.id, s]));

    const commissionJobs = [];
    for (const company of companies) {
      const assigned = company.assignedStaff;
      if (!assigned?.staffId) continue;
      if (!isUserManager && assigned.staffId !== ownStaff.id) continue;
      const staffRecord = staffById.get(assigned.staffId);
      if (!staffRecord) continue;
      commissionJobs.push({ company, assigned, staffRecord });
    }

    const { lifetimeRevenues, monthRevenuesByJobIndex } = await fetchLifetimeAndMonthRevenues(
      client,
      commissionJobs,
      period,
      onProgress
        ? (p) => onProgress({ phase: 'revenue', label: 'Calculating commissions', ...p })
        : undefined,
    );

    const commissions = aggregateCommissionsFromJobs(
      commissionJobs,
      lifetimeRevenues,
      monthRevenuesByJobIndex,
    );

    const rollup = shopId !== 'unknown' && companyMetrics.enabled
      ? await companyMetrics.status(shopId)
      : { enabled: false, ready: false, status: 'disabled' };
    const payload = {
      commissions,
      isManager: isUserManager,
      period: periodPayload(period),
      source: rollup.ready ? 'rollup' : 'shopify',
      rollup,
      generatedAt: new Date().toISOString(),
    };

    // Cache manager data for 5 minutes (reps see personal data, less cacheable)
    if (isUserManager && shopId !== 'unknown') {
      commissionCache.set(shopId, cacheKey, payload);
    }

    if (stream) {
      writeNdjson(res, { type: 'result', ...payload });
      return res.end();
    }
    res.json(payload);
  } catch (error) {
    if (res.headersSent) {
      writeNdjson(res, { type: 'error', error: error.message });
      return res.end();
    }
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/commissions', error);
    res.status(500).json({ error: error.message });
  }
});

// Get single rep's commission details (with privacy check)
app.get('/api/commissions/:staffId', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    const isUserManager = await isManager(user);
    const { staffId } = req.params;

    // Commissions show real pay figures, so every viewer — manager included
    // — must have verified their own 4-digit code this session before this
    // endpoint returns anything, on top of the existing privacy check below.
    const ownStaff = user?.shopifyUserId ? await staffStore.findByShopifyUserId(user.shopifyUserId) : null;
    if (!ownStaff) {
      return res.status(403).json({ error: 'Ask a manager to add you as staff before viewing commissions.' });
    }
    if (!(await commissionsUnlock.isUnlocked(req, ownStaff))) {
      const pinInfo = await staffStore.getPinInfo(ownStaff.id);
      return res.status(403).json({
        error: pinInfo?.pinHash ? 'Enter your 4-digit code to view commissions.' : 'Set a 4-digit code to view commissions.',
        code: pinInfo?.pinHash ? 'PIN_REQUIRED' : 'PIN_NOT_SET',
      });
    }

    // Privacy check: reps can only see their own, managers can see all
    if (!isUserManager && ownStaff.id !== staffId) {
      return res.status(403).json({ error: 'You can only view your own commissions' });
    }

    const staffRecord = await staffStore.findById(staffId);
    if (!staffRecord) {
      return res.status(404).json({ error: 'Staff member not found' });
    }

    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const period = resolveCurrentMonth();
    const companies = await fetchAllCompanies(client, { mode: 'commissions' });
    const commissionJobs = companies
      .filter((company) => company.assignedStaff?.staffId === staffId)
      .map((company) => ({
        company,
        assigned: company.assignedStaff,
        staffRecord,
      }));

    if (commissionJobs.length === 0) {
      return res.status(404).json({ error: 'No commissions found for this staff member' });
    }

    const { lifetimeRevenues, monthRevenuesByJobIndex } = await fetchLifetimeAndMonthRevenues(
      client,
      commissionJobs,
      period,
    );
    const [repCommissions] = aggregateCommissionsFromJobs(
      commissionJobs,
      lifetimeRevenues,
      monthRevenuesByJobIndex,
    );

    repCommissions.companies = repCommissions.companies.map((c, i) => ({
      ...c,
      daysSinceLastOrder: commissionJobs[i].company.performance?.daysSinceLastOrder,
    }));

    res.json({ commissions: repCommissions, period: periodPayload(period) });
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/commissions/:staffId', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/locations', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const query = `
      query getMetaobjects($first: Int!, $after: String) {
        metaobjects(type: "b2b_map_location", first: $first, after: $after) {
          edges {
            node {
              id
              handle
              fields {
                key
                value
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `;
    let allLocations = [];
    let hasNextPage = true;
    let cursor = null;
    while (hasNextPage) {
      const data = await shopifyGraphql(client, query, { first: 100, after: cursor }, 'metaobjects');
      const moData = data?.metaobjects;
      if (!moData) {
        hasNextPage = false;
        break;
      }
      const edges = moData.edges || [];
      allLocations = allLocations.concat(edges.map((edge) => edge.node));
      hasNextPage = Boolean(moData.pageInfo?.hasNextPage);
      cursor = moData.pageInfo?.endCursor ?? null;
    }
    res.json({
      edges: allLocations.map((node) => ({ node })),
      pageInfo: { hasNextPage: false }
    });
  } catch (error) {
    const message = formatShopifyClientError(error);
    if (/ACCESS_DENIED|Access denied for metaobjects|UndefinedObject/i.test(message)) {
      console.warn('GET /api/locations:', message);
      return res.json({ edges: [], pageInfo: { hasNextPage: false }, warning: message });
    }
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/locations', error);
    res.status(500).json({ error: error.message });
  }
});

// B2B Sync Route — uses the authenticated shop session (no SHOPIFY_SHOP_DOMAIN required).
app.post('/api/sync-b2b-map', validateAuthenticatedSession, async (req, res) => {
  try {
    const session = res.locals.shopify?.session;
    if (!session?.shop || !session?.accessToken) {
      return res.status(401).json({ error: 'No authenticated Shopify session' });
    }
    const { runSync } = require('../lib/sync-b2b-map');
    const stats = await runSync({
      shop: session.shop,
      accessToken: session.accessToken,
    });
    res.json({ success: true, ...stats });
  } catch (err) {
    console.error('B2B Map Sync error:', err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// ANALYTICS ENDPOINTS
// ============================================================================

const {
  buildAnalyticsSummary,
  getCompaniesAnalytics,
  getCompanyAnalytics,
  getProductsAnalytics,
  getRevenueTrend,
  fetchCompaniesDirectory,
  fetchCompanyProfile,
  fetchCompaniesCount,
  mergeCompaniesWithRange,
  sortCompanyAnalytics,
} = require('../lib/analytics-data');

/**
 * Validate query parameter as a positive integer
 * @param {string} value - Query parameter value
 * @param {number} defaultValue - Default value if not provided or invalid
 * @param {number} maxValue - Maximum allowed value
 * @returns {number} Validated integer value
 */
function validatePositiveInt(value, defaultValue = 10, maxValue = 100) {
  if (!value) return defaultValue;
  const num = parseInt(value, 10);
  if (Number.isNaN(num) || num < 1) return defaultValue;
  if (maxValue && num > maxValue) return maxValue;
  return num;
}

/**
 * Validate sorting parameter
 * @param {string} value - Sort parameter value
 * @param {Array} validOptions - Valid sort options
 * @param {string} defaultValue - Default value
 * @returns {string} Validated sort value
 */
function validateSortParam(value, validOptions = [], defaultValue = 'revenue') {
  if (!value || !validOptions.includes(value)) return defaultValue;
  return value;
}

/**
 * Validate sort order (asc/desc)
 * @param {string} value - Sort order value
 * @returns {string} 'asc' or 'desc'
 */
function validateSortOrder(value) {
  return value === 'asc' ? 'asc' : 'desc';
}

/**
 * Validate period parameter for trend analysis
 * @param {string} value - Period value
 * @returns {string} Valid period
 */
function validatePeriod(value) {
  const validPeriods = ['daily', 'weekly', 'monthly'];
  if (validPeriods.includes(value)) return value;
  return 'daily';
}

/**
 * Validate product status parameter
 * @param {string} value - Status value
 * @returns {string} Valid status
 */
function validateProductStatus(value) {
  const validStatuses = ['ACTIVE', 'ARCHIVED', 'DRAFT', 'ALL'];
  if (validStatuses.includes(value)) return value;
  return 'ACTIVE';
}

/**
 * Validate ISO 8601 date string
 * @param {string} value - Date value to validate
 * @returns {string|null} ISO 8601 date string or null if invalid
 */
function validateISODate(value) {
  if (!value) return null;
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return null;
    // Verify it's a valid ISO format
    const isoString = date.toISOString();
    return isoString;
  } catch {
    return null;
  }
}

// GET /api/analytics/summary - Overall analytics summary
/**
 * GET /api/analytics/summary
 * Returns overall analytics summary including revenue, order counts, and trends
 *
 * @route GET /api/analytics/summary
 * @returns {Object} {
 *   summary: Object with totalRevenue, totalOrders, activeCompanies, etc.
 *   trend: Array of daily revenue trends
 *   generatedAt: ISO timestamp
 *   truncated: Object with boolean flags indicating if results were paginated
 * }
 * @throws {401} Unauthorized
 * @throws {502} Shopify API error
 * @throws {503} Request timeout
 * @throws {500} Internal server error
 */
async function ensureRollupReady(client, { products } = {}) {
  const shop = shopFromClient(client);
  if (!companyMetrics.enabled || !shop) {
    return { shop, ready: false, complete: false, productsReady: false, coverage: null, progress: null };
  }
  try {
    const complete = typeof companyMetrics.isComplete === 'function'
      ? await companyMetrics.isComplete(shop)
      : false;
    const ready = await companyMetrics.isReady(shop);
    const coverage = ready && typeof companyMetrics.orderCoverage === 'function'
      ? await companyMetrics.orderCoverage(shop)
      : null;
    const progress = typeof companyMetrics.backfillProgress === 'function'
      ? await companyMetrics.backfillProgress(shop)
      : { complete, percent: complete ? 100 : 0, etaSeconds: null, phase: complete ? 'complete' : 'pending', cursorAt: null };
    return {
      shop,
      ready,
      complete,
      productsReady: Boolean(products) && ready && (await companyMetrics.isProductsReady(shop)),
      coverage,
      progress,
    };
  } catch (err) {
    console.error('[company-metrics] analytics rollup ensure failed', err);
    return { shop, ready: false, complete: false, productsReady: false, coverage: null, progress: null };
  }
}

function withRollupMeta(payload, rollup) {
  return {
    ...payload,
    source: 'rollup',
    complete: Boolean(rollup.complete),
    coverage: rollup.coverage || null,
    backfill: rollup.progress || null,
  };
}

async function buildRollupSummary(client, shop, startDate, endDate, { productsReady } = {}) {
  const [totals, days, totalCompanies, products] = await Promise.all([
    companyMetrics.shopRangeTotals(shop, startDate, endDate),
    companyMetrics.revenueByDay(
      shop,
      startDate ? startDate.slice(0, 10) : null,
      endDate ? endDate.slice(0, 10) : null,
    ),
    fetchCompaniesCount(client),
    productsReady ? companyMetrics.productsRange(shop, startDate, endDate) : Promise.resolve([]),
  ]);
  const top = products[0] || null;
  return {
    summary: {
      revenue: totals.revenue,
      orders: totals.orderCount,
      activeCompanies: totals.activeCompanies,
      totalCompanies,
      currencyCode: 'USD',
      avgOrderValue: totals.orderCount > 0
        ? parseFloat((totals.revenue / totals.orderCount).toFixed(2))
        : 0,
      topProduct: top
        ? {
          id: top.id,
          title: top.title,
          revenue: top.revenue,
          quantity: top.unitsSold || top.quantitySold || 0,
        }
        : null,
    },
    trend: trendFromRollupDays(days, 'daily'),
    generatedAt: new Date().toISOString(),
    truncated: { companies: false, orders: false },
    source: 'rollup',
  };
}

async function buildRollupCompanies(client, shop, options = {}) {
  const { sortBy = 'revenue', sortOrder = 'desc', maxPages = 20, startDate = null, endDate = null } = options;
  const [directory, rangeMap] = await Promise.all([
    fetchCompaniesDirectory(client, maxPages),
    companyMetrics.companiesRange(shop, startDate, endDate),
  ]);
  const companies = sortCompanyAnalytics(
    mergeCompaniesWithRange(directory.nodes, rangeMap),
    sortBy,
    sortOrder,
  );
  return {
    companies,
    totalCount: companies.length,
    truncated: directory.truncated,
    generatedAt: new Date().toISOString(),
    source: 'rollup',
  };
}

async function buildRollupCompanyDetail(client, shop, companyId, startDate, endDate) {
  const [profile, metrics] = await Promise.all([
    fetchCompanyProfile(client, companyId),
    companyMetrics.companyRange(shop, companyId, startDate, endDate),
  ]);
  if (!profile) return null;
  return {
    id: profile.id,
    name: profile.name,
    externalId: profile.externalId || null,
    createdAt: profile.createdAt,
    customerSince: profile.customerSince,
    totalSpent: metrics.revenue,
    ordersCount: metrics.orderCount,
    lastOrderDate: metrics.lastOrderDate,
    daysSinceLastOrder: metrics.daysSinceLastOrder,
    avgOrderValue: metrics.orderCount > 0
      ? parseFloat((metrics.revenue / metrics.orderCount).toFixed(2))
      : 0,
    currency: 'USD',
    contactCount: profile.contacts?.edges?.length || 0,
    orderTrend: metrics.days,
    generatedAt: new Date().toISOString(),
    source: 'rollup',
  };
}

function buildRollupProducts(products) {
  return {
    products,
    generatedAt: new Date().toISOString(),
    truncated: false,
    source: 'rollup',
  };
}

function trendFromRollupDays(rows, period) {
  const trends = new Map();
  let totalRevenue = 0;
  for (const row of rows) {
    const orderDate = new Date(`${row.date}T00:00:00.000Z`);
    let key = row.date;
    if (period === 'weekly' || period === 'week') {
      const weekStart = new Date(orderDate);
      weekStart.setUTCDate(orderDate.getUTCDate() - orderDate.getUTCDay());
      key = weekStart.toISOString().slice(0, 10);
    } else if (period === 'monthly' || period === 'month') {
      key = String(row.date).slice(0, 7);
    }
    if (!trends.has(key)) trends.set(key, { date: key, revenue: 0, orders: 0 });
    const bucket = trends.get(key);
    bucket.revenue += row.revenue;
    bucket.orders += row.orders;
    totalRevenue += row.revenue;
  }
  return {
    trends: [...trends.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .map((t) => ({
        date: t.date,
        revenue: parseFloat(t.revenue.toFixed(2)),
        orders: t.orders,
      })),
    totalRevenue: parseFloat(totalRevenue.toFixed(2)),
    currencyCode: 'USD',
    period,
    truncated: false,
    source: 'rollup',
  };
}

app.get('/api/metrics/status', validateAuthenticatedSession, async (req, res) => {
  try {
    const session = res.locals.shopify?.session;
    if (!session?.shop) return res.status(401).json({ error: 'Unauthorized' });
    res.json(await companyMetrics.status(session.shop));
  } catch (error) {
    console.error('GET /api/metrics/status', error);
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/metrics/backfill', validateAuthenticatedSession, async (req, res) => {
  try {
    const user = await getCurrentUser(req, res);
    if (!(await isManager(user))) {
      return res.status(403).json({ error: 'Only managers can rebuild the order rollup.' });
    }
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });
    const shop = shopFromClient(client);
    if (!companyMetrics.enabled) {
      return res.status(503).json({ error: 'Postgres is required for order rollups. Set DATABASE_URL.' });
    }
    const result = await companyMetrics.backfillChunk(shop, client, {
      maxPages: 20,
      maxMs: 45000,
      rebuild: Boolean(req.body?.rebuild),
    });
    res.json(result);
  } catch (error) {
    console.error('POST /api/metrics/backfill', error);
    res.status(500).json({ error: error.message });
  }
});

function authorizeMetricsCron(req) {
  const secret = String(process.env.CRON_SECRET || '').trim();
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (secret && (req.headers['x-cron-secret'] === secret || bearer === secret)) {
    return true;
  }
  // Older Vercel Cron set `x-vercel-cron: 1`. Current invocations set
  // `x-vercel-cron-schedule` to the expression (for example `0 8 * * *`) and
  // use user-agent `vercel-cron/1.0`. Vercel strips client-supplied
  // `x-vercel-*` headers, so the schedule header is not spoofable. CRON_SECRET
  // is optional; when it is unset, that header is what lets the backfill run.
  if (req.headers['x-vercel-cron'] === '1') return true;
  const schedule = String(req.headers['x-vercel-cron-schedule'] || '').trim();
  return schedule.length > 0;
}

app.get('/api/metrics/cron-backfill', async (req, res) => {
  try {
    if (!authorizeMetricsCron(req)) {
      console.warn('[metrics-cron] unauthorized', {
        hasSchedule: Boolean(req.headers['x-vercel-cron-schedule']),
        hasLegacyCron: Boolean(req.headers['x-vercel-cron']),
        hasAuthorization: Boolean(req.headers.authorization),
        userAgent: String(req.headers['user-agent'] || '').slice(0, 48),
      });
      return res.status(401).json({ error: 'Unauthorized' });
    }
    if (!companyMetrics.enabled) {
      return res.status(503).json({ error: 'Postgres is required for order rollups.' });
    }
    const shops = typeof companyMetrics.shopsNeedingBackfill === 'function'
      ? await companyMetrics.shopsNeedingBackfill()
      : [];
    const shop = shops[0];
    if (!shop) {
      return res.json({ ok: true, status: 'complete', ingested: 0 });
    }
    if (typeof shopifySessionStorage.findSessionsByShop !== 'function') {
      return res.status(503).json({ error: `No Shopify session for ${shop}` });
    }
    const sessions = await shopifySessionStorage.findSessionsByShop(shop);
    const session = (sessions || []).find((s) => s?.accessToken && !s.isOnline)
      || (sessions || []).find((s) => s?.accessToken);
    if (!session) {
      return res.status(503).json({ error: `No Shopify session for ${shop}` });
    }
    const graphqlClient = new shopify.clients.Graphql({ session });
    const result = await companyMetrics.backfillChunk(shop, graphqlClient, {
      maxPages: 500,
      maxMs: METRICS_CRON_WORK_MS,
      pageSize: 100,
    });
    res.json({ ok: true, shop, ...result });
  } catch (error) {
    console.error('GET /api/metrics/cron-backfill', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/analytics/summary', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    // Extract and validate date range parameters
    const startDate = validateISODate(req.query.startDate);
    const endDate = validateISODate(req.query.endDate);

    // Validate date range order if both provided
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ error: 'startDate must be before or equal to endDate' });
    }

    const rollup = await ensureRollupReady(client, { products: true });
    if (rollup.ready) {
      return res.json(withRollupMeta(
        await buildRollupSummary(client, rollup.shop, startDate, endDate, {
          productsReady: rollup.productsReady,
        }),
        rollup,
      ));
    }

    const result = await buildAnalyticsSummary(client, startDate, endDate);
    result.source = 'shopify';
    res.json(result);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/analytics/summary', error);
    res.status(500).json({ error: error.message, code: 'ANALYTICS_SUMMARY_ERROR' });
  }
});

// GET /api/analytics/revenue-trend - Revenue trend analysis
/**
 * GET /api/analytics/revenue-trend
 * Returns revenue trend data grouped by specified period (daily, weekly, monthly)
 *
 * @route GET /api/analytics/revenue-trend
 * @query {string} period - 'daily' (default), 'weekly', or 'monthly'
 * @query {number} maxPages - Maximum pages to fetch (1-10, default 10)
 * @returns {Object} {
 *   trends: Array of {date, revenue, orders}
 *   totalRevenue: Total revenue across period
 *   currency: Currency code
 *   period: Period grouping used
 *   truncated: Boolean indicating if results were paginated
 *   generatedAt: ISO timestamp
 * }
 * @throws {400} Invalid query parameters
 * @throws {401} Unauthorized
 * @throws {502} Shopify API error
 * @throws {503} Request timeout
 * @throws {500} Internal server error
 */
app.get('/api/analytics/revenue-trend', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const period = validatePeriod(req.query.period);
    const maxPages = validatePositiveInt(req.query.maxPages, 10, 15);

    // Extract and validate date range parameters
    const startDate = validateISODate(req.query.startDate);
    const endDate = validateISODate(req.query.endDate);

    // Validate date range order if both provided
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ error: 'startDate must be before or equal to endDate' });
    }

    const rollup = await ensureRollupReady(client);
    if (rollup.ready) {
      const days = await companyMetrics.revenueByDay(
        rollup.shop,
        startDate ? startDate.slice(0, 10) : null,
        endDate ? endDate.slice(0, 10) : null,
      );
      return res.json(withRollupMeta({
        ...trendFromRollupDays(days, period),
        generatedAt: new Date().toISOString(),
      }, rollup));
    }

    const result = await getRevenueTrend(client, { period, maxPages, startDate, endDate });
    result.source = 'shopify';
    res.json(result);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/analytics/revenue-trend', error);
    res.status(500).json({ error: error.message, code: 'REVENUE_TREND_ERROR' });
  }
});

// GET /api/analytics/companies - List all companies with analytics
/**
 * GET /api/analytics/companies
 * Returns list of all companies with analytics data
 *
 * @route GET /api/analytics/companies
 * @query {string} sortBy - 'revenue' (default), 'name', 'createdAt'
 * @query {string} sortOrder - 'desc' (default) or 'asc'
 * @query {number} maxPages - Maximum pages to fetch (1-10, default 10)
 * @returns {Object} {
 *   companies: Array of company analytics objects
 *   totalCount: Total companies returned
 *   truncated: Boolean indicating if results were paginated
 *   generatedAt: ISO timestamp
 * }
 * @throws {400} Invalid query parameters
 * @throws {401} Unauthorized
 * @throws {502} Shopify API error
 * @throws {503} Request timeout
 * @throws {500} Internal server error
 */
app.get('/api/analytics/companies', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const sortBy = validateSortParam(req.query.sortBy, ['revenue', 'name', 'createdAt'], 'revenue');
    const sortOrder = validateSortOrder(req.query.sortOrder);
    const maxPages = validatePositiveInt(req.query.maxPages, 10, 15);

    // Extract and validate date range parameters
    const startDate = validateISODate(req.query.startDate);
    const endDate = validateISODate(req.query.endDate);

    // Validate date range order if both provided
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ error: 'startDate must be before or equal to endDate' });
    }

    const rollup = await ensureRollupReady(client);
    if (rollup.ready) {
      return res.json(withRollupMeta(
        await buildRollupCompanies(client, rollup.shop, {
          sortBy,
          sortOrder,
          maxPages: Math.max(maxPages, 20),
          startDate,
          endDate,
        }),
        rollup,
      ));
    }

    const result = await getCompaniesAnalytics(client, { sortBy, sortOrder, maxPages, startDate, endDate });
    result.source = 'shopify';
    res.json(result);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/analytics/companies', error);
    res.status(500).json({ error: error.message, code: 'COMPANIES_ANALYTICS_ERROR' });
  }
});

// GET /api/analytics/companies/:companyId - Company-specific analytics
/**
 * GET /api/analytics/companies/:companyId
 * Returns detailed analytics for a specific company
 *
 * @route GET /api/analytics/companies/:companyId
 * @param {string} companyId - Shopify company ID
 * @returns {Object} {
 *   id: Company ID
 *   name: Company name
 *   totalSpent: Total revenue from company
 *   ordersCount: Number of orders
 *   lastOrderDate: ISO timestamp of last order
 *   daysSinceLastOrder: Number of days since last order
 *   avgOrderValue: Average order value
 *   currency: Currency code
 *   contactCount: Number of contacts
 *   orderTrend: Array of daily order trends
 *   generatedAt: ISO timestamp
 * }
 * @throws {400} Invalid company ID format
 * @throws {401} Unauthorized
 * @throws {404} Company not found
 * @throws {502} Shopify API error
 * @throws {503} Request timeout
 * @throws {500} Internal server error
 */
app.get('/api/analytics/companies/:companyId', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const companyId = decodeRouteParam(req.params.companyId);

    // Extract and validate date range parameters (for consistency, though not yet used by getCompanyAnalytics)
    const startDate = validateISODate(req.query.startDate);
    const endDate = validateISODate(req.query.endDate);

    // Validate date range order if both provided
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ error: 'startDate must be before or equal to endDate' });
    }

    const rollup = await ensureRollupReady(client);
    if (rollup.ready) {
      const rollupResult = await buildRollupCompanyDetail(
        client,
        rollup.shop,
        companyId,
        startDate,
        endDate,
      );
      if (!rollupResult) {
        return res.status(404).json({ error: 'Company not found', code: 'COMPANY_NOT_FOUND' });
      }
      return res.json(withRollupMeta(rollupResult, rollup));
    }

    const result = await getCompanyAnalytics(client, companyId);
    if (!result) {
      return res.status(404).json({ error: 'Company not found', code: 'COMPANY_NOT_FOUND' });
    }

    result.source = 'shopify';
    res.json(result);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/analytics/companies/:companyId', error);
    res.status(500).json({ error: error.message, code: 'COMPANY_ANALYTICS_ERROR' });
  }
});

// GET /api/analytics/products - Product analytics
/**
 * GET /api/analytics/products
 * Returns analytics data for products
 *
 * @route GET /api/analytics/products
 * @query {string} status - 'ACTIVE' (default), 'ARCHIVED', 'DRAFT', 'ALL'
 * @query {number} maxPages - Maximum pages to fetch (1-10, default 10)
 * @returns {Object} {
 *   products: Array of product analytics objects
 *   totalCount: Total products returned
 *   truncated: Boolean indicating if results were paginated
 *   generatedAt: ISO timestamp
 * }
 * @throws {400} Invalid query parameters
 * @throws {401} Unauthorized
 * @throws {502} Shopify API error
 * @throws {503} Request timeout
 * @throws {500} Internal server error
 */
app.get('/api/analytics/products', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const status = validateProductStatus(req.query.status);
    const maxPages = validatePositiveInt(req.query.maxPages, 10, 15);

    // Extract and validate date range parameters (for consistency, though not yet used by getProductsAnalytics)
    const startDate = validateISODate(req.query.startDate);
    const endDate = validateISODate(req.query.endDate);

    // Validate date range order if both provided
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ error: 'startDate must be before or equal to endDate' });
    }

    const rollup = await ensureRollupReady(client, { products: true });
    if (rollup.productsReady) {
      const products = await companyMetrics.productsRange(rollup.shop, startDate, endDate);
      return res.json(withRollupMeta(buildRollupProducts(products), rollup));
    }

    const result = await getProductsAnalytics(client, { status, maxPages, startDate, endDate });
    result.source = 'shopify';
    res.json(result);
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/analytics/products', error);
    res.status(500).json({ error: error.message, code: 'PRODUCTS_ANALYTICS_ERROR' });
  }
});

// GET /api/analytics/export - Export analytics data as CSV/JSON
/**
 * GET /api/analytics/export
 * Exports analytics data in requested format (JSON or CSV)
 *
 * @route GET /api/analytics/export
 * @query {string} format - 'json' (default) or 'csv'
 * @query {string} dataType - 'companies' (default), 'products', 'summary'
 * @query {string} accept - Deprecated; use format parameter instead
 * @returns {Object|string} Formatted analytics export
 * @throws {400} Invalid format or dataType
 * @throws {401} Unauthorized
 * @throws {502} Shopify API error
 * @throws {503} Request timeout
 * @throws {500} Internal server error
 */
app.get('/api/analytics/export', validateAuthenticatedSession, async (req, res) => {
  try {
    const client = await getGraphqlClient(req, res);
    if (!client) return res.status(401).json({ error: 'Unauthorized' });

    const format = (req.query.format || 'json').toLowerCase();
    const dataType = (req.query.dataType || 'companies').toLowerCase();

    if (!['json', 'csv'].includes(format)) {
      return res.status(400).json({ error: 'Invalid format. Use "json" or "csv".' });
    }

    if (!['companies', 'products', 'summary'].includes(dataType)) {
      return res.status(400).json({ error: 'Invalid dataType. Use "companies", "products", or "summary".' });
    }

    // Extract and validate date range parameters
    const startDate = validateISODate(req.query.startDate);
    const endDate = validateISODate(req.query.endDate);

    // Validate date range order if both provided
    if (startDate && endDate && new Date(startDate) > new Date(endDate)) {
      return res.status(400).json({ error: 'startDate must be before or equal to endDate' });
    }

    let data;
    const rollup = await ensureRollupReady(client, { products: dataType !== 'companies' });

    if (dataType === 'companies') {
      data = rollup.ready
        ? withRollupMeta(
          await buildRollupCompanies(client, rollup.shop, { maxPages: 20, startDate, endDate }),
          rollup,
        )
        : await getCompaniesAnalytics(client, { maxPages: 20, startDate, endDate });
    } else if (dataType === 'products') {
      data = rollup.productsReady
        ? withRollupMeta(
          buildRollupProducts(await companyMetrics.productsRange(rollup.shop, startDate, endDate)),
          rollup,
        )
        : await getProductsAnalytics(client, { maxPages: 20, startDate, endDate });
    } else if (rollup.ready) {
      data = withRollupMeta(
        await buildRollupSummary(client, rollup.shop, startDate, endDate, {
          productsReady: rollup.productsReady,
        }),
        rollup,
      );
    } else {
      data = await buildAnalyticsSummary(client, startDate, endDate);
    }
    if (!data.source) data.source = rollup.ready ? 'rollup' : 'shopify';

    if (format === 'csv') {
      let csv = '';

      if (dataType === 'companies') {
        csv = [
          ['Company Name', 'External ID', 'Total Spent', 'Orders', 'Avg Order Value', 'Last Order Date', 'Days Since Last Order', 'Contacts', 'Currency'],
          ...data.companies.map(c => [
            c.name,
            c.externalId || '',
            c.totalSpent,
            c.ordersCount,
            c.avgOrderValue,
            c.lastOrderDate || '',
            c.daysSinceLastOrder !== null ? c.daysSinceLastOrder : '',
            c.contactCount,
            c.currency,
          ]),
        ].map(row => row.map(csvField).join(',')).join('\r\n');
      } else if (dataType === 'products') {
        csv = [
          ['Product Title', 'Revenue', 'Quantity Sold', 'Avg Unit Price', 'Order Count', 'Currency'],
          ...data.products.map(p => [
            p.title,
            p.revenue,
            p.quantitySold,
            p.avgUnitPrice,
            p.orderCount,
            p.currencyCode,
          ]),
        ].map(row => row.map(csvField).join(',')).join('\r\n');
      } else {
        csv = [
          ['Metric', 'Value'],
          ['Total Revenue', data.summary.revenue],
          ['Total Orders', data.summary.orders],
          ['Active Companies', data.summary.activeCompanies],
          ['Total Companies', data.summary.totalCompanies],
          ['Avg Order Value', data.summary.avgOrderValue],
          ['Currency', data.summary.currencyCode],
        ].map(row => row.map(csvField).join(',')).join('\r\n');
      }

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="analytics-${dataType}-${new Date().toISOString().split('T')[0]}.csv"`);
      res.send(csv);
    } else {
      // JSON format
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="analytics-${dataType}-${new Date().toISOString().split('T')[0]}.json"`);
      res.json(data);
    }
  } catch (error) {
    if (error instanceof GraphqlQueryError || error instanceof HttpResponseError) {
      return sendShopifyApiError(res, error);
    }
    console.error('GET /api/analytics/export', error);
    res.status(500).json({ error: error.message, code: 'ANALYTICS_EXPORT_ERROR' });
  }
});

// END ANALYTICS ENDPOINTS
// ============================================================================

app.use(express.static(publicDir, { index: false, maxAge: '5m', etag: true }));

if (require.main === module) {
  const PORT = process.env.PORT || 3000;
  app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
}

// Vercel Node serverless: export the Express app directly (see Vercel Express docs).
module.exports = app;

/**
 * Academia Auth Server — real Zoho IAM login for any SRM user
 * Handles: login, auto-terminate sessions, proxying authenticated requests
 */

try {
  process.loadEnvFile()
} catch (err) {
  if (err.code !== 'ENOENT') throw err
}

const express = require('express')
const axios = require('axios')
const { wrapper } = require('axios-cookiejar-support')
const { CookieJar } = require('tough-cookie')
const cors = require('cors')
const { randomBytes } = require('crypto')
const https = require('https')
const { createClient } = require('redis')
const webpush = require('web-push')

const app = express()
app.use(express.json())
app.use(cors({ origin: true, credentials: true }))

const BASE = 'https://academia.srmist.edu.in'
const ORG = '40-10002227248'
const PORTAL_URL = `${BASE}/portal/academia-academic-services`
const SERVICE_URL = `${PORTAL_URL}/redirectFromLogin`

// In-memory session store: token -> cookieString
const sessions = new Map()
const TRUSTED_TTL_MS = 180 * 24 * 60 * 60 * 1000
const BROWSER_TTL_MS = 2 * 24 * 60 * 60 * 1000
const LOGIN_TIMEOUT_MS = 45000
const PROXY_TIMEOUT_MS = 30000
const LOGIN_TIMEOUT_RETRIES = 1
const RETRY_BACKOFF_MS = 700
const SESSION_KEY_PREFIX = 'arch:session:'
const SESSION_REDIS_WRITE_INTERVAL_MS = 10 * 60 * 1000
const PUSH_SUB_KEY_PREFIX = 'arch:push:subscription:'
const REDIS_URL = process.env.REDIS_URL || process.env.RENDER_REDIS_URL || ''
const SRM_TLS_INSECURE = process.env.SRM_TLS_INSECURE === '1'
const WEB_PUSH_PUBLIC_KEY = String(process.env.WEB_PUSH_PUBLIC_KEY || '').trim()
const WEB_PUSH_PRIVATE_KEY = String(process.env.WEB_PUSH_PRIVATE_KEY || '').trim()
const WEB_PUSH_SUBJECT = String(process.env.WEB_PUSH_SUBJECT || '').trim()
const ADMIN_USER = String(process.env.ADMIN_USER || 'as6977').trim().toLowerCase()
const ADMIN_METRICS_TOKEN = process.env.ADMIN_METRICS_TOKEN || ''
const AUTH_EVENT_LIMIT = 200
const SRM_HTTPS_AGENT = SRM_TLS_INSECURE
  ? new https.Agent({ rejectUnauthorized: false })
  : undefined
let redisClient = null
const authEvents = []
const pushSubscriptions = new Map()
const pushSubsByEmail = new Map()
let lastLoginAttemptAt = null
let lastLoginSuccessAt = null

const TRANSIENT_REASONS = ['timeout', 'network_error', 'econnreset']
const DEFINITIVE_REASONS = ['user_not_found', 'invalid_password', 'csrf_extract_failed', 'user_id_extraction_failed']

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

if (SRM_TLS_INSECURE) {
  console.warn('[tls] SRM_TLS_INSECURE=1 enabled. Certificate validation is bypassed only for SRM requests.')
}

// P0: Startup validators — fail fast in production if critical secrets missing.
const IS_PROD = String(process.env.NODE_ENV || '').toLowerCase() === 'production'
if (!ADMIN_METRICS_TOKEN) {
  if (IS_PROD) {
    console.error('[startup] FATAL: ADMIN_METRICS_TOKEN is required in production.')
    process.exit(1)
  } else {
    console.warn('[admin] ADMIN_METRICS_TOKEN not configured. /auth/admin/metrics will reject all requests.')
  }
}
if (!WEB_PUSH_PRIVATE_KEY || !WEB_PUSH_PUBLIC_KEY) {
  if (IS_PROD) {
    console.warn('[startup] WEB_PUSH keys missing — push notifications disabled in production.')
  } else {
    console.warn('[push] WEB_PUSH_* not configured. Push endpoints will no-op.')
  }
}
if (IS_PROD && !REDIS_URL) {
  console.warn('[startup] REDIS_URL not set in production — sessions are in-memory and will be lost on restart.')
}

function makeClient(jar) {
  return wrapper(axios.create({
    jar,
    withCredentials: true,
    maxRedirects: 5,
    validateStatus: s => s < 500,
    ...(SRM_HTTPS_AGENT ? { httpsAgent: SRM_HTTPS_AGENT } : {}),
    headers: {
      'User-Agent': UA,
      'Accept': 'application/json, text/html, */*',
      'Accept-Language': 'en-IN,en;q=0.9',
    },
    timeout: LOGIN_TIMEOUT_MS,
  }))
}

function isTimeoutError(err) {
  if (!err) return false
  const msg = String(err.message || '')
  return err.code === 'ECONNABORTED' || /timeout/i.test(msg)
}

async function withTimeoutRetry(requestFn, label) {
  for (let attempt = 0; attempt <= LOGIN_TIMEOUT_RETRIES; attempt += 1) {
    try {
      return await requestFn()
    } catch (err) {
      if (!isTimeoutError(err) || attempt === LOGIN_TIMEOUT_RETRIES) throw err
      const delay = RETRY_BACKOFF_MS * (attempt + 1)
      console.warn(`[login] ${label} timed out. Retrying in ${delay}ms...`)
      await new Promise(resolve => setTimeout(resolve, delay))
    }
  }
}

function csrfFromJar(jar) {
  const cookies = jar.toJSON().cookies || []
  const c = cookies.find(c => c.key === 'iamcsr')
  return c ? c.value : null
}

function extractCsrfToken(jar, signinHtml) {
  const tokenFromJar = csrfFromJar(jar)
  if (tokenFromJar) return tokenFromJar

  const scriptMatch = signinHtml.match(/iamcsrcoo=([a-f0-9\-]{36})/)
  if (scriptMatch) return scriptMatch[1]

  const metaMatch = signinHtml.match(/<meta[^>]+name=["']csrf-token["'][^>]+content=["']([^"']+)/)
  if (metaMatch) return metaMatch[1]

  console.log('[auth] CSRF extraction failed - all methods exhausted')
  return null
}

async function withRetry(fn, maxAttempts = 2, delayMs = 800) {
  for (let i = 0; i < maxAttempts; i += 1) {
    try {
      const result = await fn()
      return result
    } catch (err) {
      const message = String(err?.message || '').toLowerCase()
      const reason = String(err?.reason || '').toLowerCase()
      const isDefinitive = DEFINITIVE_REASONS.some((r) => reason === r || message.includes(r))
      if (isDefinitive || i === maxAttempts - 1) throw err
      console.log(`[auth] transient error, retrying in ${delayMs}ms...`)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}

function hasAuthDrift(responseText) {
  return typeof responseText === 'string' &&
    (responseText.includes('iamcsrcoo') ||
      responseText.includes('signin?hide_fp'))
}

function sessionKey(token) {
  return `${SESSION_KEY_PREFIX}${token}`
}

function pushEndpointId(endpoint) {
  return require('crypto').createHash('sha256').update(String(endpoint)).digest('hex')
}

function pushSubscriptionKey(endpointId) {
  return `${PUSH_SUB_KEY_PREFIX}endpoint:${endpointId}`
}

function pushEmailIndexKey(email) {
  return `${PUSH_SUB_KEY_PREFIX}by-email:${encodeURIComponent(normalizeIdentity(email))}`
}

// Legacy (beta) email-keyed record location. Read once for migration, then deleted on save.
function legacyPushSubscriptionKey(email) {
  return `${PUSH_SUB_KEY_PREFIX}${encodeURIComponent(normalizeIdentity(email))}`
}

function sanitizePushSubscription(input) {
  if (!input || typeof input !== 'object') return null
  const payload = input
  const endpoint = typeof payload.endpoint === 'string' ? payload.endpoint.trim() : ''
  const keys = payload.keys
  const p256dh = keys && typeof keys.p256dh === 'string' ? keys.p256dh.trim() : ''
  const auth = keys && typeof keys.auth === 'string' ? keys.auth.trim() : ''
  if (!endpoint || !p256dh || !auth) return null
  const expirationTime = payload.expirationTime
  return {
    endpoint,
    keys: { p256dh, auth },
    expirationTime: typeof expirationTime === 'number' ? expirationTime : null,
  }
}

async function savePushSubscription(email, subscription, deviceLabel) {
  const normalizedEmail = normalizeIdentity(email)
  if (!normalizedEmail) throw new Error('Invalid email for push subscription')
  const id = pushEndpointId(subscription.endpoint)
  const record = {
    id,
    email: normalizedEmail,
    deviceLabel: typeof deviceLabel === 'string' ? deviceLabel.slice(0, 80) : '',
    subscription,
    updatedAt: Date.now(),
  }
  if (redisClient) {
    await redisClient.set(pushSubscriptionKey(id), JSON.stringify(record))
    await redisClient.sAdd(pushEmailIndexKey(normalizedEmail), id)
    // Best-effort cleanup of the legacy single-subscription beta record.
    await redisClient.del(legacyPushSubscriptionKey(normalizedEmail)).catch(() => {})
    return record
  }
  pushSubscriptions.set(id, record)
  let set = pushSubsByEmail.get(normalizedEmail)
  if (!set) {
    set = new Set()
    pushSubsByEmail.set(normalizedEmail, set)
  }
  set.add(id)
  // Best-effort cleanup of the legacy beta record (was keyed by email).
  if (pushSubscriptions.has(normalizedEmail) && normalizedEmail !== id) {
    pushSubscriptions.delete(normalizedEmail)
  }
  return record
}

async function migrateLegacyPushRecord(email) {
  const normalizedEmail = normalizeIdentity(email)
  if (!normalizedEmail) return null
  let legacy = null
  if (redisClient) {
    const raw = await redisClient.get(legacyPushSubscriptionKey(normalizedEmail))
    if (raw) {
      try {
        legacy = JSON.parse(raw)
      } catch {
        await redisClient.del(legacyPushSubscriptionKey(normalizedEmail))
        return null
      }
    }
  } else if (pushSubscriptions.has(normalizedEmail)) {
    legacy = pushSubscriptions.get(normalizedEmail)
  }
  if (!legacy || !legacy.subscription || !legacy.subscription.endpoint) return null
  return savePushSubscription(normalizedEmail, legacy.subscription, 'migrated-beta')
}

async function listPushSubscriptions(email) {
  const normalizedEmail = normalizeIdentity(email)
  if (!normalizedEmail) return []
  if (redisClient) {
    const ids = await redisClient.sMembers(pushEmailIndexKey(normalizedEmail))
    if (!ids || ids.length === 0) {
      const migrated = await migrateLegacyPushRecord(normalizedEmail)
      return migrated ? [migrated] : []
    }
    const out = []
    for (const id of ids) {
      const raw = await redisClient.get(pushSubscriptionKey(id))
      if (!raw) {
        await redisClient.sRem(pushEmailIndexKey(normalizedEmail), id)
        continue
      }
      try {
        out.push(JSON.parse(raw))
      } catch {
        await redisClient.del(pushSubscriptionKey(id))
        await redisClient.sRem(pushEmailIndexKey(normalizedEmail), id)
      }
    }
    return out
  }
  const ids = pushSubsByEmail.get(normalizedEmail)
  if (!ids || ids.size === 0) {
    const migrated = await migrateLegacyPushRecord(normalizedEmail)
    return migrated ? [migrated] : []
  }
  const out = []
  for (const id of ids) {
    const record = pushSubscriptions.get(id)
    if (record) out.push(record)
  }
  return out
}

async function readPushSubscription(email) {
  const list = await listPushSubscriptions(email)
  return list.length > 0 ? list[0] : null
}

async function deletePushSubscription(email, endpoint) {
  const normalizedEmail = normalizeIdentity(email)
  if (!normalizedEmail) return 0
  const subs = await listPushSubscriptions(email)
  const targets = endpoint ? subs.filter((s) => s.subscription?.endpoint === endpoint) : subs
  let removed = 0
  for (const record of targets) {
    if (redisClient) {
      await redisClient.del(pushSubscriptionKey(record.id))
      await redisClient.sRem(pushEmailIndexKey(normalizedEmail), record.id)
    } else {
      pushSubscriptions.delete(record.id)
      pushSubsByEmail.get(normalizedEmail)?.delete(record.id)
    }
    removed += 1
  }
  return removed
}

async function pushSubscriptionCount() {
  if (redisClient) {
    let cursor = '0'
    let count = 0
    do {
      const result = await redisClient.scan(cursor, {
        MATCH: `${PUSH_SUB_KEY_PREFIX}endpoint:*`,
        COUNT: 250,
      })
      const nextCursor = Array.isArray(result) ? result[0] : result.cursor
      const keys = Array.isArray(result) ? (result[1] || []) : result.keys
      count += Array.isArray(keys) ? keys.length : 0
      cursor = nextCursor
    } while (cursor !== '0')
    return count
  }
  return pushSubscriptions.size
}

// --- Push delivery + notification ledger ----------------------------------
// web-push is configured lazily: without all three WEB_PUSH_* vars every
// send path reports push_not_configured instead of throwing.
let webpushConfigured = false

function ensureWebpush() {
  if (webpushConfigured) return true
  if (!WEB_PUSH_PUBLIC_KEY || !WEB_PUSH_PRIVATE_KEY || !WEB_PUSH_SUBJECT) return false
  try {
    webpush.setVapidDetails(WEB_PUSH_SUBJECT, WEB_PUSH_PUBLIC_KEY, WEB_PUSH_PRIVATE_KEY)
    webpushConfigured = true
    return true
  } catch (err) {
    console.warn('[push] Invalid VAPID configuration:', err.message)
    return false
  }
}

const NOTIF_RING_LIMIT = 200
const notifEvents = []

function logNotifEvent(email, kind, state, detail) {
  const event = {
    ts: new Date().toISOString(),
    email: normalizeIdentity(email || ''),
    kind: String(kind || 'generic'),
    state,
    detail: typeof detail === 'string' ? detail.slice(0, 300) : undefined,
  }
  notifEvents.push(event)
  if (notifEvents.length > NOTIF_RING_LIMIT) {
    notifEvents.splice(0, notifEvents.length - NOTIF_RING_LIMIT)
  }
  // Mirror into sqlite when available (best-effort, never blocks delivery).
  try {
    const db = getLocalDb()
    if (db) {
      db.prepare(
        'INSERT INTO notification_events (id, account_email, endpoint, kind, state, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(
        require('crypto').randomBytes(16).toString('hex'),
        event.email, null, event.kind, state,
        JSON.stringify({ detail: event.detail || '' }), event.ts,
      )
    }
  } catch { /* ledger is best-effort */ }
  return event
}

async function sendPushToRecord(record, title, body, tag) {
  if (!ensureWebpush()) {
    logNotifEvent(record.email, 'push', 'failed', 'push_not_configured')
    return { ok: false, reason: 'push_not_configured' }
  }
  const payload = JSON.stringify({
    title, body, tag: tag || 'arch',
    icon: '/pwa-192.png', badge: '/pwa-192.png',
    ts: Date.now(),
  })
  try {
    await webpush.sendNotification(record.subscription, payload)
    logNotifEvent(record.email, 'push', 'sent', tag || '')
    return { ok: true }
  } catch (err) {
    const status = err && err.statusCode
    logNotifEvent(record.email, 'push', 'failed', `status=${status || '?'} ${String(err.message || err).slice(0, 120)}`)
    // 404/410 = subscription expired on the push service; drop it so dead
    // devices stop consuming quota and skewing counts.
    if (status === 404 || status === 410) {
      try {
        await deletePushSubscription(record.email, record.subscription?.endpoint)
      } catch { /* ignore */ }
      return { ok: false, reason: 'subscription_expired', pruned: true }
    }
    return { ok: false, reason: 'send_failed' }
  }
}

// --- Proxy short-TTL response cache ----------------------------------------
// Poll-heavy upstream pages are re-fetched at most once per PROXY_CACHE_TTL
// per session+URL. Textual 200s under 1MB only; binaries never cached.
// Responses carry X-Arch-Cache: HIT/MISS so staleness is always visible.
const PROXY_CACHE_TTL_MS = 20 * 1000
const PROXY_CACHE_MAX = 200
const proxyCache = new Map()

function proxyCacheKey(token, url) {
  return `${token}:${url}`
}

function proxyCacheGet(token, url) {
  const entry = proxyCache.get(proxyCacheKey(token, url))
  if (!entry) return null
  if (Date.now() - entry.ts > PROXY_CACHE_TTL_MS) {
    proxyCache.delete(proxyCacheKey(token, url))
    return null
  }
  return entry
}

function proxyCacheSet(token, url, status, contentType, body) {
  if (!Buffer.isBuffer(body) || body.length > 1024 * 1024) return
  if (proxyCache.size >= PROXY_CACHE_MAX) {
    const oldest = proxyCache.keys().next()
    if (!oldest.done) proxyCache.delete(oldest.value)
  }
  proxyCache.set(proxyCacheKey(token, url), { ts: Date.now(), status, contentType, body })
}

async function initRedisStore() {  if (!REDIS_URL) {
    console.warn('[session-store] REDIS_URL not set. Using in-memory session store.')
    return
  }

  const client = createClient({ url: REDIS_URL })
  client.on('error', (err) => {
    console.error('[session-store] Redis error:', err.message)
  })
  await client.connect()
  redisClient = client
  console.log('[session-store] Redis session store connected.')
}

// Local session persistence: in-memory is the hot path, SQLite is the durable
// path so restarting the local dev server never signs the student out of their
// own machine (the SRM cookies are the same either way).
function persistSessionRow(token, session) {
  const db = getLocalDb()
  if (!db) return
  try {
    db.prepare(
      'INSERT INTO source_sessions (token, email, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(token) DO UPDATE SET email = excluded.email, payload = excluded.payload, ' +
      'created_at = excluded.created_at, expires_at = excluded.expires_at',
    ).run(
      token,
      session.email || '',
      JSON.stringify(session),
      Number(session.createdAt) || Date.now(),
      Number(session.expiresAt) || Date.now() + BROWSER_TTL_MS,
    )
  } catch (err) {
    console.warn('[session-store] Could not persist session locally:', err.message)
  }
}

function loadSessionRow(token) {
  const db = getLocalDb()
  if (!db) return null
  try {
    const row = db.prepare('SELECT payload, expires_at FROM source_sessions WHERE token = ?').get(token)
    if (!row) return null
    if (Number(row.expires_at) <= Date.now()) {
      db.prepare('DELETE FROM source_sessions WHERE token = ?').run(token)
      return null
    }
    const session = JSON.parse(row.payload)
    return session && typeof session === 'object' ? session : null
  } catch (err) {
    console.warn('[session-store] Could not read persisted session:', err.message)
    return null
  }
}

async function persistSession(token, session) {
  if (redisClient) {
    const ttlMs = Math.max(1000, (session.expiresAt || Date.now()) - Date.now())
    await redisClient.set(sessionKey(token), JSON.stringify(session), { PX: ttlMs })
    return
  }
  sessions.set(token, session)
  persistSessionRow(token, session)
}

async function deleteSession(token) {
  if (!token || typeof token !== 'string') return
  if (redisClient) {
    await redisClient.del(sessionKey(token))
    return
  }
  sessions.delete(token)
  const db = getLocalDb()
  if (db) {
    try {
      db.prepare('DELETE FROM source_sessions WHERE token = ?').run(token)
    } catch (err) {
      console.warn('[session-store] Could not delete persisted session:', err.message)
    }
  }
}

async function getActiveSession(token) {
  if (!token || typeof token !== 'string') return null
  let session = null
  let fromRedis = false
  if (redisClient) {
    fromRedis = true
    const raw = await redisClient.get(sessionKey(token))
    if (!raw) return null
    try {
      session = JSON.parse(raw)
    } catch (err) {
      console.warn('[session-store] Invalid session payload, deleting session')
      await redisClient.del(sessionKey(token))
      return null
    }
  } else {
    session = sessions.get(token) || loadSessionRow(token)
    if (session && !sessions.has(token)) sessions.set(token, session)
  }
  if (!session) return null
  if (!fromRedis && typeof session.expiresAt === 'number' && session.expiresAt <= Date.now()) {
    await deleteSession(token)
    return null
  }
  if (fromRedis && (!session.cookieString || !session.email)) {
    await deleteSession(token)
    return null
  }
  return session
}

async function touchSession(token, session) {
  const ttl = session.trusted ? TRUSTED_TTL_MS : BROWSER_TTL_MS
  const now = Date.now()
  session.expiresAt = now + ttl

  if (redisClient) {
    const key = sessionKey(token)
    const shouldRewritePayload =
      typeof session.lastSeenAt !== 'number' ||
      (now - session.lastSeenAt) >= SESSION_REDIS_WRITE_INTERVAL_MS

    if (shouldRewritePayload) {
      session.lastSeenAt = now
      await persistSession(token, session)
      return
    }

    if (typeof redisClient.pExpire === 'function') {
      await redisClient.pExpire(key, ttl)
    } else {
      await redisClient.expire(key, Math.max(1, Math.ceil(ttl / 1000)))
    }
    return
  }

  session.lastSeenAt = now
  await persistSession(token, session)
}

async function sessionCount() {
  if (redisClient) {
    let cursor = '0'
    let count = 0
    do {
      const result = await redisClient.scan(cursor, {
        MATCH: `${SESSION_KEY_PREFIX}*`,
        COUNT: 250,
      })
      const nextCursor = Array.isArray(result) ? result[0] : result.cursor
      const keys = Array.isArray(result) ? (result[1] || []) : result.keys
      count += Array.isArray(keys) ? keys.length : 0
      cursor = nextCursor
    } while (cursor !== '0')
    return count
  }
  return sessions.size
}

function hasUpstreamAuthDrift(contentType, payload) {
  if (typeof payload !== 'string') return false
  const ct = String(contentType || '').toLowerCase()
  if (!ct.includes('text/html')) return false
  const snippet = payload.slice(0, 6000).toLowerCase()
  const hasZohoSignin = snippet.includes('/accounts/p/') && snippet.includes('signin')
  const hasLoginIdentifiers =
    snippet.includes('name="login_id"') ||
    snippet.includes("name='login_id'") ||
    snippet.includes('id="password"') ||
    snippet.includes('signin/v2/lookup')
  const hasSessionGate = snippet.includes('block-sessions') || snippet.includes('sessions-reminder')
  return hasZohoSignin && (hasLoginIdentifiers || hasSessionGate)
}

function normalizeIdentity(value) {
  if (typeof value !== 'string') return ''
  return value.trim().toLowerCase()
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for']
  if (typeof forwarded === 'string' && forwarded.trim()) {
    const first = forwarded.split(',')[0] || ''
    return first.trim()
  }
  return req.ip || req.socket?.remoteAddress || ''
}

function recordAuthEvent(type, details = {}) {
  const event = {
    ts: new Date().toISOString(),
    type,
    ...details,
  }
  authEvents.push(event)
  if (authEvents.length > AUTH_EVENT_LIMIT) {
    authEvents.splice(0, authEvents.length - AUTH_EVENT_LIMIT)
  }
}

// Lightweight in-memory sliding-window rate limiter for /auth/login.
// Keeps the last LOGIN_RL_MAX timestamps per key (IP and per email);
// rejects when window contains more than the cap.
const LOGIN_RL_WINDOW_MS = 15 * 60 * 1000
const LOGIN_RL_MAX_PER_IP = 10
const LOGIN_RL_MAX_PER_EMAIL = 5
const loginAttemptsByIp = new Map()
const loginAttemptsByEmail = new Map()

function pruneAttempts(bucket, now) {
  while (bucket.length && now - bucket[0] > LOGIN_RL_WINDOW_MS) bucket.shift()
}

function checkLoginRateLimit(ip, email) {
  const now = Date.now()
  const ipBucket = loginAttemptsByIp.get(ip) || []
  pruneAttempts(ipBucket, now)
  if (ipBucket.length >= LOGIN_RL_MAX_PER_IP) {
    return { ok: false, reason: 'rate_limited_ip', retryAfterMs: LOGIN_RL_WINDOW_MS - (now - ipBucket[0]) }
  }
  if (email) {
    const emailBucket = loginAttemptsByEmail.get(email) || []
    pruneAttempts(emailBucket, now)
    if (emailBucket.length >= LOGIN_RL_MAX_PER_EMAIL) {
      return { ok: false, reason: 'rate_limited_email', retryAfterMs: LOGIN_RL_WINDOW_MS - (now - emailBucket[0]) }
    }
  }
  return { ok: true }
}

function noteLoginAttempt(ip, email) {
  const now = Date.now()
  const ipBucket = loginAttemptsByIp.get(ip) || []
  pruneAttempts(ipBucket, now)
  ipBucket.push(now)
  loginAttemptsByIp.set(ip, ipBucket)
  if (email) {
    const emailBucket = loginAttemptsByEmail.get(email) || []
    pruneAttempts(emailBucket, now)
    emailBucket.push(now)
    loginAttemptsByEmail.set(email, emailBucket)
  }
}

// Map verbose internal reasons to the single message we surface to the client
// to avoid leaking whether the email exists vs whether the password was wrong.
const GENERIC_AUTH_ERROR = 'Invalid email or password.'

function checkAdminAccess(req) {
  const adminToken = String(req.headers['x-admin-token'] || '')
  const adminUser = normalizeIdentity(String(req.headers['x-admin-user'] || ''))
  if (!ADMIN_METRICS_TOKEN) {
    return { ok: false, reason: 'admin_token_not_configured' }
  }
  if (!adminToken || adminToken !== ADMIN_METRICS_TOKEN) {
    return { ok: false, reason: 'invalid_admin_token' }
  }
  if (!adminUser || adminUser !== ADMIN_USER) {
    return { ok: false, reason: 'admin_user_not_allowed' }
  }
  return { ok: true }
}

function isAdminSessionUser(email) {
  const normalizedEmail = normalizeIdentity(email)
  if (!normalizedEmail || !ADMIN_USER) return false
  if (ADMIN_USER.includes('@')) return normalizedEmail === ADMIN_USER
  const emailUser = normalizedEmail.split('@')[0] || ''
  return normalizedEmail === ADMIN_USER || emailUser === ADMIN_USER
}

async function listActiveSessions() {
  if (redisClient) {
    let cursor = '0'
    const keys = []
    do {
      const result = await redisClient.scan(cursor, {
        MATCH: `${SESSION_KEY_PREFIX}*`,
        COUNT: 250,
      })
      const nextCursor = Array.isArray(result) ? result[0] : result.cursor
      const pageKeys = Array.isArray(result) ? (result[1] || []) : result.keys
      if (Array.isArray(pageKeys) && pageKeys.length > 0) {
        keys.push(...pageKeys)
      }
      cursor = nextCursor
    } while (cursor !== '0')

    if (keys.length === 0) return []
    const payloads =
      typeof redisClient.mGet === 'function'
        ? await redisClient.mGet(keys)
        : await Promise.all(keys.map((key) => redisClient.get(key)))
    const active = []
    for (let idx = 0; idx < keys.length; idx += 1) {
      const key = keys[idx]
      const raw = payloads[idx]
      if (!raw) continue
      try {
        const session = JSON.parse(raw)
        if (!session?.email || !session?.cookieString) continue
        active.push({ token: key.replace(SESSION_KEY_PREFIX, ''), session })
      } catch {
        await redisClient.del(key)
      }
    }
    return active
  }

  const now = Date.now()
  const active = []
  for (const [token, session] of sessions.entries()) {
    if (typeof session?.expiresAt === 'number' && session.expiresAt <= now) {
      sessions.delete(token)
      continue
    }
    active.push({ token, session })
  }
  return active
}

function summarizeActiveUsers(activeSessions) {
  const map = new Map()
  for (const { session } of activeSessions) {
    const email = normalizeIdentity(session?.email || 'unknown')
    const prev = map.get(email) || {
      email,
      sessions: 0,
      trustedSessions: 0,
      firstSeenAt: null,
      lastSeenAt: null,
    }
    prev.sessions += 1
    if (session?.trusted) prev.trustedSessions += 1
    const createdAt = typeof session?.createdAt === 'number' ? session.createdAt : null
    const lastSeenAt = typeof session?.lastSeenAt === 'number' ? session.lastSeenAt : null
    if (createdAt && (!prev.firstSeenAt || createdAt < prev.firstSeenAt)) prev.firstSeenAt = createdAt
    if (lastSeenAt && (!prev.lastSeenAt || lastSeenAt > prev.lastSeenAt)) prev.lastSeenAt = lastSeenAt
    map.set(email, prev)
  }

  return Array.from(map.values())
    .sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0))
    .map((row) => ({
      email: row.email,
      sessions: row.sessions,
      trustedSessions: row.trustedSessions,
      firstSeenAt: row.firstSeenAt ? new Date(row.firstSeenAt).toISOString() : null,
      lastSeenAt: row.lastSeenAt ? new Date(row.lastSeenAt).toISOString() : null,
    }))
}

async function collectAdminMetricsPayload() {
  const activeSessions = await listActiveSessions()
  const activeUsers = summarizeActiveUsers(activeSessions)
  const storedPushSubscriptions = await pushSubscriptionCount()
  return {
    ok: true,
    store: redisClient ? 'redis' : 'memory',
    activeSessionCount: activeSessions.length,
    activeUserCount: activeUsers.length,
    pushSubscriptionCount: storedPushSubscriptions,
    activeUsers,
    recentAuthEvents: [...authEvents].slice(-80).reverse(),
    serverTime: new Date().toISOString(),
  }
}

async function pushDesignStatusPayload(email) {
  const hasPublicKey = WEB_PUSH_PUBLIC_KEY.length > 0
  const hasPrivateKey = WEB_PUSH_PRIVATE_KEY.length > 0
  const hasSubject = WEB_PUSH_SUBJECT.length > 0
  const enabled = hasPublicKey && hasPrivateKey && hasSubject
  const existing = email ? await readPushSubscription(email) : null
  const subscriptionStored = Boolean(existing?.subscription?.endpoint)
  const phase = !enabled
    ? 'design-only'
    : subscriptionStored
      ? 'subscription-stored'
      : 'subscription-ready'

  return {
    enabled,
    phase,
    publicKeyAvailable: hasPublicKey,
    publicKey: hasPublicKey ? WEB_PUSH_PUBLIC_KEY : '',
    subscriptionStored,
    requirements: [
      hasPublicKey ? 'WEB_PUSH_PUBLIC_KEY configured' : 'Configure WEB_PUSH_PUBLIC_KEY',
      hasPrivateKey ? 'WEB_PUSH_PRIVATE_KEY configured' : 'Configure WEB_PUSH_PRIVATE_KEY',
      hasSubject ? 'WEB_PUSH_SUBJECT configured' : 'Configure WEB_PUSH_SUBJECT',
      subscriptionStored ? 'Push subscription saved for this account' : 'Register and save PushSubscription endpoint',
      'Run attendance-diff sender worker to dispatch notifications',
    ],
    notes: enabled
      ? [
        subscriptionStored
          ? 'This account has a saved subscription. Next step is sender worker trigger integration.'
          : 'Push keys are configured. Next step is saving a subscription and sender trigger integration.',
      ]
      : [
        'Closed-app web push design is ready; backend keys and sender worker are pending.',
      ],
  }
}

// POST /auth/login — authenticate with Zoho, return sessionToken
app.post('/auth/login', async (req, res) => {
  lastLoginAttemptAt = new Date().toISOString()
  const { email, password } = req.body || {}
  const trusted = req.body?.trusted === true
  const normalizedEmail = normalizeIdentity(email)
  const ip = clientIp(req)
  if (typeof email !== 'string' || typeof password !== 'string' || !normalizedEmail || !password
    || email.length > 254 || password.length > 4096) {
    recordAuthEvent('login_rejected', {
      reason: 'missing_credentials',
      email: normalizedEmail,
      ip,
    })
    return res.status(400).json({ error: 'Email and password required', reason: 'missing_credentials' })
  }

  // Rate-limit before any upstream work.
  const rl = checkLoginRateLimit(ip, normalizedEmail)
  if (!rl.ok) {
    recordAuthEvent('login_rejected', { reason: rl.reason, email: normalizedEmail, ip })
    res.set('Retry-After', String(Math.max(1, Math.ceil(rl.retryAfterMs / 1000))))
    return res.status(429).json({
      error: 'Too many attempts. Please wait a few minutes and try again.',
      reason: rl.reason,
    })
  }
  noteLoginAttempt(ip, normalizedEmail)

  const jar = new CookieJar()
  const client = makeClient(jar)
  const cliTime = Date.now()
  let signinHtml = ''
  const headers = () => {
    const csrf = extractCsrfToken(jar, signinHtml)
    return {
      'Origin': BASE,
      'Referer': `${BASE}/accounts/p/${ORG}/signin`,
      ...(csrf ? { 'X-ZCSRF-TOKEN': `iamcsrcoo=${csrf}` } : {}),
    }
  }

  try {
    // Step 1: Load sign-in page — seeds CSRF + session cookies
    const signinRes = await withTimeoutRetry(
      () => client.get(`${BASE}/accounts/p/${ORG}/signin`, {
        params: {
          hide_fp: 'true',
          orgtype: '40',
          service_language: 'en',
          css_url: '/srm_university/academia-academic-services/downloadPortalCustomCss/login',
          dcc: 'true',
          serviceurl: SERVICE_URL,
        },
      }),
      'signin bootstrap'
    )
    signinHtml = typeof signinRes?.data === 'string' ? signinRes.data : ''

    const csrf = extractCsrfToken(jar, signinHtml)
    if (!csrf) {
      recordAuthEvent('login_failed', {
        reason: 'csrf_extract_failed',
        email: normalizedEmail,
        ip: clientIp(req),
      })
      return res.status(401).json({
        status: 401,
        reason: 'csrf_extract_failed',
        error: 'Could not extract security token. Try again.',
      })
    }

    // Step 2: Locate (org discovery)
    const locateRes = await withRetry(async () => {
      try {
        return await client.post(
          `${BASE}/accounts/p/${ORG}/accounts/public/api/locate`,
          null,
          { params: { cli_time: cliTime, orgtype: '40', service_language: 'en' }, headers: headers() }
        )
      } catch (err) {
        const lowerMsg = String(err?.message || '').toLowerCase()
        const lowerCode = String(err?.code || '').toLowerCase()
        if (TRANSIENT_REASONS.some((reason) => lowerMsg.includes(reason) || lowerCode.includes(reason))) {
          err.reason = 'network_error'
        }
        throw err
      }
    })
    console.log('[auth] locate status:', locateRes.status)

    // Step 3: Lookup — get userId + digest
    const lookupRes = await client.post(
      `${BASE}/accounts/p/${ORG}/signin/v2/lookup/${encodeURIComponent(email)}`,
      new URLSearchParams({
        mode: 'primary',
        cli_time: String(cliTime),
        orgtype: '40',
        service_language: 'en',
        serviceurl: SERVICE_URL,
      }),
      {
        headers: { ...headers(), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        maxRedirects: 0,
        validateStatus: (s) => s < 400 || s === 302,
      }
    )
    console.log('[auth] lookup status:', lookupRes.status)

    const lookupData = lookupRes.data
    const userId = lookupData?.lookup?.identifier
      ?? lookupData?.data?.userId
      ?? lookupData?.userId
      ?? null
    console.log('[auth] userId extracted:',
      userId ? 'yes' : 'MISSING',
      '| numeric:', /^\d+$/.test(userId ?? ''))
    if (!userId || !/^\d+$/.test(userId)) {
      console.log('[auth] userId invalid - lookup keys present:', Object.keys(lookupData ?? {}))
      recordAuthEvent('login_failed', {
        reason: 'user_id_extraction_failed',
        email: normalizedEmail,
        ip,
      })
      return res.status(401).json({
        error: GENERIC_AUTH_ERROR,
        reason: 'auth_failed',
      })
    }
    console.log('[auth] userId value:', `${String(userId).slice(0, 4)}...`)
    let digest = lookupData?.lookup?.digest || lookupData?.data?.digest || lookupData?.digest

    // Step 4: Submit password
    const pwUrl = `${BASE}/accounts/p/${ORG}/signin/v2/primary/${userId}/password`
    const pwRes = await client.post(
      pwUrl,
      JSON.stringify({ passwordauth: { password } }),
      {
        params: {
          ...(digest ? { digest } : {}),
          cli_time: cliTime,
          orgtype: '40',
          service_language: 'en',
          serviceurl: SERVICE_URL,
        },
        headers: {
          ...headers(),
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
      }
    )
    console.log('[auth] password status:', pwRes.status)

    const pwBodyText = typeof pwRes.data === 'string' ? pwRes.data : JSON.stringify(pwRes.data || '')
    if (hasAuthDrift(pwBodyText)) {
      recordAuthEvent('login_failed', {
        reason: 'auth_drift',
        email: normalizedEmail,
        ip: clientIp(req),
      })
      return res.status(401).json({ error: 'Authentication drift detected. Please retry login.', reason: 'auth_drift' })
    }

    const pwData = pwRes.data
    // Zoho signals wrong password via status_code >= 400 in the body (HTTP status is still 200)
    // e.g. { status_code: 500, errors: [{ code: "IN102", message: "Invalid password" }] }
    const pwStatusCode = pwData?.status_code ?? 0
    const pwErrors = pwData?.errors
    if (pwStatusCode >= 400 || (Array.isArray(pwErrors) && pwErrors.length > 0)) {
      const internalMsg = pwErrors?.[0]?.message || pwData?.message || pwData?.localized_message || 'Incorrect password'
      recordAuthEvent('login_failed', {
        reason: 'invalid_password',
        email: normalizedEmail,
        ip,
        detail: internalMsg,
      })
      return res.status(401).json({ error: GENERIC_AUTH_ERROR, reason: 'auth_failed' })
    }
    // Also guard: if no redirect_uri at all, auth definitely failed
    const pwRedirectUri = pwData?.passwordauth?.redirect_uri
    if (!pwRedirectUri) {
      recordAuthEvent('login_failed', {
        reason: 'missing_redirect_uri',
        email: normalizedEmail,
        ip,
      })
      return res.status(401).json({ error: GENERIC_AUTH_ERROR, reason: 'auth_failed' })
    }

    const isBlockSessions = pwRedirectUri.includes('block-sessions')
    let sessionTerminated = false

    try {
      await client.get(pwRedirectUri, {
        headers: headers(),
        maxRedirects: 1,
        validateStatus: () => true,
      })
    } catch { /* ignore redirect errors */ }

    // Terminate using the correct endpoint for this flow
    if (isBlockSessions) {
      const delResp = await client.delete(
        `${BASE}/accounts/p/${ORG}/webclient/v1/announcement/pre/blocksessions`,
        { headers: { ...headers(), 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' }, validateStatus: () => true }
      )
      sessionTerminated = delResp.status < 400
      recordAuthEvent('block_sessions_cleared', {
        email: normalizedEmail,
        ip,
        detail: `status=${delResp.status}`,
      })
      await client.get(
        `${BASE}/accounts/p/${ORG}/preannouncement/block-sessions/next`,
        { params: { status: '2', serviceurl: SERVICE_URL }, headers: headers(), maxRedirects: 5, validateStatus: () => true }
      )
    } else {
      await client.delete(
        `${BASE}/accounts/p/${ORG}/webclient/v1/account/self/user/self/activesessions`,
        { headers: headers(), validateStatus: () => true }
      )
      await client.get(
        `${BASE}/accounts/p/${ORG}/announcement/sessions-reminder/next`,
        { params: { status: '2', serviceurl: SERVICE_URL }, headers: headers(), maxRedirects: 5, validateStatus: () => true }
      )
    }

    // Step 6: Access portal to get JSESSIONID
    const portalRes = await withTimeoutRetry(
      () => client.get(`${PORTAL_URL}/redirectFromLogin`, {
        headers: headers(),
        maxRedirects: 10,
        validateStatus: () => true,
      }),
      'portal redirect'
    )
    const portalBodyText = typeof portalRes.data === 'string' ? portalRes.data : JSON.stringify(portalRes.data || '')
    if (hasAuthDrift(portalBodyText)) {
      recordAuthEvent('login_failed', {
        reason: 'auth_drift',
        email: normalizedEmail,
        ip: clientIp(req),
      })
      return res.status(401).json({ error: 'Authentication drift detected. Please retry login.', reason: 'auth_drift' })
    }
    // Warm up the attendance page to ensure JSESSIONID is valid for the app
    const warmupResp = await withTimeoutRetry(
      () => client.get(`${BASE}/srm_university/academia-academic-services/page/My_Attendance`, {
        headers: headers(),
        validateStatus: () => true,
      }),
      'attendance warmup'
    )


    const attendanceType = warmupResp.headers?.['content-type'] || 'text/html'
    if (warmupResp.status === 401 || hasUpstreamAuthDrift(attendanceType, warmupResp.data)) {
      return res.status(401).json({ error: 'Academia session expired. Please sign in again.', reason: 'auth_drift' })
    }

    // Collect all cookies for this domain
    const allCookies = jar.toJSON().cookies || []
    const cookieString = allCookies.map(c => `${c.key}=${c.value}`).join('; ')

    if (!cookieString) {
      recordAuthEvent('login_failed', {
        reason: 'cookie_not_obtained',
        email: normalizedEmail,
        ip: clientIp(req),
      })
      return res.status(401).json({ error: 'Authentication failed. Could not obtain session.', reason: 'cookie_not_obtained' })
    }

    const sessionToken = randomBytes(32).toString('hex')
    const now = Date.now()
    const ttl = trusted ? TRUSTED_TTL_MS : BROWSER_TTL_MS
    await persistSession(sessionToken, {
      cookieString,
      email: normalizedEmail,
      trusted: Boolean(trusted),
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + ttl,
    })
    // Sign-in already fetched this exact page. Reuse it only for this new
    // session within the proxy's existing 20-second window.
    if (warmupResp.status === 200 && /^text\/html/i.test(attendanceType)
      && typeof warmupResp.data === 'string' && warmupResp.data.includes('pageSanitizer.sanitize')) {
      proxyCacheSet(sessionToken, '/page/My_Attendance', 200, attendanceType, Buffer.from(warmupResp.data))
    }
    recordAuthEvent('login_success', {
      reason: 'authenticated',
      email: normalizedEmail,
      trusted: Boolean(trusted),
      ip: clientIp(req),
    })
    lastLoginSuccessAt = new Date().toISOString()
    res.json({ success: true, sessionToken, trusted: Boolean(trusted), expiresAt: now + ttl, sessionTerminated })
  } catch (err) {
    console.error('Login error:', err.message)
    if (isTimeoutError(err)) {
      recordAuthEvent('login_failed', {
        reason: 'upstream_timeout',
        email: normalizedEmail,
        ip: clientIp(req),
      })
      return res.status(504).json({ error: 'Login timed out while contacting the SRM portal. Please retry once.', reason: 'upstream_timeout' })
    }
    recordAuthEvent('login_failed', {
      reason: 'upstream_error',
      email: normalizedEmail,
      ip: clientIp(req),
      detail: err.message,
    })
    res.status(500).json({ error: `Login failed: ${err.message}`, reason: 'upstream_error' })
  }
})

// DELETE /auth/sessions — terminate all active sessions for a logged-in user
app.delete('/auth/sessions', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_action_denied', {
      reason: 'session_missing',
      route: '/auth/sessions',
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }

  try {
    await axios.delete(
      `${BASE}/accounts/p/${ORG}/webclient/v1/account/self/user/self/activesessions`,
      {
        headers: {
          Cookie: session.cookieString,
          'User-Agent': UA,
          'Origin': BASE,
          'Referer': `${BASE}/accounts/p/10002227248/signin`,
        },
        ...(SRM_HTTPS_AGENT ? { httpsAgent: SRM_HTTPS_AGENT } : {}),
        validateStatus: () => true,
      }
    )
    recordAuthEvent('manual_session_terminate', {
      reason: 'manual_terminate_all',
      email: normalizeIdentity(session.email),
      ip: clientIp(req),
    })
    res.json({ success: true })
  } catch (err) {
    recordAuthEvent('session_action_failed', {
      reason: 'terminate_failed',
      email: normalizeIdentity(session.email),
      ip: clientIp(req),
      detail: err.message,
    })
    res.status(500).json({ error: err.message })
  }
})

// POST /auth/logout — clear session
app.post('/auth/logout', async (req, res) => {
  const token = req.headers['x-session-token']
  try {
    const existing = await getActiveSession(token)
    if (token) await deleteSession(token)
    recordAuthEvent('logout', {
      reason: 'manual_logout',
      email: normalizeIdentity(existing?.email || ''),
      ip: clientIp(req),
    })
    res.json({ success: true })
  } catch (err) {
    recordAuthEvent('logout_failed', {
      reason: 'manual_logout_failed',
      ip: clientIp(req),
      detail: err.message,
    })
    res.status(500).json({ error: err.message })
  }
})

// GET /auth/validate — check if a session token is still alive
app.get('/auth/validate', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_invalid', {
      reason: 'session_missing',
      route: '/auth/validate',
      ip: clientIp(req),
    })
    return res.status(401).json({ valid: false, reason: 'session_missing' })
  }
  await touchSession(token, session)
  res.json({ valid: true, email: session.email, trusted: Boolean(session.trusted), expiresAt: session.expiresAt })
})

// GET /auth/push/status — closed-app push rollout design status
app.get('/auth/push/status', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_invalid', {
      reason: 'session_missing',
      route: '/auth/push/status',
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  res.json(await pushDesignStatusPayload(session.email))
})

// GET /auth/push/public-key — expose VAPID public key for PushManager.subscribe
app.get('/auth/push/public-key', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_invalid', {
      reason: 'session_missing',
      route: '/auth/push/public-key',
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  if (!WEB_PUSH_PUBLIC_KEY) {
    return res.status(503).json({ error: 'WEB_PUSH_PUBLIC_KEY not configured', reason: 'push_not_configured' })
  }
  res.json({ publicKey: WEB_PUSH_PUBLIC_KEY })
})

// POST /auth/push/subscription — save browser PushSubscription for current user
app.post('/auth/push/subscription', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_invalid', {
      reason: 'session_missing',
      route: '/auth/push/subscription',
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  const candidate = req.body?.subscription && typeof req.body.subscription === 'object'
    ? req.body.subscription
    : req.body
  const normalizedSubscription = sanitizePushSubscription(candidate)
  if (!normalizedSubscription) {
    return res.status(400).json({ error: 'Invalid push subscription payload', reason: 'invalid_push_subscription' })
  }
  const deviceLabel = typeof req.body?.deviceLabel === 'string' ? req.body.deviceLabel : ''
  const record = await savePushSubscription(session.email, normalizedSubscription, deviceLabel)
  res.json({ ok: true, subscriptionStored: true, endpointId: record.id })
})

// DELETE /auth/push/subscription — remove one device (endpoint) or all devices
app.delete('/auth/push/subscription', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_invalid', {
      reason: 'session_missing',
      route: '/auth/push/subscription',
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint :
    typeof req.query?.endpoint === 'string' ? req.query.endpoint : undefined
  const removed = await deletePushSubscription(session.email, endpoint)
  const remaining = await listPushSubscriptions(session.email)
  res.json({ ok: true, removed, subscriptionStored: remaining.length > 0 })
})

// GET /auth/push/subscriptions — list this account's devices (never keys)
app.get('/auth/push/subscriptions', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  const subs = await listPushSubscriptions(session.email)
  res.json({
    ok: true,
    devices: subs.map((s) => ({
      endpointId: s.id,
      endpointHost: (() => { try { return new URL(s.subscription.endpoint).host } catch { return '' } })(),
      deviceLabel: s.deviceLabel || '',
      updatedAt: s.updatedAt,
    })),
  })
})

// POST /auth/push/test — send a test notification to own device(s)
app.post('/auth/push/test', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  if (!ensureWebpush()) {
    return res.status(503).json({ error: 'Push not configured on server', reason: 'push_not_configured' })
  }
  const subs = await listPushSubscriptions(session.email)
  if (subs.length === 0) {
    return res.status(404).json({ error: 'No push subscription for this account', reason: 'no_subscription' })
  }
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : undefined
  const targets = endpoint ? subs.filter((s) => s.subscription?.endpoint === endpoint) : subs
  const results = []
  for (const record of targets) {
    results.push({ endpointId: record.id, ...(await sendPushToRecord(record, 'Arch', 'Push delivery works on this device.', 'arch-push-test')) })
  }
  res.json({ ok: true, results })
})

// GET /auth/menu — server-side discovery of the student's own SRM menu.
// The app shell (BASE/) carries the live menu with href="#Page:<name>" links.
// Page names change every semester, so adapters must discover them here
// instead of hardcoding e.g. "My_Time_Table_2023_24".
app.get('/auth/menu', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  try {
    const resp = await axios.get(`${BASE}/`, {
      headers: {
        Cookie: session.cookieString,
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        Referer: `${PORTAL_URL}/`,
      },
      ...(SRM_HTTPS_AGENT ? { httpsAgent: SRM_HTTPS_AGENT } : {}),
      timeout: PROXY_TIMEOUT_MS,
      maxRedirects: 5,
      responseType: 'arraybuffer',
      validateStatus: () => true,
    })
    if (resp.status === 401) {
      await deleteSession(token)
      return res.status(401).json({ error: 'Session expired — please log in again', reason: 'upstream_auth_drift' })
    }
    const html = Buffer.isBuffer(resp.data) ? resp.data.toString('utf8') : String(resp.data || '')
    if (hasUpstreamAuthDrift('text/html', html)) {
      await deleteSession(token)
      return res.status(401).json({ error: 'Session expired — please log in again', reason: 'upstream_auth_drift' })
    }
    if (resp.status >= 400) {
      return res.status(resp.status).json({ error: `Upstream menu request failed: HTTP ${resp.status}`, reason: 'upstream_error' })
    }
    const pages = Array.from(html.matchAll(/#Page:([A-Za-z0-9_]+)/g)).map((m) => m[1])
    const forms = Array.from(html.matchAll(/#Form:([A-Za-z0-9_]+)/g)).map((m) => m[1])
    const reports = Array.from(html.matchAll(/#Report:([A-Za-z0-9_]+)/g)).map((m) => m[1])
    res.set('Cache-Control', 'private, no-store')
    res.json({
      ok: true,
      pages: Array.from(new Set(pages)),
      forms: Array.from(new Set(forms)),
      reports: Array.from(new Set(reports)),
    })
  } catch (err) {
    console.error('[menu] discovery failed:', err.message)
    res.status(502).json({ error: err.message, reason: 'menu_discovery_failed' })
  }
})

// GET /proxy/* — proxy authenticated requests
app.use('/proxy', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('session_invalid', {
      reason: 'session_missing',
      route: '/proxy',
      path: req.path,
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)

  const path = req.path
  const cacheable = req.method === 'GET'
  if (cacheable) {
    const hit = proxyCacheGet(token, req.url)
    if (hit) {
      res.status(hit.status)
      res.set('Content-Type', hit.contentType)
      res.set('Cache-Control', 'private, no-store')
      res.set('X-Arch-Cache', 'HIT')
      return res.send(hit.body)
    }
  }
  const target = `${BASE}/srm_university/academia-academic-services${req.url}`
  console.log(`[proxy] ${path}`)

  try {
    const resp = await axios.get(target, {
      headers: {
        Cookie: session.cookieString,
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Referer': `${PORTAL_URL}/`,
      },
      ...(SRM_HTTPS_AGENT ? { httpsAgent: SRM_HTTPS_AGENT } : {}),
      timeout: PROXY_TIMEOUT_MS,
      maxRedirects: 5,
      // Always fetch as bytes so binary endpoints (e.g. profile-photo
      // download-file) are forwarded verbatim. Text endpoints still work
      // because the client uses `await resp.text()` which utf-8 decodes the
      // Buffer.
      responseType: 'arraybuffer',
      validateStatus: () => true,
    })

    const ct = resp.headers['content-type'] || 'text/html'
    const isTextual = /^(text\/|application\/(json|xml|xhtml))/i.test(ct)
    const bodyAsString = isTextual && Buffer.isBuffer(resp.data)
      ? resp.data.toString('utf8')
      : (typeof resp.data === 'string' ? resp.data : '')
    console.log(`[proxy] ${path} → status ${resp.status}, size ${resp.data?.length ?? 0}`)
    if (path.startsWith('/notifications/getcount') && resp.status === 404) {
      console.log('[proxy] notifications count endpoint missing upstream - returning 0')
      return res.status(200).json({ count: 0 })
    }
    if (resp.status === 401 || hasUpstreamAuthDrift(ct, bodyAsString)) {
      await deleteSession(token)
      recordAuthEvent('session_invalid', {
        reason: 'upstream_auth_drift',
        route: '/proxy',
        path,
        email: normalizeIdentity(session.email),
        ip: clientIp(req),
      })
      return res.status(401).json({ error: 'Session expired — please log in again', reason: 'upstream_auth_drift' })
    }

    res.status(resp.status)
    res.set('Content-Type', ct)
    res.set('Cache-Control', 'private, no-store')
    if (cacheable && resp.status === 200 && isTextual) {
      proxyCacheSet(token, req.url, resp.status, ct, Buffer.isBuffer(resp.data) ? resp.data : Buffer.from(resp.data || ''))
      res.set('X-Arch-Cache', 'MISS')
    }
    res.send(resp.data)
  } catch (err) {
    console.error('[proxy] error:', err.message)
    recordAuthEvent('proxy_error', {
      reason: 'upstream_proxy_error',
      path,
      email: normalizeIdentity(session.email),
      ip: clientIp(req),
      detail: err.message,
    })
    res.status(502).json({ error: err.message, reason: 'upstream_proxy_error' })
  }
})

app.get('/auth/admin/metrics', async (req, res) => {
  const access = checkAdminAccess(req)
  if (!access.ok) {
    recordAuthEvent('admin_metrics_denied', {
      reason: access.reason,
      ip: clientIp(req),
    })
    return res.status(403).json({ error: 'Forbidden', reason: access.reason })
  }

  try {
    res.json(await collectAdminMetricsPayload())
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// GET /auth/admin/metrics/self — admin metrics via authenticated session (as6977 only)
app.get('/auth/admin/metrics/self', async (req, res) => {
  const token = req.headers['x-session-token']
  const session = await getActiveSession(token)
  if (!session) {
    recordAuthEvent('admin_metrics_denied', {
      reason: 'session_missing',
      route: '/auth/admin/metrics/self',
      ip: clientIp(req),
    })
    return res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
  }
  await touchSession(token, session)
  if (!isAdminSessionUser(session.email)) {
    recordAuthEvent('admin_metrics_denied', {
      reason: 'admin_user_not_allowed',
      route: '/auth/admin/metrics/self',
      email: normalizeIdentity(session.email),
      ip: clientIp(req),
    })
    return res.status(403).json({ error: 'Forbidden', reason: 'admin_user_not_allowed' })
  }
  try {
    res.json(await collectAdminMetricsPayload())
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message })
  }
})

// Health check
app.get('/auth/health', async (req, res) => {
  try {
    const activeSessions = await sessionCount()
    const activeUsers = summarizeActiveUsers(await listActiveSessions())
    const storedPushSubscriptions = await pushSubscriptionCount()
    res.json({
      ok: true,
      sessions: activeSessions,
      users: activeUsers.length,
      pushSubscriptions: storedPushSubscriptions,
      store: redisClient ? 'redis' : 'memory',
    })
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message, store: redisClient ? 'redis' : 'memory' })
  }
})

app.get('/health/parser', (req, res) => {
  res.json({
    ok: true,
    sessionStoreOk: sessions instanceof Map,
    nodeVersion: process.version,
    uptime: Math.floor(process.uptime()),
    lastLoginAttempt: lastLoginAttemptAt,
    lastLoginSuccess: lastLoginSuccessAt,
  })
})

function sweepExpiredInMemorySessions() {
  if (redisClient) return
  const now = Date.now()
  for (const [token, session] of sessions.entries()) {
    if (typeof session.expiresAt !== 'number' || session.expiresAt <= now) {
      sessions.delete(token)
    }
  }
  const db = getLocalDb()
  if (db) {
    try {
      db.prepare('DELETE FROM source_sessions WHERE expires_at <= ?').run(now)
    } catch (err) {
      console.warn('[session-store] Could not sweep persisted sessions:', err.message)
    }
  }
}

const PORT = Number(process.env.PORT || 3001)

// --- Local-first layer (sqlite + archive + local API routes) ----------------
let localDb = null
let archiveProvider = null

function getLocalDb() {
  return localDb
}

function getArchive() {
  return archiveProvider
}

function getNotifEvents() {
  return notifEvents
}

function initLocalLayer() {
  try {
    const { openDb } = require('./lib/localdb.cjs')
    const dbPath = process.env.ARCH_DB_PATH || 'data/arch.local.db'
    localDb = openDb(dbPath)
    console.log(`[localdb] SQLite store ready at ${dbPath}`)
  } catch (err) {
    console.warn('[localdb] Unavailable, local API routes will 503:', err.message)
    localDb = null
  }
  try {
    const { LocalArchiveProvider } = require('./lib/archive.cjs')
    archiveProvider = new LocalArchiveProvider('data/archive')
    console.log('[archive] Local archive provider ready at data/archive')
  } catch (err) {
    console.warn('[archive] Unavailable:', err.message)
    archiveProvider = null
  }
  try {
    const { registerLocalRoutes } = require('./lib/localRoutes.cjs')
    registerLocalRoutes(app, {
      getActiveSession,
      touchSession,
      isAdminSessionUser,
      normalizeIdentity,
      recordAuthEvent,
      clientIp,
      getLocalDb,
      getArchive,
      getNotifEvents,
    })
    console.log('[localapi] Community/resources/analytics routes registered.')
  } catch (err) {
    console.error('[localapi] Failed to register local routes:', err.message)
  }
  try {
      const { registerPortalRoutes } = require('./lib/portal.cjs')
      const { makeSessionStore } = require('./lib/localdb.cjs')
      registerPortalRoutes(app, { recordAuthEvent, clientIp, store: makeSessionStore(getLocalDb()) })
    console.log('[portal] Student Portal session routes registered (user-assisted CAPTCHA).')
  } catch (err) {
    console.error('[portal] Failed to register portal routes:', err.message)
  }
}

// Dev-only session seeding for local browser E2E. Double-gated: refuses in
// production AND without ARCH_ALLOW_DEV_AUTH=1. Never deploy reliance on this.
function isDevAuthAllowed() {
  return String(process.env.NODE_ENV || '').toLowerCase() !== 'production'
    && process.env.ARCH_ALLOW_DEV_AUTH === '1'
}

app.post('/auth/dev/seed', async (req, res) => {
  if (!isDevAuthAllowed()) {
    return res.status(404).json({ error: 'Not found', reason: 'not_found' })
  }
  const token = require('crypto').randomBytes(32).toString('hex')
  const now = Date.now()
  await persistSession(token, {
    cookieString: '',
    email: 'dev-local@arch.test',
    trusted: false,
    createdAt: now,
    lastSeenAt: now,
    expiresAt: now + 2 * 24 * 60 * 60 * 1000,
    dev: true,
  })
  res.json({ ok: true, sessionToken: token })
});

async function startServer() {
  try {
    await initRedisStore()
  } catch (err) {
    console.error('[session-store] Failed to connect to Redis. Falling back to in-memory store:', err.message)
    redisClient = null
  }
  if (!ADMIN_METRICS_TOKEN) {
    console.warn('[admin] ADMIN_METRICS_TOKEN not configured. /auth/admin/metrics will reject all requests.')
  }
  initLocalLayer()
  setInterval(sweepExpiredInMemorySessions, 60 * 1000)
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Academia auth server running on http://0.0.0.0:${PORT}`)
  })
}

if (require.main === module) {
  startServer().catch((err) => {
    console.error('Server bootstrap failed:', err.message)
    process.exit(1)
  })
}

module.exports = { app }

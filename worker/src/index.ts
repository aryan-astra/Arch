// Arch API worker (Cloudflare-first backend, local-first development).
//
// Routes mirror the Express backend's auth contract (/auth/*, /proxy/*) so
// the frontend can switch origins without changes. Sessions live in memory
// under `wrangler dev` and in KV in production (binding added at deploy).
// No production resources are created by this code alone.

import { ACADEMIA_BASE, academiaLogin, LoginFailed } from './academia'
import { KvSessionStore, MemorySessionStore, randomToken, trustedTtlMs, type SessionStore } from './session'

export interface Env {
  SESSIONS?: KVNamespace
  ADMIN_METRICS_TOKEN?: string
}

const PROXY_PREFIX = '/proxy/'
const UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

// Reuse local sessions across requests until the dev Worker restarts.
const localSessions = new MemorySessionStore()

function storeFor(env: Env): SessionStore {
  if (env.SESSIONS) return new KvSessionStore(env.SESSIONS)
  return localSessions
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>
  } catch {
    return {}
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    const store = storeFor(env)

    if (url.pathname === '/auth/health' && req.method === 'GET') {
      return json({ ok: true, runtime: 'cloudflare-worker', store: env.SESSIONS ? 'kv' : 'memory' })
    }

    if (url.pathname === '/auth/login' && req.method === 'POST') {
      const body = await readJson(req)
      const email = typeof body.email === 'string' ? body.email : ''
      const password = typeof body.password === 'string' ? body.password : ''
      const trusted = body.trusted === true
      try {
        const { cookieString, sessionTerminated } = await academiaLogin(email, password)
        const token = randomToken()
        const now = Date.now()
        const ttl = trustedTtlMs(trusted)
        await store.set(token, {
          cookieString,
          email: email.trim().toLowerCase(),
          trusted,
          createdAt: now,
          expiresAt: now + ttl,
        })
        return json({ success: true, sessionToken: token, trusted, expiresAt: now + ttl, sessionTerminated })
      } catch (err) {
        if (err instanceof LoginFailed) {
          return json({ error: err.message, reason: err.reason }, err.status)
        }
        return json({ error: 'Login failed: upstream error', reason: 'upstream_error' }, 500)
      }
    }

    if (url.pathname === '/auth/validate' && req.method === 'GET') {
      const token = req.headers.get('x-session-token') ?? ''
      const session = await store.get(token)
      if (!session) return json({ valid: false, reason: 'session_missing' }, 401)
      const ttl = trustedTtlMs(session.trusted)
      await store.set(token, { ...session, expiresAt: Date.now() + ttl })
      return json({ valid: true, email: session.email, trusted: session.trusted })
    }

    if (url.pathname === '/auth/logout' && req.method === 'POST') {
      const token = req.headers.get('x-session-token') ?? ''
      if (token) await store.delete(token)
      return json({ success: true })
    }

    if (url.pathname.startsWith(PROXY_PREFIX) && req.method === 'GET') {
      const token = req.headers.get('x-session-token') ?? ''
      const session = await store.get(token)
      if (!session) return json({ error: 'Not authenticated', reason: 'session_missing' }, 401)
      const upstreamPath = url.pathname.slice(PROXY_PREFIX.length)
      const target = `${ACADEMIA_BASE}/srm_university/academia-academic-services/${upstreamPath}${url.search}`
      const upstream = await fetch(target, {
        headers: {
          Cookie: session.cookieString,
          'User-Agent': UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
        redirect: 'follow',
      })
      // Stream upstream bytes verbatim (no buffering on the edge).
      const headers = new Headers()
      const ct = upstream.headers.get('content-type')
      if (ct) headers.set('Content-Type', ct)
      headers.set('Cache-Control', 'private, no-store')
      return new Response(upstream.body, { status: upstream.status, headers })
    }

    return json({ error: 'Not found', reason: 'not_found' }, 404)
  },
}

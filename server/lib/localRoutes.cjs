'use strict'

/**
 * Local-first API routes (/api/*) for community, resources, analytics,
 * reputation and admin inspection. Backed by node:sqlite (localDb) and the
 * ArchiveProvider abstraction. All routes require an authenticated Arch
 * session; admin routes additionally require the admin account.
 *
 * Nothing here depends on cloud services. Shapes mirror the Supabase
 * canonical migration so a future backend can swap the store.
 */

const crypto = require('crypto')
const rep = require('./reputation.cjs')

const COMMUNITY_KINDS = [
  'timetable', 'classroom', 'cabin', 'location', 'tech-park', 'room',
  'test-date', 'event', 'resource-tip',
]

const RESOLUTION_TO_STATE = { confirmed: 'visible', contested: 'contested', removed: 'removed' }
const MAX_BODY_BYTES = 25 * 1024 * 1024
const ANALYTICS_BATCH_MAX = 50
const SENSITIVE_KEYS = ['password', 'passwd', 'captcha', 'cookie', 'cookies', 'token', 'session', 'sessiontoken', 'secret', 'authorization']

function rid(bytes) {
  return crypto.randomBytes(bytes || 16).toString('hex')
}

function nowIso() {
  return new Date().toISOString()
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function cleanStr(v, max) {
  if (typeof v !== 'string') return ''
  return v.trim().slice(0, max || 500)
}

function scrubPayload(payload) {
  if (!isObj(payload)) return {}
  const out = {}
  for (const [k, v] of Object.entries(payload)) {
    if (SENSITIVE_KEYS.includes(String(k).toLowerCase())) continue
    if (typeof v === 'string') out[k] = v.slice(0, 2000)
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v
  }
  return out
}

function scoreForAccount(db, email) {
  const rows = db.prepare(
    'SELECT kind, outcome FROM reputation_events WHERE account_email = ? AND outcome IS NOT NULL',
  ).all(email)
  return rep.scoreAccount({
    resolutions: rows.map((r) => ({ kind: r.kind, outcome: r.outcome })),
    frozen: false,
    daysSinceActivity: 0,
  })
}

function registerLocalRoutes(app, deps) {
  const { getActiveSession, touchSession, isAdminSessionUser, recordAuthEvent, clientIp } = deps

  async function requireUser(req, res) {
    const token = req.headers['x-session-token']
    const session = await getActiveSession(token)
    if (!session) {
      recordAuthEvent('session_invalid', { reason: 'session_missing', route: req.path, ip: clientIp(req) })
      res.status(401).json({ error: 'Not authenticated', reason: 'session_missing' })
      return null
    }
    await touchSession(token, session)
    return session
  }

  async function requireAdmin(req, res) {
    const session = await requireUser(req, res)
    if (!session) return null
    if (!isAdminSessionUser(session.email)) {
      res.status(403).json({ error: 'Forbidden', reason: 'admin_user_not_allowed' })
      return null
    }
    return session
  }

  function db(req, res) {
    const d = deps.getLocalDb()
    if (!d) {
      res.status(503).json({ error: 'Local database unavailable', reason: 'local_db_unavailable' })
      return null
    }
    return d
  }

  // ---------------- community ----------------
  app.post('/api/community/submissions', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const kind = cleanStr(req.body && req.body.kind, 40)
    if (!COMMUNITY_KINDS.includes(kind)) {
      return res.status(400).json({ error: 'Invalid kind', reason: 'invalid_kind', allowed: COMMUNITY_KINDS })
    }
    if (!isObj(req.body && req.body.payload)) {
      return res.status(400).json({ error: 'payload must be an object', reason: 'invalid_payload' })
    }
    const scope = isObj(req.body.scope) ? scrubPayload(req.body.scope) : {}
    const id = rid()
    d.prepare(
      'INSERT INTO community_submissions (id, account_email, scope, kind, payload, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, session.email, JSON.stringify(scope), kind, JSON.stringify(scrubPayload(req.body.payload)), 'visible', nowIso())
    d.prepare(
      'INSERT INTO reputation_events (id, account_email, kind, outcome, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(rid(), session.email, 'submission', null, null, nowIso())
    res.status(201).json({ ok: true, id })
  })

  app.get('/api/community/submissions', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const kind = typeof req.query.kind === 'string' ? req.query.kind : null
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20))
    const visibility = isAdminSessionUser(session.email) ? '1 = 1' : "state != 'removed'"
    const rows = kind
      ? d.prepare(`SELECT * FROM community_submissions WHERE ${visibility} AND kind = ? ORDER BY created_at DESC LIMIT ?`).all(kind, limit)
      : d.prepare(`SELECT * FROM community_submissions WHERE ${visibility} ORDER BY created_at DESC LIMIT ?`).all(limit)
    const out = rows.map((r) => ({
      ...r,
      account_email: undefined,
      scope: JSON.parse(r.scope || '{}'),
      payload: JSON.parse(r.payload || '{}'),
      correctionsCount: d.prepare('SELECT COUNT(*) AS n FROM community_corrections WHERE submission_id = ?').get(r.id).n,
      voteSum: d.prepare('SELECT COALESCE(SUM(value), 0) AS s FROM submission_votes WHERE submission_id = ?').get(r.id).s,
      voteCount: d.prepare('SELECT COUNT(*) AS n FROM submission_votes WHERE submission_id = ?').get(r.id).n,
    }))
    res.json({ ok: true, submissions: out })
  })

  app.get('/api/community/submissions/:id', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const row = d.prepare('SELECT * FROM community_submissions WHERE id = ?').get(req.params.id)
    if (!row || (row.state === 'removed' && !isAdminSessionUser(session.email))) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    const corrections = d.prepare('SELECT * FROM community_corrections WHERE submission_id = ? ORDER BY created_at').all(req.params.id)
    const votes = d.prepare('SELECT COALESCE(SUM(value), 0) AS s, COUNT(*) AS n FROM submission_votes WHERE submission_id = ?').get(req.params.id)
    res.json({
      ok: true,
      submission: {
        ...row,
        account_email: undefined,
        scope: JSON.parse(row.scope || '{}'),
        payload: JSON.parse(row.payload || '{}'),
        corrections: corrections.map((c) => ({ ...c, account_email: undefined, payload: JSON.parse(c.payload || '{}') })),
        voteSum: votes.s, voteCount: votes.n,
      },
    })
  })

  app.post('/api/community/submissions/:id/corrections', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const parent = d.prepare('SELECT id FROM community_submissions WHERE id = ?').get(req.params.id)
    if (!parent) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    if (!isObj(req.body && req.body.payload)) {
      return res.status(400).json({ error: 'payload must be an object', reason: 'invalid_payload' })
    }
    const id = rid()
    d.prepare(
      'INSERT INTO community_corrections (id, submission_id, account_email, payload, created_at) VALUES (?, ?, ?, ?, ?)',
    ).run(id, req.params.id, session.email, JSON.stringify(scrubPayload(req.body.payload)), nowIso())
    d.prepare(
      'INSERT INTO reputation_events (id, account_email, kind, outcome, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(rid(), session.email, 'correction', null, null, nowIso())
    // Competing information marks the submission contested until resolved.
    d.prepare("UPDATE community_submissions SET state = 'contested' WHERE id = ? AND state = 'visible'").run(req.params.id)
    res.status(201).json({ ok: true, id })
  })

  app.post('/api/community/submissions/:id/votes', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const value = req.body && req.body.value === -1 ? -1 : 1
    const parent = d.prepare('SELECT id FROM community_submissions WHERE id = ?').get(req.params.id)
    if (!parent) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    d.prepare(
      'INSERT INTO submission_votes (submission_id, account_email, value, created_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (submission_id, account_email) DO UPDATE SET value = excluded.value',
    ).run(req.params.id, session.email, value, nowIso())
    res.json({ ok: true })
  })

  app.post('/api/admin/community/:id/resolve', async (req, res) => {
    const session = await requireAdmin(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const outcome = req.body && req.body.outcome
    if (!['confirmed', 'contested', 'removed'].includes(outcome)) {
      return res.status(400).json({ error: 'Invalid outcome', reason: 'invalid_outcome' })
    }
    const sub = d.prepare('SELECT * FROM community_submissions WHERE id = ?').get(req.params.id)
    if (!sub) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    d.prepare('UPDATE community_submissions SET state = ? WHERE id = ?').run(RESOLUTION_TO_STATE[outcome], req.params.id)
    // Resolution events: one for the author, one per correction author.
    d.prepare(
      'INSERT INTO reputation_events (id, account_email, kind, outcome, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(rid(), sub.account_email, 'submission', outcome, null, nowIso())
    const correctors = d.prepare('SELECT DISTINCT account_email FROM community_corrections WHERE submission_id = ?').all(req.params.id)
    for (const c of correctors) {
      d.prepare(
        'INSERT INTO reputation_events (id, account_email, kind, outcome, weight, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(rid(), c.account_email, 'correction', outcome, null, nowIso())
    }
    d.prepare(
      'INSERT INTO admin_actions (id, actor_email, action, target, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(rid(), session.email, `community.resolve:${outcome}`, JSON.stringify({ id: req.params.id }), cleanStr(req.body && req.body.reason, 500), nowIso())
    res.json({ ok: true, state: RESOLUTION_TO_STATE[outcome] })
  })

  app.get('/api/reputation/me', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    res.json({ ok: true, configVersion: rep.CONFIG_VERSION, ...scoreForAccount(d, session.email) })
  })

  // ---------------- resources ----------------
  app.post('/api/resources/prepare', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const sha = cleanStr(req.body && req.body.sha256, 64).toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(sha)) {
      return res.status(400).json({ error: 'Invalid sha256', reason: 'invalid_sha' })
    }
    const existing = d.prepare('SELECT id, canonical_filename, moderation_state FROM resources WHERE sha256 = ?').get(sha)
    if (existing) return res.json({ ok: true, exists: true, resource: existing })
    res.json({ ok: true, exists: false })
  })

  app.post('/api/resources', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const m = (req.body && req.body.metadata) || {}
    const missing = ['year', 'unit', 'subject'].filter((k) => !cleanStr(m[k], 120))
    if (missing.length > 0) {
      return res.status(400).json({ error: `Missing metadata: ${missing.join(', ')}`, reason: 'missing_metadata' })
    }
    const id = rid(8)
    d.prepare(
      'INSERT INTO resources (id, sha256, year, unit, subject, course_code, exam_type, uploader_email, canonical_filename, storage, moderation_state, access_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id, `pending:${id}`, cleanStr(m.year, 16), cleanStr(m.unit, 40), cleanStr(m.subject, 160),
      cleanStr(m.courseCode, 32) || null, cleanStr(m.examType, 80) || null,
      session.email, cleanStr(m.canonicalFilename, 220) || `${id}.pdf`,
      'pending', 'pending', 0, nowIso(),
    )
    res.status(201).json({ ok: true, id })
  })

  const express = require('express')
  app.put('/api/resources/:id/content', express.raw({ type: 'application/octet-stream', limit: '26mb' }), async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const record = d.prepare('SELECT * FROM resources WHERE id = ?').get(req.params.id)
    if (!record) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    if (record.uploader_email !== session.email) {
      return res.status(403).json({ error: 'Only the uploader can add content', reason: 'not_resource_owner' })
    }
    if (record.storage !== 'pending' || record.moderation_state !== 'pending') {
      return res.status(409).json({ error: 'Uploaded content cannot be replaced', reason: 'content_already_stored' })
    }
    const bytes = req.body
    if (!Buffer.isBuffer(bytes) || bytes.length < 5) {
      return res.status(400).json({ error: 'Empty body', reason: 'empty_body' })
    }
    if (bytes.length > MAX_BODY_BYTES) {
      return res.status(413).json({ error: 'File too large', reason: 'too_large' })
    }
    if (bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      return res.status(400).json({ error: 'Not a PDF', reason: 'bad_magic' })
    }
    const sha = crypto.createHash('sha256').update(bytes).digest('hex')
    const dupe = d.prepare('SELECT id, canonical_filename FROM resources WHERE sha256 = ? AND id != ?').get(sha, req.params.id)
    if (dupe) {
      return res.status(409).json({ error: 'Exact duplicate already exists', reason: 'duplicate', resource: dupe })
    }
    d.prepare('INSERT INTO resource_blobs (resource_id, bytes, size) VALUES (?, ?, ?) ON CONFLICT (resource_id) DO UPDATE SET bytes = excluded.bytes, size = excluded.size').run(req.params.id, bytes, bytes.length)
    d.prepare('UPDATE resources SET sha256 = ?, storage = ? WHERE id = ?').run(sha, 'local', req.params.id)
    const archive = deps.getArchive()
    if (archive) {
      try {
        await archive.uploadOriginal(bytes, { resourceId: req.params.id, sha256: sha, uploader: session.email })
        d.prepare('UPDATE resources SET storage = ? WHERE id = ?').run('archived', req.params.id)
      } catch (err) {
        // Archival failure must not corrupt the resource record (spec §36).
        recordAuthEvent('resource_archive_failed', { reason: 'archive_failed', detail: String(err && err.message || err).slice(0, 200) })
      }
    }
    res.json({ ok: true, sha256: sha, size: bytes.length })
  })

  app.get('/api/resources', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const subject = typeof req.query.subject === 'string' ? req.query.subject : null
    const year = typeof req.query.year === 'string' ? req.query.year : null
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20))
    const filters = []
    const values = []
    if (!isAdminSessionUser(session.email)) {
      filters.push("(moderation_state = 'approved' OR (uploader_email = ? AND moderation_state = 'pending'))")
      values.push(session.email)
    }
    if (subject) { filters.push('subject = ?'); values.push(subject) }
    if (year) { filters.push('year = ?'); values.push(year) }
    const where = filters.length ? `WHERE ${filters.join(' AND ')}` : ''
    const rows = d.prepare(`SELECT * FROM resources ${where} ORDER BY created_at DESC LIMIT ?`).all(...values, limit)
    res.json({ ok: true, resources: rows.map((r) => ({ ...r, uploader_email: undefined })) })
  })

  app.get('/api/resources/:id', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const record = d.prepare('SELECT * FROM resources WHERE id = ?').get(req.params.id)
    if (!canReadResource(record, session)) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    d.prepare('UPDATE resources SET access_count = access_count + 1 WHERE id = ?').run(req.params.id)
    const { uploader_email, ...rest } = record
    void uploader_email
    res.json({ ok: true, resource: { ...rest, access_count: record.access_count + 1 } })
  })

  app.get('/api/resources/:id/download', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const record = d.prepare('SELECT * FROM resources WHERE id = ?').get(req.params.id)
    if (!canReadResource(record, session)) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    const blob = d.prepare('SELECT bytes, size FROM resource_blobs WHERE resource_id = ?').get(req.params.id)
    if (!blob) return res.status(404).json({ error: 'No content stored', reason: 'no_content' })
    d.prepare('UPDATE resources SET access_count = access_count + 1 WHERE id = ?').run(req.params.id)
    res.set('Content-Type', 'application/pdf')
    res.set('Cache-Control', 'private, no-store')
    res.send(Buffer.from(blob.bytes))
  })

  app.post('/api/resources/:id/ratings', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const rating = Number(req.body && req.body.rating)
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ error: 'rating must be 1..5', reason: 'invalid_rating' })
    }
    const record = d.prepare('SELECT * FROM resources WHERE id = ?').get(req.params.id)
    if (!canReadResource(record, session)) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    d.prepare(
      'INSERT INTO resource_ratings (resource_id, account_email, rating, report, created_at) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT (resource_id, account_email) DO UPDATE SET rating = excluded.rating, report = excluded.report',
    ).run(req.params.id, session.email, rating, cleanStr(req.body && req.body.report, 500), nowIso())
    res.json({ ok: true })
  })

  // ---------------- analytics ----------------
  app.post('/api/analytics', async (req, res) => {
    const session = await requireUser(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const events = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, ANALYTICS_BATCH_MAX) : []
    const stmt = d.prepare('INSERT INTO analytics_events (id, account_email, name, payload, created_at) VALUES (?, ?, ?, ?, ?)')
    let accepted = 0
    const ts = nowIso()
    for (const e of events) {
      if (!isObj(e) || typeof e.name !== 'string' || !e.name.trim()) continue
      stmt.run(rid(), session.email, e.name.trim().slice(0, 120), JSON.stringify(scrubPayload(e.payload)), ts)
      accepted += 1
    }
    res.json({ ok: true, accepted })
  })

  // ---------------- admin (local stores) ----------------
  app.get('/api/admin/overview', async (req, res) => {
    const session = await requireAdmin(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const one = (sql, ...args) => {
      try {
        return d.prepare(sql).get(...args)
      } catch {
        return null
      }
    }
    res.json({
      ok: true,
      communityPending: (one("SELECT COUNT(*) AS n FROM community_submissions WHERE state = 'visible'") || {}).n || 0,
      communityContested: (one("SELECT COUNT(*) AS n FROM community_submissions WHERE state = 'contested'") || {}).n || 0,
      resourcesPending: (one("SELECT COUNT(*) AS n FROM resources WHERE moderation_state = 'pending'") || {}).n || 0,
      resourcesTotal: (one('SELECT COUNT(*) AS n FROM resources') || {}).n || 0,
      analyticsToday: (one("SELECT COUNT(*) AS n FROM analytics_events WHERE created_at >= date('now')") || {}).n || 0,
      notifRecent: notifEventsSnapshot(),
      serverTime: nowIso(),
    })
  })

  app.post('/api/admin/resources/:id/moderate', async (req, res) => {
    const session = await requireAdmin(req, res)
    if (!session) return
    const d = db(req, res)
    if (!d) return
    const state = req.body && req.body.state
    if (!['approved', 'quarantined', 'removed'].includes(state)) {
      return res.status(400).json({ error: 'Invalid state', reason: 'invalid_state' })
    }
    const record = d.prepare('SELECT id FROM resources WHERE id = ?').get(req.params.id)
    if (!record) return res.status(404).json({ error: 'Not found', reason: 'not_found' })
    d.prepare('UPDATE resources SET moderation_state = ? WHERE id = ?').run(state, req.params.id)
    d.prepare(
      'INSERT INTO admin_actions (id, actor_email, action, target, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(rid(), session.email, `resource.moderate:${state}`, JSON.stringify({ id: req.params.id }), cleanStr(req.body && req.body.reason, 500), nowIso())
    res.json({ ok: true, state })
  })

  function notifEventsSnapshot() {
    return deps.getNotifEvents().slice(-20).reverse()
  }

  function canReadResource(record, session) {
    return record && (isAdminSessionUser(session.email) || record.moderation_state === 'approved'
      || (record.uploader_email === session.email && record.moderation_state === 'pending'))
  }
}

module.exports = { registerLocalRoutes }

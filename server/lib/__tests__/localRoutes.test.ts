// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const require = createRequire(import.meta.url)
const express = require('express')
const { openDb } = require('../localdb.cjs')
const { registerLocalRoutes } = require('../localRoutes.cjs')

describe('local resource authorization and downloads', () => {
  let db: ReturnType<typeof openDb>
  let server: Server
  let origin: string
  const pdf = Buffer.from('%PDF-1.7\nfixture content')

  beforeEach(async () => {
    db = openDb(':memory:')
    const app = express()
    app.use(express.json())
    registerLocalRoutes(app, {
      getActiveSession: async (token: string) => token ? { email: `${token}@example.test` } : null,
      touchSession: async () => {},
      isAdminSessionUser: (email: string) => email === 'admin@example.test',
      recordAuthEvent: () => {}, clientIp: () => '',
      getLocalDb: () => db, getArchive: () => null, getNotifEvents: () => [],
    })
    server = await new Promise<Server>((resolve) => {
      const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
    })
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    db.close()
  })

  function request(path: string, token = 'other', init: RequestInit = {}) {
    return fetch(`${origin}${path}`, { ...init, headers: { 'X-Session-Token': token, ...init.headers } })
  }

  function resource(id: string, state = 'pending', storage = 'local', year = '2026') {
    db.prepare('INSERT INTO resources (id, sha256, year, unit, subject, uploader_email, canonical_filename, storage, moderation_state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, `fixture:${id}`, year, '1', 'Test subject', 'owner@example.test', `${id}.pdf`, storage, state, new Date().toISOString())
    if (storage !== 'pending') db.prepare('INSERT INTO resource_blobs VALUES (?, ?, ?)').run(id, pdf, pdf.length)
  }

  it('requires authentication', async () => {
    expect((await request('/api/resources', '')).status).toBe(401)
  })

  it('allows multiple pending metadata records without a hash collision', async () => {
    for (let i = 0; i < 2; i++) {
      const response = await request('/api/resources', 'owner', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ metadata: { year: '2026', unit: '1', subject: 'Test subject' } }),
      })
      expect(response.status).toBe(201)
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM resources').get().n).toBe(2)
  })

  it('prevents another user from uploading into an owned record', async () => {
    resource('owned', 'pending', 'pending')
    expect((await request('/api/resources/owned/content', 'other', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: pdf,
    })).status).toBe(403)
    expect(db.prepare('SELECT COUNT(*) AS n FROM resource_blobs').get().n).toBe(0)
  })

  it('keeps uploaded content immutable, including for the original uploader', async () => {
    resource('published', 'approved')
    expect((await request('/api/resources/published/content', 'owner', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: pdf,
    })).status).toBe(409)
    expect(Buffer.from(db.prepare('SELECT bytes FROM resource_blobs').get().bytes)).toEqual(pdf)
  })

  it('uploads and downloads the original PDF bytes', async () => {
    resource('new', 'pending', 'pending')
    expect((await request('/api/resources/new/content', 'owner', {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: pdf,
    })).status).toBe(200)
    const response = await request('/api/resources/new/download', 'owner')
    expect(response.headers.get('content-type')).toContain('application/pdf')
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(pdf)
  })

  it('hides pending and moderated files from other readers, downloads and ratings', async () => {
    for (const state of ['pending', 'quarantined', 'removed']) {
      resource(state, state)
      expect((await request(`/api/resources/${state}`)).status).toBe(404)
      expect((await request(`/api/resources/${state}/download`)).status).toBe(404)
      expect((await request(`/api/resources/${state}/ratings`, 'other', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ rating: 5 }),
      })).status).toBe(404)
    }
    expect((await (await request('/api/resources')).json()).resources).toEqual([])
    expect((await (await request('/api/resources', 'owner')).json()).resources.map((r: { id: string }) => r.id)).toEqual(['pending'])
    expect((await (await request('/api/resources', 'admin')).json()).resources).toHaveLength(3)
  })

  it('honors a year-only filter and serves approved content to readers', async () => {
    resource('current', 'approved')
    resource('old', 'approved', 'local', '2025')
    const body = await (await request('/api/resources?year=2026')).json()
    expect(body.resources.map((r: { id: string }) => r.id)).toEqual(['current'])
    expect(body.resources[0]).not.toHaveProperty('uploader_email')
    expect((await request('/api/resources/current/download')).status).toBe(200)
  })

  it('keeps removed community entries available only to moderation', async () => {
    db.prepare('INSERT INTO community_submissions (id, account_email, kind, state, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('removed', 'owner@example.test', 'room', 'removed', new Date().toISOString())
    expect((await (await request('/api/community/submissions')).json()).submissions).toEqual([])
    expect((await request('/api/community/submissions/removed')).status).toBe(404)
    expect((await request('/api/community/submissions/removed', 'admin')).status).toBe(200)
    const body = await (await request('/api/community/submissions/removed', 'admin')).json()
    expect(body.submission).not.toHaveProperty('account_email')
  })
})

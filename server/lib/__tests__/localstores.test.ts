import { describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { openDb } = require('../localdb.cjs') as {
  openDb: (p: string) => {
    prepare: (sql: string) => {
      run: (...a: unknown[]) => void
      get: (...a: unknown[]) => Record<string, unknown>
      all: (...a: unknown[]) => Record<string, unknown>[]
    }
    exec: (sql: string) => void
  }
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { LocalArchiveProvider, sha256Hex } = require('../archive.cjs') as {
  LocalArchiveProvider: new (root: string) => {
    uploadOriginal: (b: Uint8Array, m: Record<string, string>) => Promise<Record<string, unknown>>
    verifyExistence: (id: string) => Promise<boolean>
    retrieveFile: (id: string) => Promise<Buffer | null>
    verifyChecksum: (id: string) => Promise<{ ok: boolean }>
  }
  sha256Hex: (b: Uint8Array) => string
}

describe('localdb (sqlite)', () => {
  it('enforces one vote per account and unique resource hashes', () => {
    const db = openDb(':memory:')
    db.prepare(
      'INSERT INTO community_submissions (id, account_email, scope, kind, payload, state, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('s1', 'a@x', '{}', 'room', '{}', 'visible', new Date().toISOString())
    const vote =
      'INSERT INTO submission_votes (submission_id, account_email, value, created_at) VALUES (?, ?, ?, ?) ' +
      'ON CONFLICT (submission_id, account_email) DO UPDATE SET value = excluded.value'
    db.prepare(vote).run('s1', 'a@x', 1, 't')
    db.prepare(vote).run('s1', 'a@x', -1, 't')
    const sum = db.prepare('SELECT SUM(value) AS s FROM submission_votes WHERE submission_id = ?').get('s1').s
    expect(sum).toBe(-1)
    db.prepare(
      'INSERT INTO resources (id, sha256, year, unit, subject, canonical_filename, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run('r1', 'abc', '2025', '1', 'S', 'f.pdf', 't')
    expect(() =>
      db.prepare(
        'INSERT INTO resources (id, sha256, year, unit, subject, canonical_filename, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('r2', 'abc', '2025', '1', 'S', 'g.pdf', 't'),
    ).toThrow()
  })
})

describe('archive provider (local)', () => {
  it('round-trips bytes with checksum verification', async () => {
    const root = mkdtempSync(join(tmpdir(), 'arch-test-'))
    const provider = new LocalArchiveProvider(root)
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31])
    const record = await provider.uploadOriginal(bytes, { subject: 'Test' })
    const id = record.sha256 as string
    expect(id).toBe(sha256Hex(bytes))
    expect(await provider.verifyExistence(id)).toBe(true)
    expect(await provider.verifyExistence('nope')).toBe(false)
    const back = await provider.retrieveFile(id)
    expect(Buffer.from(back as Uint8Array).toString('ascii', 0, 5)).toBe('%PDF-')
    expect(await provider.verifyChecksum(id)).toEqual({ ok: true, sha256: id })
  })
})

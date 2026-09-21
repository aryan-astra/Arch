'use strict'

/**
 * ArchiveProvider abstraction.
 *
 * UI and API code must never touch R2/IA URLs directly — everything goes
 * through this interface and Arch-controlled identifiers. Providers:
 * - LocalArchiveProvider: filesystem under data/archive (dev + tests).
 * - R2ArchiveProvider / InternetArchiveProvider: structural stubs. They
 *   throw NOT_CONFIGURED until real bindings/credentials exist. No fake URLs.
 */

const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

class LocalArchiveProvider {
  constructor(rootDir) {
    this.rootDir = rootDir
    fs.mkdirSync(rootDir, { recursive: true })
  }

  _paths(id) {
    const safe = String(id).replace(/[^a-zA-Z0-9._-]/g, '_')
    return {
      file: path.join(this.rootDir, `${safe}.bin`),
      meta: path.join(this.rootDir, `${safe}.json`),
    }
  }

  async uploadOriginal(bytes, metadata) {
    const id = sha256Hex(bytes)
    const { file, meta } = this._paths(id)
    fs.writeFileSync(file, bytes)
    const record = {
      ...(metadata || {}),
      archiveId: id,
      sha256: id,
      size: bytes.length,
      storedAt: new Date().toISOString(),
    }
    fs.writeFileSync(meta, JSON.stringify(record, null, 2))
    return record
  }

  async verifyExistence(id) {
    return fs.existsSync(this._paths(id).file)
  }

  async retrieveMetadata(id) {
    const { meta } = this._paths(id)
    if (!fs.existsSync(meta)) return null
    return JSON.parse(fs.readFileSync(meta, 'utf8'))
  }

  async retrieveFile(id) {
    const { file } = this._paths(id)
    if (!fs.existsSync(file)) return null
    return fs.readFileSync(file)
  }

  async verifyChecksum(id) {
    const bytes = await this.retrieveFile(id)
    if (!bytes) return { ok: false, reason: 'missing' }
    const meta = await this.retrieveMetadata(id)
    const expected = (meta && meta.sha256) || id
    const actual = sha256Hex(bytes)
    return actual === expected
      ? { ok: true, sha256: actual }
      : { ok: false, reason: 'mismatch', expected, actual }
  }

  canonicalId(id) {
    return `arch:local:${id}`
  }
}

function notConfigured(name) {
  const err = new Error(`${name} is not configured (no production binding yet)`)
  err.code = 'ARCHIVE_NOT_CONFIGURED'
  throw err
}

class R2ArchiveProvider {
  constructor() { notConfigured('R2ArchiveProvider'); }
  async uploadOriginal() { notConfigured('R2'); }
  async verifyExistence() { notConfigured('R2'); }
  async retrieveMetadata() { notConfigured('R2'); }
  async retrieveFile() { notConfigured('R2'); }
  async verifyChecksum() { notConfigured('R2'); }
  canonicalId() { notConfigured('R2'); }
}

class InternetArchiveProvider {
  constructor() { notConfigured('InternetArchiveProvider'); }
  async uploadOriginal() { notConfigured('Internet Archive'); }
  async verifyExistence() { notConfigured('Internet Archive'); }
  async retrieveMetadata() { notConfigured('Internet Archive'); }
  async retrieveFile() { notConfigured('Internet Archive'); }
  async verifyChecksum() { notConfigured('Internet Archive'); }
  canonicalId() { notConfigured('Internet Archive'); }
}

module.exports = {
  sha256Hex,
  LocalArchiveProvider,
  R2ArchiveProvider,
  InternetArchiveProvider,
}

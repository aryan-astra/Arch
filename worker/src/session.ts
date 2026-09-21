// Session storage abstraction: in-memory for `wrangler dev --local`,
// Cloudflare KV in production (binding added at deploy time, never here).

export interface WorkerSession {
  cookieString: string
  email: string
  trusted: boolean
  createdAt: number
  expiresAt: number
}

export interface SessionStore {
  get(token: string): Promise<WorkerSession | null>
  set(token: string, session: WorkerSession): Promise<void>
  delete(token: string): Promise<void>
}

export function trustedTtlMs(trusted: boolean): number {
  return (trusted ? 180 : 2) * 24 * 60 * 60 * 1000
}

export class MemorySessionStore implements SessionStore {
  private sessions = new Map<string, WorkerSession>()

  async get(token: string): Promise<WorkerSession | null> {
    const session = this.sessions.get(token)
    if (!session) return null
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token)
      return null
    }
    return session
  }

  async set(token: string, session: WorkerSession): Promise<void> {
    this.sessions.set(token, session)
  }

  async delete(token: string): Promise<void> {
    this.sessions.delete(token)
  }
}

export class KvSessionStore implements SessionStore {
  private kv: KVNamespace

  constructor(kv: KVNamespace) {
    this.kv = kv
  }

  async get(token: string): Promise<WorkerSession | null> {
    const raw = await this.kv.get(`arch:session:${token}`)
    if (!raw) return null
    try {
      const session = JSON.parse(raw) as WorkerSession
      if (!session.cookieString || !session.email) {
        await this.delete(token)
        return null
      }
      return session
    } catch {
      await this.delete(token)
      return null
    }
  }

  async set(token: string, session: WorkerSession): Promise<void> {
    const ttlSeconds = Math.max(60, Math.floor((session.expiresAt - Date.now()) / 1000))
    await this.kv.put(`arch:session:${token}`, JSON.stringify(session), {
      expirationTtl: ttlSeconds,
    })
  }

  async delete(token: string): Promise<void> {
    await this.kv.delete(`arch:session:${token}`)
  }
}

export function randomToken(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

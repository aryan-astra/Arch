// @vitest-environment node
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { CookieJar } from 'tough-cookie'

const require = createRequire(import.meta.url)
const { app } = require('../../index.cjs')
const axios = require('axios')
let server: Server
let origin: string

beforeAll(async () => {
  server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener))
  })
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
})
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

// Exercise the real Express login and proxy handlers. Both Axios paths are
// mocked, including the proxy fallback if a cache hit regresses.
function mockAcademia(...warmups: { status: number; data: string }[]) {
  const client = axios.create({
    adapter: async ({ url }: { url: string }) => {
      if (url.endsWith('/page/My_Attendance')) return { ...warmups.shift(), headers: { 'content-type': 'text/html' } }
      if (url.includes('/lookup/')) return { status: 200, data: { userId: '1234' } }
      if (url.endsWith('/password')) return { status: 200, data: { passwordauth: { redirect_uri: 'https://fixture.test/redirect' } } }
      return { status: 200, data: '' }
    },
  })
  vi.spyOn(axios, 'create').mockImplementation((options: unknown) => {
    const { jar } = options as { jar: CookieJar }
    jar.setCookieSync('iamcsr=fixture', 'https://fixture.test')
    return client
  })
  return vi.spyOn(axios, 'get').mockRejectedValue(new Error('Unexpected proxy cache miss'))
}

function login(email: string) {
  return fetch(`${origin}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password: 'fixture' }),
  })
}

it('reuses each login’s warm attendance page only for its own session', async () => {
  const pages = ["pageSanitizer.sanitize('first')", "pageSanitizer.sanitize('second')"]
  const proxy = mockAcademia(...pages.map(data => ({ status: 200, data })))
  const first = await (await login('one@example.test')).json()
  const second = await (await login('two@example.test')).json()
  for (const [index, session] of [first, second].entries()) {
    expect(session.success).toBe(true)
    const response = await fetch(`${origin}/proxy/page/My_Attendance`, {
      headers: { 'X-Session-Token': session.sessionToken },
    })
    expect(response.headers.get('X-Arch-Cache')).toBe('HIT')
    expect(await response.text()).toBe(pages[index])
  }
  expect(proxy).not.toHaveBeenCalled()
})

it.each([
  { status: 401, data: '' },
  { status: 200, data: '<form action="/accounts/p/fixture/signin"><input name="login_id"></form>' },
])('rejects auth drift during the HTTP $status attendance warmup', async warmup => {
  mockAcademia(warmup)
  const response = await login('expired@example.test')
  expect(response.status).toBe(401)
  const body = await response.json()
  expect(body.reason).toBe('auth_drift')
  expect(body).not.toHaveProperty('sessionToken')
})

it.each([
  {}, { email: {}, password: 'fixture' }, { email: 'student@example.test', password: {} },
  { email: ' ', password: 'fixture' }, { email: 'student@example.test', password: 'x'.repeat(4097) },
])('rejects malformed login payloads before contacting SRM: %j', async body => {
  const response = await fetch(`${origin}/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  expect(response.status).toBe(400)
  expect((await response.json()).reason).toBe('missing_credentials')
})

it('forwards download query parameters while keeping auth in the header', async () => {
  vi.stubEnv('ARCH_ALLOW_DEV_AUTH', '1')
  const seeded = await (await fetch(`${origin}/auth/dev/seed`, { method: 'POST' })).json()
  const upstream = vi.spyOn(axios, 'get').mockResolvedValue({
    status: 200, headers: { 'content-type': 'image/png' }, data: Buffer.from('fixture-image'),
  })
  const response = await fetch(`${origin}/proxy/report/Photo/download-file?filepath=fixture&digestValue=proof`, {
    headers: { 'X-Session-Token': seeded.sessionToken },
  })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe('fixture-image')
  expect(upstream.mock.calls[0][0]).toBe('https://academia.srmist.edu.in/srm_university/academia-academic-services/report/Photo/download-file?filepath=fixture&digestValue=proof')
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import * as academia from '../academia'
import worker from '../index'
import { trustedTtlMs } from '../session'

const origin = 'https://worker.example.test'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function login() {
  vi.spyOn(academia, 'academiaLogin').mockResolvedValue({
    cookieString: 'session=fixture',
    sessionTerminated: false,
  })
  const response = await worker.fetch(new Request(origin + '/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: 'student@example.test', password: 'fixture' }),
  }), {})
  expect(response.status).toBe(200)
  const { sessionToken } = await response.json() as { sessionToken: string }
  return { 'X-Session-Token': sessionToken }
}

describe('local Worker sessions', () => {
  it('keeps a login across validate and proxy requests until logout', async () => {
    const upstream = vi.fn().mockResolvedValue(new Response('fixture page'))
    vi.stubGlobal('fetch', upstream)
    const headers = await login()
    const validate = () => worker.fetch(new Request(origin + '/auth/validate', { headers }), {})
    const session = await validate()
    expect(await session.json()).toEqual({ valid: true, email: 'student@example.test', trusted: false })

    const page = await worker.fetch(new Request(origin + '/proxy/calendar', { headers }), {})
    expect(await page.text()).toBe('fixture page')
    expect(upstream.mock.calls[0][1].headers.Cookie).toBe('session=fixture')

    const logout = await worker.fetch(new Request(origin + '/auth/logout', { method: 'POST', headers }), {})
    expect(logout.status).toBe(200)
    expect((await validate()).status).toBe(401)
  })

  it('extends a validated login and expires it after a full idle period', async () => {
    const start = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
    const headers = await login()
    const validate = () => worker.fetch(new Request(origin + '/auth/validate', { headers }), {})
    const ttl = trustedTtlMs(false)
    clock.mockReturnValue(start + ttl - 1)
    expect((await validate()).status).toBe(200)
    clock.mockReturnValue(start + ttl)
    expect((await validate()).status).toBe(200)
    clock.mockReturnValue(start + 2 * ttl)
    expect((await validate()).status).toBe(401)
  })
})

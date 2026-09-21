import { describe, expect, it } from 'vitest'
import { academiaLogin, Jar, LoginFailed, type FetchImpl } from '../academia'

// Sanitized mock of the Zoho IAM sequence — shapes mirror the real flow,
// values are fictitious.
function mockUpstream(mode: 'ok' | 'bad-password'): FetchImpl {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const withCookie = (body: BodyInit | null, extra?: Record<string, string>, json = false): Response =>
      new Response(body, {
        status: 200,
        headers: {
          ...(extra ?? {}),
          ...(json ? { 'Content-Type': 'application/json' } : { 'Content-Type': 'text/html' }),
        },
      })
    if (url.includes('/signin?')) {
      const headers = new Headers({ 'Content-Type': 'text/html' })
      headers.append('set-cookie', 'iamcsr=fake-csrf-aaa; Path=/')
      headers.append('set-cookie', 'sessionx=abc; Path=/')
      return new Response('<html>signin</html>', { status: 200, headers })
    }
    if (url.includes('/api/locate')) return withCookie('ok')
    if (url.includes('/signin/v2/lookup/')) {
      return withCookie(JSON.stringify({ lookup: { identifier: '12345', digest: 'dig-1' } }), undefined, true)
    }
    if (url.includes('/primary/12345/password')) {
      if (mode === 'bad-password') {
        return withCookie(JSON.stringify({ status_code: 500, errors: [{ message: 'nope' }] }), undefined, true)
      }
      return withCookie(
        JSON.stringify({ passwordauth: { redirect_uri: 'https://example.test/redirectFromLogin?ok=1' } }),
        undefined,
        true,
      )
    }
    void init
    return withCookie('<html>ok</html>')
  }) as FetchImpl
}

describe('worker academia login', () => {
  it('collects cookies and returns a session on the happy path', async () => {
    const result = await academiaLogin('student@example.test', 'secret', mockUpstream('ok'))
    expect(result.cookieString).toContain('iamcsr=fake-csrf-aaa')
    expect(result.cookieString).toContain('sessionx=abc')
    expect(result.sessionTerminated).toBe(false)
  })

  it('rejects wrong passwords with the generic message', async () => {
    await expect(academiaLogin('student@example.test', 'wrong', mockUpstream('bad-password'))).rejects.toMatchObject({
      name: 'LoginFailed',
      reason: 'auth_failed',
    })
    try {
      await academiaLogin('student@example.test', 'wrong', mockUpstream('bad-password'))
      expect.unreachable()
    } catch (err) {
      expect((err as LoginFailed).message).toBe('Invalid email or password.')
    }
  })

  it('rejects empty credentials without network use', async () => {
    let called = false
    const spy = (async () => {
      called = true
      return new Response('x')
    }) as FetchImpl
    await expect(academiaLogin('', '', spy)).rejects.toMatchObject({ reason: 'missing_credentials' })
    expect(called).toBe(false)
  })

  it('jar accumulates and replays cookies', () => {
    const jar = new Jar()
    const headers = new Headers()
    headers.append('set-cookie', 'a=1; Path=/')
    headers.append('set-cookie', 'b=2; Path=/')
    jar.ingest(headers)
    expect(jar.header()).toBe('a=1; b=2')
    expect(jar.csrf()).toBeNull()
  })
})

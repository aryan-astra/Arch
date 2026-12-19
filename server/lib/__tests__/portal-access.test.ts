import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { registerPortalRoutes } = require('../portal.cjs')

const cutover = Date.parse('2026-12-14T18:30:00.000Z') // midnight on 15 December in India
const shell = "funShow(9, '../../students/report/Attendance.jsp')"
const googleLogin = 'https://accounts.google.com/o/oauth2/v2/auth'
const upstream = vi.fn<typeof fetch>()

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(cutover)
  vi.stubGlobal('fetch', upstream.mockReset())
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// Exercise the mounted HTTP handlers without binding a port or contacting SRM.
function portalFixture() {
  type Handler = (req: object, res: object) => Promise<void>
  const handlers = new Map<string, Handler>()
  const app = { post: (path: string, fn: Handler) => handlers.set(path, fn), get: vi.fn() }
  const store = {
    loadPortalSession: vi.fn(() => ({ jar: {}, createdAt: cutover - 1000, expiresAt: cutover + 60000 })),
    deletePortalSession: vi.fn(),
  }
  const events = vi.fn()
  registerPortalRoutes(app, { store, recordAuthEvent: events, clientIp: () => 'fixture' })
  async function post(path: string, body: object) {
    const handler = handlers.get(path)
    if (!handler) throw new Error('Missing portal route')
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
    await handler({ body, headers: { 'x-portal-token': 'fixture' } }, res)
    return { status: res.status.mock.calls[0]?.[0] ?? 200, body: res.json.mock.calls[0][0] }
  }
  return { post, store, events }
}

it('retires both password endpoints at midnight IST before validating credentials or attempt IDs', async () => {
  const { post, events } = portalFixture()
  vi.setSystemTime(cutover - 1)
  expect(await post('/portal/session/start', {})).toMatchObject({ status: 400, body: { reason: 'missing_username' } })
  expect(await post('/portal/session/submit', {})).toMatchObject({ body: { reason: 'attempt_expired' } })

  vi.setSystemTime(cutover)
  for (const path of ['/portal/session/start', '/portal/session/submit']) {
    const result = await post(path, { username: 'fixture', attemptId: 'old-attempt', password: 'private-value' })
    expect(result).toMatchObject({ status: 410, body: { reason: 'portal_google_required' } })
    expect(JSON.stringify(result.body)).not.toContain('private-value')
  }
  expect(events).not.toHaveBeenCalled()
  expect(upstream).not.toHaveBeenCalled()
})

it('continues serving valid existing sessions after the cutoff, following only the declared report loader', async () => {
  const { post, store } = portalFixture()
  upstream.mockResolvedValueOnce(new Response('Sign in with Google from December. ' + shell))
    .mockResolvedValueOnce(new Response('<table>Example</table>'))
  const result = await post('/portal/report', { formId: 9 })
  expect(result).toMatchObject({ status: 200, body: { ok: true, html: '<table>Example</table>' } })
  expect(upstream.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    '/srmiststudentportal/students/template/HRDSystem.jsp',
    '/srmiststudentportal/students/report/Attendance.jsp',
  ])
  expect(store.deletePortalSession).not.toHaveBeenCalled()
})

it.each([
  { path: '/portal/report', body: { formId: 9 }, fragment: false },
  { path: '/portal/report', body: { formId: 9 }, fragment: true },
  { path: '/portal/inner', body: { subjectId: 17 }, fragment: false },
  { path: '/portal/report/raw', body: { path: '../../students/report/Calendar.jsp' }, fragment: false },
])('expires a session on a Google redirect from $path (fragment $fragment)', async ({ path, body, fragment }) => {
  const { post, store } = portalFixture()
  if (fragment) upstream.mockResolvedValueOnce(new Response(shell))
  upstream.mockResolvedValueOnce(Response.redirect(googleLogin, 302))
  const result = await post(path, body)
  expect(result).toMatchObject({ status: 401, body: { reason: 'portal_session_expired' } })
  expect(store.deletePortalSession).toHaveBeenCalledWith('fixture')
  expect(upstream).toHaveBeenCalledTimes(fragment ? 2 : 1)
  for (const [url, options] of upstream.mock.calls) {
    expect(new URL(String(url)).origin).toBe('https://sp.srmist.edu.in')
    expect(options?.redirect).toBe('manual')
  }
})

it.each([
  `<script>window.location.replace('${googleLogin}')</script>`,
  `<meta http-equiv="refresh" content="0; url=${googleLogin}">`,
  '<button>Sign in with Google</button>',
])('recognizes a Google sign-in page in an HTML response', async (html) => {
  const { post } = portalFixture()
  upstream.mockResolvedValueOnce(new Response(html))
  const result = await post('/portal/report', { formId: 8 })
  expect(result).toMatchObject({ status: 401, body: { reason: 'portal_session_expired' } })
})

it('keeps a valid report that also includes a Google login notice or SDK', async () => {
  const { post } = portalFixture()
  const html = '<script src="https://accounts.google.com/gsi/client"></script>Sign in with Google from December.<table>Grades</table>'
  upstream.mockResolvedValueOnce(new Response(html))
  expect(await post('/portal/report', { formId: 8 })).toMatchObject({ status: 200, body: { html } })
})

it('rejects unrelated redirects without logging the student out', async () => {
  const { post, store } = portalFixture()
  upstream.mockResolvedValueOnce(Response.redirect('https://example.test/maintenance', 302))
  const result = await post('/portal/report', { formId: 8 })
  expect(result).toMatchObject({ status: 502, body: { reason: 'portal_upstream_error' } })
  expect(store.deletePortalSession).not.toHaveBeenCalled()
})

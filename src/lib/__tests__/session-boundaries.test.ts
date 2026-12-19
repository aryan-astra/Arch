// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import {
  clearPortalToken, fetchPortalReport, fetchSrmMenu, getPortalToken, getSessionToken, loginUser, logoutUser,
  setPortalIdentity, setSessionToken, startPortalSession, submitPortalSession,
} from '../api'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  setSessionToken(null)
  setPortalIdentity(null)
  localStorage.clear()
  sessionStorage.clear()
})

it('allows Academia but blocks both Portal password steps from midnight IST', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-14T18:29:59Z'))
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ attemptId: 'fixture' }))
    .mockResolvedValueOnce(Response.json({ success: true, sessionToken: 'session' }))
  vi.stubGlobal('fetch', send)
  await startPortalSession('student')
  vi.advanceTimersByTime(1000)
  await expect(submitPortalSession('fixture', 'student', 'fixture', 'test')).rejects.toThrow('portal_google_required')
  await expect(startPortalSession('student')).rejects.toThrow('portal_google_required')
  await expect(loginUser('student@example.test', 'fixture')).resolves.toMatchObject({ success: true })
  expect(send.mock.calls.map(call => call[0])).toEqual(['/portal/session/start', '/auth/login'])
})

it('an earlier server cutoff switches a still-open client to the official portal', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-13T12:00:00Z'))
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ reason: 'portal_google_required' }, { status: 410 })))
  await expect(startPortalSession('student')).rejects.toThrow('portal_google_required')
})

it.each([200, 401])('ignores a delayed Portal HTTP %i from another identity', async status => {
  setPortalIdentity('one')
  localStorage.setItem('arch.portalToken.one', 'token-1')
  localStorage.setItem('arch.portalToken.two', 'token-2')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ html: 'old' }, { status })))
  const old = fetchPortalReport(9)
  setPortalIdentity('two')
  await expect(old).rejects.toThrow('portal_session_changed')
  expect(getPortalToken()).toBe('token-2')
  clearPortalToken()
  expect(getPortalToken()).toBeNull()
  expect(getPortalToken('one')).toBe('token-1')
})

it('shares a pending menu read only within the same session', async () => {
  setSessionToken('first')
  const send = vi.fn()
    .mockResolvedValueOnce(Response.json({ ok: true, pages: ['old'] }))
    .mockResolvedValueOnce(Response.json({ ok: true, pages: ['new'] }))
  vi.stubGlobal('fetch', send)
  const old = fetchSrmMenu()
  setSessionToken('second')
  const current = Promise.all([fetchSrmMenu(), fetchSrmMenu()])
  await expect(old).rejects.toThrow('account changed')
  for (const menu of await current) expect(menu.pages).toEqual(['new'])
  expect((await fetchSrmMenu()).pages).toEqual(['new'])
  expect(send).toHaveBeenCalledTimes(2)
})

it('clears the local session before logout completes and preserves a subsequent login', async () => {
  setSessionToken('first')
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ ok: true })))
  const logout = logoutUser()
  expect(getSessionToken()).toBeNull()
  setSessionToken('second')
  await logout
  expect(getSessionToken()).toBe('second')
})

it('does not repeat a password submission after a server error', async () => {
  const send = vi.fn().mockResolvedValue(Response.json({ error: 'Busy' }, { status: 503 }))
  vi.stubGlobal('fetch', send)
  await expect(loginUser('student@example.test', 'fixture')).resolves.toMatchObject({ success: false })
  expect(send).toHaveBeenCalledOnce()
})

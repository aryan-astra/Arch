// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest'
import { setSessionToken, tryAutoRelogin } from '../api'
import { loadSessionSnapshot } from '../storage'

vi.mock('../credentials', () => ({
  isAutoReloginOptedIn: () => true,
  loadCredentials: async () => ({ email: 'student@example.test', password: 'fixture' }),
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  setSessionToken(null)
  localStorage.clear()
  sessionStorage.clear()
})

it('restores the account identity with the token after the old snapshot expired', async () => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ success: true, sessionToken: 'fixture-session' })))
  expect(loadSessionSnapshot()).toBeNull()
  expect(await tryAutoRelogin()).toBe(true)
  expect(loadSessionSnapshot()).toMatchObject({ email: 'student@example.test', trusted: true })
  await vi.runAllTimersAsync()
})

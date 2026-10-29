// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest'
import { clearDerivedCaches } from '../storage'

afterEach(() => { localStorage.clear(); sessionStorage.clear() })

it('invalidates derived data without losing sessions, vaults, preferences or unrelated storage', () => {
  const preserved = ['academia.token', 'academia.credentials.v1', 'academia.credentials.optIn',
    'academia.trusted-session', 'arch.portalToken.fixture', 'arch.floatingDockLayout.v1', 'theme', 'unrelated']
  for (const key of preserved) localStorage.setItem(key, 'keep')
  for (const key of ['academia.planner.current', 'arch.attendance.snapshot.fixture', 'arch.tabcache.v1.fixture']) localStorage.setItem(key, 'old')
  sessionStorage.setItem('academia.browser-session', 'keep')
  clearDerivedCaches()
  expect(Object.keys(localStorage).sort()).toEqual(preserved.sort())
  expect(sessionStorage.getItem('academia.browser-session')).toBe('keep')
})

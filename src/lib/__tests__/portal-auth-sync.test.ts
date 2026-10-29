// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest'
const { report } = vi.hoisted(() => ({ report: vi.fn() }))
vi.mock('../api', () => ({ PORTAL_FORM: {}, fetchPortalReport: report, fetchPortalReportSequence: report, fetchPortalInner: report, getPortalToken: () => 'fixture' }))
import { fetchPortalSnapshot } from '../sync/portalSync'

it('rejects expired authentication instead of reporting a connected but failed sync', async () => {
  report.mockRejectedValue(new Error('Portal session expired [portal_session_expired]'))
  await expect(fetchPortalSnapshot()).rejects.toThrow('portal_session_expired')
})

it('keeps ordinary report failures isolated', async () => {
  report.mockRejectedValue(new Error('upstream temporarily unavailable'))
  const snapshot = await fetchPortalSnapshot(['attendance'])
  expect(snapshot.attendance.state).toBe('failed')
})

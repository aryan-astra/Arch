// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchAcademicCalendarEvents, fetchStudentPhotoUrl, setSessionToken } from '../api'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  setSessionToken(null)
  localStorage.clear()
  sessionStorage.clear()
})

describe('authenticated academic reads', () => {
  it('fetches photos with the session header before returning a blob URL', async () => {
    setSessionToken('fixture-session')
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:fixture-photo')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('/srm_university/academia-academic-services/report/Student_Profile_Report/1/Your_Photo/download-file?filepath=fixture&digestValue=proof'))
      .mockResolvedValueOnce(new Response(new Blob(['fixture'], { type: 'image/png' })))
    vi.stubGlobal('fetch', fetchMock)
    expect(await fetchStudentPhotoUrl()).toBe('blob:fixture-photo')
    expect(fetchMock.mock.calls[1]).toEqual([
      '/proxy/report/Student_Profile_Report/1/Your_Photo/download-file?filepath=fixture&digestValue=proof',
      { headers: { 'X-Session-Token': 'fixture-session' } },
    ])
    expect(createUrl).toHaveBeenCalledOnce()
    expect(localStorage.getItem('academia.profilePhotoUrl')).toBeNull()
  })

  it('rejects an HTML login response in place of a photo', async () => {
    setSessionToken('fixture-session')
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('/srm_university/academia-academic-services/report/Student_Profile_Report/1/Your_Photo/download-file?filepath=fixture'))
      .mockResolvedValueOnce(new Response('<html>Sign in</html>', { headers: { 'Content-Type': 'text/html' } })))
    expect(await fetchStudentPhotoUrl()).toBeNull()
  })

  it('discovers a future planner from the current account menu', async () => {
    setSessionToken('fixture-future-session')
    const cells = Array.from({ length: 6 }, () => '<td>1</td><td></td><td>Fixture event</td><td>1</td><td></td>').join('')
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ ok: true, pages: ['WELCOME', 'Academic_Planner_2027_28_ODD'], forms: [], reports: [] }))
      .mockResolvedValueOnce(new Response(`<table><tr>${cells}</tr></table>`))
    vi.stubGlobal('fetch', fetchMock)
    const events = await fetchAcademicCalendarEvents()
    expect(events[0]?.date).toBe('2027-07-01')
    expect(fetchMock.mock.calls.map(call => call[0])).toEqual(['/auth/menu', '/proxy/page/Academic_Planner_2027_28_ODD'])
  })
})

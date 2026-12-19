// @vitest-environment happy-dom
import { beforeEach, expect, it, vi } from 'vitest'
const { report, inner, sequence, session } = vi.hoisted(() => ({
  report: vi.fn(), inner: vi.fn(), sequence: vi.fn(), session: { token: 'first' },
}))
vi.mock('../api', () => ({
  PORTAL_FORM: { ATTENDANCE: 9, MARKS: 13, GRADES: 8, COURSE_STATUS: 84, EXAM_TIME_TABLE: 126, ACADEMIC_CALENDAR: 129 },
  fetchPortalReport: report,
  fetchPortalReportSequence: sequence,
  fetchPortalInner: inner,
  getPortalToken: () => session.token,
}))
import { fetchPortalGradesWithScale, fetchPortalMarkDrilldown, fetchPortalMarksWithIds, fetchPortalSnapshot, openPortalReports } from '../sync/portalSync'
import { extractPortalReportForm, parsePortalGradesWithScale } from '../adapters/portalParse'

const response = (html: string) => ({ html, retrievedAt: '2026-09-25T09:00:00Z' })
const noData = response('No record found.')
const marks = response(`<table><tr><th>Code</th><th>Description</th><th>Mark / Max. Mark</th></tr>
  <tr><td>S1</td><td>Sample</td><td>4.00 / 5.00</td><td><a href="?hdnSubjectId=17">Details</a></td></tr></table>`)
const grades = response(`<table><tr><th>Semester</th><th>Month / Year</th><th>Code</th><th>Description</th><th>Credit</th><th>Grade</th></tr>
  <tr><td>1</td><td>Dec 2025</td><td>S1</td><td>Sample</td><td>4</td><td>O</td></tr></table>
  <table><tr><th>Grade</th><th>Min.%</th><th>Max%</th><th>Result</th></tr>
  <tr><td>O</td><td>90.00</td><td>100.00</td><td>PASS</td></tr></table>`)

beforeEach(() => {
  session.token = 'first'
  report.mockReset().mockResolvedValue(noData)
  sequence.mockReset().mockResolvedValue(noData)
  inner.mockReset().mockResolvedValue(noData)
})

it('rejects expired authentication instead of reporting a connected but failed sync', async () => {
  report.mockRejectedValue(new Error('Portal session expired [portal_session_expired]'))
  await expect(fetchPortalSnapshot()).rejects.toThrow('portal_session_expired')
})

it('keeps ordinary report failures isolated', async () => {
  report.mockRejectedValue(new Error('upstream temporarily unavailable'))
  const snapshot = await fetchPortalSnapshot(['attendance'])
  expect(snapshot.attendance.state).toBe('failed')
  report.mockResolvedValue(noData)
  expect((await fetchPortalSnapshot(['attendance'])).attendance.state).toBe('empty')
  expect(report).toHaveBeenCalledTimes(2)
})

it('shares pending reports across concurrent full, partial and individual reads, then fetches fresh data', async () => {
  report.mockImplementation(async (id: number) => id === 13 ? marks : id === 8 ? grades : noData)
  const startup = fetchPortalSnapshot()
  const portal = fetchPortalSnapshot()
  const partial = fetchPortalSnapshot(['marks', 'calendar'])
  const [full, second, subset, markRows, gradeRows] = await Promise.all([
    startup, portal, partial, fetchPortalMarksWithIds(), fetchPortalGradesWithScale(),
  ])
  expect(report.mock.calls.map(([formId]) => formId).sort((a, b) => a - b)).toEqual([8, 9, 13, 84, 126])
  expect(sequence).toHaveBeenCalledTimes(1)
  expect(full.subjectIds).toEqual(['17'])
  expect(markRows.marks[0].scored.raw).toBe('4.00')
  expect(markRows.subjectIds).toEqual(subset.subjectIds)
  expect(gradeRows.grades?.grades[0].grade).toBe('O')
  expect(gradeRows.scale[0].minPercent.raw).toBe('90.00')
  expect(second.gradeScale).toEqual(gradeRows.scale)
  expect(subset.attendance.reason).toBe('not_requested')
  expect(subset.gradeScale).toEqual([])
  await fetchPortalSnapshot(['marks'])
  expect(report).toHaveBeenCalledTimes(6)
})

it('loads only deferred reports on quick open and refreshes all on demand', async () => {
  report.mockImplementation(async (id: number) => id === 13 ? marks : id === 8 ? grades : noData)
  const startup = await fetchPortalSnapshot(['attendance', 'marks', 'calendar'])
  const full = await openPortalReports(startup)
  expect(report).toHaveBeenCalledTimes(5)
  expect(sequence).toHaveBeenCalledOnce()
  expect(full.subjectIds).toEqual(['17'])
  expect(full.gradeScale[0]?.minPercent.raw).toBe('90.00')
  await openPortalReports(null)
  expect(report).toHaveBeenCalledTimes(10)
  expect(sequence).toHaveBeenCalledTimes(2)
})

it('refreshes an older startup snapshot even for the same account', async () => {
  const startup = await fetchPortalSnapshot(['attendance', 'marks', 'calendar'])
  startup.fetchedAt = new Date(Date.now() - 21_000).toISOString()
  await openPortalReports(startup)
  expect(report).toHaveBeenCalledTimes(7)
  expect(sequence).toHaveBeenCalledTimes(2)
})

it('never completes a startup snapshot with data from another account', async () => {
  report.mockImplementation(async (id: number) => id === 13 ? marks : noData)
  const startup = await fetchPortalSnapshot(['attendance', 'marks', 'calendar'])
  session.token = 'second'
  report.mockReset().mockResolvedValue(noData)
  expect((await openPortalReports(startup)).subjectIds).toEqual([])
  expect(report).toHaveBeenCalledTimes(5)
  expect(sequence).toHaveBeenCalledTimes(2)
})

it('coalesces mark details only for the same subject while pending', async () => {
  await Promise.all(['17', '17', '18'].map(fetchPortalMarkDrilldown))
  expect(inner.mock.calls).toEqual([['17'], ['18']])
  await fetchPortalMarkDrilldown('17')
  expect(inner).toHaveBeenCalledTimes(3)
})

it('withholds mismatched detail links without suppressing published marks', async () => {
  report.mockResolvedValueOnce(response(marks.html.replace('<tr><td>S1', '<tr><td>S0</td><td>Other</td><td>2 / 3</td></tr><tr><td>S1')))
  const result = await fetchPortalMarksWithIds()
  expect(result.marks).toHaveLength(2)
  expect(result.subjectIds).toEqual([])
})

it('parses the calendar form and grade page once each, including their extra fields', () => {
  const parse = vi.spyOn(DOMParser.prototype, 'parseFromString')
  try {
    const form = extractPortalReportForm(`<input type="hidden" name="year" value="26">
      <select><option value="1" data-fromdate="01-01-2026" data-todate="31-05-2026">Example</option></select>
      <script>var url = "calendar.jsp"</script>`)
    expect(form.hidden).toEqual({ year: '26' })
    expect(form.templates[0]).toMatchObject({ id: '1', fromDate: '01-01-2026', toDate: '31-05-2026' })
    expect(form.target).toBe('calendar.jsp')
    expect(parse).toHaveBeenCalledTimes(1)
    const result = parsePortalGradesWithScale(grades.html)
    expect(result.grades.grades[0].grade).toBe('O')
    expect(result.scale[0].minPercent.raw).toBe('90.00')
    expect(parse).toHaveBeenCalledTimes(2)
  } finally {
    parse.mockRestore()
  }
})

it('rejects late reports and details after account changes and starts separate reads for the new session', async () => {
  report.mockResolvedValueOnce(marks)
  const previous = fetchPortalSnapshot(['marks'])
  const details = fetchPortalMarkDrilldown('17')
  session.token = 'second'
  const current = fetchPortalSnapshot(['marks'])
  const currentDetails = fetchPortalMarkDrilldown('17')
  await Promise.all([
    expect(previous).rejects.toThrow('portal_session_changed'),
    expect(details).rejects.toThrow('portal_session_changed'),
    expect(current).resolves.toMatchObject({ marks: { state: 'empty' }, subjectIds: [] }),
    expect(currentDetails).resolves.toEqual([]),
  ])
  expect(report).toHaveBeenCalledTimes(2)
  expect(inner).toHaveBeenCalledTimes(2)
})

it('does not submit calendar parameters from a previous session', async () => {
  const submit = vi.fn()
  sequence.mockImplementationOnce(async (_form, select) => {
    await Promise.resolve()
    const next = select({ hidden: {}, templates: [{ id: '1' }], target: 'report.jsp' })
    if (next) submit(next)
    return noData
  })
  const previous = fetchPortalSnapshot(['calendar'])
  session.token = 'second'
  await expect(previous).rejects.toThrow('portal_session_changed')
  expect(submit).not.toHaveBeenCalled()
})

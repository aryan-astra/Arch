// Portal → Arch sync: one call that reads every academic report the Student
// Portal exposes and returns a single canonical snapshot.
//
// Design rules baked in here:
//  - One report failing never blanks the others (source failure isolation).
//  - "Empty" (portal placeholder) is reported as empty, not as an error, and
//    never as zeros.
//  - Exact source strings survive (`69.23`, `4.00 / 5.00`) — the numeric mirror
//    is derived for calculation only.
//  - Report ids and report paths come from the portal itself, not from guesses.

import {
  PORTAL_FORM,
  fetchPortalInner,
  fetchPortalReport,
  fetchPortalReportSequence,
  getPortalToken,
} from '../api'
import {
  extractPortalSubjectIds,
  parsePortalAttendance,
  parsePortalCalendar,
  parsePortalCourseStatus,
  parsePortalExamTimeTable,
  parsePortalGradesWithScale,
  parsePortalMarkDetails,
  parsePortalMarks,
  portalReportIsEmpty,
  type PortalAttendance,
  type PortalCalendarDay,
  type PortalCourseStatus,
  type PortalExamSlot,
  type PortalGradeBand,
  type PortalGradeSummary,
  type PortalMark,
  type PortalMarkComponent,
} from '../adapters/portalParse'
import type { AttendanceCourse, InternalMark } from '../../data/real-data'

export type PortalReportState = 'data' | 'empty' | 'failed'

export interface PortalReportResult<T> {
  state: PortalReportState
  data: T | null
  reason: string
  retrievedAt: string | null
}

export interface PortalSnapshot {
  attendance: PortalReportResult<PortalAttendance>
  marks: PortalReportResult<PortalMark[]>
  grades: PortalReportResult<PortalGradeSummary>
  courseStatus: PortalReportResult<PortalCourseStatus>
  calendar: PortalReportResult<{ days: PortalCalendarDay[]; retrievedAt: string | null }>
  examSlots: PortalReportResult<PortalExamSlot[]>
  subjectIds: string[]
  gradeScale: PortalGradeBand[]
  fetchedAt: string
}

function ok<T>(data: T, retrievedAt: string): PortalReportResult<T> {
  return { state: 'data', data, reason: '', retrievedAt }
}

function empty<T>(retrievedAt: string): PortalReportResult<T> {
  return { state: 'empty', data: null, reason: 'empty_source', retrievedAt }
}

function failed<T>(err: unknown): PortalReportResult<T> {
  const message = err instanceof Error ? err.message : String(err ?? 'unknown error')
  if (message.includes('portal_session_expired') || message.includes('portal_session_changed')) throw err
  return { state: 'failed', data: null, reason: message, retrievedAt: null }
}

function assertCurrentSession(token: string | null) {
  if (token !== getPortalToken()) throw new Error('Portal session changed [portal_session_changed]')
}

// Each report has its own set of pending reads. A second caller can join the
// same work, but a refresh after settlement always reaches the portal again.
function sharePending<T>(load: (token: string, id: string) => Promise<T>) {
  const pending = new Map<string, { token: string; request: Promise<T> }>()
  return (token: string | null, id = '') => {
    if (!token) return Promise.reject(new Error('Portal not connected [portal_session_expired]'))
    const current = pending.get(id)
    if (current?.token === token) return current.request
    const request = load(token, id).finally(() => {
      // The previous account can finish after a new request for this id started.
      if (pending.get(id)?.request === request) pending.delete(id)
    })
    pending.set(id, { token, request })
    return request
  }
}

const readDetails = sharePending(async (token, subjectId) => {
  const res = await fetchPortalInner(subjectId)
  assertCurrentSession(token)
  return parsePortalMarkDetails(res.html)
})

export async function fetchPortalMarkDrilldown(subjectId: string): Promise<PortalMarkComponent[]> {
  return readDetails(getPortalToken(), subjectId)
}

function reportReader<T>(
  fetchReport: (token: string) => Promise<{ html: string; retrievedAt: string }>,
  parse: (html: string, retrievedAt: string) => T,
) {
  const read = sharePending(async (token): Promise<PortalReportResult<T>> => {
    try {
      const { html, retrievedAt } = await fetchReport(token)
      if (portalReportIsEmpty(html)) return empty(retrievedAt)
      return ok(parse(html, retrievedAt), retrievedAt)
    } catch (error) {
      return failed(error)
    }
  })
  return (token: string | null, requested: boolean): Promise<PortalReportResult<T>> | PortalReportResult<T> =>
    requested ? read(token) : { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null }
}

const readAttendance = reportReader(() => fetchPortalReport(PORTAL_FORM.ATTENDANCE), parsePortalAttendance)
const readMarks = reportReader(() => fetchPortalReport(PORTAL_FORM.MARKS), (html) => {
  const marks = parsePortalMarks(html)
  const ids = extractPortalSubjectIds(html)
  // A missing link must never shift a later course's details onto an earlier row.
  return { marks, subjectIds: ids.length === marks.length ? ids : [] }
})
const readGrades = reportReader(() => fetchPortalReport(PORTAL_FORM.GRADES), parsePortalGradesWithScale)
const readCourseStatus = reportReader(() => fetchPortalReport(PORTAL_FORM.COURSE_STATUS), parsePortalCourseStatus)
const readExamSlots = reportReader(() => fetchPortalReport(PORTAL_FORM.EXAM_TIME_TABLE), parsePortalExamTimeTable)
const readCalendar = reportReader(
  (token) => fetchPortalReportSequence(PORTAL_FORM.ACADEMIC_CALENDAR, ({ hidden, templates, target }) => {
    // The second POST depends on this session's form, including its date range.
    assertCurrentSession(token)
    const template = templates[0]
    if (!target || !template) return null
    return {
      path: target,
      params: {
        ...hidden,
        selTemplate: template.id,
        hdnDayOrderTemplateId: template.id,
        hdnFromDate: template.fromDate,
        hdnToDate: template.toDate,
        ids: '1',
        filter: '',
      },
    }
  }),
  (html, retrievedAt) => ({ days: parsePortalCalendar(html).days, retrievedAt }),
)

export type PortalReportKey = 'attendance' | 'marks' | 'grades' | 'courseStatus' | 'calendar' | 'examSlots'

// Keep the owner outside the snapshot so tokens never enter report data.
const snapshotOwners = new WeakMap<PortalSnapshot, string>()

/** Reads only the requested reports concurrently, isolating non-session failures. */
export async function fetchPortalSnapshot(only?: PortalReportKey[]): Promise<PortalSnapshot> {
  const token = getPortalToken()
  const wanted = (key: PortalReportKey) => !only || only.includes(key)
  const [attendance, marks, grades, courseStatus, calendar, examSlots] = await Promise.all([
    readAttendance(token, wanted('attendance')),
    readMarks(token, wanted('marks')),
    readGrades(token, wanted('grades')),
    readCourseStatus(token, wanted('courseStatus')),
    readCalendar(token, wanted('calendar')),
    readExamSlots(token, wanted('examSlots')),
  ])
  assertCurrentSession(token)
  const snapshot = {
    attendance,
    marks: { ...marks, data: marks.data?.marks ?? null },
    grades: { ...grades, data: grades.data?.grades ?? null },
    courseStatus,
    calendar,
    examSlots,
    subjectIds: marks.data?.subjectIds ?? [],
    gradeScale: grades.data?.scale ?? [],
    fetchedAt: new Date().toISOString(),
  }
  if (token) snapshotOwners.set(snapshot, token)
  return snapshot
}

// Opening Portal just after startup needs only the deferred reports. Always
// refresh on an explicit sync, an older snapshot, a failure or an account change.
export async function openPortalReports(startup: PortalSnapshot | null) {
  const token = getPortalToken()
  if (!startup || !token || snapshotOwners.get(startup) !== token ||
      Date.now() - Date.parse(startup.fetchedAt) > 20_000 ||
      [startup.attendance, startup.marks, startup.calendar].some(r => r.state === 'failed' || r.reason === 'not_requested')) {
    return fetchPortalSnapshot()
  }
  const rest = await fetchPortalSnapshot(['grades', 'courseStatus', 'examSlots'])
  assertCurrentSession(token)
  return {
    ...startup,
    grades: rest.grades,
    gradeScale: rest.gradeScale,
    courseStatus: rest.courseStatus,
    examSlots: rest.examSlots,
  }
}

export async function fetchPortalMarksWithIds() {
  const { marks: { state, data, reason, retrievedAt }, subjectIds } = await fetchPortalSnapshot(['marks'])
  return { state, marks: data ?? [], subjectIds, reason, retrievedAt }
}

export async function fetchPortalGradesWithScale() {
  const { grades: { state, data, reason, retrievedAt }, gradeScale } = await fetchPortalSnapshot(['grades'])
  return { state, grades: data, scale: gradeScale, reason, retrievedAt }
}

export function hasPortalSession(): boolean {
  return Boolean(getPortalToken())
}

/**
 * Portal attendance rows → the canonical course shape the app renders.
 * Slot/faculty/room are unknown to the portal, so they stay empty strings
 * instead of being guessed; the timetable adapter fills them when it can.
 */
export function portalAttendanceToCourses(
  portal: PortalAttendance | null,
  slotByCourseKey: Record<string, string>,
): AttendanceCourse[] {
  if (!portal) return []
  return portal.courses.flatMap((course) => {
    const raw = course.percent.raw.replace(/%$/, '').trim()
    const percent = Number(raw)
    if (!raw || !Number.isFinite(percent) || percent < 0 || percent > 100) return []
    const slotKey = Object.keys(slotByCourseKey).find((key) => key.startsWith(`${course.code}|`))
    const slot = slotKey ? slotByCourseKey[slotKey] ?? '' : ''
    const isPractical = /^(P\d|L\d)/.test(slot.toUpperCase())
    const total = course.maxHours.numeric ?? 0
    const attended = course.attendedHours.numeric
    const absent = course.absentHours.numeric ?? (attended === null ? null : total - attended)
    const usable = absent !== null && absent >= 0 && absent <= total
      && (attended === null || attended + absent === total)
    return {
      code: course.code,
      title: course.title,
      type: isPractical ? ('Practical' as const) : ('Theory' as const),
      faculty: '',
      slot,
      room: '',
      conducted: usable ? total : 0,
      absent: usable ? absent : 0,
      percent,
      credit: 0,
      category: '',
    }
  })
}

/** Portal marks → the internal-mark shape the Marks screen already renders. */
export function portalMarksToInternalMarks(marks: PortalMark[]): InternalMark[] {
  return marks.flatMap(mark => {
    const scored = mark.scored.numeric
    const max = mark.max.numeric
    if (scored === null || max === null || max <= 0 || scored < 0) return []
    return [{ courseCode: mark.code, test: 'Total', max, scored }]
  })
}

export interface CalendarDaySummary {
  date: string
  isoDate: string
  workingDay: boolean
  dayOrder: number | null
  week: string
  remarks: string
  weekday: string
}

export function calendarDays(snapshot: PortalSnapshot | null): CalendarDaySummary[] {
  const days = snapshot?.calendar.data?.days ?? []
  return days
    .filter((day) => day.isoDate.length > 0)
    .map((day) => ({
      date: day.date,
      isoDate: day.isoDate,
      workingDay: day.workingDay,
      dayOrder: day.dayOrder,
      week: day.week.raw,
      remarks: day.remarks,
      weekday: day.weekday,
    }))
}

/**
 * Day order for a date, resolved from the portal calendar only. Returns null
 * when the portal has no row for that date (it omits suspended days) — the
 * caller then falls back to the Academia WELCOME banner or a manual choice.
 */
export function dayOrderForDate(snapshot: PortalSnapshot | null, isoDate: string): number | null {
  const match = (snapshot?.calendar.data?.days ?? []).find((day) => day.isoDate === isoDate)
  return match?.dayOrder ?? null
}

export function todayIsoDate(now = new Date()): string {
  const year = now.getFullYear()
  const month = `${now.getMonth() + 1}`.padStart(2, '0')
  const day = `${now.getDate()}`.padStart(2, '0')
  return `${year}-${month}-${day}`
}

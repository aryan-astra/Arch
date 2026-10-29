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
  parsePortalGradeScale,
  parsePortalGrades,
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
  if (message.includes('portal_session_expired')) throw err
  return { state: 'failed', data: null, reason: message, retrievedAt: null }
}

/** Marks drill-down: iden=1&hdnSubjectId=<n>&status=2, one request per course. */
export async function fetchPortalMarkDrilldown(subjectId: string): Promise<PortalMarkComponent[]> {
  const res = await fetchPortalInner(subjectId)
  return parsePortalMarkDetails(res.html)
}

/**
 * Reads every report concurrently and isolates failures. `only` limits the read
 * to the reports a screen needs (startup stays cheap).
 */
export async function fetchPortalSnapshot(only?: PortalReportKey[]): Promise<PortalSnapshot> {
  const wanted = (key: PortalReportKey) => (only ? only.includes(key) : true)
  const calendarKey = wanted('calendar')

  // Raw HTML is kept for the two reports whose rows zip with extra data:
  // marks rows ↔ drill-down subject ids, grades ↔ grading bands.
  let marksHtml = ''
  let gradesHtml = ''

  const [attendance, marks, grades, courseStatus, calendar, examSlots] = await Promise.all([
    wanted('attendance')
      ? fetchPortalReport(PORTAL_FORM.ATTENDANCE)
        .then((res) => (portalReportIsEmpty(res.html) ? empty<PortalAttendance>(res.retrievedAt) : ok(parsePortalAttendance(res.html), res.retrievedAt)))
        .catch(failed<PortalAttendance>)
      : Promise.resolve(null),
    wanted('marks')
      ? fetchPortalReport(PORTAL_FORM.MARKS)
        .then((res) => {
          if (portalReportIsEmpty(res.html)) return empty<PortalMark[]>(res.retrievedAt)
          marksHtml = res.html
          return ok(parsePortalMarks(res.html), res.retrievedAt)
        })
        .catch(failed<PortalMark[]>)
      : Promise.resolve(null),
    wanted('grades')
      ? fetchPortalReport(PORTAL_FORM.GRADES)
        .then((res) => {
          if (portalReportIsEmpty(res.html)) return empty<PortalGradeSummary>(res.retrievedAt)
          gradesHtml = res.html
          return ok(parsePortalGrades(res.html), res.retrievedAt)
        })
        .catch(failed<PortalGradeSummary>)
      : Promise.resolve(null),
    wanted('courseStatus')
      ? fetchPortalReport(PORTAL_FORM.COURSE_STATUS)
        .then((res) => (portalReportIsEmpty(res.html) ? empty<PortalCourseStatus>(res.retrievedAt) : ok(parsePortalCourseStatus(res.html), res.retrievedAt)))
        .catch(failed<PortalCourseStatus>)
      : Promise.resolve(null),
    calendarKey
      ? fetchPortalReportSequence(PORTAL_FORM.ACADEMIC_CALENDAR, ({ hidden, templates, target }) => {
        // The calendar report is two-step: the form page carries the academic
        // year id and a template <select> (each option carries its own date
        // range); the rows come from the inner JSP the page itself points at.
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
      })
        .then((res) => (portalReportIsEmpty(res.html) ? empty<{ days: PortalCalendarDay[]; retrievedAt: string | null }>(res.retrievedAt) : ok({ days: parsePortalCalendar(res.html).days, retrievedAt: res.retrievedAt }, res.retrievedAt)))
        .catch(failed<{ days: PortalCalendarDay[]; retrievedAt: string | null }>)
      : Promise.resolve(null),
    wanted('examSlots')
      ? fetchPortalReport(PORTAL_FORM.EXAM_TIME_TABLE)
        .then((res) => (portalReportIsEmpty(res.html) ? empty<PortalExamSlot[]>(res.retrievedAt) : ok(parsePortalExamTimeTable(res.html), res.retrievedAt)))
        .catch(failed<PortalExamSlot[]>)
      : Promise.resolve(null),
  ])

  // Subject drill-down ids ride along with the marks HTML; the grading bands
  // ride along with the grades HTML. Both are zipped by row order by the UI.
  const snapshot: PortalSnapshot = {
    attendance: attendance ?? { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null },
    marks: marks ?? { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null },
    grades: grades ?? { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null },
    courseStatus: courseStatus ?? { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null },
    calendar: calendar ?? { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null },
    examSlots: examSlots ?? { state: 'empty', data: null, reason: 'not_requested', retrievedAt: null },
    subjectIds: marksHtml ? extractPortalSubjectIds(marksHtml) : [],
    gradeScale: gradesHtml ? parsePortalGradeScale(gradesHtml) : [],
    fetchedAt: new Date().toISOString(),
  }
  return snapshot
}

export type PortalReportKey = 'attendance' | 'marks' | 'grades' | 'courseStatus' | 'calendar' | 'examSlots'

/** Marks + subject ids in one pass (subject ids come from the same HTML). */
export async function fetchPortalMarksWithIds(): Promise<{
  state: PortalReportState
  marks: PortalMark[]
  subjectIds: string[]
  reason: string
  retrievedAt: string | null
}> {
  try {
    const res = await fetchPortalReport(PORTAL_FORM.MARKS)
    if (portalReportIsEmpty(res.html)) {
      return { state: 'empty', marks: [], subjectIds: [], reason: 'empty_source', retrievedAt: res.retrievedAt }
    }
    return {
      state: 'data',
      marks: parsePortalMarks(res.html),
      subjectIds: extractPortalSubjectIds(res.html),
      reason: '',
      retrievedAt: res.retrievedAt,
    }
  } catch (err) {
    return {
      state: 'failed',
      marks: [],
      subjectIds: [],
      reason: err instanceof Error ? err.message : String(err),
      retrievedAt: null,
    }
  }
}

/** Grade history + grading bands, both from the same menu id. */
export async function fetchPortalGradesWithScale(): Promise<{
  state: PortalReportState
  grades: PortalGradeSummary | null
  scale: PortalGradeBand[]
  reason: string
  retrievedAt: string | null
}> {
  try {
    const res = await fetchPortalReport(PORTAL_FORM.GRADES)
    if (portalReportIsEmpty(res.html)) {
      return { state: 'empty', grades: null, scale: [], reason: 'empty_source', retrievedAt: res.retrievedAt }
    }
    return {
      state: 'data',
      grades: parsePortalGrades(res.html),
      scale: parsePortalGradeScale(res.html),
      reason: '',
      retrievedAt: res.retrievedAt,
    }
  } catch (err) {
    return {
      state: 'failed',
      grades: null,
      scale: [],
      reason: err instanceof Error ? err.message : String(err),
      retrievedAt: null,
    }
  }
}

export function hasPortalSession(): boolean {
  return Boolean(getPortalToken())
}

function toNumber(raw: string, fallback = 0): number {
  const value = Number.parseFloat(raw)
  return Number.isFinite(value) ? value : fallback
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
  return portal.courses.map((course) => {
    const slotKey = Object.keys(slotByCourseKey).find((key) => key.startsWith(`${course.code}|`))
    const slot = slotKey ? slotByCourseKey[slotKey] ?? '' : ''
    const isPractical = /^(P\d|L\d)/.test(slot.toUpperCase())
    const maxHours = toNumber(course.maxHours.raw)
    const absentHours = toNumber(course.absentHours.raw)
    return {
      code: course.code,
      title: course.title,
      type: isPractical ? ('Practical' as const) : ('Theory' as const),
      faculty: '',
      slot,
      room: '',
      conducted: maxHours,
      absent: absentHours,
      percent: toNumber(course.percent.raw),
      credit: 0,
      category: '',
    }
  })
}

/** Portal marks → the internal-mark shape the Marks screen already renders. */
export function portalMarksToInternalMarks(marks: PortalMark[]): InternalMark[] {
  return marks.map((mark) => ({
    courseCode: mark.code,
    test: 'Total',
    max: toNumber(mark.max.raw),
    scored: toNumber(mark.scored.raw),
  }))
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

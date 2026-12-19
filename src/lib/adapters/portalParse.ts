// Student Portal HTML parsers — shapes observed live (Sep 2026).
//
// - Attendance: course table [Code | Description | Max. hours | Att. hours |
//   Absent hours | Total Percentage] + monthly table [Month / Year | Present
//   | Absent]. No semester selector (single current-term view).
// - Marks: [Code | Description | Mark / Max. Mark | View Details] + inner
//   breakdown [Entered on | Component | Mark / Max. Mark] fetched per course
//   via POST studentInternalMarkDetailsInner.jsp
//   (iden=1&hdnSubjectId=<numeric>&status=2).
// - Grades: [Semester | Month / Year | Code | Description | Credit | Grade]
//   + credit summary [Credits Registered|Earned|Required].
// - Course status: category completion tables (informational; parsed lightly).
//
// All values preserved exact; percentages/dates kept as source strings.
// These run on response HTML — session acquisition stays user-assisted.

import { exact, type ExactValue } from '../../domain/exact'

export interface PortalAttendanceCourse {
  code: string
  title: string
  maxHours: ExactValue
  attendedHours: ExactValue
  absentHours: ExactValue
  percent: ExactValue
}

export interface PortalAttendanceMonth {
  monthYear: string
  present: ExactValue
  absent: ExactValue
}

export interface PortalAttendance {
  courses: PortalAttendanceCourse[]
  months: PortalAttendanceMonth[]
}

export interface PortalMark {
  code: string
  title: string
  scored: ExactValue
  max: ExactValue
}

export interface PortalMarkComponent {
  enteredOn: string
  component: string
  scored: ExactValue
  max: ExactValue
}

export interface PortalGrade {
  semester: string
  monthYear: string
  code: string
  title: string
  credit: ExactValue
  grade: string
}

export interface PortalGradeSummary {
  grades: PortalGrade[]
  creditsRegistered: ExactValue
  creditsEarned: ExactValue
  creditsRequired: ExactValue
}

function cellsOf(row: Element): string[] {
  return Array.from(row.querySelectorAll('td,th')).map((c) => (c.textContent ?? '').replace(/\s+/g, ' ').trim())
}

function splitMarkPair(raw: string): { scored: ExactValue; max: ExactValue } {
  const parts = raw.split('/')
  return { scored: exact((parts[0] ?? '').trim()), max: exact((parts[1] ?? '').trim()) }
}

function parseDocument(source: string | Document): Document {
  return typeof source === 'string' ? new DOMParser().parseFromString(source, 'text/html') : source
}

/** Attendance overview + monthly aggregates. */
export function parsePortalAttendance(html: string): PortalAttendance {
  const doc = parseDocument(html)
  const tables = Array.from(doc.querySelectorAll('table'))
  const courses: PortalAttendanceCourse[] = []
  const months: PortalAttendanceMonth[] = []

  const courseTable = tables.find((t) => /Max\.\s*hours/i.test(t.textContent ?? ''))
  if (courseTable) {
    for (const row of Array.from(courseTable.querySelectorAll('tr')).slice(1)) {
      const cells = cellsOf(row)
      if (cells.length < 6 || !cells[0]) continue
      courses.push({
        code: cells[0] ?? '',
        title: cells[1] ?? '',
        maxHours: exact(cells[2] ?? ''),
        attendedHours: exact(cells[3] ?? ''),
        absentHours: exact(cells[4] ?? ''),
        percent: exact(cells[5] ?? ''),
      })
    }
  }

  const monthTable = tables.find((t) => /Month\s*\/\s*Year/i.test(t.textContent ?? ''))
  if (monthTable && monthTable !== courseTable) {
    for (const row of Array.from(monthTable.querySelectorAll('tr')).slice(1)) {
      const cells = cellsOf(row)
      if (cells.length < 3 || !cells[0]) continue
      months.push({ monthYear: cells[0] ?? '', present: exact(cells[1] ?? ''), absent: exact(cells[2] ?? '') })
    }
  }

  return { courses, months }
}

/** Marks overview (one row per course). Details come from parsePortalMarkDetails. */
export function parsePortalMarks(html: string): PortalMark[] {
  const doc = parseDocument(html)
  const table = Array.from(doc.querySelectorAll('table')).find((t) =>
    /Mark\s*\/\s*Max\.\s*Mark/i.test(t.textContent ?? ''),
  )
  if (!table) return []
  const marks: PortalMark[] = []
  for (const row of Array.from(table.querySelectorAll('tr')).slice(1)) {
    const cells = cellsOf(row)
    if (cells.length < 3 || !cells[0]) continue
    const { scored, max } = splitMarkPair(cells[2] ?? '')
    marks.push({ code: cells[0] ?? '', title: cells[1] ?? '', scored, max })
  }
  return marks
}

/** Per-course test breakdown (inner details response). */
export function parsePortalMarkDetails(html: string): PortalMarkComponent[] {
  const doc = parseDocument(html)
  const rows = Array.from(doc.querySelectorAll('table tr')).slice(1)
  const components: PortalMarkComponent[] = []
  for (const row of rows) {
    const cells = cellsOf(row)
    if (cells.length < 3 || !cells[1]) continue
    const { scored, max } = splitMarkPair(cells[2] ?? '')
    components.push({ enteredOn: cells[0] ?? '', component: cells[1] ?? '', scored, max })
  }
  return components
}

/**
 * Numeric drill-down subject ids in row order (observed request pattern:
 * iden=1&hdnSubjectId=<numeric>&status=2). Zipped with marks rows by the
 * caller; lengths may mismatch when the page changes — never assume.
 */
export function extractPortalSubjectIds(html: string): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const m of html.matchAll(/hdnSubjectId['"]?\s*[:=]\s*['"]?(\d+)/g)) {
    const id = m[1] ?? ''
    if (id && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids
}

/** Grade history + credit summary. */
export function parsePortalGrades(html: string | Document): PortalGradeSummary {
  const doc = parseDocument(html)
  const tables = Array.from(doc.querySelectorAll('table'))
  const grades: PortalGrade[] = []
  let creditsRegistered = exact('')
  let creditsEarned = exact('')
  let creditsRequired = exact('')

  const gradeTable = tables.find((t) => {
    const head = t.querySelector('tr')?.textContent ?? ''
    return /Semester/i.test(head) && /Grade/i.test(head) && /Month/i.test(head)
  })
  if (gradeTable) {
    for (const row of Array.from(gradeTable.querySelectorAll('tr')).slice(1)) {
      const cells = cellsOf(row)
      if (cells.length < 6 || !cells[2] || /no record/i.test(cells[0] ?? '')) continue
      grades.push({
        semester: cells[0] ?? '',
        monthYear: cells[1] ?? '',
        code: cells[2] ?? '',
        title: cells[3] ?? '',
        credit: exact(cells[4] ?? ''),
        grade: cells[5] ?? '',
      })
    }
  }

  for (const row of tables.flatMap((t) => Array.from(t.querySelectorAll('tr')))) {
    const cells = cellsOf(row)
    const label = (cells[0] ?? '').toLowerCase()
    if (label.includes('credits registered')) creditsRegistered = exact(cells[1] ?? '')
    if (label.includes('credits earned')) creditsEarned = exact(cells[1] ?? '')
    if (label.includes('credits required')) creditsRequired = exact(cells[1] ?? '')
  }

  return { grades, creditsRegistered, creditsEarned, creditsRequired }
}

// ── Academic calendar (menu id 129) ───────────────────────────────────────────
// Live shape (Sep 2026): one row per date,
// [DATE dd-mm-yyyy | DAY | STATUS | WEEK "Wk 9" | DAY ORDER "Day 4" | REMARKS].
// The portal omits dates it has no row for (e.g. suspended days), so a missing
// date is NOT a working day and must never be invented.
export interface PortalCalendarDay {
  date: string
  isoDate: string
  weekday: string
  workingDay: boolean
  week: ExactValue
  dayOrder: number | null
  remarks: string
}

export interface PortalCalendarStats {
  workingDays: ExactValue
  holidays: ExactValue
  totalDays: ExactValue
}

function portalDateToIso(raw: string): string {
  const m = raw.trim().match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/)
  if (!m) return ''
  const day = m[1] ?? ''
  const month = m[2] ?? ''
  const year = m[3] ?? ''
  return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
}

export function parsePortalCalendar(html: string): { days: PortalCalendarDay[]; stats: PortalCalendarStats | null } {
  const doc = parseDocument(html)
  const table = Array.from(doc.querySelectorAll('table')).find((t) => {
    const head = t.querySelector('tr')?.textContent ?? ''
    return /DAY\s*ORDER/i.test(head) && /REMARKS/i.test(head)
  })
  if (!table) return { days: [], stats: null }

  const days: PortalCalendarDay[] = []
  for (const row of Array.from(table.querySelectorAll('tr')).slice(1)) {
    const cells = cellsOf(row)
    if (cells.length < 5) continue
    const date = cells[0] ?? ''
    if (!/^\d{1,2}[-/]\d{1,2}[-/]\d{4}$/.test(date.trim())) continue
    const status = cells[2] ?? ''
    const dayOrderMatch = (cells[4] ?? '').match(/(\d+)/)
    days.push({
      date: date.trim(),
      isoDate: portalDateToIso(date),
      weekday: cells[1] ?? '',
      workingDay: /working/i.test(status),
      week: exact(cells[3] ?? ''),
      dayOrder: dayOrderMatch ? Number.parseInt(dayOrderMatch[1] ?? '', 10) : null,
      remarks: (cells[5] ?? '').trim(),
    })
  }

  let stats: PortalCalendarStats | null = null
  for (const card of Array.from(doc.querySelectorAll('div'))) {
    const label = (card.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!/No\. of Working days/i.test(label)) continue
    const num = (card.textContent ?? '').match(/(\d+)\s*No\. of Working days/i)
    if (!num) continue
    const scope = card.parentElement?.textContent ?? ''
    const working = scope.match(/(\d+)\s*No\. of Working days/i)?.[1] ?? ''
    const holidays = scope.match(/(\d+)\s*No\. of Holidays/i)?.[1] ?? ''
    const total = scope.match(/(\d+)\s*Total days/i)?.[1] ?? ''
    stats = { workingDays: exact(working), holidays: exact(holidays), totalDays: exact(total) }
    break
  }
  return { days, stats }
}

/**
 * Hidden fields of a portal report form, used to drive the two-step reports
 * (calendar template → calendar rows) without hardcoding their values.
 */
export function extractPortalHiddenFields(html: string | Document): Record<string, string> {
  const doc = parseDocument(html)
  const fields: Record<string, string> = {}
  for (const input of Array.from(doc.querySelectorAll('input'))) {
    const name = input.getAttribute('name')
    if (!name) continue
    const type = (input.getAttribute('type') ?? 'text').toLowerCase()
    if (type !== 'hidden') continue
    fields[name] = input.getAttribute('value') ?? ''
  }
  return fields
}

/** <option value data-fromdate data-todate> entries of a report's template select. */
export function extractPortalTemplateOptions(html: string | Document): Array<{ id: string; label: string; fromDate: string; toDate: string }> {
  const doc = parseDocument(html)
  const options: Array<{ id: string; label: string; fromDate: string; toDate: string }> = []
  for (const option of Array.from(doc.querySelectorAll('select option'))) {
    const id = option.getAttribute('value') ?? ''
    const label = (option.textContent ?? '').replace(/\s+/g, ' ').trim()
    if (!id || !label) continue
    options.push({
      id,
      label,
      fromDate: option.getAttribute('data-fromdate') ?? '',
      toDate: option.getAttribute('data-todate') ?? '',
    })
  }
  return options
}

/** Inner report URL declared by a portal report page (e.g. its AJAX target). */
export function extractPortalReportTarget(html: string | Document): string | null {
  const doc = parseDocument(html)
  for (const script of Array.from(doc.querySelectorAll('script'))) {
    const text = script.textContent ?? ''
    const match = text.match(/(?:var|let|const)\s+url\s*=\s*["']([^"']+\.jsp)["']/i)
    if (match?.[1]) return match[1]
  }
  return null
}

/** Read all inputs needed by the next request from one parse of the form. */
export function extractPortalReportForm(html: string) {
  const doc = parseDocument(html)
  return {
    hidden: extractPortalHiddenFields(doc),
    templates: extractPortalTemplateOptions(doc),
    target: extractPortalReportTarget(doc),
  }
}

// ── Course status (menu id 84) ────────────────────────────────────────────────
export interface PortalCourseStatusCourse {
  category: string
  code: string
  title: string
  credit: ExactValue
  grade: string
  completedMonthYear: string
  attempts: ExactValue
}

export interface PortalCourseStatusCategory {
  category: string
  requiredCredits: ExactValue
  acquiredCredits: ExactValue
}

export interface PortalCourseStatus {
  courses: PortalCourseStatusCourse[]
  categories: PortalCourseStatusCategory[]
  semesterBlocks: Array<{ semester: string; required: ExactValue; acquired: ExactValue }>
}

export function parsePortalCourseStatus(html: string): PortalCourseStatus {
  const doc = parseDocument(html)
  const tables = Array.from(doc.querySelectorAll('table'))
  const courses: PortalCourseStatusCourse[] = []
  const categories: PortalCourseStatusCategory[] = []
  const semesterBlocks: PortalCourseStatus['semesterBlocks'] = []

  const courseTable = tables.find((t) => /No\.\s*of\s*Attempts/i.test(t.querySelector('tr')?.textContent ?? ''))
  if (courseTable) {
    for (const row of Array.from(courseTable.querySelectorAll('tr')).slice(1)) {
      const cells = cellsOf(row)
      if (cells.length < 7 || !cells[1]) continue
      courses.push({
        category: cells[0] ?? '',
        code: cells[1] ?? '',
        title: cells[2] ?? '',
        credit: exact(cells[3] ?? ''),
        grade: cells[4] ?? '',
        completedMonthYear: cells[5] ?? '',
        attempts: exact(cells[6] ?? ''),
      })
    }
  }

  const categoryTable = tables.find((t) => /Required\s*Credits/i.test(t.querySelector('tr')?.textContent ?? ''))
  if (categoryTable) {
    for (const row of Array.from(categoryTable.querySelectorAll('tr')).slice(1)) {
      const cells = cellsOf(row)
      if (cells.length < 3 || !cells[0]) continue
      categories.push({ category: cells[0] ?? '', requiredCredits: exact(cells[1] ?? ''), acquiredCredits: exact(cells[2] ?? '') })
    }
  }

  for (const table of tables) {
    const head = (table.querySelector('tr')?.textContent ?? '').replace(/\s+/g, ' ').trim()
    const semesterMatch = head.match(/Semester\s*:?\s*(\S+)/i)
    if (!semesterMatch) continue
    const row = cellsOf(table.querySelector('tr') as Element)
    semesterBlocks.push({
      semester: semesterMatch[1] ?? '',
      required: exact(row[0] ?? ''),
      acquired: exact(row[1] ?? ''),
    })
  }

  return { courses, categories, semesterBlocks }
}

// ── Exam time table (menu id 126) ────────────────────────────────────────────
export interface PortalExamSlot {
  term: string
  subjectCode: string
  subjectTitle: string
  dateSession: string
  hallNo: string
  seatNo: string
}

export function parsePortalExamTimeTable(html: string): PortalExamSlot[] {
  const doc = parseDocument(html)
  const table = Array.from(doc.querySelectorAll('table')).find((t) =>
    /Seat\s*No/i.test(t.querySelector('tr')?.textContent ?? ''),
  )
  if (!table) return []
  const slots: PortalExamSlot[] = []
  for (const row of Array.from(table.querySelectorAll('tr')).slice(1)) {
    const cells = cellsOf(row)
    if (cells.length < 6 || !cells[1]) continue
    slots.push({
      term: cells[0] ?? '',
      subjectCode: cells[1] ?? '',
      subjectTitle: cells[2] ?? '',
      dateSession: cells[3] ?? '',
      hallNo: cells[4] ?? '',
      seatNo: cells[5] ?? '',
    })
  }
  return slots
}

/** Grading scale published beside the grade history (O/A+/A/B+/… + min/max %). */
export interface PortalGradeBand {
  grade: string
  minPercent: ExactValue
  maxPercent: ExactValue
  result: string
}

export function parsePortalGradeScale(html: string | Document): PortalGradeBand[] {
  const doc = parseDocument(html)
  const table = Array.from(doc.querySelectorAll('table')).find((t) => {
    const head = t.querySelector('tr')?.textContent ?? ''
    return /Min\.?\s*%/i.test(head) && /Max\.?\s*%?/i.test(head) && /Result/i.test(head)
  })
  if (!table) return []
  const bands: PortalGradeBand[] = []
  for (const row of Array.from(table.querySelectorAll('tr')).slice(1)) {
    const cells = cellsOf(row)
    if (cells.length < 4 || !cells[0]) continue
    bands.push({
      grade: cells[0] ?? '',
      minPercent: exact(cells[1] ?? ''),
      maxPercent: exact(cells[2] ?? ''),
      result: cells[3] ?? '',
    })
  }
  return bands
}

export function parsePortalGradesWithScale(html: string) {
  const doc = parseDocument(html)
  return { grades: parsePortalGrades(doc), scale: parsePortalGradeScale(doc) }
}

/** True when a report body is the portal's "nothing here" placeholder. */
export function portalReportIsEmpty(html: string): boolean {
  const text = html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase()
  if (!text) return true
  return (
    /no record found/.test(text) ||
    /no data available/.test(text) ||
    /no subjects found/.test(text) ||
    /no online results found/.test(text) ||
    /no time table found/.test(text) ||
    /can't register/.test(text)
  )
}

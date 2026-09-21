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

function parseDocument(html: string): Document {
  return new DOMParser().parseFromString(html, 'text/html')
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
export function parsePortalGrades(html: string): PortalGradeSummary {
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

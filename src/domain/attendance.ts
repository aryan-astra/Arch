import type { AttendanceCourse } from '../data/real-data'

type Attendance = Pick<AttendanceCourse, 'conducted' | 'absent' | 'percent'>
export const ATTENDANCE_THRESHOLD_PCT = 75

export function attnClass(percent: number | null) {
  if (percent === null || !Number.isFinite(percent)) return 'unknown'
  return percent >= ATTENDANCE_THRESHOLD_PCT ? 'ok' : 'danger'
}

export function overallPct(courses: Pick<Attendance, 'conducted' | 'percent'>[]): number | null {
  if (!courses.length) return null
  // Use the server-reported percent weighted by conducted hours.
  // This avoids being fooled when the absent column is missing/zeroed in the
  // source HTML (the portal comments it out in recent revisions).
  const totalConducted = courses.reduce((s, c) => s + c.conducted, 0)
  if (totalConducted > 0) {
    return courses.reduce((s, c) => s + c.percent * c.conducted, 0) / totalConducted
  }
  // Fallback: unweighted average of server-reported percentages.
  return courses.reduce((s, c) => s + c.percent, 0) / courses.length
}

// Reports can round or truncate percentages to two decimals. Never advise
// missing a class when the published rate and the hours disagree.
export function hasClassTotals({ conducted, absent, percent }: Attendance) {
  if (!(conducted > 0 && absent >= 0 && absent <= conducted)) return false
  const rate = (conducted - absent) / conducted * 100
  return Math.abs(rate - percent) < 0.01 && attnClass(rate) === attnClass(percent)
}

export function attendancePlan(course: Attendance, leaves = 0, recovery = 0) {
  if (!hasClassTotals(course) || !Number.isInteger(leaves) || leaves < 0
    || !Number.isInteger(recovery) || recovery < 0) return null
  const present = course.conducted - course.absent
  const total = course.conducted + leaves
  const target = ATTENDANCE_THRESHOLD_PCT / 100
  return {
    projectedPct: present / total * 100,
    recoveryPct: (present + recovery) / (total + recovery) * 100,
    need: Math.max(0, Math.ceil((target * total - present) / (1 - target))),
    safe: Math.max(0, Math.floor(present / target - total)),
  }
}

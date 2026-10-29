import type { AttendanceCourse, InternalMark } from '../data/real-data'

/** Marks remain discoverable even when the independent attendance report fails. */
export function marksRoster(attendance: AttendanceCourse[], marks: InternalMark[]): AttendanceCourse[] {
  const rows = [...attendance]
  const known = new Set(rows.map(course => course.code.replace(/\s/g, '').toUpperCase()))
  for (const mark of marks) {
    const key = mark.courseCode.replace(/\s/g, '').toUpperCase()
    if (known.has(key)) continue
    known.add(key)
    rows.push({ code: mark.courseCode, title: mark.courseCode, type: 'Theory', faculty: '', slot: '', room: '', conducted: 0, absent: 0, percent: 0, credit: 0, category: '' })
  }
  return rows
}

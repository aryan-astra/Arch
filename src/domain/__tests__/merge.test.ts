import { describe, expect, it } from 'vitest'
import { exact } from '../exact'
import { mergeAttendance } from '../merge'

const portalCourse = (code: string, percent: string) => ({
  code,
  title: `${code} title`,
  maxHours: exact('25'),
  attendedHours: exact('20'),
  absentHours: exact('5'),
  percent: exact(percent),
})

const academiaCourse = (code: string, percent: string) => ({
  code,
  title: `${code} title`,
  conducted: exact('30'),
  absent: exact('6'),
  percent: exact(percent),
})

describe('canonical attendance merge', () => {
  it('prefers portal values when both sources present', () => {
    const merged = mergeAttendance(
      { courses: [portalCourse('C101', '80.00')], months: [] },
      [academiaCourse('C101', '80.0')],
    )
    expect(merged.courses).toHaveLength(1)
    expect(merged.courses[0]?.sourceUsed).toBe('student-portal')
    expect(merged.courses[0]?.percent.raw).toBe('80.00')
    expect(merged.conflicts).toHaveLength(0)
  })

  it('keeps academia-only courses as fallback rows', () => {
    const merged = mergeAttendance(
      { courses: [portalCourse('C101', '80.00')], months: [] },
      [academiaCourse('C101', '80.0'), academiaCourse('C202', '90.0')],
    )
    expect(merged.courses).toHaveLength(2)
    expect(merged.courses.find((c) => c.code === 'C202')?.sourceUsed).toBe('academia')
  })

  it('records conflicts with both observations preserved', () => {
    const merged = mergeAttendance(
      { courses: [portalCourse('C101', '68.00')], months: [] },
      [academiaCourse('C101', '75.00')],
    )
    expect(merged.conflicts).toHaveLength(1)
    expect(merged.conflicts[0]).toMatchObject({
      entity: 'attendance',
      academiaValue: '75.00',
      portalValue: '68.00',
      canonicalChoice: 'student-portal',
    })
    expect(merged.courses[0]?.percent.raw).toBe('68.00')
  })

  it('works portal-only and empty without fabricating', () => {
    const only = mergeAttendance({ courses: [portalCourse('C101', '68.00')], months: [] }, null)
    expect(only.courses).toHaveLength(1)
    const empty = mergeAttendance(null, null)
    expect(empty.courses).toHaveLength(0)
    expect(empty.conflicts).toHaveLength(0)
  })
})

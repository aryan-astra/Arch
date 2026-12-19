import { describe, expect, it } from 'vitest'
import { getTodayClasses, groupClasses, type TimetableCourseRef } from '../api'

const course: TimetableCourseRef = {
  code: 'TEST101', title: 'Test course', type: 'Theory', faculty: '', room: '', slot: 'A',
}

describe('schedule grouping', () => {
  it('merges adjacent periods while preserving their individual times', () => {
    const groups = groupClasses(getTodayClasses(1, [course], { 1: ['A', 'A', 'B', 'A'] }))
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ timeSlot: '08:00–09:40', count: 2 })
    expect(groups[1]).toMatchObject({ timeSlot: '10:40–11:30', period: 4, count: 1 })
  })

  it('matches mixed lab slots without claiming theory periods or replacing the first match', () => {
    const lab = { ...course, code: 'LAB', slot: 'A + P1 + L2' }
    const other = { ...course, code: 'OTHER', slot: 'AB' }
    const periods = getTodayClasses(1, [lab, course, other], { 1: [' b ', 'P1', 'A', 'L2', 'F', 'P2'] })
    expect(periods.map(p => p.course?.code)).toEqual(['OTHER', 'LAB', 'TEST101', 'LAB', undefined])
  })

  it('does not bridge an unregistered practical period', () => {
    const groups = groupClasses(getTodayClasses(1, [course], { 1: ['A', 'P1', 'A'] }))
    expect(groups.map(group => group.count)).toEqual([1, 1])
    expect(groups.map(group => group.period)).toEqual([1, 3])
  })
})

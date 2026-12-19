import { describe, expect, it } from 'vitest'
import { attendancePlan, attnClass, overallPct } from '../attendance'

const course = (conducted: number, absent: number) => ({
  conducted, absent, percent: 100 * (conducted - absent) / conducted,
})

describe('attendance shown on Home and Attendance', () => {
  it('distinguishes the 75% boundary from missing and failing grades', () => {
    expect([null, NaN, 0, 74.99, 75, 100].map(attnClass))
      .toEqual(['unknown', 'unknown', 'danger', 'danger', 'ok', 'ok'])
  })

  it('weights published percentages by hours and falls back to a mean without hours', () => {
    expect(overallPct([])).toBeNull()
    expect(overallPct([course(30, 9), course(10, 0)])).toBe(77.5)
    expect(overallPct([{ conducted: 0, percent: 60 }, { conducted: 0, percent: 90 }])).toBe(75)
    expect(overallPct([{ conducted: 3, percent: 66.67 }])).toBeCloseTo(66.67)
  })

  it('uses the same advice before and after planned absences', () => {
    expect(attendancePlan(course(25, 8), 0, 7)).toMatchObject({ projectedPct: 68, recoveryPct: 75, need: 7, safe: 0 })
    expect(attendancePlan(course(30, 9), 0, 4)?.recoveryPct).toBeCloseTo(73.529, 2)
    expect(attendancePlan(course(40, 8))).toMatchObject({ safe: 2, need: 0 })
    expect(attendancePlan(course(30, 6), 2)).toMatchObject({ projectedPct: 75, safe: 0, need: 0 })
    expect(attendancePlan(course(30, 6), 3)?.need).toBe(3)
  })

  it('withholds advice for missing, impossible or contradictory hours', () => {
    expect(attendancePlan({ conducted: 0, absent: 0, percent: 80 })).toBeNull()
    expect(attendancePlan(course(10, 11))).toBeNull()
    expect(attendancePlan({ conducted: 25, absent: 0, percent: 68 })).toBeNull()
    expect(attendancePlan(course(25, 8), -1)).toBeNull()
    expect(attendancePlan(course(25, 8), 1, 0.5)).toBeNull()
  })

  it('finds the first safe recovery and the last safe absence for every count through 100 hours', () => {
    for (let total = 1; total <= 100; total++) {
      for (let present = 0; present <= total; present++) {
        const { need, safe } = attendancePlan(course(total, total - present))!
        const meets = (attend: number, miss: number) => (present + attend) / (total + attend + miss) >= 0.75
        expect(meets(need, 0)).toBe(true)
        if (need) expect(meets(need - 1, 0)).toBe(false)
        if (safe) expect(meets(0, safe)).toBe(true)
        expect(meets(0, safe + 1)).toBe(false)
      }
    }
  })
})

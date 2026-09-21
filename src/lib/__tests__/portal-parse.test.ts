// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import {
  parsePortalAttendance,
  parsePortalGrades,
  parsePortalMarkDetails,
  parsePortalMarks,
} from '../adapters/portalParse'

// Shapes mirror live Student Portal tables (Sep 2026); every value fictitious.
const ATTENDANCE_HTML = `<html><body>
<table><tbody>
<tr><td>Code</td><td>Description</td><td>Max. hours</td><td>Att. hours</td><td>Absent hours</td><td>Total Percentage</td></tr>
<tr><td>99XXX101T</td><td>Sample Theory</td><td>25</td><td>17</td><td>8</td><td>68.00</td></tr>
<tr><td>99XXX102J</td><td>Sample Lab</td><td>30</td><td>30</td><td>0</td><td>100.00</td></tr>
</tbody></table>
<table><tbody>
<tr><td>Month / Year</td><td>Present</td><td>Absent</td></tr>
<tr><td>Jul-2026</td><td>38</td><td>9</td></tr>
<tr><td>Aug-2026</td><td>40</td><td>2</td></tr>
</tbody></table>
</body></html>`

const MARKS_HTML = `<html><body>
<table><tbody>
<tr><td>Code</td><td>Description</td><td>Mark / Max. Mark</td><td></td></tr>
<tr><td>99XXX101T</td><td>Sample Theory</td><td>4.00 / 5.00</td><td>View Details</td></tr>
<tr><td>99XXX103T</td><td>Another Course</td><td>1.50 / 15.00</td><td>View Details</td></tr>
</tbody></table>
</body></html>`

const DETAILS_HTML = `<html><body>
<table><thead><tr><th>Entered on</th><th>Component</th><th>Mark / Max. Mark</th></tr></thead>
<tbody>
<tr><td>30/Aug/2026</td><td>FT-I</td><td>4.00 / 5.00</td></tr>
<tr><td>12/Sep/2026</td><td>FT-II</td><td>8.50 / 10.00</td></tr>
</tbody></table>
</body></html>`

const GRADES_HTML = `<html><body>
<table><tbody>
<tr><td>Semester</td><td>Month / Year</td><td>Code</td><td>Description</td><td>Credit</td><td>Grade</td></tr>
<tr><td>1</td><td>DEC/2024</td><td>99XXX101T</td><td>Sample Theory</td><td>3</td><td>B+</td></tr>
<tr><td>1</td><td>DEC/2024</td><td>99XXX102J</td><td>Sample Lab</td><td>4</td><td>O</td></tr>
</tbody></table>
<table><tbody>
<tr><td>Credits Registered</td><td>89</td></tr>
<tr><td>Credits Earned</td><td>89</td></tr>
<tr><td>Credits Required</td><td>163</td></tr>
</tbody></table>
</body></html>`

describe('portal parsers (observed shapes)', () => {
  it('parses attendance courses with exact percentages', () => {
    const result = parsePortalAttendance(ATTENDANCE_HTML)
    expect(result.courses).toHaveLength(2)
    expect(result.courses[0]).toMatchObject({ code: '99XXX101T', title: 'Sample Theory' })
    expect(result.courses[0]?.percent.raw).toBe('68.00')
    expect(result.courses[0]?.percent.numeric).toBeCloseTo(68, 6)
    expect(result.courses[1]?.absentHours.raw).toBe('0')
  })

  it('parses monthly present/absent aggregates', () => {
    const result = parsePortalAttendance(ATTENDANCE_HTML)
    expect(result.months).toHaveLength(2)
    expect(result.months[0]).toMatchObject({ monthYear: 'Jul-2026' })
    expect(result.months[0]?.present.raw).toBe('38')
  })

  it('parses marks overview pairs exactly', () => {
    const marks = parsePortalMarks(MARKS_HTML)
    expect(marks).toHaveLength(2)
    expect(marks[0]?.scored.raw).toBe('4.00')
    expect(marks[0]?.max.raw).toBe('5.00')
    expect(marks[1]?.scored.raw).toBe('1.50')
  })

  it('parses per-test breakdowns with entry dates', () => {
    const components = parsePortalMarkDetails(DETAILS_HTML)
    expect(components).toHaveLength(2)
    expect(components[0]).toMatchObject({ enteredOn: '30/Aug/2026', component: 'FT-I' })
    expect(components[1]?.scored.raw).toBe('8.50')
  })

  it('parses grade history and credit summary', () => {
    const summary = parsePortalGrades(GRADES_HTML)
    expect(summary.grades).toHaveLength(2)
    expect(summary.grades[0]).toMatchObject({ code: '99XXX101T', grade: 'B+' })
    expect(summary.creditsRegistered.raw).toBe('89')
    expect(summary.creditsEarned.raw).toBe('89')
    expect(summary.creditsRequired.raw).toBe('163')
  })

  it('returns empties (never zeros) on missing tables', () => {
    expect(parsePortalAttendance('<html></html>')).toEqual({ courses: [], months: [] })
    expect(parsePortalMarks('<html></html>')).toEqual([])
    expect(parsePortalMarkDetails('<html></html>')).toEqual([])
  })
})

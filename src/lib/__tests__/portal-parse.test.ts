// @vitest-environment happy-dom
import { portalAttendanceToCourses, portalMarksToInternalMarks } from '../sync/portalSync'
import { describe, expect, it } from 'vitest'
import {
  extractPortalHiddenFields,
  extractPortalReportTarget,
  extractPortalTemplateOptions,
  parsePortalAttendance,
  parsePortalCalendar,
  parsePortalCourseStatus,
  parsePortalExamTimeTable,
  parsePortalGradeScale,
  parsePortalGrades,
  parsePortalMarkDetails,
  parsePortalMarks,
  portalReportIsEmpty,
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

  it('uses attended hours when absences are blank', () => {
    const report = parsePortalAttendance(ATTENDANCE_HTML.replace('<td>8</td>', '<td></td>'))
    expect(portalAttendanceToCourses(report, {})[0]).toMatchObject({ conducted: 25, absent: 8, percent: 68 })
  })

  it('distinguishes missing percentages from published zeroes', () => {
    const html = ATTENDANCE_HTML.replace('68.00', '—').replace('100.00', '0%')
    expect(portalAttendanceToCourses(parsePortalAttendance(html), {}).map(c => c.percent)).toEqual([0])
  })

  it('parses monthly present/absent aggregates', () => {
    const result = parsePortalAttendance(ATTENDANCE_HTML)
    expect(result.months).toHaveLength(2)
    expect(result.months[0]).toMatchObject({ monthYear: 'Jul-2026' })
    expect(result.months[0]?.present.raw).toBe('38')
  })

  it('keeps a real zero without treating unpublished marks as zero', () => {
    const html = MARKS_HTML.replace('4.00 / 5.00', '— / 5.00').replace('1.50 / 15.00', '0 / 15.00')
    expect(portalMarksToInternalMarks(parsePortalMarks(html))).toEqual([
      { courseCode: '99XXX103T', test: 'Total', max: 15, scored: 0 },
    ])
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

const CALENDAR_HTML = `<html><body>
<div class="ac-stats-row">
  <div class="ac-stat-card s-work"><div class="ac-num">93</div><div class="ac-lbl">No. of Working days</div></div>
  <div class="ac-stat-card s-hol"><div class="ac-num">47</div><div class="ac-lbl">No. of Holidays</div></div>
  <div class="ac-stat-card s-total"><div class="ac-num">140</div><div class="ac-lbl">Total days</div></div>
</div>
<table class="ac-table"><thead><tr><th>DATE</th><th>DAY</th><th>STATUS</th><th>WEEK</th><th>DAY ORDER</th><th>REMARKS</th></tr></thead>
<tbody>
<tr class="ac-tr"><td class="ac-td" data-date="21-07-2026">21-07-2026</td><td class="ac-td">Tuesday</td><td class="ac-td"><span class="ac-badge ac-badge-work">Working day</span></td><td class="ac-td"><span class="ac-week-chip">Wk 1</span></td><td class="ac-td"><span class="ac-day-chip">Day 1</span></td><td class="ac-td">-</td></tr>
<tr class="ac-tr"><td class="ac-td" data-date="25-07-2026">25-07-2026</td><td class="ac-td">Saturday</td><td class="ac-td"><span class="ac-badge ac-badge-hol">Holiday</span></td><td class="ac-td"><span class="ac-week-chip">Wk 0</span></td><td class="ac-td">-</td><td class="ac-td">Saturday</td></tr>
</tbody></table>
</body></html>`

const CALENDAR_FORM_HTML = `<html><body>
<form id="AcademicCalenderDetails">
<input type="hidden" id="hdnCurrentAcademicYearId" name="hdnCurrentAcademicYearId" value="26" />
<select id="selTemplate" name="selTemplate">
<option value="1" data-fromdate="21-07-2026" data-todate="07-12-2026">FET Template</option>
<option value="3" data-fromdate="21-07-2026" data-todate="20-12-2026">SAID Template</option>
</select>
<input type="hidden" id="hdnDayOrderTemplateId" name="hdnDayOrderTemplateId" />
<input type="hidden" id="hdnFromDate" name="hdnFromDate" />
<input type="hidden" id="hdnToDate" name="hdnToDate" />
</form>
<script>var url = "../../students/report/AcademicCalenderDetailsInner.jsp";</script>
</body></html>`

const COURSE_STATUS_HTML = `<html><body>
<table><thead><tr><th>Course Category</th><th>Code</th><th>Description</th><th>Credit</th><th>Grade</th><th>Completed Month &amp; Year</th><th>No. of Attempts</th></tr></thead>
<tbody>
<tr><td>Basic Science Courses (B)</td><td>99XXX101T</td><td>Sample Theory</td><td>4</td><td>C</td><td>DEC-2024</td><td>1</td></tr>
</tbody></table>
<table><thead><tr><th>Course Category</th><th>Required Credits</th><th>Acquired Credits</th></tr></thead>
<tbody>
<tr><td>Basic Science Courses (B)</td><td>32</td><td>28</td></tr>
</tbody></table>
</body></html>`

const EXAM_TT_HTML = `<html><body>
<table><thead><tr><th>Sem/Year/Trim</th><th>Subject Code</th><th>Subject Description</th><th>Date &amp; Session</th><th>Hall No.</th><th>Seat No.</th></tr></thead>
<tbody>
<tr><td>5</td><td>99XXX101T</td><td>Sample Theory</td><td>10-12-2026 FN</td><td>H3</td><td>42</td></tr>
</tbody></table>
</body></html>`

const GRADE_SCALE_HTML = `<html><body>
<table><thead><tr><th>Grade</th><th>Min.%</th><th>Max%.</th><th>Result</th></tr></thead>
<tbody>
<tr><td>O</td><td>91.00</td><td>100.00</td><td>PASS</td></tr>
<tr><td>RA</td><td>0.00</td><td>0.00</td><td>FAIL</td></tr>
</tbody></table>
</body></html>`

describe('portal calendar + course status + exam timetable', () => {
  it('parses dated calendar rows with day orders', () => {
    const { days, stats } = parsePortalCalendar(CALENDAR_HTML)
    expect(days).toHaveLength(2)
    expect(days[0]).toMatchObject({ date: '21-07-2026', isoDate: '2026-07-21', weekday: 'Tuesday', workingDay: true, dayOrder: 1 })
    expect(days[1]).toMatchObject({ date: '25-07-2026', workingDay: false, dayOrder: null, remarks: 'Saturday' })
    expect(stats?.workingDays.raw).toBe('93')
    expect(stats?.holidays.raw).toBe('47')
    expect(stats?.totalDays.raw).toBe('140')
  })

  it('discovers calendar form fields and template options dynamically', () => {
    expect(extractPortalHiddenFields(CALENDAR_FORM_HTML)).toMatchObject({
      hdnCurrentAcademicYearId: '26',
      hdnDayOrderTemplateId: '',
      hdnFromDate: '',
      hdnToDate: '',
    })
    const templates = extractPortalTemplateOptions(CALENDAR_FORM_HTML)
    expect(templates).toHaveLength(2)
    expect(templates[0]).toMatchObject({ id: '1', label: 'FET Template', fromDate: '21-07-2026', toDate: '07-12-2026' })
    expect(extractPortalReportTarget(CALENDAR_FORM_HTML)).toBe('../../students/report/AcademicCalenderDetailsInner.jsp')
  })

  it('parses course status rows and category credits', () => {
    const status = parsePortalCourseStatus(COURSE_STATUS_HTML)
    expect(status.courses).toHaveLength(1)
    expect(status.courses[0]).toMatchObject({ code: '99XXX101T', grade: 'C', completedMonthYear: 'DEC-2024' })
    expect(status.courses[0]?.attempts.raw).toBe('1')
    expect(status.categories).toHaveLength(1)
    expect(status.categories[0]).toMatchObject({ category: 'Basic Science Courses (B)' })
    expect(status.categories[0]?.requiredCredits.raw).toBe('32')
    expect(status.categories[0]?.acquiredCredits.raw).toBe('28')
  })

  it('parses exam time table slots', () => {
    const slots = parsePortalExamTimeTable(EXAM_TT_HTML)
    expect(slots).toHaveLength(1)
    expect(slots[0]).toMatchObject({ subjectCode: '99XXX101T', dateSession: '10-12-2026 FN', hallNo: 'H3', seatNo: '42' })
  })

  it('parses the grading scale bands', () => {
    const bands = parsePortalGradeScale(GRADE_SCALE_HTML)
    expect(bands).toHaveLength(2)
    expect(bands[0]).toMatchObject({ grade: 'O', result: 'PASS' })
    expect(bands[0]?.minPercent.raw).toBe('91.00')
  })

  it('detects portal empty placeholders without mistaking them for data', () => {
    expect(portalReportIsEmpty('<html><body>No Record found.</body></html>')).toBe(true)
    expect(portalReportIsEmpty('<html><body>No data available in table</body></html>')).toBe(true)
    expect(portalReportIsEmpty('<html><body>No subjects found</body></html>')).toBe(true)
    expect(portalReportIsEmpty('<html><body>No online results found...</body></html>')).toBe(true)
    expect(portalReportIsEmpty('<html><body>No Time Table Found..!</body></html>')).toBe(true)
    expect(portalReportIsEmpty(CALENDAR_HTML)).toBe(false)
  })
})

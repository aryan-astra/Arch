import { expect, it } from 'vitest'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { portalContentUrl } = require('../portal.cjs')
it('accepts the actual exam timetable loader declared by Portal form 126', () => {
  expect(portalContentUrl('../../students/transaction/StudentExamTimeTable.jsp')).toBe('https://sp.srmist.edu.in/srmiststudentportal/students/transaction/StudentExamTimeTable.jsp')
})
it('retains the read-only report allowlist and rejects other transactions or origins', () => {
  expect(portalContentUrl('../../students/report/Attendance.jsp')).toContain('/students/report/Attendance.jsp')
  expect(portalContentUrl('../../students/transaction/Delete.jsp')).toBeNull()
  expect(portalContentUrl('https://example.test/students/report/Attendance.jsp')).toBeNull()
  expect(portalContentUrl('../../students/report/Attendance.jsp?target=secret')).toBeNull()
})

// API client — fetches real data from academia.srmist.edu.in via Vite proxy
// Proxy strips /api prefix and forwards to the target with session cookies

import { SLOT_TIMES } from '../data/real-data'
import type { AttendanceCourse, InternalMark, StudentInfo } from '../data/real-data'
import { extractPortalHiddenFields, extractPortalTemplateOptions, extractPortalReportTarget } from './adapters/portalParse'

export interface LiveAttendanceResult {
  student: StudentInfo
  attendance: AttendanceCourse[]
  marks: InternalMark[]
  lastUpdated: string
  data?: AttendanceCourse[]
  parserStatus?: 'ok' | 'structure_mismatch'
  hint?: string
}

export interface LiveTimetableResult {
  student: StudentInfo
  courses: AttendanceCourse[]
  lastUpdated: string
}

// Extracts the inner HTML from Zoho Creator's pageSanitizer.sanitize('...') call
function extractInnerHtml(outerHtml: string): string {
  const marker = "pageSanitizer.sanitize('"
  const startIdx = outerHtml.indexOf(marker)
  if (startIdx === -1) return outerHtml
  const contentStart = startIdx + marker.length
  const contentEnd = outerHtml.indexOf("')", contentStart)
  if (contentEnd === -1) return outerHtml
  return outerHtml
    .substring(contentStart, contentEnd)
    // Unescape all JavaScript hex sequences first (e.g. \x3C → <, \x3E → >)
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    // Then handle remaining named escapes
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\\r/g, '')
    .replace(/\\\//g, '/')
    .replace(/\\-/g, '-')
}

function normalizeInfoKey(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(/[:]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function getAdjacentValue(cells: string[], idx: number): string {
  const next = cells[idx + 1] ?? ''
  if (next === ':') return (cells[idx + 2] ?? '').trim()
  return next.trim()
}

function normalizeHeaderText(raw: string): string {
  return raw
    .replace(/\u00a0/g, ' ')
    .replace(/[%():]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function findHeaderIndex(headers: string[], patterns: RegExp[]): number {
  return headers.findIndex((header) => patterns.some((pattern) => pattern.test(header)))
}

function parseCourseCode(cell: Element | null, fallback: string): string {
  const directText = cell?.firstChild?.nodeType === Node.TEXT_NODE
    ? (cell.firstChild.textContent ?? '').trim()
    : ''
  const combined = (directText || fallback || '').trim()
  const codeMatch = combined.toUpperCase().match(/[A-Z0-9]{5,}/)
  return (codeMatch?.[0] ?? combined).trim()
}

// Academia appends the staff ID in parentheses ("Dr. X (103261)") —
// noise for display, so strip the trailing numeric ID.
function stripFacultyId(raw: string): string {
  return raw.replace(/\s*\(\d[\d\s]*\)\s*$/, '').trim()
}

const THEORY_SLOT_TOKEN_PATTERN = /^[A-G](?:\d+)?$/i
const PRACTICAL_SLOT_TOKEN_PATTERN = /^P\d+$/i
const LAB_SLOT_TOKEN_PATTERN = /^L\d+$/i
const SLOT_TOKEN_PATTERN = /^(?:P\d+|L\d+|[A-G](?:\d+)?)$/i

function extractSlotTokens(slotRaw: string): string[] {
  const normalized = slotRaw
    .toUpperCase()
    .replace(/[\u2013\u2014]/g, '-')
    .trim()
  if (!normalized) return []

  const tokens: string[] = []
  const parts = normalized.split(/[^A-Z0-9]+/g).filter(Boolean)
  for (const part of parts) {
    if (
      PRACTICAL_SLOT_TOKEN_PATTERN.test(part) ||
      LAB_SLOT_TOKEN_PATTERN.test(part) ||
      THEORY_SLOT_TOKEN_PATTERN.test(part)
    ) {
      tokens.push(part)
      continue
    }
    // Some tables collapse dual theory slots into one token (e.g., "AB")
    if (/^[A-Z]{2}$/.test(part)) {
      tokens.push(part[0]!, part[1]!)
      continue
    }
    // Fallback for compact alphanumeric blends like "A1B1" without separators.
    if (!/\d/.test(part)) continue
    const compactMatches = part.match(/(?:P\d+|L\d+|[A-Z](?:\d+)?)/g) ?? []
    for (const candidate of compactMatches) {
      if (SLOT_TOKEN_PATTERN.test(candidate)) tokens.push(candidate)
    }
  }
  return tokens
}

// Parses the My_Attendance page HTML (data is embedded in a JS pageSanitizer.sanitize() string)
// Exported for unit testing against sanitized fixtures (see src/lib/__fixtures__).
export function parseAttendancePage(html: string): LiveAttendanceResult {
  // A dead/expired Academia session serves the bare Zoho app shell (no data
  // payload, no login form) with HTTP 200. That is a session failure, not an
  // empty term and not a parser drift — surface it so the UI can route to
  // sign-in instead of showing zeros.
  if (
    !html.includes('pageSanitizer.sanitize(') &&
    /creatorapp\.zoho\.com|appmanifest\.json|zc_child|ZOHO\.CREATOR/i.test(html)
  ) {
    throw new SessionExpiredError('attendance_shell_without_payload')
  }
  const innerHtml = extractInnerHtml(html)
  const parser = new DOMParser()
  const doc = parser.parseFromString(innerHtml, 'text/html')

  // Find tables by their header content rather than relying on fragile indices
  const allTables = Array.from(doc.querySelectorAll('table'))

  const attendance: AttendanceCourse[] = []
  const marks: InternalMark[] = []
  const student: StudentInfo = {
    name: '', regNo: '', program: '', department: '',
    batch: 0, section: '', semester: 0,
    mobile: '', advisorName: '', advisorEmail: '', advisorPhone: '',
    academicAdvisorName: '', academicAdvisorEmail: '', academicAdvisorPhone: '',
    academicYear: '', enrollmentDate: '',
  }

  // Find student info table: contains "Registration Number:"
  const infoTable = allTables.find(t =>
    t.textContent?.includes('Registration Number:')
  )
  if (infoTable) {
    Array.from(infoTable.querySelectorAll('tr')).forEach(row => {
      const cells = Array.from(row.querySelectorAll('td'))
        .map(c => c.textContent?.replace(/\s+/g, ' ').trim() ?? '')
      for (let i = 0; i < cells.length; i++) {
        const key = normalizeInfoKey(cells[i] ?? '')
        if (!key) continue
        const value = getAdjacentValue(cells, i)
        if (!value) continue

        if (key.includes('registration number')) student.regNo = value
        if (key === 'name') student.name = value
        if (key.includes('program')) student.program = value
        if (key.includes('department')) student.department = value
        if (key.includes('section')) student.section = value
        if (key.includes('semester')) student.semester = parseInt(value, 10) || student.semester
        if (key === 'batch') student.batch = parseInt(value, 10) || student.batch
        if (key.includes('mobile')) student.mobile = value.replace(/\s+/g, '')
        if (key.includes('academic year') || key.includes('academic years')) student.academicYear = value

        if (key.includes('enrollment') || key === 'doe') {
          const parts = value.split('/').map(p => p.trim()).filter(Boolean)
          student.enrollmentDate = parts.length > 1 ? parts[parts.length - 1] ?? value : value
        }
      }
    })
  }

  // Find attendance table: SRM historically shipped both "Hours Conducted" and
  // "Hours Absent" columns alongside "Attn %", but a portal change (~May 2026)
  // HTML-comments out the conducted/absent columns leaving only "Attn %".
  // Accept either schema by keying on Course Code + Attn header presence.
  const attendanceTable = allTables.find(t => {
    const header = t.querySelector('tr')
    const txt = header?.textContent ?? ''
    return /Course\s*Code/i.test(txt) && /(Attn|Attendance)\s*%?/i.test(txt)
  })
  if (attendanceTable) {
    const rows = Array.from(attendanceTable.querySelectorAll('tr'))
    const headerCells = Array.from(rows[0]?.querySelectorAll('th, td') ?? [])
      .map((cell) => normalizeHeaderText(cell.textContent ?? ''))
    const firstDataRow = rows.slice(1).find((row) => row.querySelectorAll('td').length > 0)
    const fallbackLastIdx = Math.max(0, (firstDataRow?.querySelectorAll('td').length ?? 9) - 1)

    const codeIdx = findHeaderIndex(headerCells, [/course\s*code/, /^code$/]) >= 0 ? findHeaderIndex(headerCells, [/course\s*code/, /^code$/]) : 0
    const titleIdx = findHeaderIndex(headerCells, [/course\s*title/, /subject/, /course\s*name/]) >= 0 ? findHeaderIndex(headerCells, [/course\s*title/, /subject/, /course\s*name/]) : 1
    const typeIdx = findHeaderIndex(headerCells, [/category/, /course\s*type/, /^type$/, /component/]) >= 0 ? findHeaderIndex(headerCells, [/category/, /course\s*type/, /^type$/, /component/]) : 2
    const facultyIdx = findHeaderIndex(headerCells, [/faculty/, /staff/, /teacher/]) >= 0 ? findHeaderIndex(headerCells, [/faculty/, /staff/, /teacher/]) : 3
    const slotIdx = findHeaderIndex(headerCells, [/slot/, /period/, /timing/, /hour/]) >= 0 ? findHeaderIndex(headerCells, [/slot/, /period/, /timing/, /hour/]) : 4
    const roomIdx = findHeaderIndex(headerCells, [/room/, /venue/, /classroom/]) >= 0 ? findHeaderIndex(headerCells, [/room/, /venue/, /classroom/]) : 5
    const conductedIdx = findHeaderIndex(headerCells, [/hours?\s*conducted/, /classes?\s*conducted/, /conducted/])
    const absentIdx = findHeaderIndex(headerCells, [/hours?\s*absent/, /classes?\s*absent/, /absent/])
    const pctIdx = findHeaderIndex(headerCells, [/attn/, /attendance/, /percent/, /%/]) >= 0 ? findHeaderIndex(headerCells, [/attn/, /attendance/, /percent/, /%/]) : Math.min(8, fallbackLastIdx)

    const rowsToParse = rows.slice(1)
    rowsToParse.forEach(row => {
      const cells = Array.from(row.querySelectorAll('td'))
      if (cells.length === 0) return

      const valueAt = (idx: number): string => (
        idx >= 0 && idx < cells.length
          ? (cells[idx]?.textContent?.replace(/\s+/g, ' ').trim() ?? '')
          : ''
      )

      const code = parseCourseCode(cells[codeIdx] ?? null, valueAt(codeIdx))
      const title = valueAt(titleIdx)
      const courseType = valueAt(typeIdx) || 'Theory'
      const normalizedCourseType = courseType.toLowerCase()
      const faculty = stripFacultyId(valueAt(facultyIdx))
      const slot = valueAt(slotIdx)
      const room = valueAt(roomIdx)
      const conducted = parseInt(valueAt(conductedIdx), 10) || 0
      const absent = parseInt(valueAt(absentIdx), 10) || 0
      const pctRaw = valueAt(pctIdx).match(/-?\d+(?:\.\d+)?/)?.[0]
      if (pctRaw === undefined) return
      const pct = parseFloat(pctRaw)

      const slotTokens = extractSlotTokens(slot)
      const inferredPractical = /\bpractical\b/i.test(normalizedCourseType) || slotTokens.some((token) => /^P\d+$/.test(token) || /^L\d+$/.test(token))

      if (code && code.length > 3) {
        // SRM's current HTML revision comments out the "Hours Absent" column,
        // so absent always parses as 0. Derive it from the server-reported
        // percentage and conducted hours so all downstream calculations
        // (guidance, badges, overallPct) are correct.
        const derivedAbsent = (absent === 0 && pct < 100 && conducted > 0)
          ? Math.round(conducted * (1 - pct / 100))
          : absent
        attendance.push({
          code,
          title,
          type: inferredPractical ? 'Practical' : 'Theory',
          faculty,
          slot,
          room,
          conducted,
          absent: derivedAbsent,
          percent: pct,
          credit: 0,
          category: courseType,
        })
      }
    })
  }

  // Find marks table: header has "Test Performance"
  const marksTable = allTables.find(t => {
    const header = t.querySelector('tr')
    return header?.textContent?.includes('Test Performance')
  })
  if (marksTable) {
    const rows = Array.from(marksTable.querySelectorAll('tr')).slice(1)
    rows.forEach(row => {
      const cells = row.querySelectorAll('td')
      if (cells.length < 3) return
      const code = cells[0]?.textContent?.trim() ?? ''
      const marksCell = cells[2]
      if (!marksCell || !code) return
      // Each test is a nested td with <strong>FT-I/5.00</strong><br>scored
      marksCell.querySelectorAll('td').forEach(entry => {
        const strong = entry.querySelector('strong')
        if (!strong) return
        const labelText = strong.textContent?.trim() ?? ''
        const [test, maxStr] = labelText.split('/')
        const max = parseFloat(maxStr ?? '0')
        // The scored value is the text node after the <strong> (and after <br>)
        const allText = entry.textContent?.trim() ?? ''
        const scoredStr = allText.replace(labelText, '').trim()
        const scored = parseFloat(scoredStr)
        if (test && !isNaN(max) && !isNaN(scored)) {
          marks.push({ courseCode: code, test, max, scored })
        }
      })
    })
  }

  // If we couldn't parse the student name, something went wrong
  if (!student.name && !student.regNo) {
    throw new Error('Could not parse attendance page — HTML structure may have changed')
  }

  return {
    student,
    attendance,
    marks,
    lastUpdated: new Date().toISOString(),
  }
}

function validateAttendanceResult(result: unknown): boolean {
  if (!result || !Array.isArray(result)) return false
  if (result.length === 0) return true
  const first = result[0] as { courseCode?: unknown; attended?: unknown; total?: unknown }
  return (
    typeof first.courseCode === 'string' &&
    first.courseCode.length > 0 &&
    typeof first.attended === 'number' &&
    typeof first.total === 'number'
  )
}

// Session token stored after login
let _sessionToken: string | null = null
type SessionPersistence = 'session' | 'local'

export function setSessionToken(token: string | null, persistence: SessionPersistence = 'session') {
  if (token !== _sessionToken) menuCache = null
  _sessionToken = token
  if (token) {
    if (persistence === 'local') {
      localStorage.setItem('academia.token', token)
      sessionStorage.removeItem('academia.token')
    } else {
      sessionStorage.setItem('academia.token', token)
      localStorage.removeItem('academia.token')
    }
  } else {
    sessionStorage.removeItem('academia.token')
    localStorage.removeItem('academia.token')
  }
}

export function getSessionToken(): string | null {
  if (_sessionToken) return _sessionToken
  const t = sessionStorage.getItem('academia.token') || localStorage.getItem('academia.token')
  if (t) _sessionToken = t
  return t
}

type AuthFailurePayload = {
  error?: string
  reason?: string
  valid?: boolean
}

async function readAuthFailure(resp: Response, fallbackMessage = 'Session expired — please log in again'): Promise<{ message: string; reason: string }> {
  let payload: AuthFailurePayload = {}
  try {
    payload = await resp.clone().json() as AuthFailurePayload
  } catch {
    payload = {}
  }
  return {
    message: payload.error || fallbackMessage,
    reason: typeof payload.reason === 'string' && payload.reason.trim() ? payload.reason.trim() : 'session_missing',
  }
}

async function throwIfUnauthorized(resp: Response, fallbackMessage?: string): Promise<void> {
  if (resp.status !== 401) return
  const failure = await readAuthFailure(resp, fallbackMessage)
  throw new Error(`${failure.message} [${failure.reason}]`)
}

// Phase 9C: Session-expired detector. The upstream proxy returns 200 with a
// login-form / block-sessions HTML body when the JSESSIONID has lapsed.
// We surface that as a typed error so the UI can route back to login.
export class SessionExpiredError extends Error {
  reason: string
  constructor(reason = 'session_expired') {
    super('Session expired — please log in again')
    this.name = 'SessionExpiredError'
    this.reason = reason
  }
}

const SESSION_EXPIRED_MARKERS = [
  /id=["']loginform["']/i,
  /signin\/v2\/identifier/i,
  /preannouncement\/block-sessions/i,
  /accounts\.zoho\.com\/signin/i,
  /name=["']LOGIN_ID["'][^>]*type=["']email["']/i,
]

function assertNotLoggedOutHtml(html: string): void {
  if (!html || html.length < 32) return
  // The portal serves a tiny snippet (< 32 chars is almost always empty), and
  // the real attendance/timetable pages embed pageSanitizer.sanitize('...').
  // If the response contains a login-form marker AND lacks the sanitizer call,
  // treat it as a session-expired redirect.
  if (html.includes("pageSanitizer.sanitize(")) return
  for (const marker of SESSION_EXPIRED_MARKERS) {
    if (marker.test(html)) {
      throw new SessionExpiredError()
    }
  }
}

export async function loginUser(
  email: string,
  password: string,
  opts?: { trusted?: boolean; signal?: AbortSignal }
): Promise<{ success: boolean; error?: string; sessionTerminated?: boolean }> {
  // P1: exponential backoff for transient network errors. Definitive failures
  // (4xx, explicit error from server) short-circuit immediately.
  const BACKOFFS_MS = [0, 700, 1400, 2800]
  let lastErr = ''
  for (let attempt = 0; attempt < BACKOFFS_MS.length; attempt++) {
    if (BACKOFFS_MS[attempt]) {
      await new Promise((r) => setTimeout(r, BACKOFFS_MS[attempt]))
    }
    if (opts?.signal?.aborted) {
      return { success: false, error: 'Login cancelled' }
    }
    try {
      const resp = await fetch('/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, trusted: Boolean(opts?.trusted) }),
        signal: opts?.signal,
      })
      let data: { success?: boolean; sessionToken?: string; error?: string; sessionTerminated?: boolean } = {}
      try { data = await resp.json() } catch { /* non-JSON body */ }
      if (data.success && data.sessionToken) {
        setSessionToken(data.sessionToken, opts?.trusted ? 'local' : 'session')
        return { success: true, sessionTerminated: Boolean(data.sessionTerminated) }
      }
      // 4xx or explicit error => do not retry.
      if (resp.status >= 400 && resp.status < 500) {
        return { success: false, error: data.error || 'Login failed' }
      }
      lastErr = data.error || `Server returned ${resp.status}`
      // 5xx: fall through to retry.
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') {
        return { success: false, error: 'Login cancelled' }
      }
      lastErr = 'Network error — is the server running?'
    }
  }
  return { success: false, error: lastErr || 'Login failed after multiple attempts' }
}

export async function logoutUser() {
  const token = getSessionToken()
  if (token) {
    try {
      await fetch('/auth/logout', {
        method: 'POST',
        headers: { 'X-Session-Token': token },
      })
    } catch { /* ignore */ }
  }
  setSessionToken(null)
}

// Silent re-login using credentials persisted in the WebCrypto-backed vault.
// Returns true when a fresh session token is acquired. Designed to be invoked
// transparently when an in-flight request throws SessionExpiredError (Academia
// kicks the user out because of its 2-concurrent-session cap, or the upstream
// cookies aged out).
//
// In-flight de-duplication: many parallel fetches can hit SessionExpiredError
// at once; only one re-auth attempt should fire, with others awaiting its
// result.
let autoReloginInFlight: Promise<boolean> | null = null

export function tryAutoRelogin(): Promise<boolean> {
  if (autoReloginInFlight) return autoReloginInFlight
  autoReloginInFlight = (async () => {
    try {
      const { loadCredentials, isAutoReloginOptedIn } = await import('./credentials')
      if (!isAutoReloginOptedIn()) return false
      const creds = await loadCredentials()
      if (!creds) return false
      const result = await loginUser(creds.email, creds.password, { trusted: true })
      if (result.success) {
        const { persistSessionSnapshot } = await import('./storage')
        persistSessionSnapshot({ email: creds.email, trusted: true, loginAt: Date.now() })
      }
      return result.success
    } catch {
      return false
    } finally {
      // Release the lock after a short cool-down to avoid hammering Zoho if the
      // stored password is stale (will produce repeated 401s otherwise).
      setTimeout(() => { autoReloginInFlight = null }, 1500)
    }
  })()
  return autoReloginInFlight
}

// Fetch real attendance data via auth server proxy
export async function fetchAttendance(): Promise<LiveAttendanceResult> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')

  const resp = await fetch('/proxy/page/My_Attendance', {
    headers: {
      'Accept': 'text/html,application/xhtml+xml',
      'X-Session-Token': token,
    },
  })
  await throwIfUnauthorized(resp)
  // Live recon (Sep 2026): upstream returns 403 "Page inaccessible" for
  // My_Attendance between semesters. Say so plainly instead of "server error".
  if (resp.status === 403) {
    throw new Error('Academia currently denies access to attendance (HTTP 403) — it may be disabled between semesters')
  }
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  const html = await resp.text()
  assertNotLoggedOutHtml(html)
  const parsed = parseAttendancePage(html)
  const fingerprint = parsed.attendance.map((course) => ({
    courseCode: course.code,
    attended: Math.max(0, course.conducted - course.absent),
    total: course.conducted,
  }))
  if (!validateAttendanceResult(fingerprint)) {
    return {
      student: parsed.student,
      attendance: [],
      marks: [],
      lastUpdated: parsed.lastUpdated,
      data: [],
      parserStatus: 'structure_mismatch',
      hint: 'SRM portal layout may have changed',
    }
  }
  return {
    ...parsed,
    parserStatus: 'ok',
  }
}

function parseDayOrderFromWelcome(html: string): number | null {
  const innerHtml = extractInnerHtml(html)
  const text = innerHtml
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/\s+/g, ' ')

  const dateMatch = /Date\s*[:-]?\s*(\d{1,2})\s*[-/]\s*([A-Za-z]{3})\s*[-/]\s*(\d{2,4})/i.exec(text)
  if (!dateMatch) return null
  const monthMap: Record<string, number> = {
    jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
    jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
  }
  const day = parseInt(dateMatch[1] ?? '', 10)
  const month = monthMap[(dateMatch[2] ?? '').toLowerCase()] ?? 0
  const rawYear = parseInt(dateMatch[3] ?? '', 10)
  const year = rawYear < 100 ? 2000 + rawYear : rawYear
  if (!day || !month || !year) return null

  const today = new Date()
  const isToday =
    today.getFullYear() === year &&
    (today.getMonth() + 1) === month &&
    today.getDate() === day
  if (!isToday) return null

  // Only trust day order mention near the top date banner, not any later timetable/planner text.
  const nearDateWindow = text.slice(dateMatch.index, dateMatch.index + 220)
  const m = nearDateWindow.match(/Day\s*Order\s*[:-]?\s*([1-5])/i)
  if (!m) return null
  const parsed = parseInt(m[1] ?? '', 10)
  return Number.isFinite(parsed) ? parsed : null
}

export async function fetchCurrentDayOrder(): Promise<number | null> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/proxy/page/WELCOME', {
    headers: { 'Accept': 'text/html,application/xhtml+xml', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  const html = await resp.text()
  assertNotLoggedOutHtml(html)
  return parseDayOrderFromWelcome(html)
}

function recordFieldValue(record: Record<string, unknown>, keyPattern: RegExp): string {
  for (const [key, value] of Object.entries(record)) {
    if (!keyPattern.test(key)) continue
    if (!value || typeof value !== 'object') continue
    const maybeValue = (value as { FIELDVALUE?: unknown }).FIELDVALUE
    if (typeof maybeValue === 'string' && maybeValue.trim()) return maybeValue.trim()
  }
  return ''
}

export async function fetchProfilePatch(): Promise<Partial<StudentInfo>> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/proxy/form/Student_Address_Details', {
    headers: { 'Accept': 'application/json, text/plain, */*', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)

  const text = await resp.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return {}
  }

  const record = (parsed as { RECORD?: Record<string, unknown> })?.RECORD
  if (!record || typeof record !== 'object') return {}

  return {
    regNo: recordFieldValue(record, /^Registration_Number$/i),
    section: recordFieldValue(record, /^Section$/i),
    mobile: recordFieldValue(record, /^Mobile_Number$/i).replace(/\s+/g, ''),
    academicYear: recordFieldValue(record, /^Academic_Years?$/i),
    enrollmentDate: recordFieldValue(record, /(Enrollment|DOE)/i),
    advisorName: recordFieldValue(record, /(Faculty_)?Advisor(_Name)?$/i),
    advisorEmail: recordFieldValue(record, /(Faculty_)?Advisor.*(Mail|Email)/i),
    advisorPhone: recordFieldValue(record, /(Faculty_)?Advisor.*(Phone|Mobile|Contact)/i),
    academicAdvisorName: recordFieldValue(record, /Academic_Advisor(_Name)?$/i),
    academicAdvisorEmail: recordFieldValue(record, /Academic_Advisor.*(Mail|Email)/i),
    academicAdvisorPhone: recordFieldValue(record, /Academic_Advisor.*(Phone|Mobile|Contact)/i),
  }
}

function parseAdvisorCell(text: string, role: 'faculty' | 'academic'): Partial<StudentInfo> {
  const compact = text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
  const roleLabelText = role === 'faculty' ? 'Faculty Advisor' : 'Academic Advisor'
  const roleIdx = compact.toLowerCase().indexOf(roleLabelText.toLowerCase())
  const beforeRole = roleIdx >= 0 ? compact.slice(0, roleIdx) : compact
  const afterRole = roleIdx >= 0 ? compact.slice(roleIdx + roleLabelText.length) : compact

  const email =
    afterRole.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] ??
    compact.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/)?.[0] ??
    ''
  const phone =
    afterRole.replace(email, ' ').match(/(?<!\d)\d{10}(?!\d)/)?.[0] ??
    compact.match(/(?<!\d)\d{10}(?!\d)/)?.[0] ??
    ''

  let name = beforeRole
    .replace(/\bCounselor\b/gi, '')
    .replace(/[_:|/-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!name) {
    name = compact
      .replace(roleLabelText, '')
      .replace(email, '')
      .replace(phone, '')
      .replace(/\bCounselor\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  if (role === 'faculty') {
    return { advisorName: name, advisorEmail: email, advisorPhone: phone }
  }
  return { academicAdvisorName: name, academicAdvisorEmail: email, academicAdvisorPhone: phone }
}

function parseTimetableProfilePage(html: string): Partial<StudentInfo> {
  const innerHtml = extractInnerHtml(html)
  const parser = new DOMParser()
  const doc = parser.parseFromString(innerHtml, 'text/html')
  const patch: Partial<StudentInfo> = {}

  const infoTable = Array.from(doc.querySelectorAll('table')).find(t =>
    t.textContent?.includes('Registration Number:') && t.textContent?.includes('Program:')
  )

  if (infoTable) {
    Array.from(infoTable.querySelectorAll('tr')).forEach(row => {
      const cells = Array.from(row.querySelectorAll('td'))
        .map(c => c.textContent?.replace(/\s+/g, ' ').trim() ?? '')
      for (let i = 0; i < cells.length; i++) {
        const key = normalizeInfoKey(cells[i] ?? '')
        if (!key) continue
        const value = getAdjacentValue(cells, i)
        if (!value) continue

        if (key.includes('registration number')) patch.regNo = value
        if (key === 'name') patch.name = value
        if (key.includes('program')) patch.program = value
        if (key.includes('department')) patch.department = value
        if (key.includes('mobile')) patch.mobile = value.replace(/\s+/g, '')
        if (key.includes('semester')) patch.semester = parseInt(value, 10) || patch.semester
        if (key === 'batch') patch.batch = parseInt(value, 10) || patch.batch
      }
    })
  }

  if (patch.department) {
    const sectionMatch = patch.department.match(/\(([A-Za-z0-9]+)\s*Section\)/i)
    if (sectionMatch?.[1]) patch.section = sectionMatch[1].trim()
    patch.department = patch.department
      .replace(/\([^()]*section\)/ig, '')
      .replace(/\s*-\s*$/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  }

  const pageText = doc.body.textContent?.replace(/\s+/g, ' ') ?? ''
  const ay = pageText.match(/AY\s*20\d{2}\s*[- ]\s*\d{2}\s*[A-Z]+/i)?.[0]
  if (ay) patch.academicYear = ay.replace(/\s+/g, ' ').trim()

  const counselorRow = Array.from(doc.querySelectorAll('tr')).find(tr =>
    /counselor/i.test(tr.querySelector('td')?.textContent ?? '')
  )
  if (counselorRow) {
    const cells = Array.from(counselorRow.querySelectorAll('td'))
      .map(td => td.textContent?.replace(/\s+/g, ' ').trim() ?? '')
      .filter(Boolean)
    if (cells[1]) Object.assign(patch, parseAdvisorCell(cells[1], 'faculty'))
    if (cells[2]) Object.assign(patch, parseAdvisorCell(cells[2], 'academic'))
  }

  Array.from(doc.querySelectorAll('td')).forEach(td => {
    const text = td.textContent?.replace(/\s+/g, ' ').trim() ?? ''
    if (!text) return
    if ((!patch.advisorName || !patch.advisorEmail || !patch.advisorPhone) && text.includes('Faculty Advisor')) {
      Object.assign(patch, parseAdvisorCell(text, 'faculty'))
    }
    if ((!patch.academicAdvisorName || !patch.academicAdvisorEmail || !patch.academicAdvisorPhone) && text.includes('Academic Advisor')) {
      Object.assign(patch, parseAdvisorCell(text, 'academic'))
    }
  })

  return patch
}

type TimetableCourseMetadata = {
  creditsByCode: Record<string, number>
  slotByCourseKey: Record<string, string>
  courses: RegisteredCourse[]
}

// A course the student is registered for, as published on the SRM timetable
// page. This is the course list that must exist even when attendance is
// unavailable — a course never depends on attendance data.
export interface RegisteredCourse {
  code: string
  title: string
  type: 'Theory' | 'Practical'
  faculty: string
  slot: string
  room: string
  credit: number
  category: string
  academicYear: string
}

function findCourseTable(doc: Document): HTMLTableElement | null {
  const preferred = doc.querySelector('table.course_tbl')
  if (preferred) return preferred as HTMLTableElement
  // Structural fallback: any table whose header row names the academic columns.
  for (const table of Array.from(doc.querySelectorAll('table'))) {
    const header = Array.from(table.querySelectorAll('tr')[0]?.querySelectorAll('th, td') ?? [])
      .map(cell => normalizeHeaderText(cell.textContent ?? ''))
    if (header.includes('course code') && header.includes('slot')) return table as HTMLTableElement
  }
  return null
}

function parseTimetableCourseMetadata(html: string): TimetableCourseMetadata {
  const innerHtml = extractInnerHtml(html)
  const creditsByCode: Record<string, number> = {}
  const slotByCourseKey: Record<string, string> = {}
  const courses: RegisteredCourse[] = []
  const parser = new DOMParser()
  const doc = parser.parseFromString(innerHtml, 'text/html')
  const courseTable = findCourseTable(doc)
  if (!courseTable) {
    return { creditsByCode, slotByCourseKey, courses }
  }

  const headerCells = Array.from(courseTable.querySelectorAll('tr')[0]?.querySelectorAll('th, td') ?? [])
  const headerIndex = new Map<string, number>()
  headerCells.forEach((cell, idx) => {
    const key = normalizeHeaderText(cell.textContent ?? '')
    if (key && !headerIndex.has(key)) headerIndex.set(key, idx)
  })

  const column = (row: Element[], name: string): string => {
    const idx = headerIndex.get(name)
    if (idx === undefined) return ''
    return (row[idx]?.textContent ?? '').replace(/\s+/g, ' ').trim()
  }

  for (const row of Array.from(courseTable.querySelectorAll('tr')).slice(1)) {
    const cells = Array.from(row.querySelectorAll('td'))
    if (cells.length === 0) continue
    const serial = column(cells, 's.no')
    const code = column(cells, 'course code').toUpperCase()
    if (!code || (serial !== '' && !/^\d+$/.test(serial))) continue

    const title = column(cells, 'course title')
    const creditRaw = column(cells, 'credit')
    const credit = Number.parseFloat(creditRaw)
    const courseTypeRaw = column(cells, 'course type')
    const category = column(cells, 'category')
    const faculty = stripFacultyId(column(cells, 'faculty name'))
    const slotRaw = column(cells, 'slot')
    const room = column(cells, 'room no.')
    const academicYear = column(cells, 'academic year')
    const slotTokens = extractSlotTokens(slotRaw)

    if (Number.isFinite(credit)) creditsByCode[code] = credit
    if (slotTokens.length > 0) {
      const inferredType: RegisteredCourse['type'] =
        /\bpractical\b/i.test(courseTypeRaw) || slotTokens.some((token) => /^P\d+$/.test(token) || /^L\d+$/.test(token))
          ? 'Practical'
          : 'Theory'
      slotByCourseKey[`${code}|${inferredType}`] = slotTokens.join('-')
      courses.push({
        code,
        title,
        type: inferredType,
        faculty,
        slot: slotRaw,
        room,
        credit: Number.isFinite(credit) ? credit : 0,
        category,
        academicYear,
      })
    }
  }
  return { creditsByCode, slotByCourseKey, courses }
}

export interface TimetableProfileCredits {
  profilePatch: Partial<StudentInfo>
  creditsByCode: Record<string, number>
  slotByCourseKey: Record<string, string>
  timetableByDay: Record<number, string[]>
  registeredCourses: RegisteredCourse[]
}

function normalizeSlotToken(raw: string): string {
  return raw.replace(/\u00a0/g, ' ').replace(/\s+/g, '').toUpperCase()
}

function parseTimetableByDayFromHtml(html: string): Record<number, string[]> {
  const innerHtml = extractInnerHtml(html)
  const parser = new DOMParser()
  const doc = parser.parseFromString(innerHtml, 'text/html')
  const byDay: Record<number, string[]> = {}

  for (const row of Array.from(doc.querySelectorAll('tr'))) {
    const cells = Array.from(row.querySelectorAll('td,th'))
      .map((cell) => cell.textContent?.replace(/\s+/g, ' ').trim() ?? '')
      .filter(Boolean)
    if (cells.length < 6) continue

    const rowText = cells.join(' ')
    const dayMatch = rowText.match(/day(?:\s*order)?\s*([1-5])/i)
    const numericLead = /^\d+$/.test(cells[0] ?? '') ? parseInt(cells[0] ?? '', 10) : NaN
    const day = dayMatch
      ? parseInt(dayMatch[1] ?? '', 10)
      : numericLead
    if (!Number.isFinite(day) || day < 1 || day > 5) continue

    const slots = cells
      .flatMap((value) => value.split(/[^A-Za-z0-9]+/g))
      .map(normalizeSlotToken)
      .filter((value) => SLOT_TOKEN_PATTERN.test(value))

    if (slots.length >= 8) {
      byDay[day] = slots.slice(0, 12)
    }
  }

  return byDay
}

// ── Live menu discovery ────────────────────────────────────────────────────────
// SRM renames its pages between semesters (the timetable page is literally
// still called "My_Time_Table_2023_24" in AY 2026-27). The student's own menu
// is the only reliable source, so page names are discovered, not hardcoded.
export interface SrmMenu {
  pages: string[]
  forms: string[]
  reports: string[]
}

let menuCache: { at: number; menu: SrmMenu } | null = null
const MENU_TTL_MS = 30 * 60 * 1000

function pickPageByPattern(menu: SrmMenu, patterns: RegExp[]): string[] {
  return menu.pages.filter((page) => patterns.some((pattern) => pattern.test(page)))
}

export async function fetchSrmMenu(force = false): Promise<SrmMenu> {
  if (!force && menuCache && Date.now() - menuCache.at < MENU_TTL_MS) return menuCache.menu
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/auth/menu', { headers: { Accept: 'application/json', 'X-Session-Token': token } })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  const body = (await resp.json()) as Partial<SrmMenu> & { ok?: boolean }
  if (!body.ok) throw new Error('Menu discovery returned no data')
  const menu: SrmMenu = {
    pages: Array.isArray(body.pages) ? body.pages : [],
    forms: Array.isArray(body.forms) ? body.forms : [],
    reports: Array.isArray(body.reports) ? body.reports : [],
  }
  menuCache = { at: Date.now(), menu }
  return menu
}

export function timetablePageNamesFromMenu(menu: SrmMenu, batch: number | null): { profile: string | null; unified: string[] } {
  const unifiedPatterns = batch === 1
    ? [/^Unified_Time_Table.*Batch_?1$/i, /^Unified_Time_Table.*batch_?1$/i, /^Unified_Time_Table_?Batch_?1$/i]
    : batch === 2
      ? [/^Unified_Time_Table.*Batch_?2$/i, /^Unified_Time_Table.*batch_?2$/i, /^Unified_Time_Table_?Batch_?2$/i]
      : [/^Unified_Time_Table/i]
  const unified = pickPageByPattern(menu, unifiedPatterns)
  const profile = pickPageByPattern(menu, [/^My_Time_Table/i])[0] ?? null
  return { profile, unified }
}

export function plannerPageNamesFromMenu(menu: SrmMenu, semester: 'odd' | 'even'): string[] {
  const pages = pickPageByPattern(menu, [/^Academic_Planner/i])
  const matching = pages.filter((page) => new RegExp(`_(ODD|EVEN)$`, 'i').test(page) && page.toUpperCase().includes(semester.toUpperCase()))
  return matching.length > 0 ? matching : pages
}

export function circularPageNamesFromMenu(menu: SrmMenu): string[] {
  return pickPageByPattern(menu, [/^Circular/i])
}

async function fetchUnifiedTimetableByBatch(batch: number, token: string): Promise<Record<number, string[]>> {
  let candidates: string[] = []
  try {
    const menu = await fetchSrmMenu()
    candidates = timetablePageNamesFromMenu(menu, batch).unified
  } catch {
    candidates = []
  }
  if (candidates.length === 0) return {}

  for (const page of candidates) {
    const resp = await fetch(`/proxy/page/${encodeURIComponent(page)}`, {
      headers: { 'Accept': 'text/html,application/xhtml+xml', 'X-Session-Token': token },
    })
    await throwIfUnauthorized(resp)
    if (!resp.ok) continue
    const html = await resp.text()
    const parsed = parseTimetableByDayFromHtml(html)
    if (Object.keys(parsed).length >= 3) return parsed
  }

  return {}
}

export async function fetchTimetableProfileAndCredits(): Promise<TimetableProfileCredits> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')

  let profilePage: string | null = null
  try {
    profilePage = timetablePageNamesFromMenu(await fetchSrmMenu(), null).profile
  } catch {
    profilePage = null
  }
  if (!profilePage) throw new Error('SRM menu did not expose a timetable page')

  const resp = await fetch(`/proxy/page/${encodeURIComponent(profilePage)}`, {
    headers: { 'Accept': 'text/html,application/xhtml+xml', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  const html = await resp.text()
  assertNotLoggedOutHtml(html)
  const profilePatch = parseTimetableProfilePage(html)
  const metadata = parseTimetableCourseMetadata(html)
  let timetableByDay = parseTimetableByDayFromHtml(html)

  if (Object.keys(timetableByDay).length < 3 && typeof profilePatch.batch === 'number') {
    const unified = await fetchUnifiedTimetableByBatch(profilePatch.batch, token)
    if (Object.keys(unified).length >= 3) timetableByDay = unified
  }

  return {
    profilePatch,
    creditsByCode: metadata.creditsByCode,
    slotByCourseKey: metadata.slotByCourseKey,
    timetableByDay,
    registeredCourses: metadata.courses,
  }
}

export async function fetchTimetableProfilePatch(): Promise<Partial<StudentInfo>> {
  const data = await fetchTimetableProfileAndCredits()
  return data.profilePatch
}

export interface AcademicCalendarEvent {
  id: string
  date: string // YYYY-MM-DD
  title: string
  type: 'holiday' | 'exam' | 'working' | 'event'
  dayOrder?: number
  semester: 'odd' | 'even'
}

function extractPlannerInnerHtml(outerHtml: string): string {
  const parser = new DOMParser()
  const outerDoc = parser.parseFromString(outerHtml, 'text/html')
  const encoded = outerDoc
    .querySelector('.zc-pb-embed-placeholder-content')
    ?.getAttribute('zmlvalue')
  if (!encoded) return extractInnerHtml(outerHtml)
  const textarea = document.createElement('textarea')
  textarea.innerHTML = encoded
  return textarea.value
}

function classifyCalendarType(title: string): AcademicCalendarEvent['type'] {
  const t = title.toLowerCase()
  if (
    t.includes('holiday') ||
    /holi|pongal|pooja|christmas|deepavali|diwali|muharram|milad|thaipoosam|good friday/.test(t)
  ) return 'holiday'
  if (t.includes('exam') || t.includes('assessment') || t.includes('test')) return 'exam'
  if (t.includes('working day') || t.includes('last working')) return 'working'
  return 'event'
}

// Live recon (Sep 2026): Academic Reports serves ONLY Academic_Planner_2026_27_ODD;
// the 2025_26 planners are gone from nav. Year is derived from the link name
// (e.g. Academic_Planner_2026_27_ODD → odd year 2026) instead of hardcoding.
export function plannerYearFromLink(linkName: string, semester: 'odd' | 'even'): number {
  const m = linkName.match(/(\d{4})_(\d{2})/)
  if (!m) return semester === 'odd' ? 2025 : 2026
  const first = parseInt(m[1] ?? '', 10)
  const second = parseInt(m[2] ?? '', 10)
  if (!Number.isFinite(first) || !Number.isFinite(second)) return semester === 'odd' ? 2025 : 2026
  return semester === 'odd' ? first : 2000 + second
}

// Exported for unit testing against sanitized fixtures.
export function parsePlannerEvents(
  html: string,
  semester: 'odd' | 'even',
  yearOverride?: number,
): AcademicCalendarEvent[] {
  const plannerHtml = extractPlannerInnerHtml(html)
  const parser = new DOMParser()
  const doc = parser.parseFromString(plannerHtml, 'text/html')
  const table = doc.querySelector('table')
  if (!table) return []

  const months = semester === 'odd' ? [7, 8, 9, 10, 11, 12] : [1, 2, 3, 4, 5, 6]
  const year = typeof yearOverride === 'number' && Number.isFinite(yearOverride)
    ? yearOverride
    : (semester === 'odd' ? 2025 : 2026)
  const events: AcademicCalendarEvent[] = []

  Array.from(table.querySelectorAll('tr')).forEach((row, rowIdx) => {
    const cells = Array.from(row.querySelectorAll('td,th'))
      .map(c => c.textContent?.replace(/\s+/g, ' ').trim() ?? '')
    if (cells.length < 30) return

    for (let block = 0; block < 6; block++) {
      const offset = block * 5
      const day = parseInt(cells[offset] ?? '', 10)
      if (!Number.isFinite(day)) continue

      const month = months[block] ?? 1
      const check = new Date(Date.UTC(year, month - 1, day))
      if (check.getUTCMonth() !== month - 1) continue

      const rawTitle = (cells[offset + 2] ?? '').trim()
      const dayOrderText = (cells[offset + 3] ?? '').trim()
      const dayOrder = /^\d+$/.test(dayOrderText) ? parseInt(dayOrderText, 10) : undefined
      const title = rawTitle || (dayOrder ? `Day Order ${dayOrder}` : '')
      if (!title) continue

      const date = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      events.push({
        id: `${semester}-${rowIdx}-${block}-${day}`,
        date,
        title,
        dayOrder,
        type: rawTitle ? classifyCalendarType(rawTitle) : 'working',
        semester,
      })
    }
  })

  return events
}

async function fetchPlannerPage(linkName: string): Promise<string> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch(`/proxy/page/${linkName}`, {
    headers: { 'Accept': 'text/html,application/xhtml+xml', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  const html = await resp.text()
  assertNotLoggedOutHtml(html)
  return html
}

// Phase 9D: 7-day TTL cache for academic-planner pages. The planner only
// changes once per semester, so re-fetching ~200KB HTML on every cold load is
// wasteful. Keyed by linkName.
const PLANNER_CACHE_PREFIX = 'academia.planner.'
const PLANNER_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

interface PlannerCacheEntry { fetchedAt: number; html: string }

function readPlannerCache(linkName: string): string | null {
  try {
    const raw = window.localStorage.getItem(PLANNER_CACHE_PREFIX + linkName)
    if (!raw) return null
    const entry = JSON.parse(raw) as PlannerCacheEntry
    if (typeof entry.fetchedAt !== 'number' || typeof entry.html !== 'string') return null
    if (Date.now() - entry.fetchedAt > PLANNER_CACHE_TTL_MS) return null
    return entry.html
  } catch {
    return null
  }
}

function writePlannerCache(linkName: string, html: string): void {
  try {
    const entry: PlannerCacheEntry = { fetchedAt: Date.now(), html }
    window.localStorage.setItem(PLANNER_CACHE_PREFIX + linkName, JSON.stringify(entry))
  } catch {
    // Quota exceeded or storage disabled — silently skip caching.
  }
}

async function fetchPlannerPageCached(linkName: string): Promise<string> {
  const cached = readPlannerCache(linkName)
  if (cached) return cached
  const html = await fetchPlannerPage(linkName)
  writePlannerCache(linkName, html)
  return html
}

export async function fetchAcademicCalendarEvents(): Promise<AcademicCalendarEvent[]> {
  const candidates = (await fetchSrmMenu()).pages
    .filter(page => /^Academic_Planner/i.test(page))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  const settled = await Promise.allSettled(candidates.map((link) => fetchPlannerPageCached(link)))

  const events: AcademicCalendarEvent[] = []
  settled.forEach((result, idx) => {
    if (result.status !== 'fulfilled') return
    const link = candidates[idx] ?? ''
    const semester = /EVEN/i.test(link) ? 'even' : 'odd'
    events.push(...parsePlannerEvents(result.value, semester, plannerYearFromLink(link, semester)))
  })
  if (events.length === 0) {
    const firstRejection = settled.find((r) => r.status === 'rejected')
    const reason = firstRejection && firstRejection.status === 'rejected' ? firstRejection.reason : null
    throw reason instanceof Error ? reason : new Error('No academic calendar events found')
  }

  return events.sort((a, b) => (
    a.date.localeCompare(b.date) ||
    a.title.localeCompare(b.title)
  ))
}

// Phase 9E: discover the student profile photo URL from the Student Profile
// Report JSON. Returns a path under /proxy/* that the avatar component can
// load directly (with an onError fallback to the initials avatar).
//
// Read the protected photo with the session header and return a short-lived blob URL.
export async function fetchStudentPhotoUrl(): Promise<string | null> {
  const token = getSessionToken()
  if (!token) return null
  const resp = await fetch('/proxy/report/Student_Profile_Report?urlParams=%7B%7D', {
    headers: { 'Accept': 'application/json, text/plain, */*', 'X-Session-Token': token },
  })
  if (resp.status === 401) throw new SessionExpiredError()
  if (!resp.ok) return null
  const raw = await resp.text()
  // Match the photo download URL embedded in the JSON HTML payload.
  // Pattern: /srm_university/academia-academic-services/report/Student_Profile_Report/<id>/Your_Photo/download-file?filepath=...&digestValue=...
  const m = raw.match(/\/srm_university\/academia-academic-services(\/report\/Student_Profile_Report\/\d+\/Your_Photo\/download-file\?filepath=[^"&\s]+(?:&(?:amp;)?digestValue=[^"&\s]+)?)/)
  if (!m || !m[1]) return null
  const photoPath = '/proxy' + m[1].replace(/&amp;/g, '&')
  const photo = await fetch(photoPath, { headers: { 'X-Session-Token': token } })
  await throwIfUnauthorized(photo)
  if (!photo.ok) return null
  const blob = await photo.blob()
  if (!blob.type.startsWith('image/')) return null
  return URL.createObjectURL(blob)
}

export type { AttendanceCourse, InternalMark, StudentInfo }

// Get today's classes based on day order — returns empty if no valid day order
// Minimal course shape the timetable needs. Both live attendance rows and
// registered-course rows (timetable page) satisfy it, so a course can exist
// with no attendance data at all.
export interface TimetableCourseRef {
  code: string
  title: string
  type: 'Theory' | 'Practical'
  faculty: string
  slot: string
  room: string
}

export function getTodayClasses(
  dayOrder: number | null,
  courses: TimetableCourseRef[] = [],
  timetableByDay: Record<number, string[]> = {}
): Array<{
  period: number
  timeSlot: string
  slot: string
  course: TimetableCourseRef | null
}> {
  if (typeof dayOrder !== 'number' || !Number.isInteger(dayOrder) || dayOrder < 1 || dayOrder > 5) {
    return []
  }
  const slots = timetableByDay[dayOrder] ?? []
  const courseList = courses

  const toCourseSlotTokens = (slotValue: string): string[] => (
    extractSlotTokens(slotValue)
  )

  return slots.map((slotCode, idx) => {
    const normalizedSlotCode = slotCode.trim().toUpperCase()
    const course = courseList.find(c => {
      const slotTokens = toCourseSlotTokens(c.slot)
      const hasSlotToken = slotTokens.includes(normalizedSlotCode)
      const isPracticalCourse =
        c.type === 'Practical' ||
        slotTokens.some((token) => PRACTICAL_SLOT_TOKEN_PATTERN.test(token) || LAB_SLOT_TOKEN_PATTERN.test(token))

      // Match lab slots (P## pattern)
      if (PRACTICAL_SLOT_TOKEN_PATTERN.test(normalizedSlotCode)) {
        return hasSlotToken && isPracticalCourse
      }
      // Match L slots
      if (LAB_SLOT_TOKEN_PATTERN.test(normalizedSlotCode)) {
        return hasSlotToken
      }
      // Match theory slots (single letter or normalized token)
      if (THEORY_SLOT_TOKEN_PATTERN.test(normalizedSlotCode)) return hasSlotToken && !isPracticalCourse
      return false
    }) ?? null

    return {
      period: idx + 1,
      timeSlot: SLOT_TIMES[idx] ?? '',
      slot: normalizedSlotCode,
      course,
    }
  }).filter((slotRow) => (
    slotRow.course !== null ||
    (
      THEORY_SLOT_TOKEN_PATTERN.test(slotRow.slot) &&
      !PRACTICAL_SLOT_TOKEN_PATTERN.test(slotRow.slot) &&
      !LAB_SLOT_TOKEN_PATTERN.test(slotRow.slot)
    )
  ))
}

// Get schedule for all 5 day orders
export function getFullSchedule(
  courses: TimetableCourseRef[] = [],
  timetableByDay: Record<number, string[]> = {}
): Record<number, ReturnType<typeof getTodayClasses>> {
  const result: Record<number, ReturnType<typeof getTodayClasses>> = {}
  for (let d = 1; d <= 5; d++) {
    result[d] = getTodayClasses(d, courses, timetableByDay).filter(p => p.course !== null)
  }
  return result
}

/** Merge adjacent periods only; a later class must not span the free time between them. */
export function groupClasses(raw: ReturnType<typeof getTodayClasses>) {
  const groups: Array<{
    period: number; timeSlot: string; slot: string; course: TimetableCourseRef; count: number
    individualSlots: Array<{ period: number; timeSlot: string }>
  }> = []
  for (const entry of raw) {
    if (!entry.course) continue
    const previous = groups[groups.length - 1]
    const lastPeriod = previous?.individualSlots[previous.individualSlots.length - 1]?.period
    if (previous && lastPeriod === entry.period - 1
      && previous.course.code === entry.course.code && previous.course.type === entry.course.type) {
      previous.individualSlots.push({ period: entry.period, timeSlot: entry.timeSlot })
      previous.count++
      previous.timeSlot = `${previous.timeSlot.split('–')[0]}–${entry.timeSlot.split('–')[1]}`
    } else {
      groups.push({ ...entry, course: entry.course, count: 1, individualSlots: [{ period: entry.period, timeSlot: entry.timeSlot }] })
    }
  }
  return groups
}

// ── Circulars ──────────────────────────────────────────────────────────────────
export interface Circular {
  id: string
  title: string
  date: string
  from?: string
}

function parseCircularsPage(html: string): Circular[] {
  const innerHtml = extractInnerHtml(html)
  const parser = new DOMParser()
  const doc = parser.parseFromString(innerHtml, 'text/html')
  const circulars: Circular[] = []

  for (const table of Array.from(doc.querySelectorAll('table'))) {
    const rows = Array.from(table.querySelectorAll('tr'))
    if (rows.length < 2) continue

    const headerTexts = Array.from(rows[0]?.querySelectorAll('th, td') ?? [])
      .map(h => h.textContent?.trim().toLowerCase() ?? '')
    if (headerTexts.every(h => h.length === 0)) continue
    if (headerTexts.some(h => h === 'login' || h === 'home' || h === 'logout')) continue

    let found = 0
    rows.slice(1).forEach((row, idx) => {
      const tds = Array.from(row.querySelectorAll('td'))
      const texts = tds.map(td => td.textContent?.trim().replace(/\s+/g, ' ') ?? '')
      if (texts.every(t => t.length === 0)) return

      const dateIdx = texts.findIndex(t =>
        /\d{1,2}[/-]\d{1,2}[/-]\d{2,4}|\d{4}[/-]\d{1,2}[/-]\d{1,2}|[A-Z][a-z]+ \d{1,2},? \d{4}/.test(t)
      )
      const title = (
        dateIdx >= 0
          ? texts.find((t, i) => i !== dateIdx && t.length > 5)
          : texts.find(t => t.length > 5)
      ) ?? texts[0] ?? ''

      if (title.length > 3) {
        circulars.push({
          id: `circ-${idx}`,
          title,
          date: dateIdx >= 0 ? (texts[dateIdx] ?? '') : '',
          from: texts.find((t, i) => i !== dateIdx && t !== title && t.length > 0),
        })
        found++
      }
    })
    if (found > 0) break
  }
  return circulars
}

export async function fetchCirculars(): Promise<Circular[]> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/proxy/page/Circular_RA24', {
    headers: { 'Accept': 'text/html', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  return parseCircularsPage(await resp.text())
}

export async function fetchNotificationCount(): Promise<number> {
  const token = getSessionToken()
  if (!token) return 0
  try {
    const response = await fetch('/proxy/notifications/getcount?channel=1', {
      headers: { 'Accept': 'application/json, */*', 'X-Session-Token': token },
    })
    if (response.status === 404) {
      console.log('[notifications] endpoint not found, returning 0');
      return 0
    }
    await throwIfUnauthorized(response)
    if (response.status === 403) {
      throw new Error('Not authenticated [forbidden]')
    }
    if (response.status >= 500) {
      throw new Error(`Server error: HTTP ${response.status}`)
    }
    if (!response.ok) return 0
    const text = await response.text()
    if (!text.trim()) return 0
    const d = JSON.parse(text)
    return typeof d === 'number' ? d : (d?.count ?? d?.unread_count ?? 0)
  } catch (err) {
    const msg = (err as Error).message ?? ''
    if (msg.includes('Session expired') || msg.includes('Not authenticated')) throw err
    return 0
  }
}

export interface UpstreamNotification {
  id: string
  title: string
  date: string
  read: boolean
}

// Live recon (Sep 2026): GET /notifications/get?channel=1 returns
// {"notification_list":[...],"status":"success"}. Item shape is unverified
// (list was empty) — parsed tolerantly, never assumed.
export async function fetchNotificationList(): Promise<UpstreamNotification[]> {
  const token = getSessionToken()
  if (!token) return []
  try {
    const response = await fetch('/proxy/notifications/get?channel=1', {
      headers: { 'Accept': 'application/json, */*', 'X-Session-Token': token },
    })
    await throwIfUnauthorized(response)
    if (!response.ok) return []
    const text = await response.text()
    if (!text.trim()) return []
    const body = JSON.parse(text) as { notification_list?: unknown; status?: unknown }
    const list = Array.isArray(body?.notification_list) ? body.notification_list : []
    return list.map((item, idx) => {
      const record = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
      const str = (v: unknown): string => (typeof v === 'string' ? v : '')
      return {
        id: str(record.id || record.notification_id) || `notif-${idx}`,
        title: str(record.title || record.message || record.text),
        date: str(record.date || record.created_at || record.time),
        read: record.read === true || record.is_read === true,
      }
    })
  } catch (err) {
    const msg = (err as Error).message ?? ''
    if (msg.includes('Session expired') || msg.includes('Not authenticated')) throw err
    return []
  }
}

export interface PushDesignStatus {
  enabled: boolean
  phase: 'design-only' | 'subscription-ready' | 'subscription-stored'
  publicKeyAvailable: boolean
  publicKey: string
  subscriptionStored: boolean
  requirements: string[]
  notes: string[]
}

export async function fetchPushDesignStatus(): Promise<PushDesignStatus> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/auth/push/status', {
    headers: { 'Accept': 'application/json', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  return await resp.json() as PushDesignStatus
}

export async function fetchPushPublicKey(): Promise<string> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/auth/push/public-key', {
    headers: { 'Accept': 'application/json', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  const body = await resp.json() as { publicKey?: string }
  if (!body.publicKey) throw new Error('Push public key is missing on server')
  return body.publicKey
}

export async function savePushSubscription(subscription: PushSubscriptionJSON): Promise<void> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/auth/push/subscription', {
    method: 'POST',
    headers: { 'Accept': 'application/json', 'Content-Type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ subscription }),
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
}

export async function deletePushSubscription(): Promise<void> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/auth/push/subscription', {
    method: 'DELETE',
    headers: { 'Accept': 'application/json', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
}

export interface AdminMetricUser {
  email: string
  sessions: number
  trustedSessions: number
  firstSeenAt: string | null
  lastSeenAt: string | null
}

export interface AdminSelfMetrics {
  ok: boolean
  store: string
  activeSessionCount: number
  activeUserCount: number
  pushSubscriptionCount: number
  activeUsers: AdminMetricUser[]
  recentAuthEvents: Record<string, unknown>[]
  serverTime: string
}

export async function fetchAdminSelfMetrics(): Promise<AdminSelfMetrics> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch('/auth/admin/metrics/self', {
    headers: { 'Accept': 'application/json', 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Server error: HTTP ${resp.status}`)
  return await resp.json() as AdminSelfMetrics
}

export async function validateSession(): Promise<{ valid: boolean; email?: string; reason?: string }> {
  const token = getSessionToken()
  if (!token) return { valid: false }
  try {
    const resp = await fetch('/auth/validate', {
      headers: { 'X-Session-Token': token },
    })
    if (resp.status === 401) {
      const failure = await readAuthFailure(resp, 'Session expired — please log in again')
      return { valid: false, reason: failure.reason }
    }
    if (!resp.ok) return { valid: true } // server error — assume valid, don't force logout
    return await resp.json() as { valid: boolean; email?: string; reason?: string }
  } catch {
    return { valid: true } // network error (offline) — keep session
  }
}

export { SLOT_TIMES }

// ── Local Arch API (/api/*, community/resources/analytics) ─────────────────
// Same X-Session-Token auth as /proxy. All payloads are canonical Arch shapes;
// upstream endpoint names never leak through this layer.

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  return { 'X-Session-Token': token, ...(extra ?? {}) }
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(path, init)
  await throwIfUnauthorized(resp)
  if (!resp.ok) {
    let detail = `Server error: HTTP ${resp.status}`
    try {
      const body = (await resp.clone().json()) as { error?: string }
      if (body?.error) detail = body.error
    } catch { /* keep default */ }
    throw new Error(detail)
  }
  return (await resp.json()) as T
}

export interface CommunitySubmission {
  id: string
  account_email?: string
  kind: string
  scope: Record<string, unknown>
  payload: Record<string, unknown>
  state: string
  created_at: string
  corrections?: { id: string; payload: Record<string, unknown>; created_at: string }[]
  correctionCount?: number
  correctionsCount?: number
  voteSum?: number
  voteCount?: number
}

export async function listCommunitySubmissions(kind?: string): Promise<CommunitySubmission[]> {
  const qs = kind ? `?kind=${encodeURIComponent(kind)}` : ''
  const body = await apiFetch<{ submissions: CommunitySubmission[] }>(`/api/community/submissions${qs}`, {
    headers: authHeaders({ Accept: 'application/json' }),
  })
  return body.submissions
}

export async function submitCommunityEntry(
  kind: string,
  scope: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<{ id: string }> {
  return apiFetch('/api/community/submissions', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ kind, scope, payload }),
  })
}

export async function voteCommunitySubmission(id: string, value: 1 | -1): Promise<void> {
  await apiFetch(`/api/community/submissions/${encodeURIComponent(id)}/votes`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ value }),
  })
}

export interface CommunitySubmissionDetail extends CommunitySubmission {
  corrections: { id: string; payload: Record<string, unknown>; created_at: string }[]
  voteSum: number
  voteCount: number
}

export async function getCommunitySubmission(id: string): Promise<CommunitySubmissionDetail> {
  const body = await apiFetch<{ submission: CommunitySubmissionDetail }>(
    `/api/community/submissions/${encodeURIComponent(id)}`,
    { headers: authHeaders({ Accept: 'application/json' }) },
  )
  return body.submission
}

export async function submitCorrection(id: string, payload: Record<string, unknown>): Promise<void> {
  await apiFetch(`/api/community/submissions/${encodeURIComponent(id)}/corrections`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ payload }),
  })
}

export async function resolveCommunitySubmission(id: string, outcome: 'confirmed' | 'contested' | 'removed'): Promise<void> {
  await apiFetch(`/api/admin/community/${encodeURIComponent(id)}/resolve`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ outcome }),
  })
}

export async function moderateResource(id: string, state: 'approved' | 'quarantined' | 'removed'): Promise<void> {
  await apiFetch(`/api/admin/resources/${encodeURIComponent(id)}/moderate`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ state }),
  })
}

export async function rateResource(id: string, rating: number): Promise<void> {
  await apiFetch(`/api/resources/${encodeURIComponent(id)}/ratings`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ rating }),
  })
}

export async function downloadResourceBlob(id: string): Promise<Blob> {
  const token = getSessionToken()
  if (!token) throw new Error('Not authenticated')
  const resp = await fetch(`/api/resources/${encodeURIComponent(id)}/download`, {
    headers: { 'X-Session-Token': token },
  })
  await throwIfUnauthorized(resp)
  if (!resp.ok) throw new Error(`Download failed: HTTP ${resp.status}`)
  return await resp.blob()
}

export interface ArchResource {
  id: string
  sha256: string
  year: string
  unit: string
  subject: string
  course_code: string | null
  exam_type: string | null
  canonical_filename: string
  storage: string
  moderation_state: string
  access_count: number
  created_at: string
}

export async function listResources(filter?: { subject?: string; year?: string }): Promise<ArchResource[]> {
  const params = new URLSearchParams()
  if (filter?.subject) params.set('subject', filter.subject)
  if (filter?.year) params.set('year', filter.year)
  const qs = params.toString() ? `?${params}` : ''
  const body = await apiFetch<{ resources: ArchResource[] }>(`/api/resources${qs}`, {
    headers: authHeaders({ Accept: 'application/json' }),
  })
  return body.resources
}

export async function checkResourceDuplicate(sha256: string): Promise<{ exists: boolean; resource?: ArchResource }> {
  return apiFetch('/api/resources/prepare', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'application/json' }),
    body: JSON.stringify({ sha256 }),
  })
}

export async function sendTestPush(): Promise<{ results: { endpointId: string; ok: boolean; reason?: string }[] }> {
  return apiFetch('/auth/push/test', {
    method: 'POST',
    headers: authHeaders({ Accept: 'application/json' }),
  })
}

export async function fetchMyReputation(): Promise<{ score: number | null; confidence: number; evidence: number }> {
  return apiFetch('/api/reputation/me', { headers: authHeaders({ Accept: 'application/json' }) })
}

export interface AdminOverview {
  ok: boolean
  communityPending: number
  communityContested: number
  resourcesPending: number
  resourcesTotal: number
  analyticsToday: number
  notifRecent: { ts: string; email: string; kind: string; state: string }[]
  serverTime: string
}

export async function fetchAdminOverview(): Promise<AdminOverview> {
  return apiFetch('/api/admin/overview', { headers: authHeaders({ Accept: 'application/json' }) })
}

export function trackLocalEvent(name: string, payload?: Record<string, unknown>): void {
  try {
    const token = getSessionToken()
    if (!token) return
    const body = JSON.stringify({ events: [{ name, payload: payload ?? {} }] })
    // keepalive fetch: survives navigation, no per-click request storms when
    // callers batch via their own buffers (server caps batches at 50).
    void fetch('/api/analytics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': token },
      body,
      keepalive: true,
    }).catch(() => {})
  } catch { /* analytics never breaks the app */ }
}

// ── Student Portal session (user-assisted CAPTCHA) ─────────────────────────
// Portal auth is independent from Academia auth. The password is used once at
// submit and never stored; only the opaque portal token persists, scoped to the
// signed-in Arch identity so one CAPTCHA unlocks the portal for the whole
// session (SRM asks for a CAPTCHA on every login — not on every report read).
const PORTAL_TOKEN_PREFIX = 'arch.portalToken.'

// The signed-in Arch identity owns the portal session. One identity at a time
// (Arch supports exactly one SRM student identity per account).
let portalIdentity: string | null = null

export function setPortalIdentity(email: string | null): void {
  const next = email && email.trim() ? email.trim().toLowerCase() : null
  if (next === portalIdentity) return
  portalIdentity = next
}

function portalTokenKey(email: string | null): string {
  return `${PORTAL_TOKEN_PREFIX}${encodeURIComponent((email ?? portalIdentity ?? '').trim().toLowerCase())}`
}

export function getPortalToken(email?: string | null): string | null {
  try {
    return localStorage.getItem(portalTokenKey(email ?? null))
  } catch {
    return null
  }
}

function setPortalToken(token: string | null, email?: string | null): void {
  try {
    const key = portalTokenKey(email ?? null)
    if (token) localStorage.setItem(key, token)
    else localStorage.removeItem(key)
  } catch { /* ignore */ }
}

export function clearPortalToken(email?: string | null): void {
  try {
    if (email) {
      localStorage.removeItem(portalTokenKey(email))
      return
    }
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(PORTAL_TOKEN_PREFIX)) localStorage.removeItem(key)
    }
  } catch { /* ignore */ }
}

export interface PortalCaptcha {
  attemptId: string
  captchaPng: string
  mime: string
  /** Local OCR solve of this image (bound server-side to the attempt). Empty when OCR is unavailable → user types it. */
  captchaText?: string
}

export async function startPortalSession(username: string): Promise<PortalCaptcha> {
  const resp = await fetch('/portal/session/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ username }),
  })
  if (!resp.ok) {
    let detail = `Portal unreachable: HTTP ${resp.status}`
    try {
      const body = (await resp.clone().json()) as { error?: string }
      if (body?.error) detail = body.error
    } catch { /* keep default */ }
    throw new Error(detail)
  }
  return (await resp.json()) as PortalCaptcha
}

export async function submitPortalSession(
  attemptId: string,
  username: string,
  password: string,
  captchaText: string,
  signals?: { timeElapsedSec: number; interactCount: number; telemetry: string },
): Promise<string> {
  const resp = await fetch('/portal/session/submit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ attemptId, username, password, captchaText, ...signals }),
  })
  if (!resp.ok) {
    let detail = `Portal login failed: HTTP ${resp.status}`
    try {
      const body = (await resp.clone().json()) as { error?: string }
      if (body?.error) detail = body.error
    } catch { /* keep default */ }
    throw new Error(detail)
  }
  const body = (await resp.json()) as { portalToken?: string }
  if (!body.portalToken) throw new Error('Portal login failed: no session issued')
  // Stored under the signed-in Arch identity (set at login), never the raw
  // request username, so reads and writes always hit the same scoped key.
  setPortalToken(body.portalToken)
  return body.portalToken
}

async function portalPost(path: string, payload: Record<string, unknown>): Promise<{ html: string; retrievedAt: string }> {
  const token = getPortalToken()
  if (!token) throw new Error('Portal not connected [portal_session_expired]')
  const resp = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-Portal-Token': token,
    },
    body: JSON.stringify(payload),
  })
  if (resp.status === 401) {
    setPortalToken(null, portalIdentity)
    throw new Error('Portal session expired — reconnect [portal_session_expired]')
  }
  if (!resp.ok) throw new Error(`Portal request failed: HTTP ${resp.status}`)
  return (await resp.json()) as { html: string; retrievedAt: string }
}

/**
 * Menu navigation ids observed live in the student's own menu (Sep 2026).
 * These are portal protocol constants; every academic payload still comes from
 * the parsed response body, never from these ids.
 */
export const PORTAL_FORM = {
  DASHBOARD: 1,
  NOTICE_BOARD: 5,
  GRADES: 8,
  ATTENDANCE: 9,
  TIMETABLE: 10,
  MARKS: 13,
  EXAM_PROVISIONAL: 24,
  COURSE_STATUS: 84,
  EXAM_TIME_TABLE: 126,
  ACADEMIC_CALENDAR: 129,
  COURSE_REGISTRATION: 142,
} as const

export function fetchPortalReport(formId: number): Promise<{ html: string; retrievedAt: string }> {
  return portalPost('/portal/report', { formId })
}

export function fetchPortalInner(subjectId: string): Promise<{ html: string; retrievedAt: string }> {
  return portalPost('/portal/inner', { subjectId })
}

/**
 * Two-step portal reports (e.g. the academic calendar) need a form page first to
 * read its hidden fields and template options, then an inner report POST whose
 * target URL is declared inside that page. Both the path and the parameters are
 * taken from the response, never hardcoded.
 */
export async function fetchPortalReportSequence(
  formId: number,
  select: (form: { hidden: Record<string, string>; templates: Array<{ id: string; label: string; fromDate: string; toDate: string }>; target: string | null }) => { path: string; params: Record<string, string> } | null,
): Promise<{ html: string; retrievedAt: string; formHtml: string }> {
  const first = await fetchPortalReport(formId)
  const hidden = extractPortalHiddenFields(first.html)
  const templates = extractPortalTemplateOptions(first.html)
  const target = extractPortalReportTarget(first.html)
  const next = select({ hidden, templates, target })
  if (!next) {
    return { html: first.html, retrievedAt: first.retrievedAt, formHtml: first.html }
  }
  const second = await portalPost('/portal/report/raw', { path: next.path, params: next.params })
  return { html: second.html, retrievedAt: second.retrievedAt, formHtml: first.html }
}

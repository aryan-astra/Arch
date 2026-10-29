import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { Home, BarChart2, Clock3, CalendarDays, TrendingUp, User, UtensilsCrossed, Check, Users, BookOpen, Globe } from "lucide-react"
import { groupClasses, fetchTimetableProfilePatch } from './lib/api'
import { gsap } from 'gsap'
import { useReducedMotion } from './lib/useReducedMotion'
import { ModalSheet } from './components/ModalSheet'
import { marksRoster } from './lib/marksRoster'
import { sumDecimals } from './domain/exact'
import { CartesianGrid, Area, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts"
import {
  classesSafeToMiss, classesNeededToReach,
} from "./data/real-data"
import type { AttendanceCourse, InternalMark, StudentInfo } from "./data/real-data"
import { DAY_KEYS, DAY_LONG_LABEL, DAY_SHORT_LABEL, MEAL_LABEL, MEAL_WINDOW_TEXT, getActiveMeal, getDayKeyFromDate, getDayTypeFromDate, getMenuForDay, isNonVegItem } from "./data/mess-schedule"
import type { MessDayKey, MessMealKey } from "./data/mess-schedule"
import { getTodayClasses, fetchAttendance, fetchCurrentDayOrder, fetchProfilePatch, fetchTimetableProfileAndCredits, type RegisteredCourse, type TimetableCourseRef, fetchAcademicCalendarEvents, fetchNotificationCount, fetchPushDesignStatus, fetchPushPublicKey, savePushSubscription, fetchAdminSelfMetrics, fetchStudentPhotoUrl, loginUser, logoutUser, getSessionToken, tryAutoRelogin, listCommunitySubmissions, submitCommunityEntry, voteCommunitySubmission, getCommunitySubmission, submitCorrection, resolveCommunitySubmission, listResources, checkResourceDuplicate, rateResource, moderateResource, downloadResourceBlob, sendTestPush, fetchMyReputation, fetchAdminOverview, startPortalSession, submitPortalSession, getPortalToken, clearPortalToken, setPortalIdentity, trackLocalEvent } from "./lib/api"
import type { AcademicCalendarEvent, AdminSelfMetrics, CommunitySubmission, CommunitySubmissionDetail, ArchResource, AdminOverview, PortalCaptcha } from "./lib/api"
import type { PortalMarkComponent } from "./lib/adapters/portalParse"
import {
  fetchPortalMarkDrilldown,
  fetchPortalSnapshot,
  portalAttendanceToCourses,
  portalMarksToInternalMarks,
  dayOrderForDate,
  todayIsoDate,
  type PortalReportState,
  type PortalSnapshot,
} from "./lib/sync/portalSync"
import {
  attachTelemetryListeners,
  buildTelemetryPayload,
  createTelemetryTracker,
} from "./lib/portalTelemetry"
import * as sessionStorageLib from "./lib/storage"
import { persistCredentials, clearCredentials, isAutoReloginOptedIn, setAutoReloginOptIn, hasStoredCredentials } from "./lib/credentials"
import { ExpandableNav } from "./components/expandable-tabs"
import { HeroBadge } from "./components/HeroBadge"
import { GradualBlur } from "./components/GradualBlur"
import Grainient from "./components/Grainient"
import { LightRays } from "./components/LightRays"
import BlurText from "./components/BlurText"
import { AcademiaLogo } from "./components/AcademiaLogo"
import { LanyardErrorBoundary, StaticCardFallback } from "./components/Lanyard"
import { DEFAULT_THEME, type CardData, type CardState } from "./components/Lanyard"
import changelogEntriesData from "./data/changelog.json"

// Heavy Lanyard 3D scene is code-split into the `lanyard-vendor` chunk and only
// fetched on the login screen. Imports are eager-prefetched as soon as the
// login screen mounts so the chunk is ready by the time the user reaches the
// password step.
const LazyLanyard = lazy(() => import("./components/Lanyard/Lanyard"))
function prefetchLanyardChunk() {
  // Side-effect import; ignore the returned promise.
  void import("./components/Lanyard/Lanyard")
}

const loadSessionSnapshot = sessionStorageLib.loadSessionSnapshot
const persistSessionSnapshot = sessionStorageLib.persistSessionSnapshot
const clearSessionSnapshot = sessionStorageLib.clearSessionSnapshot
const refreshSessionSnapshot =
  typeof sessionStorageLib.refreshSessionSnapshot === "function"
    ? sessionStorageLib.refreshSessionSnapshot
    : () => null

const EMPTY_STUDENT: StudentInfo = {
  name: '', regNo: '', program: '', department: '',
  batch: 0, section: '', semester: 0,
  mobile: '', advisorName: '', advisorEmail: '', advisorPhone: '',
  academicAdvisorName: '', academicAdvisorEmail: '', academicAdvisorPhone: '',
  academicYear: '', enrollmentDate: '',
}

// ─── Types ─────────────────────────────────────────────────────────────────────
type Screen = "home" | "attendance" | "schedule" | "calendar" | "marks" | "mess" | "profile" | "cooking" | "community" | "resources" | "portal"
type LoginStep = "email" | "password"
const THEME_OPTIONS = [
  { key: "dark", label: "Midnight" },
  { key: "light", label: "Daylight" },
  { key: "pink", label: "Rose" },
  { key: "catppuccin", label: "Lilac" },
  { key: "graphite", label: "Graphite" },
  { key: "cosmic-night", label: "Nebula" },
  { key: "northern-lights", label: "Mint" },
  { key: "starry-night", label: "Cobalt" },
  { key: "mocha-mousse", label: "Sand" },
  { key: "darkmatter", label: "Ember" },
] as const
type Theme = (typeof THEME_OPTIONS)[number]["key"]
type ChangelogEntry = {
  version: string
  summary: string
  added: string[]
  improved: string[]
  removed?: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
}

function normalizeChangelogEntries(source: unknown): ChangelogEntry[] {
  if (!Array.isArray(source)) return []
  return source.flatMap((rawEntry) => {
    if (!isRecord(rawEntry)) return []
    const version = typeof rawEntry.version === "string" ? rawEntry.version.trim() : ""
    const summary = typeof rawEntry.summary === "string" ? rawEntry.summary.trim() : ""
    const added = toStringArray(rawEntry.added)
    const improved = toStringArray(rawEntry.improved)
    const removed = toStringArray(rawEntry.removed)
    if (!version || !summary || added.length === 0 || improved.length === 0) return []
    return [{
      version,
      summary,
      added,
      improved,
      removed: removed.length > 0 ? removed : undefined,
    }]
  })
}

function parseVersionSegments(version: string): number[] {
  const cleanVersion = version.trim().replace(/^[^\d]*/, "")
  return cleanVersion.split(".").map((segment) => {
    const parsed = Number.parseInt(segment, 10)
    return Number.isFinite(parsed) ? parsed : 0
  })
}

function compareChangelogVersions(a: string, b: string): number {
  const aParts = parseVersionSegments(a)
  const bParts = parseVersionSegments(b)
  const maxLen = Math.max(aParts.length, bParts.length)
  for (let idx = 0; idx < maxLen; idx += 1) {
    const aValue = aParts[idx] ?? 0
    const bValue = bParts[idx] ?? 0
    if (aValue !== bValue) return aValue - bValue
  }
  return 0
}

const THEME_KEYS = new Set<Theme>(THEME_OPTIONS.map((theme) => theme.key))
const DARK_THEMES = new Set<Theme>([
  "dark",
  "graphite",
  "cosmic-night",
  "starry-night",
  "darkmatter",
])
const CHANGELOG_ENTRIES = normalizeChangelogEntries(changelogEntriesData)
const LATEST_CHANGELOG_INDEX = CHANGELOG_ENTRIES.length > 0
  ? CHANGELOG_ENTRIES.reduce(
    (bestIndex, entry, idx) =>
      compareChangelogVersions(entry.version, CHANGELOG_ENTRIES[bestIndex]?.version ?? "") > 0
        ? idx
        : bestIndex,
    0,
  )
  : -1
const CURRENT_APP_VERSION = CHANGELOG_ENTRIES[LATEST_CHANGELOG_INDEX]?.version ?? 'v1.0.0'
const APP_RUNTIME_VERSION_KEY = 'arch.runtime.version'
const APP_RUNTIME_BUILD_KEY = 'arch.runtime.build'
const CURRENT_RUNTIME_BUILD = 'marks-hotfix-2026-03-29-01'
const SPECIAL_FRUIT_SURPRISES = ['✨', '🍉', '🍍', '🥭', '🍓'] as const
const QUICK_DOCK_STORAGE_KEY = 'arch.quickDockTabs.v1'
const FLOATING_LAYOUT_STORAGE_KEY = 'arch.floatingDockLayout.v1'
const FLOATING_TAB_ORDER: Screen[] = ['home', 'attendance', 'schedule', 'calendar', 'marks', 'mess', 'community', 'resources', 'portal', 'profile']
const FLOATING_DOCK_DEFAULT_ORDER: Screen[] = ['home', 'attendance', 'schedule', 'calendar', 'marks', 'profile']
const FLOATING_TAB_KEYS = new Set<Screen>(['home', 'attendance', 'schedule', 'calendar', 'marks', 'mess', 'community', 'resources', 'portal', 'profile'])
interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed" }>
}

function normalizeFloatingDockLayout(source: unknown): Screen[] {
  if (!Array.isArray(source)) return []
  const seen = new Set<Screen>()
  const out: Screen[] = []
  for (const item of source) {
    if ((item === 'home' || item === 'attendance' || item === 'schedule' || item === 'calendar' || item === 'marks' || item === 'mess' || item === 'community' || item === 'resources' || item === 'portal' || item === 'profile') && !seen.has(item)) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

// ─── Theme helpers ─────────────────────────────────────────────────────────────
function isTheme(value: string | null): value is Theme {
  return !!value && THEME_KEYS.has(value as Theme)
}

function applyTheme(t: Theme) {
  const root = document.documentElement
  root.classList.remove(...THEME_OPTIONS.map((theme) => `theme-${theme.key}`))
  root.classList.remove("theme-tone-dark", "theme-tone-light")
  root.classList.add(`theme-${t}`)
  root.classList.add(DARK_THEMES.has(t) ? "theme-tone-dark" : "theme-tone-light")
}

function getSavedTheme(): Theme {
  const saved = localStorage.getItem("theme")
  return isTheme(saved) ? saved : "dark"
}

// Apply saved theme immediately (before React renders to prevent flash)
applyTheme(getSavedTheme())

// ─── Constants ─────────────────────────────────────────────────────────────────

// ─── Helpers ───────────────────────────────────────────────────────────────────
function fmt12(time24: string): string {
  const [hStr, mStr] = time24.trim().split(":")
  const h = parseInt(hStr ?? "0", 10)
  const m = mStr ?? "00"
  const ampm = h >= 12 ? "PM" : "AM"
  const h12 = h % 12 === 0 ? 12 : h % 12
  return `${h12}:${m} ${ampm}`
}

function supportsWebPush(): boolean {
  return 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window
}

function vapidBase64ToArrayBuffer(base64String: string): ArrayBuffer {
  const normalized = base64String.replace(/-/g, '+').replace(/_/g, '/')
  const padding = '='.repeat((4 - (normalized.length % 4)) % 4)
  const rawData = atob(`${normalized}${padding}`)
  const buffer = new ArrayBuffer(rawData.length)
  const outputArray = new Uint8Array(buffer)
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i)
  }
  return buffer
}

const ADMIN_PROFILE_ID = 'as6977'
function isAdminProfileUser(identity: string): boolean {
  const normalized = identity.trim().toLowerCase()
  if (!normalized) return false
  const localPart = normalized.split('@')[0] || ''
  return normalized === ADMIN_PROFILE_ID || localPart === ADMIN_PROFILE_ID
}

function fmtTimeSlot(slot: string): { start: string; end: string } {
  const [s, e] = slot.split("\u2013")
  return { start: fmt12(s ?? ""), end: fmt12(e ?? "") }
}

function nowMinutes(): number {
  const d = new Date()
  return d.getHours() * 60 + d.getMinutes()
}

function parseSlotStart(slot: string): number {
  const part = slot.split("\u2013")[0] ?? "00:00"
  const [h, m] = part.split(":").map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function parseSlotEnd(slot: string): number {
  const part = slot.split("\u2013")[1] ?? "00:00"
  const [h, m] = part.split(":").map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

// Live clock — updates every minute, triggers re-render for isLive/isDone state
function useClock(): number {
  const [now, setNow] = useState(nowMinutes)
  useEffect(() => {
    const id = setInterval(() => setNow(nowMinutes()), 60_000)
    return () => clearInterval(id)
  }, [])
  return now
}

function useCountUp(target: number, duration = 900): number {
  const [val, setVal] = useState(0)
  const reducedMotion = useReducedMotion()
  useEffect(() => {
    let raf = 0
    if (target === 0 || reducedMotion) {
      raf = requestAnimationFrame(() => setVal(target))
      return () => cancelAnimationFrame(raf)
    }
    let start: number | null = null
    const step = (ts: number) => {
      if (!start) start = ts
      const progress = Math.min((ts - start) / duration, 1)
      // easeOutCubic
      const eased = 1 - Math.pow(1 - progress, 3)
      // Snap to the exact target on the final frame so the displayed number is
      // the raw value (no rounding loss). Intermediate frames stay smooth via
      // a 1-decimal quantization that only affects the animation, not the
      // final settled value.
      setVal(progress >= 1 ? target : parseFloat((eased * target).toFixed(1)))
      if (progress < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [target, duration, reducedMotion])
  return val
}

function useNowTimestamp(intervalMs = 60_000): number {
  const [nowTs, setNowTs] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNowTs(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return nowTs
}

function useDayOrder(): [number | null, (d: number | null) => void] {
  const todayKey = todayIsoDate()
  const [dayOrder, setDayOrderState] = useState<number | null>(() => {
    const saved = localStorage.getItem("dayOrder")
    if (!saved) return null
    try {
      const parsed = JSON.parse(saved) as { day?: unknown; date?: unknown }
      if (
        typeof parsed?.day === 'number' &&
        Number.isFinite(parsed.day) &&
        parsed.day >= 1 &&
        parsed.day <= 5 &&
        typeof parsed?.date === 'string' &&
        parsed.date === todayKey
      ) {
        return parsed.day
      }
    } catch {
      // ignore legacy/plain value
    }
    localStorage.removeItem("dayOrder")
    return null
  })
  const setDayOrder = useCallback((d: number | null) => {
    if (typeof d !== 'number' || !Number.isFinite(d)) {
      localStorage.removeItem("dayOrder")
      setDayOrderState(null)
      return
    }
    const next = Math.max(1, Math.min(5, Math.round(d)))
    localStorage.setItem("dayOrder", JSON.stringify({ day: next, date: todayKey }))
    setDayOrderState(next)
  }, [todayKey])
  return [dayOrder, setDayOrder]
}

function firstName(fullName: string): string {
  const parts = fullName.trim().split(" ")
  return parts[0] ?? fullName
}

function toTitle(str: string): string {
  return str.toLowerCase().replace(/\b\w/g, c => c.toUpperCase())
}

const SRM_EMAIL_DOMAIN = 'srmist.edu.in'
const FEEDBACK_EMAIL = 'arch.unbeaten936@passinbox.com'
const FEEDBACK_MAILTO = `mailto:${FEEDBACK_EMAIL}?subject=Arch%20Feedback`
const APP_VALID_PATHS = new Set(['/', '/index.html'])

type AttendanceSnapshotEntry = {
  courseLabel: string
  title: string
  conducted: number
  absent: number
}
type AttendanceSnapshot = Record<string, AttendanceSnapshotEntry>
type AttendanceUpdateKind = 'present' | 'absent' | 'updated'
type AttendancePollingMode = 'active-class' | 'between-classes' | 'off-hours' | 'idle-day' | 'weekend'
type AttendanceUpdateNotice = {
  courseLabel: string
  title: string
  status: AttendanceUpdateKind
}
type TimetableByDay = Record<number, string[]>
type CourseSlotOverrides = Record<string, string>
type TabCachePayload = {
  attendance: AttendanceCourse[]
  marks: InternalMark[]
  calendarEvents: AcademicCalendarEvent[]
  timetableByDay: TimetableByDay
  registeredCourses: RegisteredCourse[]
  courseSlotOverrides: CourseSlotOverrides
  studentBatch: number | null
  dayOrder: number | null
  lastUpdatedIso: string | null
  savedAt: number
  cacheVersion: number
}

const ATTENDANCE_SNAPSHOT_PREFIX = 'arch.attendance.snapshot.'
const TAB_CACHE_PREFIX = 'arch.tabcache.v1.'
const TAB_CACHE_VERSION = 6
const TAB_CACHE_MAX_AGE_MS = 21 * 24 * 60 * 60 * 1000
const DAY_ORDER_REFRESH_MS = 10 * 60 * 1000
const ATTENDANCE_POLL_INTERVALS: Record<AttendancePollingMode, number> = {
  'active-class': 20 * 1000,
  'between-classes': 60 * 1000,
  'off-hours': 7 * 60 * 1000,
  'idle-day': 15 * 60 * 1000,
  'weekend': 25 * 60 * 1000,
}

function getAttendanceSnapshotStorageKey(email: string): string {
  return `${ATTENDANCE_SNAPSHOT_PREFIX}${encodeURIComponent(email.trim().toLowerCase())}`
}

function getTabCacheStorageKey(email: string): string {
  return `${TAB_CACHE_PREFIX}${encodeURIComponent(email.trim().toLowerCase())}`
}

function decodeUserKey(raw: string, encoded: boolean): string {
  const source = encoded
    ? (() => {
      try { return decodeURIComponent(raw) } catch { return raw }
    })()
    : raw
  return source.trim().toLowerCase()
}

function cleanupStaleLocalEntries(activeEmail: string | null): void {
  const normalizedActive = activeEmail?.trim().toLowerCase() || ''
  const keys = Object.keys(localStorage)
  const now = Date.now()

  for (const key of keys) {
    if (key.startsWith('academia.student.')) {
      const email = decodeUserKey(key.slice('academia.student.'.length), false)
      if (!email || (normalizedActive && email !== normalizedActive)) {
        localStorage.removeItem(key)
      }
      continue
    }

    if (key.startsWith(ATTENDANCE_SNAPSHOT_PREFIX)) {
      const email = decodeUserKey(key.slice(ATTENDANCE_SNAPSHOT_PREFIX.length), true)
      if (!email || (normalizedActive && email !== normalizedActive)) {
        localStorage.removeItem(key)
      }
      continue
    }

    if (key.startsWith(TAB_CACHE_PREFIX)) {
      const email = decodeUserKey(key.slice(TAB_CACHE_PREFIX.length), true)
      if (!email || (normalizedActive && email !== normalizedActive)) {
        localStorage.removeItem(key)
        continue
      }
      try {
        const payload = JSON.parse(localStorage.getItem(key) || '{}') as Partial<TabCachePayload>
        const cacheVersion = typeof payload.cacheVersion === 'number' ? payload.cacheVersion : 0
        const savedAt = typeof payload.savedAt === 'number' ? payload.savedAt : 0
        if (cacheVersion < TAB_CACHE_VERSION || savedAt <= 0 || (now - savedAt) > TAB_CACHE_MAX_AGE_MS) {
          localStorage.removeItem(key)
        }
      } catch {
        localStorage.removeItem(key)
      }
    }
  }
}

function normalizeTimetableByDay(raw: unknown, fallback: TimetableByDay = {}): TimetableByDay {
  if (!raw || typeof raw !== 'object') return fallback
  const parsed: TimetableByDay = {}
  for (let day = 1; day <= 5; day += 1) {
    const value = (raw as Record<string, unknown>)[String(day)] ?? (raw as Record<number, unknown>)[day]
    if (!Array.isArray(value)) continue
    const slots = value
      .map((slot) => (typeof slot === 'string' ? slot.trim().toUpperCase() : ''))
      .filter((slot) => slot.length > 0)
      .slice(0, 12)
    if (slots.length > 0) parsed[day] = slots
  }
  return Object.keys(parsed).length > 0 ? parsed : fallback
}

function normalizeCourseSlotOverrides(raw: unknown): CourseSlotOverrides {
  if (!raw || typeof raw !== 'object') return {}
  const normalized: CourseSlotOverrides = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof key !== 'string' || !key.includes('|')) continue
    if (typeof value !== 'string') continue
    const slot = value.trim().toUpperCase()
    if (!slot) continue
    normalized[key] = slot
  }
  return normalized
}

function readTabCache(email: string): TabCachePayload | null {
  if (!email) return null
  const raw = localStorage.getItem(getTabCacheStorageKey(email))
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<TabCachePayload>
    const cacheVersion = typeof parsed.cacheVersion === 'number' ? parsed.cacheVersion : 0
    const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : 0
    if (cacheVersion < TAB_CACHE_VERSION || savedAt <= 0 || (Date.now() - savedAt) > TAB_CACHE_MAX_AGE_MS) {
      localStorage.removeItem(getTabCacheStorageKey(email))
      return null
    }
    const studentBatch = typeof parsed.studentBatch === 'number' && parsed.studentBatch >= 1 ? parsed.studentBatch : null
    return {
      attendance: Array.isArray(parsed.attendance) ? parsed.attendance as AttendanceCourse[] : [],
      marks: Array.isArray(parsed.marks) ? parsed.marks as InternalMark[] : [],
      calendarEvents: Array.isArray(parsed.calendarEvents) ? parsed.calendarEvents as AcademicCalendarEvent[] : [],
      timetableByDay: normalizeTimetableByDay(parsed.timetableByDay),
      registeredCourses: Array.isArray(parsed.registeredCourses) ? parsed.registeredCourses as RegisteredCourse[] : [],
      courseSlotOverrides: normalizeCourseSlotOverrides(parsed.courseSlotOverrides),
      studentBatch,
      dayOrder: typeof parsed.dayOrder === 'number' && parsed.dayOrder >= 1 && parsed.dayOrder <= 5 ? parsed.dayOrder : null,
      lastUpdatedIso: typeof parsed.lastUpdatedIso === 'string' ? parsed.lastUpdatedIso : null,
      savedAt,
      cacheVersion: TAB_CACHE_VERSION,
    }
  } catch {
    localStorage.removeItem(getTabCacheStorageKey(email))
    return null
  }
}

function writeTabCache(email: string, payload: TabCachePayload): void {
  if (!email) return
  localStorage.setItem(getTabCacheStorageKey(email), JSON.stringify(payload))
}

function isStandalonePwaDisplayMode(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean }
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    nav.standalone === true ||
    document.referrer.startsWith('android-app://')
  )
}

function createAttendanceSnapshot(courses: AttendanceCourse[]): AttendanceSnapshot {
  const snapshot: AttendanceSnapshot = {}
  for (const course of courses) {
    const key = `${course.code}|${course.type}`
    snapshot[key] = {
      courseLabel: key,
      title: course.title,
      conducted: course.conducted,
      absent: course.absent,
    }
  }
  return snapshot
}

function detectAttendanceUpdates(previous: AttendanceSnapshot | null, next: AttendanceSnapshot): AttendanceUpdateNotice[] {
  if (!previous) return []
  const updates: AttendanceUpdateNotice[] = []
  for (const [key, current] of Object.entries(next)) {
    const prev = previous[key]
    if (!prev) continue
    const deltaConducted = current.conducted - prev.conducted
    const deltaAbsent = current.absent - prev.absent
    if (deltaConducted <= 0 && deltaAbsent <= 0) continue
    const status: AttendanceUpdateKind =
      deltaConducted > 0 && deltaAbsent === 0
        ? 'present'
        : deltaConducted > 0 && deltaAbsent === deltaConducted
          ? 'absent'
          : 'updated'
    updates.push({
      courseLabel: current.courseLabel,
      title: current.title,
      status,
    })
  }
  return updates
}

function resolveAttendancePollingMode(
  dayOrder: number | null,
  timetableCourses: TimetableCourseRef[],
  timetableByDay: TimetableByDay,
  now = new Date()
): AttendancePollingMode {
  const weekday = now.getDay()
  if (weekday === 0 || weekday === 6) return 'weekend'

  const todayClasses = getTodayClasses(dayOrder, timetableCourses, timetableByDay)
  const windows = todayClasses
    .map((slot) => ({
      start: parseSlotStart(slot.timeSlot),
      end: parseSlotEnd(slot.timeSlot),
    }))
    .filter((slotWindow) => Number.isFinite(slotWindow.start) && Number.isFinite(slotWindow.end) && slotWindow.end > slotWindow.start)

  if (windows.length === 0) return 'idle-day'

  const nowMinutesValue = now.getHours() * 60 + now.getMinutes()
  if (windows.some((slotWindow) => nowMinutesValue >= slotWindow.start && nowMinutesValue < slotWindow.end)) {
    return 'active-class'
  }

  const firstClassStart = Math.min(...windows.map((slotWindow) => slotWindow.start))
  const lastClassEnd = Math.max(...windows.map((slotWindow) => slotWindow.end))
  if (nowMinutesValue < firstClassStart || nowMinutesValue >= lastClassEnd) {
    return 'off-hours'
  }
  return 'between-classes'
}

function getAdaptiveAttendancePollIntervalMs(
  dayOrder: number | null,
  timetableCourses: TimetableCourseRef[],
  timetableByDay: TimetableByDay
): number {
  const mode = resolveAttendancePollingMode(dayOrder, timetableCourses, timetableByDay)
  const baseInterval = ATTENDANCE_POLL_INTERVALS[mode]
  if (document.hidden) return Math.max(baseInterval, 3 * 60 * 1000)
  return baseInterval
}

function normalizeAppPath(pathname: string): string {
  if (!pathname || pathname === '/') return '/'
  return pathname.replace(/\/+$/, '') || '/'
}

function normalizeLoginEmail(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (!trimmed) return ''
  return trimmed.includes('@') ? trimmed : `${trimmed}@${SRM_EMAIL_DOMAIN}`
}

function emailLocalPart(raw: string): string {
  const normalized = normalizeLoginEmail(raw)
  return normalized.split('@')[0] ?? normalized
}

function mergeStudent(base: StudentInfo, patch: Partial<StudentInfo>): StudentInfo {
  const pick = (next: string | undefined, prev: string) => (next && next.trim() ? next : prev)
  return {
    ...base,
    name: pick(patch.name, base.name),
    regNo: pick(patch.regNo, base.regNo),
    program: pick(patch.program, base.program),
    department: pick(patch.department, base.department),
    section: pick(patch.section, base.section),
    semester: typeof patch.semester === 'number' && patch.semester > 0 ? patch.semester : base.semester,
    batch: typeof patch.batch === 'number' && patch.batch > 0 ? patch.batch : base.batch,
    mobile: pick(patch.mobile, base.mobile),
    advisorName: pick(patch.advisorName, base.advisorName),
    advisorEmail: pick(patch.advisorEmail, base.advisorEmail),
    advisorPhone: pick(patch.advisorPhone, base.advisorPhone),
    academicAdvisorName: pick(patch.academicAdvisorName, base.academicAdvisorName),
    academicAdvisorEmail: pick(patch.academicAdvisorEmail, base.academicAdvisorEmail),
    academicAdvisorPhone: pick(patch.academicAdvisorPhone, base.academicAdvisorPhone),
    academicYear: pick(patch.academicYear, base.academicYear),
    enrollmentDate: pick(patch.enrollmentDate, base.enrollmentDate),
  }
}

function hasStudentPatchData(patch: Partial<StudentInfo>): boolean {
  return Object.values(patch).some((value) => {
    if (typeof value === 'string') return value.trim().length > 0
    if (typeof value === 'number') return value > 0
    return Boolean(value)
  })
}

function nextIsoDate(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

function toMonthLabel(monthKey: string): string {
  const [year, month] = monthKey.split('-').map(Number)
  const d = new Date(year ?? 2026, (month ?? 1) - 1, 1)
  return d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' })
}

function toPrettyDate(isoDate: string): string {
  const [year, month, day] = isoDate.split('-').map(Number)
  const d = new Date(year ?? 2026, (month ?? 1) - 1, day ?? 1)
  return d.toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
}

function icsEscape(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;')
}

function applyCreditsToAttendance(
  attendance: AttendanceCourse[],
  credits: Record<string, number>
): AttendanceCourse[] {
  if (Object.keys(credits).length === 0) return attendance
  return attendance.map(course => ({
    ...course,
    credit: credits[course.code] ?? course.credit,
  }))
}

function attendanceCourseKey(course: Pick<AttendanceCourse, 'code' | 'type'>): string {
  return `${course.code.trim().toUpperCase()}|${course.type}`
}

function normalizeCourseCode(code: string): string {
  return code.trim().toUpperCase()
}

function applyCourseSlotOverrides(
  attendance: AttendanceCourse[],
  courseSlotOverrides: CourseSlotOverrides
): AttendanceCourse[] {
  if (Object.keys(courseSlotOverrides).length === 0) return attendance
  return attendance.map((course) => {
    const overrideSlot = courseSlotOverrides[attendanceCourseKey(course)]
    if (!overrideSlot || overrideSlot === course.slot) return course
    return {
      ...course,
      slot: overrideSlot,
    }
  })
}

function overallPct(courses: AttendanceCourse[]): number | null {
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

// Render a number with full precision, no rounding or padding. Trailing
// zeros are not added; whatever JS stringifies for the underlying float is
// what the user sees. Non-finite or null inputs render as '0'.
function formatExactNumber(n: number | null | undefined): string {
  // Missing data renders as an em dash — never as 0 (missing is not zero).
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  return String(n)
}

// Arch-derived aggregates (weighted overall %, projections) are floats with
// long binary tails. They are calculations, not official SRM values, so they
// render at 2 decimals like SRM's own formatting instead of leaking
// 74.50980392156863 into the UI.
function formatDerivedNumber(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—'
  const rounded = Math.round(n * 100) / 100
  return Number.isInteger(rounded) ? String(rounded) : String(rounded)
}

function attnClass(pct: number | null): "danger" | "ok" | "unknown" {
  if (pct === null || !Number.isFinite(pct)) return "unknown"
  // SRM policy: exactly 75% is compliant; only below 75% is at risk.
  return pct >= 75 ? "ok" : "danger"
}

// Structured outcome of a source sync. These stay distinct on purpose: a 403
// upstream, a parser drift, a dead session and a dead network are different
// problems for the student and need different copy.
type SourceSyncState =
  | "idle"
  | "loading"
  | "data"
  | "empty"
  | "auth_failure"
  | "captcha_required"
  | "parser_failure"
  | "upstream_failure"
  | "network_failure"

const SOURCE_FAILURE_STATES: readonly SourceSyncState[] = [
  "auth_failure",
  "captcha_required",
  "parser_failure",
  "upstream_failure",
  "network_failure",
]

function isSourceFailure(state: SourceSyncState): boolean {
  return SOURCE_FAILURE_STATES.includes(state)
}

function classifySourceError(err: unknown): { state: SourceSyncState; message: string } {
  const raw = err instanceof Error ? err.message : String(err ?? "")
  const msg = raw.toLowerCase()
  if (msg.includes("captcha")) {
    return {
      state: "captcha_required",
      message: "SRM needs a CAPTCHA before it will release your data. Finish it from the Portal screen.",
    }
  }
  if (
    msg.includes("not authenticated") ||
    msg.includes("session expired") ||
    msg.includes("session_missing") ||
    msg.includes("invalid credentials") ||
    msg.includes("[forbidden]") ||
    msg.includes("http 401")
  ) {
    return {
      state: "auth_failure",
      message: "Your SRM session is no longer valid. Sign in again to refresh it.",
    }
  }
  if (
    msg.includes("failed to fetch") ||
    msg.includes("networkerror") ||
    msg.includes("load failed") ||
    msg.includes("network request") ||
    (msg.includes("offline") && !msg.includes("page"))
  ) {
    return {
      state: "network_failure",
      message: "Couldn't reach SRM. Check your connection and retry.",
    }
  }
  if (msg.includes("could not parse") || msg.includes("structure may have changed")) {
    return {
      state: "parser_failure",
      message: "SRM served a page Arch couldn't read. Attendance isn't zero — just unreadable.",
    }
  }
  if (msg.includes("http 403") || msg.includes("denies access") || msg.includes("disabled between semesters")) {
    return {
      state: "upstream_failure",
      message: "Academia refused this page (HTTP 403). Retry later or connect Student Portal.",
    }
  }
  if (msg.includes("http 5") || msg.includes("server error")) {
    return {
      state: "upstream_failure",
      message: "SRM returned a server error. Your last good data is kept — retry in a minute.",
    }
  }
  return {
    state: "upstream_failure",
    message: raw || "The SRM source could not be read right now.",
  }
}

const ROMAN_TO_INT: Record<string, number> = {
  I: 1,
  II: 2,
  III: 3,
  IV: 4,
  V: 5,
  VI: 6,
  VII: 7,
  VIII: 8,
  IX: 9,
  X: 10,
}

function normalizeAssessmentToken(test: string): string {
  return test.toUpperCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim()
}

function assessmentPrefix(test: string): string {
  const normalized = normalizeAssessmentToken(test)
  const prefix = normalized.match(/^[A-Z]+/)
  return prefix?.[0] ?? normalized
}

function assessmentIndex(test: string): number {
  const normalized = normalizeAssessmentToken(test)
  const digitMatch = normalized.match(/\d+/)
  if (digitMatch?.[0]) return Number.parseInt(digitMatch[0], 10)
  const romanMatches = normalized.match(/\b(?:X|IX|IV|V?I{1,3})\b/g)
  if (!romanMatches || romanMatches.length === 0) return Number.MAX_SAFE_INTEGER
  const roman = romanMatches[romanMatches.length - 1]!
  return ROMAN_TO_INT[roman] ?? Number.MAX_SAFE_INTEGER
}

function compareAssessmentNames(a: string, b: string): number {
  const prefixDiff = assessmentPrefix(a).localeCompare(assessmentPrefix(b))
  if (prefixDiff !== 0) return prefixDiff
  const indexDiff = assessmentIndex(a) - assessmentIndex(b)
  if (indexDiff !== 0) return indexDiff
  return normalizeAssessmentToken(a).localeCompare(normalizeAssessmentToken(b))
}

function formatAssessmentLabel(test: string): string {
  const normalized = normalizeAssessmentToken(test).replace(
    /\b(X|IX|IV|V?I{1,3})\b/g,
    (token) => String(ROMAN_TO_INT[token] ?? token),
  )
  return normalized.replace(/([A-Z]+)-(\d+)/g, "$1 $2")
}

function compareInternalMarks(a: InternalMark, b: InternalMark): number {
  const byAssessment = compareAssessmentNames(a.test, b.test)
  if (byAssessment !== 0) return byAssessment
  return a.max - b.max
}

function shortCourseTitle(title: string): string {
  const cleaned = title.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= 34) return cleaned
  return `${cleaned.slice(0, 31).trimEnd()}…`
}

// ─── Icons ─────────────────────────────────────────────────────────────────────
const Icons = {
  Home: () => (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
      <polyline points="9 22 9 12 15 12 15 22"/>
    </svg>
  ),
  Calendar: () => (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2"/>
      <line x1="16" y1="2" x2="16" y2="6"/>
      <line x1="8" y1="2" x2="8" y2="6"/>
      <line x1="3" y1="10" x2="21" y2="10"/>
    </svg>
  ),
  BarChart: () => (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="20" x2="18" y2="10"/>
      <line x1="12" y1="20" x2="12" y2="4"/>
      <line x1="6" y1="20" x2="6" y2="14"/>
    </svg>
  ),
  Person: () => (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
      <circle cx="12" cy="7" r="4"/>
    </svg>
  ),
  Eye: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/>
      <circle cx="12" cy="12" r="3"/>
    </svg>
  ),
  EyeOff: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
      <line x1="1" y1="1" x2="23" y2="23"/>
    </svg>
  ),
  Refresh: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="23 4 23 10 17 10"/>
      <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
    </svg>
  ),
  Close: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  ),
  Mail: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
      <polyline points="22,6 12,13 2,6"/>
    </svg>
  ),
  ExternalLink: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>
      <polyline points="15 3 21 3 21 9"/>
      <line x1="10" y1="14" x2="21" y2="3"/>
    </svg>
  ),
  Phone: () => (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07A19.5 19.5 0 0 1 4.69 13a19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 3.6 2.18h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L7.91 9.91a16 16 0 0 0 6.18 6.18l.95-.95a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92z"/>
    </svg>
  ),
  LogOut: () => (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
      <polyline points="16 17 21 12 16 7"/>
      <line x1="21" y1="12" x2="9" y2="12"/>
    </svg>
  ),
  ChevronLeft: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="15 18 9 12 15 6"/>
    </svg>
  ),
  ChevronRight: () => (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="9 18 15 12 9 6"/>
    </svg>
  ),
  Bell: () => (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/>
      <path d="M13.73 21a2 2 0 0 1-3.46 0"/>
    </svg>
  ),
  Shield: () => (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l7 3v6c0 5-3.2 8.5-7 10-3.8-1.5-7-5-7-10V6l7-3z"/>
      <path d="M9 12l2 2 4-4"/>
    </svg>
  ),
  Trend: () => (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
      <polyline points="3 16 9 10 13 14 21 6"/>
      <polyline points="15 6 21 6 21 12"/>
    </svg>
  ),
}

// ─── Pull-to-refresh hook ──────────────────────────────────────────────────────
function usePullToRefresh(onRefresh: () => void, enabled: boolean) {
  const onRefreshRef = useRef(onRefresh)
  useEffect(() => { onRefreshRef.current = onRefresh }, [onRefresh])
  const startY = useRef(0)
  const pullRef = useRef(0)
  const [pullPct, setPullPct] = useState(0)
  useEffect(() => {
    if (!enabled) return
    const onStart = (e: TouchEvent) => {
      if (window.scrollY > 8) return
      startY.current = e.touches[0]?.clientY ?? 0
    }
    const onMove = (e: TouchEvent) => {
      const dy = (e.touches[0]?.clientY ?? 0) - startY.current
      if (dy > 0 && window.scrollY <= 0) {
        pullRef.current = Math.min(dy / 80, 1)
        setPullPct(pullRef.current)
      } else if (dy <= 0 && pullRef.current > 0) {
        pullRef.current = 0
        setPullPct(0)
      }
    }
    const onEnd = () => {
      if (pullRef.current >= 1) onRefreshRef.current()
      pullRef.current = 0
      setPullPct(0)
    }
    document.addEventListener('touchstart', onStart, { passive: true })
    document.addEventListener('touchmove', onMove, { passive: true })
    document.addEventListener('touchend', onEnd, { passive: true })
    return () => {
      document.removeEventListener('touchstart', onStart)
      document.removeEventListener('touchmove', onMove)
      document.removeEventListener('touchend', onEnd)
    }
  }, [enabled])
  return pullPct
}

// ─── Attendance donut ─────────────────────────────────────────────────────────
function AttendanceDonut({ pct, animated, hasData = true }: { pct: number; animated: number; hasData?: boolean }) {
  const r = 34
  const circ = 2 * Math.PI * r
  const dash = hasData ? (animated / 100) * circ : 0
  const cls = hasData ? attnClass(pct) : 'unknown'
  const strokeColor = !hasData || cls === 'unknown' ? 'var(--ink-7, #8E8E93)' : cls === 'ok' ? '#34C759' : '#FF3B30'
  return (
    <svg viewBox="0 0 100 100" className={`att-donut${hasData ? '' : ' unknown'}`}>
      <circle cx="50" cy="50" r={r} fill="none" strokeWidth="11" className="att-donut-track" />
      <circle
        cx="50" cy="50" r={r} fill="none" strokeWidth="11"
        stroke={strokeColor}
        strokeDasharray={`${dash.toFixed(2)} ${circ.toFixed(2)}`}
        strokeLinecap="round"
        transform="rotate(-90 50 50)"
        style={{ transition: 'stroke-dasharray 0.8s cubic-bezier(0.22,1,0.36,1)' }}
      />
      <text
        x="50" y="50" textAnchor="middle" dominantBaseline="central"
        className={`att-donut-label${hasData && formatDerivedNumber(animated).length > 4 ? ' long' : ''}`}
      >
        {hasData ? `${formatDerivedNumber(animated)}%` : '—'}
      </text>
    </svg>
  )
}

// ─── Desktop page header (hidden on mobile via CSS) ───────────────────────────
function DesktopPageHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <div className="desktop-screen-header">
      <div className="dsh-title">{title}</div>
      {subtitle && <div className="dsh-subtitle">{subtitle}</div>}
    </div>
  )
}

// ─── Circulars screen ─────────────────────────────────────────────────────────
// Academic year derived from the event dates themselves (e.g. 2026-07..2026-12
// → "AY 2026–27"). Never hardcoded: the planner rolls every semester.
function calendarYearLabel(events: AcademicCalendarEvent[]): string {
  const years = Array.from(new Set(events.map((e) => e.date.slice(0, 4)))).sort()
  if (years.length === 0) return ''
  const first = Number.parseInt(years[0] ?? '', 10)
  const last = Number.parseInt(years[years.length - 1] ?? '', 10)
  if (!Number.isFinite(first)) return ''
  if (!Number.isFinite(last) || last <= first) return `AY ${first}–${String(first + 1).slice(2)}`
  return `AY ${first}–${String(last).slice(2)}`
}

function CalendarScreen({ events, loading, error, onDayOrderSync }: {
  events: AcademicCalendarEvent[]
  loading: boolean
  error: string
  onDayOrderSync: (d: number) => void
}) {
  const monthKeys = useMemo(
    () => Array.from(new Set(events.map(e => e.date.slice(0, 7)))).sort(),
    [events]
  )
  const [selectedMonth, setSelectedMonth] = useState('')
  const [selectedDate, setSelectedDate] = useState('')

  const currentMonth = todayIsoDate().slice(0, 7)
  const activeMonth = (selectedMonth && monthKeys.includes(selectedMonth))
    ? selectedMonth
    : (monthKeys.includes(currentMonth) ? currentMonth : (monthKeys[0] ?? currentMonth))
  const monthIdx = monthKeys.indexOf(activeMonth)

  const eventsByDate = useMemo(() => {
    const map: Record<string, AcademicCalendarEvent[]> = {}
    events.forEach(ev => {
      if (!map[ev.date]) map[ev.date] = []
      map[ev.date]!.push(ev)
    })
    return map
  }, [events])

  const [year, month] = activeMonth.split('-').map(Number)
  const nowDate = new Date()
  const todayKey = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, '0')}-${String(nowDate.getDate()).padStart(2, '0')}`
  const firstWeekday = new Date(year ?? 2026, (month ?? 1) - 1, 1).getDay()
  const daysInMonth = new Date(year ?? 2026, month ?? 1, 0).getDate()
  const calendarCells = [
    ...Array.from({ length: firstWeekday }, () => 0),
    ...Array.from({ length: daysInMonth }, (_, i) => i + 1),
  ]

  const defaultSelectedDate = todayKey.startsWith(activeMonth) ? todayKey : ''
  const effectiveSelectedDate = (selectedDate && selectedDate.startsWith(activeMonth))
    ? selectedDate
    : defaultSelectedDate
  const selectedEvents = effectiveSelectedDate ? (eventsByDate[effectiveSelectedDate] ?? []) : []
  const monthEvents = useMemo(
    () => events.filter(ev => ev.date.startsWith(activeMonth)),
    [events, activeMonth]
  )

  function exportIcsFile(fileEvents: AcademicCalendarEvent[], fileName: string) {
    if (fileEvents.length === 0) return
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
    const lines: string[] = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//SRM Arch//Academic Planner//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
    ]
    fileEvents.forEach(ev => {
      const start = ev.date.replace(/-/g, '')
      const end = nextIsoDate(ev.date).replace(/-/g, '')
      const desc = ev.dayOrder ? `${ev.title} | Day Order ${ev.dayOrder}` : ev.title
      lines.push(
        'BEGIN:VEVENT',
        `UID:${ev.id}@academia-srm`,
        `DTSTAMP:${stamp}`,
        `DTSTART;VALUE=DATE:${start}`,
        `DTEND;VALUE=DATE:${end}`,
        `SUMMARY:${icsEscape(ev.title)}`,
        `DESCRIPTION:${icsEscape(desc)}`,
        'END:VEVENT'
      )
    })
    lines.push('END:VCALENDAR')

    const blob = new Blob([lines.join('\r\n')], { type: 'text/calendar;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <>
      <DesktopPageHeader title="Academic Calendar" />
      <div className="attn-hero">
        <div>
          <div className="attn-hero-pct calendar-hero-pct">
            {toMonthLabel(activeMonth)}
          </div>
        </div>
        <div className="attn-hero-right">
          <div className="attn-hero-label">{calendarYearLabel(events)}</div>
          <div className="attn-hero-sub">{loading ? 'Loading…' : `${events.length} entries`}</div>
        </div>
      </div>

      <div className="calendar-sync-row">
        <button className="calendar-sync-btn" onClick={() => exportIcsFile(events, 'academia-academic-calendar.ics')}>
          Export full .ics
        </button>
        <button
          className="calendar-sync-btn"
          onClick={() => exportIcsFile(monthEvents, `academia-academic-calendar-${activeMonth}.ics`)}
          disabled={monthEvents.length === 0}
        >
          Export {toMonthLabel(activeMonth)} .ics
        </button>
        <a
          className="calendar-sync-btn ghost"
          href="https://calendar.google.com/calendar/u/0/r/settings/export"
          target="_blank"
          rel="noreferrer"
        >
          Open Google import
        </a>
      </div>
      <div style={{ padding: '0 16px 10px', fontSize: 11, color: 'var(--ink-4)' }}>
        Export the calendar, then import it into Google Calendar. Select a date to see its events.
      </div>

      {loading && (
        <div className="circulars-loading">
          <div className="loading-ring" />
          <span>Loading academic calendar…</span>
        </div>
      )}
      {!loading && error && <div className="error-banner" style={{ margin: '0 16px' }}>{error}</div>}

      {!loading && !error && (
        <>
          <div className="calendar-desktop-grid">
          <div className="calendar-desktop-left">
          <div className="calendar-month-nav">
            <button
              className="calendar-month-btn"
              disabled={monthIdx <= 0}
              onClick={() => monthIdx > 0 && setSelectedMonth(monthKeys[monthIdx - 1] ?? activeMonth)}
              aria-label="Previous month"
            >
              <Icons.ChevronLeft />
            </button>
            <div className="calendar-month-label">{toMonthLabel(activeMonth)}</div>
            <button
              className="calendar-month-btn"
              disabled={monthIdx < 0 || monthIdx >= monthKeys.length - 1}
              onClick={() => monthIdx >= 0 && setSelectedMonth(monthKeys[monthIdx + 1] ?? activeMonth)}
              aria-label="Next month"
            >
              <Icons.ChevronRight />
            </button>
          </div>

          <div className="calendar-grid-header">
            {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => <span key={d}>{d}</span>)}
          </div>
          <div className="calendar-grid">
            {calendarCells.map((day, idx) => {
              if (day === 0) return <div key={`empty-${idx}`} className="calendar-day empty" />
              const dateKey = `${activeMonth}-${String(day).padStart(2, '0')}`
              const dayEvents = eventsByDate[dateKey] ?? []
              const dayOrder = dayEvents.find(e => typeof e.dayOrder === 'number')?.dayOrder
              const hasHoliday = dayEvents.some(e => e.type === 'holiday')
              const hasExam = dayEvents.some(e => e.type === 'exam')
              const hasWorking = dayEvents.some(e => e.type === 'working')
              const hasEvent = dayEvents.some(e => e.type === 'event')
              const selected = effectiveSelectedDate === dateKey
              const isToday = dateKey === todayKey
              return (
                <button
                  key={dateKey}
                  className={`calendar-day${selected ? ' selected' : ''}${isToday ? ' today' : ''}${hasHoliday ? ' holiday' : ''}`}
                  aria-label={`${toPrettyDate(dateKey)}${dayOrder ? `, Day ${dayOrder}` : ''}`}
                  aria-pressed={selected}
                  aria-current={isToday ? 'date' : undefined}
                  onClick={() => {
                    setSelectedDate(dateKey)
                    if (dateKey === todayKey && dayOrder) onDayOrderSync(dayOrder)
                  }}
                >
                  <span className="calendar-day-num">{day}</span>
                  {dayOrder && <span className="calendar-day-order">D{dayOrder}</span>}
                  <span className="calendar-dots">
                    {hasHoliday && <span className="dot holiday" />}
                    {hasExam && <span className="dot exam" />}
                    {hasEvent && <span className="dot event" />}
                    {hasWorking && !hasHoliday && <span className="dot working" />}
                  </span>
                </button>
              )
            })}
          </div>

          </div>{/* /calendar-desktop-left */}

          <div className="calendar-desktop-right">
          <div className="section-header">
            <span className="section-title">{effectiveSelectedDate ? toPrettyDate(effectiveSelectedDate) : 'Events'}</span>
          </div>
          {selectedEvents.length === 0 ? (
            <div className="empty-state" style={{ margin: '0 16px' }}>
              No planned events for this day
            </div>
          ) : (
            <div className="calendar-events-list">
              {selectedEvents.map(ev => (
                <div key={ev.id} className={`calendar-event-row ${ev.type}`}>
                  <div className="calendar-event-main">
                    <span className={`calendar-event-chip ${ev.type}`}>{ev.type}</span>
                    <span>{ev.title}</span>
                    {ev.dayOrder && <span className="calendar-event-day">Day {ev.dayOrder}</span>}
                  </div>
                </div>
              ))}
            </div>
          )}
          </div>{/* /calendar-desktop-right */}
          </div>{/* /calendar-desktop-grid */}
        </>
      )}
      <div className="page-spacer" />
    </>
  )
}

function LoginSpotlight({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`login-spotlight-wrap${compact ? ' compact' : ''}`} aria-hidden>
      <span className="login-spotlight login-spotlight-primary" />
      <span className="login-spotlight login-spotlight-secondary" />
    </div>
  )
}

function LoginScreen({ onSuccess }: { onSuccess: (email: string) => void }) {
  const reducedMotion = useReducedMotion()
  const [step, setStep] = useState<LoginStep>("email")
  const [emailInput, setEmailInput] = useState("")
  const normalizedEmail = normalizeLoginEmail(emailInput)
  const [password, setPassword] = useState("")
  const [showPw, setShowPw] = useState(false)
  const [trusted, setTrusted] = useState(false)
  const [autoRelogin, setAutoRelogin] = useState<boolean>(() => {
    // Default OFF: staying signed in and vaulting the password for auto
    // re-login are explicit opt-ins. A returning user sees their saved choice.
    try { return isAutoReloginOptedIn() } catch { return false }
  })
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState("")
  const [cardState, setCardState] = useState<CardState>("blank")
  const [verifiedProfile, setVerifiedProfile] = useState<Partial<StudentInfo>>({})
  const [cardPalette, setCardPalette] = useState('aurora')
  const cardTheme = useMemo(() => ({ ...DEFAULT_THEME,
    ...(cardPalette === 'sunset' ? { accent: '#71364c', bg: '#442849', ring: '#674322' }
      : cardPalette === 'ocean' ? { accent: '#154c72', bg: '#123b52', ring: '#124e42' } : {}),
  }), [cardPalette])
  const inputRef = useRef<HTMLInputElement>(null)

  // User opt-out for the Lanyard scene (low-end devices, debugging, motion
  // sensitivity). `?nolanyard=1` query param hides the WebGL canvas; we still
  // render the static card as a visual anchor.
  const lanyardDisabled = useMemo(() => {
    if (typeof window === "undefined") return false
    return Boolean(reducedMotion) || new URLSearchParams(window.location.search).has("nolanyard")
  }, [reducedMotion])

  const cardData = useMemo<CardData>(() => {
    const local = emailLocalPart(normalizedEmail) || ""
    // Derive a readable display name from the email local part.
    // SRM NetIDs like "as6977" are IDs (contain digits) — show "Student" instead.
    // Name-style emails like "john.doe" or "rahul" produce "John Doe" / "Rahul".
    const parts = local.split(/[._-]+/).filter(Boolean)
    const looksLikeName = parts.length > 1 || (parts.length === 1 && !/\d/.test(local) && local.length >= 3)
    const displayName = local
      ? looksLikeName
        ? local.replace(/[._-]+/g, " ").replace(/\b\w/g, c => c.toUpperCase())
        : "Student"
      : "Welcome to Arch"
    return {
      name: verifiedProfile.name || (local ? displayName : ''),
      regNo: verifiedProfile.regNo || local.toUpperCase(),
      program: verifiedProfile.program || '',
      department: cardState === "blank" ? "" : "SRMIST",
      year: "",
      section: "",
      semester: verifiedProfile.semester || '',
      email: normalizedEmail,
    }
  }, [normalizedEmail, cardState, verifiedProfile])

  // Prefetch the Lanyard chunk on mount so it is ready before the password step.
  useEffect(() => {
    if (!lanyardDisabled) prefetchLanyardChunk()
  }, [lanyardDisabled])

  useEffect(() => {
    const timer = setTimeout(() => inputRef.current?.focus(), 80)
    return () => clearTimeout(timer)
  }, [step])

  function handleEmailNext(e: React.FormEvent) {
    e.preventDefault()
    if (!normalizedEmail) return
    setEmailInput(normalizedEmail)
    setError("")
    setStep("password")
  }

  const loginAbortRef = useRef<AbortController | null>(null)
  const loginHandoffRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      loginAbortRef.current?.abort()
      if (loginHandoffRef.current !== null) clearTimeout(loginHandoffRef.current)
    }
  }, [])

  async function handleLogin(e: React.FormEvent) {
    e.preventDefault()
    if (!password || loading || cardState === 'filling' || cardState === 'ready') return
    setError("")
    setCardState("blank")
    setLoading(true)
    // Cancel any in-flight login (e.g., rapid retry) before starting a new one.
    loginAbortRef.current?.abort()
    const controller = new AbortController()
    loginAbortRef.current = controller
    try {
      const loginEmail = normalizeLoginEmail(emailInput)
      const result = await loginUser(loginEmail, password, { trusted, signal: controller.signal })
      if (controller.signal.aborted) return
      if (result.success) {
        persistSessionSnapshot({ email: loginEmail, trusted, loginAt: Date.now() })
        let profileTimeout: ReturnType<typeof setTimeout> | undefined
        try {
          const profile = await Promise.race([
            fetchTimetableProfilePatch(),
            new Promise<Partial<StudentInfo>>(resolve => { profileTimeout = setTimeout(() => resolve({}), 4000) }),
          ])
          if (controller.signal.aborted) return
          setVerifiedProfile(profile)
        } catch { /* Profile can load on the dashboard when SRM is unavailable. */ }
        finally { clearTimeout(profileTimeout) }
        if (controller.signal.aborted) return
        // Persist credentials for silent re-auth on session expiry / Academia
        // forcing the 2-session cap. The user opts in via the checkbox; the
        // password is encrypted at rest with a non-extractable WebCrypto key.
        if (autoRelogin) {
          setAutoReloginOptIn(true)
          persistCredentials(loginEmail, password).catch(() => { /* ignore */ })
        } else {
          setAutoReloginOptIn(false)
          clearCredentials()
        }
        if (result.sessionTerminated) {
          try { sessionStorage.setItem('arch.loginNotice', 'Signed out other devices to log you in.') } catch { /* ignore */ }
        }
        // Let the texture finish once, then open the dashboard.
        const prefersReduced =
          typeof window !== "undefined" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches
        setCardState("filling")
        loginHandoffRef.current = setTimeout(() => {
          if (prefersReduced) { onSuccess(loginEmail); return }
          setCardState('ready')
          loginHandoffRef.current = setTimeout(() => onSuccess(loginEmail), 1000)
        }, prefersReduced ? 0 : 1200)
      } else {
        setCardState("error")
        setError(result.error || "Login failed. Check credentials.")
      }
    } catch {
      setCardState("error")
      setError("Network error — make sure the server is running.")
    } finally {
      setLoading(false)
    }
  }

  return (
    <div className={`login-screen ${step === "password" ? "password-step" : ""} desktop-rays`}>
      <div className="login-lightrays" aria-hidden>
        <LightRays
          raysOrigin="top-center"
          raysColor="#ffffff"
          raysSpeed={0.6}
          lightSpread={0.3}
          rayLength={3}
          followMouse={true}
          mouseInfluence={0.1}
          noiseAmount={0}
          distortion={0}
          className="custom-rays"
          pulsating={false}
          fadeDistance={1.2}
          saturation={0.6}
        />
      </div>
      <LoginSpotlight compact={step === "password"} />
      <div
        className={`login-lanyard-slot login-lanyard-slot--${step}${cardState === "ready" ? " login-lanyard-slot--ready" : ""}`}
        aria-hidden={cardState === "blank" && !loading}
      >
        {lanyardDisabled ? (
          <StaticCardFallback state={cardState} data={cardData} theme={cardTheme} />
        ) : (
          <LanyardErrorBoundary fallback={<StaticCardFallback state={cardState} data={cardData} theme={cardTheme} />}>
            <Suspense fallback={<StaticCardFallback state={cardState} data={cardData} theme={cardTheme} />}>
              <LazyLanyard
                position={[0, 0, 20]}
                gravity={[0, -40, 0]}
                fov={14}
                transparent
                state={cardState}
                data={cardData}
                theme={cardTheme}
              />
            </Suspense>
          </LanyardErrorBoundary>
        )}
      </div>
      <div className="login-right-panel" aria-hidden>
        <div className="lrp-header">Why Arch?</div>
        <ul className="lrp-list">
          <li><Check size={13} strokeWidth={2.5} className="lrp-check" /><span>Made for the SRM community</span></li>
          <li><Check size={13} strokeWidth={2.5} className="lrp-check" /><span>Feedback shapes every update</span></li>
          <li><Check size={13} strokeWidth={2.5} className="lrp-check" /><span>Always free — no paywalls, ever</span></li>
          <li><Check size={13} strokeWidth={2.5} className="lrp-check" /><span>No ads in your academic dashboard</span></li>
          <li><Check size={13} strokeWidth={2.5} className="lrp-check" /><span>Open &amp; transparent by design</span></li>
          <li><Check size={13} strokeWidth={2.5} className="lrp-check" /><span>Your data stays yours</span></li>
        </ul>
      </div>
      <div className="login-hero">
        <div className="login-logo login-logo--mobile" aria-hidden>
          <AcademiaLogo />
        </div>
        <HeroBadge
          className="login-alpha-hero-badge"
          text="Alpha version"
          variant="outline"
          size="sm"
          highlighted
          icon={<span className="hero-badge-alpha" aria-hidden>α</span>}
        />
        <BlurText
          text="Arch"
          animateBy="letters"
          direction="top"
          delay={60}
          stepDuration={0.38}
          className="login-title-big"
        />
        <div className="login-subtitle">Unofficial SRM student companion</div>
        <p className="login-tagline">
          Access your academic records, manage courses, and connect with the university ecosystem.
        </p>
        <div className="login-mobile-note">Currently optimized for mobile view.</div>
        <div className="login-community-note">
          <a className="login-feedback-link" href={FEEDBACK_MAILTO}>
            Send feedback
          </a>
        </div>
      </div>
      <div className="login-form-area">
        <label className="card-palette-control">Card style
          <select aria-label="Card style" value={cardPalette} onChange={event => setCardPalette(event.target.value)}>
            <option value="aurora">Aurora</option><option value="ocean">Ocean</option><option value="sunset">Sunset</option>
          </select>
        </label>
        {step === "email" ? (
          <form onSubmit={handleEmailNext} style={{ display: "flex", flexDirection: "column" }}>
            <div className="login-step-title">NetID</div>
            {error && <div className="error-banner" role="alert">{error}</div>}
            <div className="field-wrap">
              <div className="field-input-row">
                <input
                  ref={inputRef}
                  className="field-input"
                  type="text"
                  aria-label="SRM NetID or email"
                  placeholder="NetID"
                  value={emailInput}
                  onChange={e => setEmailInput(e.target.value)}
                  autoComplete="username"
                  name="username"
                  autoCapitalize="none"
                  autoCorrect="off"
                  inputMode="text"
                  required
                />
              </div>
              <div className="login-domain-hint">
                {emailInput.includes('@')
                  ? <>Signing in as <strong>{normalizedEmail || `user@${SRM_EMAIL_DOMAIN}`}</strong></>
                  : <>We’ll use <strong>{normalizedEmail || `user@${SRM_EMAIL_DOMAIN}`}</strong></>}
              </div>
            </div>
            <button className="btn-primary" type="submit">Continue</button>
          </form>
        ) : (
          <form onSubmit={handleLogin} style={{ display: "flex", flexDirection: "column" }}>
            <div className="login-step-title">Password</div>
            {error && <div className="error-banner" role="alert">{error}</div>}
            <div className="login-email-chip">
              <span className="login-email-addr">{normalizedEmail}</span>
              <button
                type="button"
                className="login-change-btn"
                disabled={loading || cardState === 'filling' || cardState === 'ready'}
                onClick={() => {
                  setStep("email")
                  setPassword("")
                  setError("")
                  setEmailInput(emailLocalPart(normalizedEmail))
                }}
              >
                Change
              </button>
            </div>
            <div className="field-wrap">
              <input type="text" autoComplete="username" name="username" value={normalizedEmail} readOnly style={{ display: "none" }} />
              <div className="field-input-row">
                <input
                  ref={inputRef}
                  id="pw"
                  aria-label="Academia password"
                  className="field-input"
                  type={showPw ? "text" : "password"}
                  placeholder="Password"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  autoComplete="current-password"
                  name="password"
                  required
                />
                <button type="button" className="field-eye-btn" onClick={() => setShowPw(v => !v)} aria-label={showPw ? "Hide" : "Show"}>
                  {showPw ? <Icons.EyeOff /> : <Icons.Eye />}
                </button>
              </div>
            </div>
            <label className="field-checkbox-row">
              <input type="checkbox" checked={trusted} onChange={e => setTrusted(e.target.checked)} />
              <div>
                <div className="field-checkbox-label">Stay signed in</div>
                <div className="field-checkbox-sub">Keep me logged in for 180 days</div>
              </div>
            </label>
            <label className="field-checkbox-row">
              <input type="checkbox" checked={autoRelogin} onChange={e => setAutoRelogin(e.target.checked)} />
              <div>
                <div className="field-checkbox-label">Auto re-login when Academia signs me out</div>
                <div className="field-checkbox-sub">Password is encrypted locally and used only to re-authenticate when SRM’s 2-session cap or token expiry kicks you out.</div>
              </div>
            </label>
            <button className="btn-primary" type="submit" disabled={loading || cardState === 'filling' || cardState === 'ready'}>
              {loading ? (
                <span style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
                  <span className="spinner" />Signing in…
                </span>
              ) : cardState === 'filling' || cardState === 'ready' ? 'Opening dashboard…' : "Sign in"}
            </button>
            {loading && (
              <div className="login-status-note" role="status" aria-live="polite">
                Contacting Academia. This can take a moment while SRM responds.
              </div>
            )}
          </form>
        )}
      </div>
    </div>
  )
}

// ─── Home ──────────────────────────────────────────────────────────────────────
function SourceStatusNotice({ state, message, hasData, updatedLabel, onRetry, refreshing, portalConnected = true, onOpenPortal, onReconnect }: {
  state: SourceSyncState
  message: string
  hasData: boolean
  updatedLabel?: string | null
  onRetry: () => void
  refreshing?: boolean
  portalConnected?: boolean
  onOpenPortal?: () => void
  onReconnect?: () => void
}) {
  if (onOpenPortal) {
    return <button type="button" className="portal-connect-pill" onClick={onOpenPortal}><span aria-hidden="true">{portalConnected ? '●' : '↗'}</span> {portalConnected ? 'Portal connected' : 'Connect Student Portal'} <span className="portal-pill-note">{portalConnected ? 'View sync' : 'Attendance & marks'}</span></button>
  }
  if (isSourceFailure(state)) {
    if (hasData) {
      return (
        <div className="source-stale-strip" role="status">
          <span className="source-stale-dot" aria-hidden="true" />
          <span className="source-stale-text">
            Showing last good data{updatedLabel ? ` from ${updatedLabel}` : ''}. {message}
          </span>
          <button type="button" className="source-retry-btn" onClick={onRetry} disabled={refreshing}>
            {refreshing ? 'Retrying…' : 'Retry'}
          </button>
        </div>
      )
    }
    return (
      <div className="source-failure-card" role="alert">
        <div className="source-failure-kicker">Attendance unavailable</div>
        <div className="source-failure-msg">{message}</div>
        <div className="source-failure-actions">
          {state === 'auth_failure' && onReconnect ? (
            <button type="button" className="source-retry-btn source-portal-btn" onClick={onReconnect}>
              Sign in again
            </button>
          ) : (
            <button type="button" className="source-retry-btn" onClick={onRetry} disabled={refreshing}>
              {refreshing ? 'Retrying…' : 'Retry sync'}
            </button>
          )}
        </div>
      </div>
    )
  }
  if (state === 'empty' && !hasData) {
    return (
      <div className="source-failure-card source-empty-card" role="status">
        <div className="source-failure-kicker">No attendance rows</div>
        <div className="source-failure-msg">
          SRM has no attendance records for this account yet.
        </div>
      </div>
    )
  }
  return null
}

function HomeScreen({ student, fallbackName, attendance, timetableCourses, timetableByDay, refreshing, onRefresh, dayOrder, onDayOrderChange, lastUpdated, dataLoading, sourceState = 'idle', sourceMessage = '', portalConnected = true, onOpenPortal, onReconnect }: {
  student: StudentInfo
  fallbackName: string
  attendance: AttendanceCourse[]
  timetableCourses: TimetableCourseRef[]
  timetableByDay: TimetableByDay
  refreshing: boolean
  onRefresh: () => void
  dayOrder: number | null
  onDayOrderChange: (d: number | null) => void
  lastUpdated: Date | null
  dataLoading: boolean
  sourceState?: SourceSyncState
  sourceMessage?: string
  portalConnected?: boolean
  onOpenPortal?: () => void
  onReconnect?: () => void
}) {
  const overall = overallPct(attendance)
  const animatedOverall = useCountUp(overall ?? 0)
  const hasAttendanceData = overall !== null
  const below = attendance.filter(c => c.percent < 75)
  const todayClasses = groupClasses(getTodayClasses(dayOrder, timetableCourses, timetableByDay))
  const now = useClock()
  const nowTs = useNowTimestamp()
  const [showDayPicker, setShowDayPicker] = useState(false)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)

  // Find current or next class
  const classStatus = (() => {
    for (const cls of todayClasses) {
      const s = parseSlotStart(cls.timeSlot)
      const e = parseSlotEnd(cls.timeSlot)
      if (now >= s && now < e) return { type: 'now' as const, cls, endsIn: e - now }
      if (now < s) return { type: 'next' as const, cls, startsIn: s - now }
    }
    return null
  })()

  const hour = Math.floor(now / 60)
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening'

  const updatedLabel = useMemo(() => {
    if (!lastUpdated) return null
    const diff = Math.floor((nowTs - lastUpdated.getTime()) / 60000)
    if (diff < 1) return 'just now'
    if (diff < 60) return `${diff}m ago`
    return `${Math.floor(diff / 60)}h ago`
  }, [lastUpdated, nowTs])
  const displayName = toTitle(firstName(student.name || fallbackName || "Student"))
  const semesterSectionLabel = (() => {
    const parts: string[] = []
    if (student.semester > 0) parts.push(`Sem ${student.semester}`)
    const section = student.section.trim()
    if (section) parts.push(section.toUpperCase())
    return parts.length > 0 ? parts.join(' · ') : 'Syncing profile…'
  })()

  return (
    <>
      {/* Welcome */}
      <div className="welcome-block">
        <div className="welcome-row">
          <div>
            <div className="welcome-greeting">{greeting},</div>
            <div className="welcome-name">{displayName}</div>
          </div>
          <div className="welcome-row-actions">
            <button type="button" className="day-badge" onClick={() => setShowDayPicker(true)}>
              {dayOrder ? `Day ${dayOrder}` : 'No day order'}
            </button>
          </div>
        </div>
        <div className="welcome-meta">
          <span className="meta-pill">{student.regNo || "Loading ID…"}</span>
          <span className="meta-pill">{semesterSectionLabel}</span>
        </div>
      </div>

      {!dataLoading && (
        <SourceStatusNotice
          state={sourceState}
          message={sourceMessage}
          hasData={hasAttendanceData}
          updatedLabel={updatedLabel}
          onRetry={onRefresh}
          refreshing={refreshing}
          portalConnected={portalConnected}
          onOpenPortal={onOpenPortal}
          onReconnect={onReconnect}
        />
      )}

      {/* Quick stats — desktop only */}
      <div className="home-stats-row">
          <div className={`home-stat-card${!hasAttendanceData || dataLoading ? ' stat-neutral' : overall !== null && overall < 75 ? ' stat-danger' : overall !== null && overall < 85 ? ' stat-warning' : ' stat-safe'}`}>
            <div className="home-stat-label">Attendance</div>
            <div className="home-stat-value">{dataLoading || !hasAttendanceData ? '—' : `${formatDerivedNumber(animatedOverall)}%`}</div>
            <div className="home-stat-sub">{hasAttendanceData ? `${attendance.length} course${attendance.length === 1 ? '' : 's'}` : 'no data'}</div>
          </div>
        <div className={`home-stat-card${!hasAttendanceData || dataLoading ? ' stat-neutral' : below.length > 0 ? ' stat-danger' : ' stat-safe'}`}>
          <div className="home-stat-label">At Risk</div>
          <div className="home-stat-value">{dataLoading || !hasAttendanceData ? '—' : below.length}</div>
          <div className="home-stat-sub">{!hasAttendanceData || dataLoading ? 'no data' : below.length > 0 ? 'need attention' : 'all clear'}</div>
        </div>
        <div className="home-stat-card stat-neutral">
          <div className="home-stat-label">Today</div>
          <div className="home-stat-value">{dataLoading ? '—' : todayClasses.length}</div>
          <div className="home-stat-sub">{todayClasses.length === 1 ? 'class' : 'classes'}</div>
        </div>
      </div>

      <div className="home-desktop-grid">
      <div className="home-desktop-left">

      {/* Next / Current class card */}
      {classStatus && (
        <div className="next-class-card-wrap">
          <div className={`next-class-card${classStatus.type === 'now' ? ' live' : ''}`}>
            <div className="next-class-label">
              {classStatus.type === 'now' ? (
                <><span className="live-dot" /> Now · ends in {classStatus.endsIn}m</>
              ) : classStatus.startsIn >= 60 ? (
                <>Next · in {Math.floor(classStatus.startsIn / 60)}h {classStatus.startsIn % 60}m</>
              ) : (
                <>Next · in {classStatus.startsIn} min</>
              )}
            </div>
            <div className="next-class-title">{classStatus.cls.course.title}</div>
            <div className="next-class-meta">{[classStatus.cls.course.faculty, classStatus.cls.course.room].filter(Boolean).join(' · ')}</div>
            <div className="next-class-footer">
              <span className="next-class-time">
                {fmtTimeSlot(classStatus.cls.timeSlot).start} – {fmtTimeSlot(classStatus.cls.timeSlot).end}
              </span>
              <span className="next-class-slot-badge">Slot {classStatus.cls.slot}</span>
            </div>
          </div>
        </div>
      )}

      </div>{/* /home-desktop-left */}

      <div className="home-desktop-right">
      {/* Attendance ring */}
      <div>
        {dataLoading ? (
          <div className="att-ring-row">
            <div className="skeleton-circle" />
            <div className="att-ring-stats-row">
              <div className="att-ring-stat">
                <div className="skeleton-line" style={{ width: 64, height: 11, marginBottom: 6 }} />
                <div className="skeleton-line" style={{ width: 56, height: 26, marginBottom: 4 }} />
                <div className="skeleton-line" style={{ width: 72, height: 11 }} />
              </div>
              <div className="att-ring-divider" />
              <div className="att-ring-stat">
                <div className="skeleton-line" style={{ width: 48, height: 11, marginBottom: 6 }} />
                <div className="skeleton-line" style={{ width: 32, height: 26, marginBottom: 4 }} />
                <div className="skeleton-line" style={{ width: 80, height: 11 }} />
              </div>
            </div>
          </div>
        ) : (
          <div className="att-ring-row">
            <AttendanceDonut pct={overall ?? 0} animated={animatedOverall} hasData={hasAttendanceData} />
            <div className="att-ring-stats-row">
              <div className="att-ring-stat">
                <div className="stat-label">Attendance</div>
                <div className={`att-ring-val ${attnClass(overall)}`}>{hasAttendanceData ? `${formatDerivedNumber(animatedOverall)}%` : '—'}</div>
                <div className="stat-sub">{hasAttendanceData ? `${attendance.length} course${attendance.length === 1 ? '' : 's'}` : 'no data'}</div>
              </div>
              <div className="att-ring-divider" />
              <div className="att-ring-stat">
                <div className="stat-label">At Risk</div>
                <div className="att-ring-val">{hasAttendanceData ? below.length : '—'}</div>
                <div className="stat-sub">{!hasAttendanceData ? 'no data' : below.length > 0 ? "need attention" : "all clear"}</div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* At-risk attendance pills — compact */}
      {below.length > 0 && (
        <div className="below-pills-row">
          {below.map(c => (
            <span key={c.code + c.type} className="below-pill">
              {c.title} ({c.code}) · {formatExactNumber(c.percent)}%
            </span>
          ))}
        </div>
      )}
      </div>{/* /home-desktop-right */}
      </div>{/* /home-desktop-grid */}

      {/* Today schedule */}
      <div className="sched-header">
        <span className="sched-header-title">Today · {dayOrder ? `Day ${dayOrder}` : 'No day order'}</span>
        <div className="sched-header-right">
          {updatedLabel && <span className="last-updated-label">{updatedLabel}</span>}
          <button className="refresh-btn" onClick={onRefresh} disabled={refreshing}>
            <span className={refreshing ? "spin" : ""}><Icons.Refresh /></span>
            {refreshing ? "Updating…" : "Refresh"}
          </button>
        </div>
      </div>

      {todayClasses.length === 0 && !dataLoading ? (
        <div className="empty-state" style={{ margin: "0 16px" }}>
          <div className="empty-icon"><Icons.Calendar /></div>
          {isSourceFailure(sourceState)
            ? 'Today’s classes are unavailable while the source is down — not a free day.'
            : 'No classes today'}
        </div>
      ) : dataLoading ? (
        <div className="sched-skeleton-list">
          {[0, 1, 2].map((idx) => (
            <div key={idx} className="sched-skeleton-item">
              <div className="sched-skeleton-time">
                <div className="skeleton-line" style={{ width: 34, height: 12, marginBottom: 4 }} />
                <div className="skeleton-line" style={{ width: 26, height: 9 }} />
              </div>
              <div className="sched-skeleton-main">
                <div className="skeleton-line" style={{ width: `${72 - idx * 8}%`, height: 14, marginBottom: 6 }} />
                <div className="skeleton-line" style={{ width: `${52 - idx * 6}%`, height: 10 }} />
              </div>
              <div className="sched-skeleton-slot">
                <div className="skeleton-line" style={{ width: 18, height: 12 }} />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="sched-list">
          {todayClasses.map(cls => {
            const itemKey = `${cls.course.code}|${cls.course.type}|${cls.period}`
            const s = parseSlotStart(cls.timeSlot)
            const e = parseSlotEnd(cls.timeSlot)
            const isLive = now >= s && now < e
            const isDone = now >= e
            const { start, end } = fmtTimeSlot(cls.timeSlot)
            const isExpanded = expandedKey === itemKey
            return (
              <div key={itemKey} className={`sched-item-wrap${isLive ? " live" : ""}${isDone ? " done" : ""}`}>
                <div
                  className="sched-item"
                  onClick={() => cls.count > 1 && setExpandedKey(isExpanded ? null : itemKey)}
                  {...(cls.count > 1 ? {
                    role: 'button',
                    tabIndex: 0,
                    'aria-expanded': isExpanded,
                    onKeyDown: (e: ReactKeyboardEvent) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        setExpandedKey(isExpanded ? null : itemKey)
                      }
                    },
                  } : {})}
                >
                  <div className="sched-time-col">
                    <span className="sched-start">{start}</span>
                    <span className="sched-end">{end}</span>
                  </div>
                  <div className="sched-body">
                    <div className="sched-subject">{cls.course.title}</div>
                    <div className="sched-meta">{[cls.course.faculty, cls.course.room].filter(Boolean).join(' · ')}</div>
                    {isLive && (
                      <div className="sched-live-chip">
                        <span className="live-dot" />
                        Now
                      </div>
                    )}
                  </div>
                  <div className="sched-slot-col">
                    {cls.count > 1 && <span className="count-badge">{cls.count}×</span>}
                    <span className="slot-label">{cls.slot}</span>
                  </div>
                </div>
                {cls.count > 1 && isExpanded && (
                  <div className="slot-expand-row">
                    {cls.individualSlots.map((s, i) => {
                      const t = fmtTimeSlot(s.timeSlot)
                      return (
                        <span key={i} className="slot-expand-time">
                          {t.start}–{t.end}
                        </span>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <div className="page-spacer" />
      {showDayPicker && (
        <ModalSheet label="Today's day order" onClose={() => setShowDayPicker(false)}>
          <div className="sheet-panel" onClick={e => e.stopPropagation()}>
            <div className="sheet-handle" />
            <div className="sheet-title">Today's Day Order</div>
            <div className="sheet-body">Select the current academic day order or mark no day order</div>
            <div className="day-picker-grid">
              <button
                className={`day-picker-btn${dayOrder === null ? " active" : ""}`}
                onClick={() => { onDayOrderChange(null); setShowDayPicker(false) }}
              >
                No day order
              </button>
              {[1,2,3,4,5].map(d => (
                <button
                  key={d}
                  className={`day-picker-btn${dayOrder === d ? " active" : ""}`}
                  onClick={() => { onDayOrderChange(d); setShowDayPicker(false) }}
                >
                  Day {d}
                </button>
              ))}
            </div>
            <div className="sheet-actions">
              <button className="btn-sheet-cancel" onClick={() => setShowDayPicker(false)}>Cancel</button>
            </div>
          </div>
        </ModalSheet>
      )}
    </>
  )
}

// ─── Attendance ────────────────────────────────────────────────────────────────
function AttendanceScreen({
  attendance,
  parserStatus,
  parserHint,
  sourceState = 'idle',
  sourceMessage = '',
  loading = false,
  refreshing = false,
  onRetry,
  portalConnected = true,
  onOpenPortal,
  onReconnect,
}: {
  attendance: AttendanceCourse[]
  parserStatus?: 'ok' | 'structure_mismatch'
  parserHint?: string
  sourceState?: SourceSyncState
  sourceMessage?: string
  loading?: boolean
  refreshing?: boolean
  onRetry?: () => void
  portalConnected?: boolean
  onOpenPortal?: () => void
  onReconnect?: () => void
}) {
  const [activeInsight, setActiveInsight] = useState<"planner" | null>(null)
  const plannerCourses = useMemo(
    () => attendance.filter(c => c.conducted > 0).map(c => ({ key: `${c.code}|${c.type}`, course: c })),
    [attendance]
  )
  const [plannerCourseKey, setPlannerCourseKey] = useState('')
  const [plannedLeaves, setPlannedLeaves] = useState(0)
  const [recoveryClasses, setRecoveryClasses] = useState(3)
  const effectivePlannerCourseKey = useMemo(() => {
    if (plannerCourses.length === 0) return ''
    return plannerCourses.some(c => c.key === plannerCourseKey)
      ? plannerCourseKey
      : plannerCourses[0]!.key
  }, [plannerCourses, plannerCourseKey])

  const plannerCourse = plannerCourses.find(c => c.key === effectivePlannerCourseKey)?.course ?? null
  const plannerModel = useMemo(() => {
    if (!plannerCourse) return null
    const present = Math.max(0, plannerCourse.conducted - plannerCourse.absent)
    const projectedConducted = plannerCourse.conducted + plannedLeaves
    const projectedAbsent = plannerCourse.absent + plannedLeaves
    const projectedPct = projectedConducted > 0 ? ((projectedConducted - projectedAbsent) / projectedConducted) * 100 : 0
    const recoveryConducted = projectedConducted + recoveryClasses
    const recoveryPresent = present + recoveryClasses
    const recoveryPct = recoveryConducted > 0 ? (recoveryPresent / recoveryConducted) * 100 : projectedPct
    return {
      projectedPct,
      recoveryPct,
      mustAttendAfterLeaves: classesNeededToReach(projectedConducted, projectedAbsent),
      safeAfterLeaves: classesSafeToMiss(projectedConducted, projectedAbsent),
    }
  }, [plannerCourse, plannedLeaves, recoveryClasses])
  const overall = overallPct(attendance)
  const animatedOverall = useCountUp(overall ?? 0)
  const hasAttendanceData = overall !== null
  const atRiskNow = attendance.filter(c => c.percent < 75).length
  const projectedClass = plannerModel ? attnClass(plannerModel.projectedPct) : 'ok'

  return (
    <>
      <DesktopPageHeader title="Attendance" />
      <div className="section-header">
        <span className="section-title">Your courses</span>
        <button type="button" className="calendar-launch-btn" disabled={plannerCourses.length === 0} onClick={() => setActiveInsight('planner')}>
          Leave planner
        </button>
      </div>
      {!loading && onRetry && (
        <SourceStatusNotice
          state={sourceState}
          message={sourceMessage}
          hasData={hasAttendanceData}
          onRetry={onRetry}
          refreshing={refreshing}
          portalConnected={portalConnected}
          onOpenPortal={onOpenPortal}
          onReconnect={onReconnect}
        />
      )}
      {parserStatus === 'structure_mismatch' && hasAttendanceData && (
        <div className="error-banner" style={{ margin: '0 16px 10px' }}>
          {parserHint || 'Portal data may have changed — refresh or check academia.srmist.edu.in directly'}
        </div>
      )}

      {loading ? (
        <div className="attendance-loading" aria-busy="true" aria-live="polite">
          <div className="skeleton-line" style={{ width: '38%', height: 12, marginBottom: 10 }} />
          {Array.from({ length: 4 }).map((_, i) => (
            <div className="attendance-loading-row" key={i}>
              <div className="skeleton-line" style={{ width: '32%', height: 12 }} />
              <div className="skeleton-line" style={{ width: '22%', height: 12 }} />
              <div className="skeleton-line" style={{ width: '14%', height: 12 }} />
            </div>
          ))}
          <span className="sr-only">Loading attendance from SRM</span>
        </div>
      ) : (
        <div className="attendance-desktop-grid">
          <div className="attendance-overview-card">
            <div className="attendance-overview-top">
              <div className="attendance-overview-main">
                <div className="attendance-overview-kicker">Overall attendance</div>
                <div className={`attendance-overview-pct ${attnClass(overall)}`}>
                  {hasAttendanceData ? `${formatDerivedNumber(animatedOverall)}%` : '—'}
                </div>
              </div>
              <div className="attendance-overview-side">
                <div className="attendance-overview-meta">
                  <div className="attendance-overview-meta-item">
                    <span>Courses</span>
                    <strong>{hasAttendanceData ? attendance.length : '—'}</strong>
                  </div>
                  <div className="attendance-overview-meta-item">
                    <span>At risk</span>
                    <strong>{hasAttendanceData ? atRiskNow : '—'}</strong>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="attendance-course-col">
          {attendance.length === 0 ? (
            isSourceFailure(sourceState) || sourceState === 'empty' ? null : (
              <div className="course-list course-list-empty">
                <div className="course-empty-title">Nothing here yet</div>
                <div className="course-empty-sub">
                  Arch will list your courses after the first successful sync with SRM.
                </div>
              </div>
            )
          ) : (
            <>
              {/* Theory */}
              <div className="section-header">
                <span className="section-title">Theory</span>
              </div>
              <div className="course-list">
                {attendance.filter(c => c.type === "Theory").map(c => (
                  <CourseRow key={c.code + c.title} course={c} />
                ))}
              </div>

              <div className="section-header">
                <span className="section-title">Practicals</span>
              </div>
              <div className="course-list">
                {attendance.filter(c => c.type === "Practical").map(c => (
                  <CourseRow key={c.code + c.type} course={c} />
                ))}
              </div>
            </>
          )}
          </div>
        </div>
      )}

      <div className="page-spacer" />

      {activeInsight === "planner" && (
        <ModalSheet label="Attendance leave planner" className="insight-sheet-backdrop" onClose={() => setActiveInsight(null)}>
          <div className="sheet-panel insight-sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-handle" />
            <div className="sheet-title">Attendance risk prediction + leave planner</div>
            <div className="sheet-body">Plan classes to miss and instantly check recovery required for the 75% rule.</div>
            <div className="attendance-planner-card">
              <div className="attendance-planner-grid">
                <label className="attendance-planner-field course">
                  <span>Course</span>
                  <select
                    value={effectivePlannerCourseKey}
                    onChange={(e) => setPlannerCourseKey(e.target.value)}
                    disabled={plannerCourses.length === 0}
                  >
                    {plannerCourses.map(({ key, course }) => (
                      <option key={key} value={key}>
                        {course.code} · {course.type}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="attendance-planner-field small">
                  <span>Planned leaves</span>
                  <input
                    type="number"
                    min={0}
                    max={40}
                    value={plannedLeaves}
                    onChange={(e) => setPlannedLeaves(Math.max(0, Math.min(40, Number.parseInt(e.target.value || '0', 10) || 0)))}
                  />
                </label>
                <label className="attendance-planner-field small">
                  <span>Recovery classes</span>
                  <input
                    type="number"
                    min={0}
                    max={40}
                    value={recoveryClasses}
                    onChange={(e) => setRecoveryClasses(Math.max(0, Math.min(40, Number.parseInt(e.target.value || '0', 10) || 0)))}
                  />
                </label>
              </div>
              {plannerModel && plannerCourse ? (
                <>
                  <div className="attendance-planner-stats">
                    <div className="attendance-planner-stat">
                      <span className="k">At risk now</span>
                      <span className="v">{atRiskNow}</span>
                    </div>
                    <div className="attendance-planner-stat">
                      <span className="k">Projected</span>
                      <span className={`v ${projectedClass}`}>{formatDerivedNumber(plannerModel.projectedPct)}%</span>
                    </div>
                    <div className="attendance-planner-stat">
                      <span className="k">After recovery</span>
                      <span className={`v ${attnClass(plannerModel.recoveryPct)}`}>{formatDerivedNumber(plannerModel.recoveryPct)}%</span>
                    </div>
                  </div>
                  <div className={`attendance-planner-note ${projectedClass}`}>
                    {plannerModel.projectedPct > 75
                      ? `You can take ${plannedLeaves} leave class${plannedLeaves === 1 ? '' : 'es'} in ${plannerCourse.code} and stay above 75%.`
                      : plannerModel.projectedPct === 75
                        ? `${plannerCourse.code} lands exactly at 75%. Further leaves will push this below threshold.`
                        : `${plannerCourse.code} drops below 75%. Attend at least ${plannerModel.mustAttendAfterLeaves} consecutive class${plannerModel.mustAttendAfterLeaves === 1 ? '' : 'es'} to recover.`}
                  </div>
                  <div className="attendance-planner-foot">
                    <span>Safe to miss after plan: <strong>{plannerModel.safeAfterLeaves}</strong></span>
                    <span>Need to attend after plan: <strong>{plannerModel.mustAttendAfterLeaves}</strong></span>
                  </div>
                </>
              ) : (
                <div className="empty-state" style={{ margin: 0 }}>
                  <div className="empty-icon"><Icons.BarChart /></div>
                  Planner is available after attendance courses load
                </div>
              )}
            </div>
            <div className="sheet-actions">
              <button className="btn-sheet-cancel" onClick={() => setActiveInsight(null)}>Close</button>
            </div>
          </div>
        </ModalSheet>
      )}

    </>
  )
}

function MarksScreen({ attendance, marks }: { attendance: AttendanceCourse[]; marks: InternalMark[] }) {
  // No rounding on marks display — show the exact value the website returned
  // (or the exact derived ratio). formatMarkValue keeps it readable when the
  // underlying number is an integer, but never truncates fractional digits.
  const formatMarkValue = (value: number) => formatExactNumber(value)

  const renderMarksTooltip = (tooltipProps: unknown) => {
    if (!tooltipProps || typeof tooltipProps !== 'object') return null
    const { active, payload, label } = tooltipProps as {
      active?: boolean
      payload?: ReadonlyArray<{
        dataKey?: string
        value?: number | string | null
        payload?: { pct?: number; scored?: number; max?: number; isOrigin?: boolean }
      }>
      label?: string | number
    }
    if (!active || !payload || payload.length === 0) return null
    const primary = payload.find((item) => item.dataKey === 'pct')
      ?? payload.find((item) => item.dataKey === 'failPct')
      ?? payload[0]
    if (!primary) return null
    const source = primary.payload
    const pctRaw = typeof primary.value === 'number' ? primary.value : Number(primary.value ?? source?.pct ?? 0)
    const pct = Number.isFinite(pctRaw) ? pctRaw : 0
    if (source?.isOrigin) return null
    const scored = source?.scored ?? 0
    const max = source?.max ?? 0
    return (
      <div className="marks-tooltip">
        <div className="marks-tooltip-label">{String(label ?? '')}</div>
        <div className="marks-tooltip-value">
          {formatMarkValue(scored)}/{formatMarkValue(max)} ({formatExactNumber(pct)}%)
        </div>
        {pct < 50 && <div className="marks-tooltip-fail">Below pass threshold</div>}
      </div>
    )
  }

  const marksByCode = useMemo(() => {
    const map: Record<string, InternalMark[]> = {}
    for (const mk of marks) {
      const codeKey = normalizeCourseCode(mk.courseCode)
      if (!map[codeKey]) map[codeKey] = []
      map[codeKey]!.push(mk)
    }
    Object.values(map).forEach((items) => items.sort(compareInternalMarks))
    return map
  }, [marks])

  const courseRows = useMemo(() => {
    const groupedCourses = new Map<string, {
      primary: AttendanceCourse
      hasTheory: boolean
      hasPractical: boolean
    }>()

    for (const course of marksRoster(attendance, marks)) {
      const codeKey = normalizeCourseCode(course.code)
      const existing = groupedCourses.get(codeKey)
      if (!existing) {
        groupedCourses.set(codeKey, {
          primary: course,
          hasTheory: course.type === 'Theory',
          hasPractical: course.type === 'Practical',
        })
        continue
      }
      existing.hasTheory = existing.hasTheory || course.type === 'Theory'
      existing.hasPractical = existing.hasPractical || course.type === 'Practical'
      if (existing.primary.type === 'Practical' && course.type === 'Theory') {
        existing.primary = course
      }
    }

    return Array.from(groupedCourses.entries()).map(([codeKey, groupedCourse]) => {
      const tests = (marksByCode[codeKey] ?? []).map((entry) => {
        const pct = entry.max > 0 ? (entry.scored / entry.max) * 100 : 0
        return {
          ...entry,
          label: formatAssessmentLabel(entry.test),
          pct,
        }
      })
      const isLab = groupedCourse.hasPractical && !groupedCourse.hasTheory
      const scoredTotal = sumDecimals(tests.map(test => test.scored))
      const obtainedMax = sumDecimals(tests.map(test => test.max))
      const runningPct = obtainedMax > 0 ? (scoredTotal / obtainedMax) * 100 : 0
      return {
        codeKey,
        course: groupedCourse.primary,
        tests,
        isLab,
        scoredTotal,
        obtainedMax,
        runningPct,
      }
    })
  }, [attendance, marks, marksByCode])

  const theoryRows = courseRows.filter((row) => !row.isLab)
  const practicalRows = courseRows.filter((row) => row.isLab)
  const totalScored = sumDecimals(marks.map(row => row.scored))
  const totalPossible = sumDecimals(marks.map(row => row.max))

  const marksByCourseCode: Record<string, { scored: number; max: number }> = {}
  for (const mk of marks) {
    const codeKey = normalizeCourseCode(mk.courseCode)
    if (!marksByCourseCode[codeKey]) marksByCourseCode[codeKey] = { scored: 0, max: 0 }
    marksByCourseCode[codeKey]!.scored += mk.scored
    marksByCourseCode[codeKey]!.max += mk.max
  }
  const enteredCourseCount = Object.keys(marksByCourseCode).length
  const renderRow = (row: (typeof courseRows)[number]) => {
    const chartData = row.tests.map((test) => ({
      label: test.label,
      // Recharts needs numeric values for the y-axis; we feed it the raw
      // (unrounded) numbers. Tooltips and labels are rendered separately
      // using formatExactNumber, so no precision is lost on display.
      pct: test.pct,
      scored: test.scored,
      max: test.max,
    }))
    const plotData = chartData.length > 0
      ? [{ label: '__origin__', pct: 0, scored: 0, max: 0, isOrigin: true }, ...chartData]
      : chartData

    return (
      <div key={row.codeKey} className="course-item">
        <div className="course-item-top">
          <div className="course-item-info">
            <div className="course-item-code">
              {row.course.code}{row.course.credit > 0 ? ` · ${row.course.credit} credits` : ''}
            </div>
            <div className="course-item-title">{shortCourseTitle(row.course.title)}</div>
          </div>
          <div className="marks-course-pct-wrap">
            <div className={`marks-course-pct ${row.runningPct < 50 ? 'danger' : 'ok'}`}>
              {row.tests.length > 0 ? `${formatMarkValue(row.scoredTotal)}/${formatMarkValue(row.obtainedMax)}` : '—'}
            </div>
            <div className="marks-course-pct-sub">Total Marks</div>
          </div>
        </div>

        {row.tests.length === 0 ? (
          <div className="marks-empty-line">No marks entered yet</div>
        ) : (
          <div className="marks-course-body">
            {row.tests.length > 0 && (
              <div className="marks-mini-chart">
                <div className="marks-mini-chart-plot">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart
                      data={plotData}
                      margin={{ top: 12, right: 10, left: 10, bottom: 26 }}
                    >
                      <defs>
                        <linearGradient id={`miniMarksGradient-${row.codeKey}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="#4F7EFF" stopOpacity="0.42" />
                          <stop offset="65%" stopColor="#4F7EFF" stopOpacity="0.18" />
                          <stop offset="100%" stopColor="#4F7EFF" stopOpacity="0.02" />
                        </linearGradient>
                        <filter id={`miniMarksGlow-${row.codeKey}`}>
                          <feGaussianBlur stdDeviation="3.2" result="miniGlow" />
                          <feMerge>
                            <feMergeNode in="miniGlow" />
                            <feMergeNode in="SourceGraphic" />
                          </feMerge>
                        </filter>
                      </defs>
                      <CartesianGrid strokeDasharray="3 3" stroke="rgba(79, 126, 255, 0.26)" vertical={false} horizontal />
                      <XAxis
                        dataKey="label"
                        tickFormatter={(value: string | number) => (value === '__origin__' ? '' : String(value))}
                        tick={{ fill: 'rgba(174, 174, 178, 0.86)', fontSize: 9.2, fontWeight: 800 }}
                        tickLine={{ stroke: 'rgba(79, 126, 255, 0.35)' }}
                        axisLine={{ stroke: 'rgba(79, 126, 255, 0.38)' }}
                        tickMargin={6}
                        height={28}
                      />
                      <YAxis
                        domain={[0, 100]}
                        ticks={[0, 50, 100]}
                        tick={{ fill: 'rgba(174, 174, 178, 0.74)', fontSize: 8.8, fontWeight: 700 }}
                        tickLine={{ stroke: 'rgba(79, 126, 255, 0.35)' }}
                        axisLine={{ stroke: 'rgba(79, 126, 255, 0.38)' }}
                        width={26}
                      />
                      <ReferenceLine y={0} stroke="rgba(79, 126, 255, 0.42)" strokeWidth={1.1} />
                      <ReferenceLine y={50} stroke="rgba(255, 152, 0, 0.55)" strokeDasharray="4 4" strokeWidth={1.5} label={{ value: '50%', position: 'right', fill: 'rgba(255, 152, 0, 0.85)', fontSize: 8.8, fontWeight: 700 }} />
                      <Tooltip
                        cursor={{ stroke: 'rgba(79, 126, 255, 0.6)', strokeWidth: 2, strokeDasharray: '4 4' }}
                        content={renderMarksTooltip}
                      />
                      <Area
                        dataKey="pct"
                        type="monotone"
                        fill={`url(#miniMarksGradient-${row.codeKey})`}
                        fillOpacity={1}
                        stroke="none"
                        isAnimationActive
                        animationDuration={1400}
                        animationEasing="ease-out"
                        animationBegin={0}
                      />
                      {chartData.map((point, idx) => (
                        <ReferenceLine
                          key={`${row.codeKey}-guide-${point.label}-${idx}`}
                          segment={[{ x: point.label, y: 0 }, { x: point.label, y: point.pct }]}
                          stroke="rgba(107, 160, 255, 0.44)"
                          strokeDasharray="2 3"
                          strokeWidth={1}
                        />
                      ))}
                      <Line
                        dataKey="pct"
                        type="monotone"
                        stroke="#4F7EFF"
                        strokeWidth={4.5}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                        isAnimationActive
                        animationDuration={1700}
                        animationEasing="ease-in-out"
                        animationBegin={300}
                        filter={`url(#miniMarksGlow-${row.codeKey})`}
                        dot={{
                          fill: '#FFFFFF',
                          stroke: '#4F7EFF',
                          strokeWidth: 3,
                          r: 5.5,
                          filter: 'drop-shadow(0px 3px 6px rgba(79, 126, 255, 0.6))',
                        }}
                        activeDot={{
                          fill: '#6BA0FF',
                          stroke: '#FFFFFF',
                          strokeWidth: 3.5,
                          r: 7.5,
                          filter: 'drop-shadow(0px 3px 10px rgba(79, 126, 255, 0.8))',
                        }}
                      />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
                <div className="marks-mini-details" role="list" aria-label="Per-test marks details">
                  {row.tests.map((test, idx) => (
                    <div
                      key={`${row.codeKey}-mini-${idx}`}
                      className={`marks-mini-detail-chip ${test.pct < 50 ? 'fail' : 'ok'}`}
                      role="listitem"
                    >
                      <span>{test.label}</span>
                      <strong>{formatExactNumber(test.scored)}/{formatExactNumber(test.max)}</strong>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <>
      <DesktopPageHeader title="Internal Marks" />
      <div className="attendance-overview-card marks-summary-card">
        <div className="attendance-overview-top">
          <div className="attendance-overview-main">
            <div className="attendance-overview-kicker">Internal marks summary</div>
            <div className="attendance-overview-pct">
              {marks.length > 0 ? `${formatExactNumber(totalScored)}/${formatExactNumber(totalPossible)}` : '—'}
            </div>
          </div>
          <div className="attendance-overview-side">
            <div className="attendance-overview-meta">
              <div className="attendance-overview-meta-item">
                <span>Entered</span>
                <strong>{marks.length > 0 ? enteredCourseCount : '—'}</strong>
              </div>
            </div>
          </div>
        </div>
      </div>

      {theoryRows.length === 0 && practicalRows.length === 0 ? (
        <div className="course-list course-list-empty">
          <div className="course-empty-title">No marks yet</div>
          <div className="course-empty-sub">
            Internal marks appear here once Academia publishes them or the Student Portal is connected.
          </div>
        </div>
      ) : (
      <>
      <div className="section-header">
        <span className="section-title">Theory</span>
      </div>
      <div className="course-list">
        {theoryRows.map(renderRow)}
      </div>
      <div className="section-header">
        <span className="section-title">Practical</span>
      </div>
      <div className="course-list">
        {practicalRows.map(renderRow)}
      </div>
      </>
      )}

      <div className="page-spacer" />
    </>
  )
}

function CourseRow({ course }: { course: AttendanceCourse }) {
  const cls = attnClass(course.percent)
  const need = classesNeededToReach(course.conducted, course.absent)
  const safe = classesSafeToMiss(course.conducted, course.absent)
  const presentHours = Math.max(0, course.conducted - course.absent)
  const guidanceMode: 'attend' | 'miss' | 'limit' = need > 0 ? 'attend' : safe > 0 ? 'miss' : 'limit'
  const guidanceLabel = guidanceMode === 'attend'
    ? 'Must attend'
    : guidanceMode === 'miss'
      ? 'Can miss'
      : 'At limit'
  const guidanceValue = guidanceMode === 'attend'
    ? `${need} class${need === 1 ? '' : 'es'}`
    : guidanceMode === 'miss'
      ? `${safe} class${safe === 1 ? '' : 'es'}`
      : '0 classes'

  return (
    <div className={`course-item ${cls}`}>
      <div className="course-item-top">
        <div className="course-item-info">
          <div className="course-item-code">
            {course.code} · Slot {course.slot}{course.credit > 0 ? ` · ${Number.isInteger(course.credit) ? course.credit.toFixed(0) : course.credit} credit${course.credit === 1 ? '' : 's'}` : ''}
          </div>
          <div className="course-item-title">{course.title}</div>
          <div className="course-item-faculty">{course.faculty}</div>
        </div>
        <div className={`course-item-pct ${cls}`}>{formatExactNumber(course.percent)}%</div>
      </div>
      <div className="attn-track">
        <div className="attn-fill" style={{ width: `${Math.min(100, course.percent)}%` }} />
      </div>
      {course.conducted > 0 ? (
        <div className="attn-hours-row">
          <span className="attn-hour-chip total">Total {course.conducted}h</span>
          <span className="attn-hour-chip present">Present {presentHours}h</span>
          <span className="attn-hour-chip absent">Absent {course.absent}h</span>
        </div>
      ) : course.percent > 0 ? (
        <div className="attn-hours-row">
          <span className="attn-hour-chip total">Attendance {formatExactNumber(course.percent)}%</span>
        </div>
      ) : null}
      <div className={`attn-guidance-card single ${cls === 'ok' ? 'ok' : 'danger'}`}>
        <span className="attn-guidance-label">{course.conducted > 0 ? guidanceLabel : 'Class totals unavailable'}</span>
        {course.conducted > 0 && <span className="attn-guidance-value">{guidanceValue}</span>}
      </div>
    </div>
  )
}

// ─── Schedule ──────────────────────────────────────────────────────────────────
function ScheduleScreen({ initialDay, timetableCourses, timetableByDay, academicYearLabel, onOpenCalendar }: {
  initialDay: number | null
  timetableCourses: TimetableCourseRef[]
  timetableByDay: TimetableByDay
  academicYearLabel: string
  onOpenCalendar: () => void
}) {
  const [manualSelectedDay, setManualSelectedDay] = useState<number | null>(null)
  const selectedDay = manualSelectedDay ?? initialDay ?? 1
  const classes = groupClasses(getTodayClasses(selectedDay, timetableCourses, timetableByDay))
  const now = useClock()
  const [expandedKey, setExpandedKey] = useState<string | null>(null)

  return (
    <>
      <DesktopPageHeader title="Schedule" />
      <div className="section-header" style={{ paddingBottom: 12 }}>
        <span className="section-title">Timetable{academicYearLabel ? ` · ${academicYearLabel}` : ''}</span>
        <button className="calendar-launch-btn" onClick={onOpenCalendar}>Open Calendar</button>
      </div>
      <div className="day-tab-bar schedule-day-tabs">
        {[1, 2, 3, 4, 5].map(d => (
          <button
            key={d}
            className={`day-tab${selectedDay === d ? " active" : ""}${initialDay !== null && d === initialDay ? " today" : ""}`}
            aria-pressed={selectedDay === d}
            onClick={() => { setManualSelectedDay(d); setExpandedKey(null) }}
          >
            Day {d}
          </button>
        ))}
      </div>

      <div className="tt-week-grid" role="grid" aria-label="Week timetable">
        {[1, 2, 3, 4, 5].map(d => {
          const dayClasses = groupClasses(getTodayClasses(d, timetableCourses, timetableByDay))
          const isToday = initialDay !== null && d === initialDay
          return (
            <div key={d} role="gridcell" className={`tt-week-day${isToday ? " today" : ""}`}>
              <button
                type="button"
                className="tt-week-day-head"
                onClick={() => { setManualSelectedDay(d); setExpandedKey(null) }}
                aria-label={`Show Day ${d} details`}
              >
                <span className="tt-week-day-name">Day {d}</span>
                {isToday && <span className="tt-week-today-chip">Today</span>}
              </button>
              <div className="tt-week-classes">
                {dayClasses.length === 0 && (
                  <span className="tt-week-empty">No classes</span>
                )}
                {dayClasses.map(cls => (
                  <div key={`${cls.course.code}|${cls.course.type}|${cls.period}`} className="tt-week-class">
                    <span className="tt-week-time">{fmtTimeSlot(cls.timeSlot).start}</span>
                    <span className="tt-week-title">{cls.course.title}</span>
                    <span className="tt-week-slot">{cls.slot}</span>
                  </div>
                ))}
              </div>
            </div>
          )
        })}
      </div>

      {classes.length === 0 ? (
        <div className="empty-state" style={{ margin: "0 16px" }}>
          <div className="empty-icon"><Icons.Calendar /></div>
          No classes on Day {selectedDay}
        </div>
      ) : (
        <div className="tt-list">
          {classes.map(cls => {
            const itemKey = `${cls.course.code}|${cls.course.type}|${cls.period}`
            const s = parseSlotStart(cls.timeSlot)
            const e = parseSlotEnd(cls.timeSlot)
            const isLive = initialDay !== null && selectedDay === initialDay && now >= s && now < e
            const isDone = initialDay !== null && selectedDay === initialDay && now >= e
            const { start, end } = fmtTimeSlot(cls.timeSlot)
            const durationMins = Math.max(0, e - s)
            const durationLabel = durationMins >= 60
              ? `${Math.floor(durationMins / 60)}h ${durationMins % 60}m`
              : `${durationMins}m`
            const isExpanded = expandedKey === itemKey
            return (
              <div key={itemKey} className={`tt-item-wrap${isLive ? " live" : ""}${isDone ? " done" : ""}`}>
                <div
                  className="tt-item"
                  onClick={() => cls.count > 1 && setExpandedKey(isExpanded ? null : itemKey)}
                  role={cls.count > 1 ? 'button' : undefined}
                  tabIndex={cls.count > 1 ? 0 : undefined}
                  aria-expanded={cls.count > 1 ? isExpanded : undefined}
                  onKeyDown={(event) => {
                    if (cls.count > 1 && (event.key === 'Enter' || event.key === ' ')) {
                      event.preventDefault()
                      setExpandedKey(isExpanded ? null : itemKey)
                    }
                  }}
                  style={cls.count > 1 ? { cursor: 'pointer' } : undefined}
                >
                  <div className="tt-time-col">
                    <span className="tt-time-label">Time</span>
                    <span className="tt-time-range">{start} — {end}</span>
                    <span className="tt-duration">{durationLabel}</span>
                    {cls.count > 1 && <span className="tt-count-badge">{cls.count} slots</span>}
                  </div>
                  <div className="tt-body">
                    <div className="tt-course">{cls.course.title}</div>
                    <div className="tt-meta-row">
                      <span className="tt-slot-chip">Slot {cls.slot}</span>
                      <span className="tt-room-chip">{cls.course.room}</span>
                    </div>
                    <div className="tt-meta">{cls.course.faculty}</div>
                    {isLive && (
                      <div className="tt-now">
                        <span className="live-dot" />
                        Now
                      </div>
                    )}
                  </div>
                </div>
                {cls.count > 1 && isExpanded && (
                  <div className="slot-expand-row">
                    {cls.individualSlots.map((sl, i) => {
                      const t = fmtTimeSlot(sl.timeSlot)
                      return (
                        <span key={i} className="slot-expand-time">
                          {t.start}–{t.end}
                        </span>
                      )
                    })}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
      <div className="page-spacer" />
    </>
  )
}

// ─── Profile ───────────────────────────────────────────────────────────────────
function ProfileAvatar({ name, photoUrl }: { name: string; photoUrl?: string | null }) {
  const [photoFailed, setPhotoFailed] = useState(false)
  if (photoUrl && !photoFailed) {
    return (
      <img
        className="profile-avatar-img"
        src={photoUrl}
        alt={firstName(name) || 'Profile photo'}
        onError={() => setPhotoFailed(true)}
      />
    )
  }
  return <div className="profile-avatar">{firstName(name)[0] || '?'}</div>
}

function ProfileScreen({
  student,
  photoUrl,
  theme,
  onTheme,
  onLogout,
  attendanceAlertPermission,
  onEnableAttendanceAlerts,
  onOpenCooking,
  onOpenPortal,
  portalConnected,
  portalSyncedAt,
  showAdminMetrics,
  adminMetrics,
  adminMetricsLoading,
  adminMetricsError,
  reputation,
  onTestPush,
  pushTestState,
  adminOverview,
}: {
  student: StudentInfo
  photoUrl: string | null
  theme: Theme
  onTheme: (t: Theme) => void
  onLogout: () => void
  attendanceAlertPermission: NotificationPermission | 'unsupported'
  onEnableAttendanceAlerts: () => void
  onOpenCooking: () => void
  onOpenPortal: () => void
  portalConnected: boolean
  portalSyncedAt: string | null
  showAdminMetrics: boolean
  adminMetrics: AdminSelfMetrics | null
  adminMetricsLoading: boolean
  adminMetricsError: string
  reputation: { score: number | null; confidence: number; evidence: number } | null
  onTestPush: () => void
  pushTestState: string
  adminOverview: AdminOverview | null
}) {
  return (
    <>
      <DesktopPageHeader title="Profile" />
      <div className="profile-hero">
        <ProfileAvatar name={student.name} photoUrl={photoUrl} />
        <div>
          <div className="profile-name">{toTitle(student.name)}</div>
          <div className="profile-reg">{student.regNo}</div>
        </div>
      </div>

      <div className="section-header">
        <span className="section-title">Connected sources</span>
      </div>
      <div className="card-group">
        <div className="card-row">
          <span className="card-row-key">Academia</span>
          <span className="card-row-val">connected · timetable &amp; profile</span>
        </div>
        <div className="card-row" style={{ alignItems: 'center' }}>
          <span className="card-row-key">Student Portal</span>
          {portalConnected ? (
            <span className="card-row-val">connected{portalSyncedAt ? ` · synced ${portalSyncedAt}` : ''}</span>
          ) : (
            <button type="button" className="source-retry-btn" onClick={onOpenPortal}>
              Connect
            </button>
          )}
        </div>
        {!portalConnected && (
          <div className="card-row">
            <span className="card-row-val" style={{ fontSize: 12 }}>
              The portal carries official attendance, marks, grades and the academic calendar.
            </span>
          </div>
        )}
      </div>

      <div className="section-header">
        <span className="section-title">Academic Details</span>
      </div>
      <div className="card-group">
        {([
          ["Program", student.program],
          ["Department", student.department],
          ["Section", student.section],
          ["Semester", `${student.semester}`],
          ["Batch", `${student.batch}`],
          ["Academic Year", student.academicYear],
          ["Enrollment", student.enrollmentDate],
          ["Mobile", student.mobile],
        ] as [string, string][]).map(([k, v]) => (
          <div key={k} className="card-row">
            <span className="card-row-key">{k}</span>
            <span className="card-row-val">{v}</span>
          </div>
        ))}
      </div>

      <div className="section-header">
        <span className="section-title">Faculty Advisor</span>
      </div>
      <div className="advisor-card">
        <div className="advisor-header">
          <div className="advisor-name-text">{student.advisorName}</div>
          <div className="advisor-role-text">Faculty Advisor</div>
        </div>
        <a href={`mailto:${student.advisorEmail}`} className="advisor-link-row">
          <Icons.Mail />
          <span className="advisor-link-text">{student.advisorEmail}</span>
          <Icons.ChevronRight />
        </a>
        <a href={`tel:${student.advisorPhone}`} className="advisor-link-row">
          <Icons.Phone />
          <span className="advisor-link-text">{student.advisorPhone}</span>
          <Icons.ChevronRight />
        </a>
      </div>

      <div className="section-header">
        <span className="section-title">Academic Advisor</span>
      </div>
      <div className="advisor-card">
        <div className="advisor-header">
          <div className="advisor-name-text">{student.academicAdvisorName}</div>
          <div className="advisor-role-text">Academic Advisor</div>
        </div>
        <a href={`mailto:${student.academicAdvisorEmail}`} className="advisor-link-row">
          <Icons.Mail />
          <span className="advisor-link-text">{student.academicAdvisorEmail}</span>
          <Icons.ChevronRight />
        </a>
        <a href={`tel:${student.academicAdvisorPhone}`} className="advisor-link-row">
          <Icons.Phone />
          <span className="advisor-link-text">{student.academicAdvisorPhone}</span>
          <Icons.ChevronRight />
        </a>
      </div>

      <div className="section-header">
        <span className="section-title">Appearance</span>
      </div>
      <div className="theme-picker">
        <label htmlFor="theme-select" className="theme-picker-label">Choose theme</label>
        <div className="theme-select-wrap">
          <span className={`theme-swatch theme-swatch-${theme}`} />
          <select
            id="theme-select"
            className="theme-select"
            value={theme}
            onChange={(e) => {
              const nextTheme = e.target.value
              if (isTheme(nextTheme)) onTheme(nextTheme)
            }}
          >
            {THEME_OPTIONS.map((t) => (
              <option key={t.key} value={t.key}>{t.label}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="section-header">
        <span className="section-title">Attendance Alerts</span>
      </div>
      <div className="btn-row">
        <button
          className={`btn-list-item secondary${attendanceAlertPermission === 'granted' ? ' active' : ''}`}
          onClick={onEnableAttendanceAlerts}
          disabled={attendanceAlertPermission === 'unsupported' || attendanceAlertPermission === 'granted'}
        >
          <Icons.Bell />
          {attendanceAlertPermission === 'granted'
            ? 'Attendance alerts enabled'
            : attendanceAlertPermission === 'denied'
              ? 'Allow notifications in app settings'
              : attendanceAlertPermission === 'unsupported'
                ? 'Notifications not supported on this device'
                : 'Enable attendance alerts'}
        </button>
      </div>
      <div className="profile-alert-note">
        Works in installed PWA mode and alerts when a subject is marked present or absent.
      </div>

      <div className="section-header">
        <span className="section-title">Device Push Test</span>
      </div>
      <div className="btn-row">
        <button className="btn-list-item secondary" onClick={onTestPush}>
          <Icons.Bell />
          Send test notification
        </button>
      </div>
      {pushTestState && <div className="profile-alert-note">{pushTestState}</div>}

      <div className="section-header">
        <span className="section-title">Contributor Trust</span>
      </div>
      <div className="card-group">
        <div className="card-row">
          <span className="card-row-key">Reputation</span>
          <span className="card-row-val">
            {reputation === null
              ? 'Loading…'
              : reputation.score === null
                ? 'Unproven — contribute to build trust'
                : `${reputation.score.toFixed(3)} · evidence ${reputation.evidence}`}
          </span>
        </div>
      </div>

      <div className="section-header">
        <span className="section-title">Updates</span>
      </div>
      <div className="btn-row">
        <button className="btn-list-item secondary" onClick={onOpenCooking}>
          <Icons.Trend />
          Cooking
          <span className="btn-row-meta">{CURRENT_APP_VERSION}</span>
        </button>
      </div>
      <div className="profile-alert-note">
        Open for short version-wise changes.
      </div>

      {showAdminMetrics && (
        <>
          <div className="section-header">
            <span className="section-title">Admin App Metrics</span>
          </div>
          <div className="card-group">
            <div className="card-row">
              <span className="card-row-key">Active users</span>
              <span className="card-row-val">{adminMetricsLoading ? 'Loading…' : `${adminMetrics?.activeUserCount ?? 0}`}</span>
            </div>
            <div className="card-row">
              <span className="card-row-key">Active sessions</span>
              <span className="card-row-val">{adminMetricsLoading ? 'Loading…' : `${adminMetrics?.activeSessionCount ?? 0}`}</span>
            </div>
            <div className="card-row">
              <span className="card-row-key">Push subscriptions</span>
              <span className="card-row-val">{adminMetricsLoading ? 'Loading…' : `${adminMetrics?.pushSubscriptionCount ?? 0}`}</span>
            </div>
            <div className="card-row">
              <span className="card-row-key">Session store</span>
              <span className="card-row-val">{adminMetricsLoading ? 'Loading…' : (adminMetrics?.store ?? 'unknown')}</span>
            </div>
            <div className="card-row">
              <span className="card-row-key">Community pending</span>
              <span className="card-row-val">{adminOverview ? `${adminOverview.communityPending} · ${adminOverview.communityContested} contested` : '—'}</span>
            </div>
            <div className="card-row">
              <span className="card-row-key">Resources</span>
              <span className="card-row-val">{adminOverview ? `${adminOverview.resourcesTotal} · ${adminOverview.resourcesPending} pending` : '—'}</span>
            </div>
            <div className="card-row">
              <span className="card-row-key">Analytics today</span>
              <span className="card-row-val">{adminOverview ? `${adminOverview.analyticsToday}` : '—'}</span>
            </div>
          </div>
          <div className="profile-alert-note">
            {adminMetricsError
              ? `Unable to load admin metrics: ${adminMetricsError}`
              : `Visible only to ${ADMIN_PROFILE_ID}.`}
          </div>
        </>
      )}

      <div className="section-header">
        <span className="section-title">Support</span>
      </div>
      <div className="btn-row">
        <a
          className="btn-list-item secondary"
          href="https://academia.srmist.edu.in/#Course_Feedback"
          target="_blank"
          rel="noopener noreferrer"
        >
          <Icons.ExternalLink />
          Course feedback (Academia)
        </a>
        <a className="btn-list-item secondary" href={FEEDBACK_MAILTO}>
          <Icons.Mail />
          Send feedback
        </a>
      </div>

      <div className="section-header" />
      <div className="btn-row">
        <button className="btn-list-item danger" onClick={onLogout}>
          <Icons.LogOut />
          Sign out
        </button>
      </div>
      <div className="page-spacer" />
    </>
  )
}

function MessScreen() {
  const mealKeys: MessMealKey[] = ['breakfast', 'lunch', 'snacks', 'dinner']
  const nowTs = useNowTimestamp(60_000)
  const todayDate = useMemo(() => new Date(nowTs), [nowTs])
  const todayDay = getDayKeyFromDate(todayDate)
  const [selectedDay, setSelectedDay] = useState<MessDayKey>(() => getDayKeyFromDate(new Date()))
  const [activeStickerAnimations, setActiveStickerAnimations] = useState<Record<string, boolean>>({})
  const [clickedStickerState, setClickedStickerState] = useState<Record<string, boolean>>({})
  const [specialFruitByKey, setSpecialFruitByKey] = useState<Record<string, string>>({})

  const dayType = useMemo(() => {
    const dayIndex = DAY_KEYS.indexOf(selectedDay)
    return getDayTypeFromDate(new Date(2026, 0, 4 + Math.max(0, dayIndex)))
  }, [selectedDay])

  const dayMenu = getMenuForDay(selectedDay)
  const liveMealToday = getActiveMeal(undefined, getDayTypeFromDate(todayDate), todayDate)

  const formatMealWindow = useCallback((raw: string): string => {
    return raw
      .replace(/\./g, ':')
      .replace(/\s+Noon\b/gi, ' PM')
      .replace(/\s+to\s+/gi, ' – ')
      .replace(/\s+/g, ' ')
      .trim()
  }, [])

  const getMessSticker = useCallback((itemText: string): { emoji: string; tone: 'egg' | 'chicken' | 'icecream' | 'mystery' } | null => {
    const normalized = itemText.toLowerCase()
    if (normalized.includes('special fruit')) return { emoji: '❓', tone: 'mystery' }
    if (normalized.includes('ice cream')) return { emoji: '🍨', tone: 'icecream' }
    if (normalized.includes('chicken')) return { emoji: '🍗', tone: 'chicken' }
    if (normalized.includes('egg')) return { emoji: '🥚', tone: 'egg' }
    return null
  }, [])

  const triggerStickerAnimation = useCallback((stickerKey: string, tone: 'egg' | 'chicken' | 'icecream' | 'mystery') => {
    setClickedStickerState((prev) => ({ ...prev, [stickerKey]: true }))
    if (tone === 'mystery') {
      setSpecialFruitByKey((prev) => {
        const nextEmoji = SPECIAL_FRUIT_SURPRISES[Math.floor(Math.random() * SPECIAL_FRUIT_SURPRISES.length)]
        return { ...prev, [stickerKey]: nextEmoji }
      })
    }
    setActiveStickerAnimations((prev) => ({ ...prev, [stickerKey]: false }))
    requestAnimationFrame(() => {
      setActiveStickerAnimations((prev) => ({ ...prev, [stickerKey]: true }))
    })
  }, [])

  const clearStickerAnimation = useCallback((stickerKey: string) => {
    setActiveStickerAnimations((prev) => {
      if (!prev[stickerKey]) return prev
      return { ...prev, [stickerKey]: false }
    })
  }, [])

  const getStickerEmoji = useCallback((
    tone: 'egg' | 'chicken' | 'icecream' | 'mystery',
    stickerKey: string,
    wasClicked: boolean,
  ): string => {
    if (!wasClicked) {
      if (tone === 'egg') return '🥚'
      if (tone === 'chicken') return '🍗'
      if (tone === 'icecream') return '🍨'
      return '❓'
    }

    if (tone === 'egg') return '🐣'
    if (tone === 'chicken') return '🍖'
    if (tone === 'icecream') return '👅'
    return specialFruitByKey[stickerKey] ?? '✨'
  }, [specialFruitByKey])

  return (
    <>
      <DesktopPageHeader title="Mess Schedule" />
      <div className="section-header">
        <span className="section-title">Mess</span>
        <span className="section-action">{DAY_LONG_LABEL[selectedDay]}</span>
      </div>

      <div className="day-tab-bar">
        {DAY_KEYS.map((dayKey) => (
          <button
            key={dayKey}
            className={`day-tab${selectedDay === dayKey ? ' active' : ''}${todayDay === dayKey ? ' today' : ''}`}
            onClick={() => setSelectedDay(dayKey)}
            type="button"
            aria-label={`Show ${DAY_LONG_LABEL[dayKey]} menu`}
          >
            {DAY_SHORT_LABEL[dayKey]}
          </button>
        ))}
      </div>

      <div className="course-list mess-course-list">
        {mealKeys.map((mealKey) => {
          const meal = dayMenu[mealKey]
          const specials = meal.specials.filter((item) => item.trim().length > 0)
          const specialSet = new Set(specials.map((item) => item.toLowerCase()))
          const baseItems = meal.items.filter((item) => !specialSet.has(item.toLowerCase()))
          const ordered = [
            ...specials.map((item) => ({ text: item, special: true })),
            ...baseItems.map((item) => ({ text: item, special: false })),
          ]
          const isLive = selectedDay === todayDay && liveMealToday === mealKey

          return (
            <article key={mealKey} className={`course-item mess-meal-card${isLive ? ' live' : ''}`}>
              <div className="course-item-top">
                <div className="course-item-info">
                  <div className="course-item-code">{MEAL_LABEL[mealKey]}</div>
                  <div className="course-item-title mess-meal-time">
                    {formatMealWindow(MEAL_WINDOW_TEXT[dayType][mealKey])}
                  </div>
                </div>
                {isLive && <span className="mess-row-live">Live</span>}
              </div>

              <div className="mess-items-wrap">
                {ordered.map((entry, index) => {
                  const isNonVeg = isNonVegItem(entry.text)
                  const sticker = getMessSticker(entry.text)
                  const stickerKey = `${mealKey}-${index}-${entry.text.toLowerCase()}`
                  const isStickerAnimating = Boolean(activeStickerAnimations[stickerKey])
                  const wasStickerClicked = Boolean(clickedStickerState[stickerKey])
                  return (
                    <span
                      key={`${mealKey}-${entry.text}`}
                      className={`mess-item-chip${entry.special ? ' special' : ''}${isNonVeg ? ' non-veg' : ''}`}
                    >
                      {isNonVeg && <span className="mess-item-dot" aria-hidden="true" />}
                      {entry.text}
                      {sticker && (
                        <span
                          className={`mess-item-sticker ${sticker.tone}${wasStickerClicked && sticker.tone === 'mystery' ? ' surprise' : ''}${isStickerAnimating ? ' animate' : ''}`}
                          role="button"
                          tabIndex={0}
                          aria-label={`Animate ${entry.text}`}
                          title={`Animate ${entry.text}`}
                          onClick={() => triggerStickerAnimation(stickerKey, sticker.tone)}
                          onAnimationEnd={() => clearStickerAnimation(stickerKey)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              triggerStickerAnimation(stickerKey, sticker.tone)
                            }
                          }}
                        >
                          {getStickerEmoji(sticker.tone, stickerKey, wasStickerClicked) || sticker.emoji}
                        </span>
                      )}
                    </span>
                  )
                })}
              </div>
            </article>
          )
        })}
      </div>

      <div className="mess-note">Hostel menu can change based on kitchen operations and stock availability.</div>
      <div className="page-spacer" />
    </>
  )
}

const COMMUNITY_KINDS = ['room', 'classroom', 'cabin', 'location', 'tech-park', 'test-date', 'event', 'timetable', 'resource-tip']

// Community board: scoped student knowledge. Official SRM data is never
// overridden here — everything renders as community-sourced with its state.
function CommunityScreen({ isAdmin }: { isAdmin: boolean }) {
  const [kind, setKind] = useState('')
  const [items, setItems] = useState<CommunitySubmission[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [formKind, setFormKind] = useState('room')
  const [formTitle, setFormTitle] = useState('')
  const [formDetails, setFormDetails] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<CommunitySubmissionDetail | null>(null)
  const [correctionText, setCorrectionText] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setItems(await listCommunitySubmissions(kind || undefined))
    } catch (err) {
      setError((err as Error).message ?? 'Failed to load community board')
    } finally {
      setLoading(false)
    }
  }, [kind])

  useEffect(() => { void load() }, [load])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!formTitle.trim()) return
    setSubmitting(true)
    try {
      await submitCommunityEntry(formKind, {}, { title: formTitle.trim(), details: formDetails.trim() })
      setFormTitle('')
      setFormDetails('')
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Submit failed')
    } finally {
      setSubmitting(false)
    }
  }

  const handleVote = async (id: string, value: 1 | -1) => {
    try {
      await voteCommunitySubmission(id, value)
      trackLocalEvent('community.vote', { id })
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Vote failed')
    }
  }

  const toggleCorrections = async (id: string) => {
    if (expandedId === id) {
      setExpandedId(null)
      setDetail(null)
      return
    }
    try {
      setDetail(await getCommunitySubmission(id))
      setExpandedId(id)
      setCorrectionText('')
    } catch (err) {
      setError((err as Error).message ?? 'Failed to load corrections')
    }
  }

  const handleCorrection = async (id: string) => {
    if (!correctionText.trim()) return
    try {
      await submitCorrection(id, { text: correctionText.trim() })
      trackLocalEvent('community.correct', { id })
      setCorrectionText('')
      setDetail(await getCommunitySubmission(id))
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Correction failed')
    }
  }

  const handleResolve = async (id: string, outcome: 'confirmed' | 'contested' | 'removed') => {
    try {
      await resolveCommunitySubmission(id, outcome)
      trackLocalEvent('community.resolve', { id, outcome })
      setExpandedId(null)
      setDetail(null)
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Resolve failed')
    }
  }

  return (
    <>
      <DesktopPageHeader title="Community" subtitle="Student-shared campus knowledge" />
      <div className="section-header">
        <span className="section-title">Board</span>
        <select
          className="theme-select"
          aria-label="Filter by kind"
          value={kind}
          onChange={(e) => setKind(e.target.value)}
          style={{ maxWidth: 150 }}
        >
          <option value="">All kinds</option>
          {COMMUNITY_KINDS.map((k) => (
            <option key={k} value={k}>{k}</option>
          ))}
        </select>
      </div>
      {error && <div className="profile-alert-note">{error}</div>}
      <div className="card-group">
        {loading && <div className="card-row"><span className="card-row-key">Loading…</span></div>}
        {!loading && !error && items.length === 0 && (
          <div className="card-row"><span className="card-row-key">Nothing here yet — be the first to share.</span></div>
        )}
        {items.map((item) => (
          <div key={item.id} className="card-row" style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 6 }}>
            <span className="card-row-key">{String((item.payload as Record<string, unknown>).title ?? item.kind)}</span>
            <span className="card-row-val" style={{ whiteSpace: 'normal' }}>
              {String((item.payload as Record<string, unknown>).details ?? '')}
            </span>
            <span style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, opacity: 0.8, flexWrap: 'wrap' }}>
              <span>{item.kind} · {item.state} · ★ {item.voteSum ?? 0}</span>
              <span className="paper-actions">
              <button type="button" className="btn-list-item secondary" onClick={() => { void handleVote(item.id, 1) }} aria-label="Mark useful">+1</button>
              <button type="button" className="btn-list-item secondary" onClick={() => { void handleVote(item.id, -1) }} aria-label="Mark not useful">−1</button>
              <button type="button" className="btn-list-item secondary" onClick={() => { void toggleCorrections(item.id) }}>
                {expandedId === item.id ? 'Hide' : `Corrections (${item.correctionCount ?? item.correctionsCount ?? 0})`}
              </button>
              </span>
            </span>
            {expandedId === item.id && detail && (
              <span style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%', fontSize: 12 }}>
                {(detail.corrections ?? []).map((c) => (
                  <span key={c.id} className="card-row-val" style={{ whiteSpace: 'normal' }}>
                    Correction: {String((c.payload as Record<string, unknown>).text ?? JSON.stringify(c.payload))}
                  </span>
                ))}
                {(detail.corrections ?? []).length === 0 && (
                  <span className="card-row-val">No corrections yet — competing claims stay visible here.</span>
                )}
                <span style={{ display: 'flex', gap: 6 }}>
                  <input
                    className="theme-select" value={correctionText} maxLength={500} aria-label="Proposed correction"
                    onChange={(e) => setCorrectionText(e.target.value)}
                    placeholder="Propose a correction (creates a new record)" style={{ flex: 1 }}
                  />
                  <button type="button" className="btn-list-item secondary" style={{ padding: '4px 10px' }} onClick={() => { void handleCorrection(item.id) }}>
                    Add
                  </button>
                </span>
                {isAdmin && (
                  <span style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <button type="button" className="btn-list-item secondary" style={{ padding: '4px 10px' }} onClick={() => { void handleResolve(item.id, 'confirmed') }}>Confirm</button>
                    <button type="button" className="btn-list-item secondary" style={{ padding: '4px 10px' }} onClick={() => { void handleResolve(item.id, 'contested') }}>Contest</button>
                    <button type="button" className="btn-list-item secondary" style={{ padding: '4px 10px' }} onClick={() => { void handleResolve(item.id, 'removed') }}>Remove</button>
                  </span>
                )}
              </span>
            )}
          </div>
        ))}
      </div>
      <div className="section-header"><span className="section-title">Share knowledge</span></div>
      <form className="card-group" onSubmit={(e) => { void handleSubmit(e) }}>
        <div className="card-row">
          <span className="card-row-key">Kind</span>
          <select className="theme-select" value={formKind} aria-label="Kind" onChange={(e) => setFormKind(e.target.value)} style={{ maxWidth: 160 }}>
            {COMMUNITY_KINDS.map((k) => (
              <option key={k} value={k}>{k}</option>
            ))}
          </select>
        </div>
        <div className="card-row">
          <span className="card-row-key">Title</span>
          <input
            className="theme-select" value={formTitle} maxLength={120} aria-label="Title"
            onChange={(e) => setFormTitle(e.target.value)} placeholder="e.g. TP2 room 304 projector"
            style={{ flex: 1 }} required
          />
        </div>
        <div className="card-row">
          <span className="card-row-key">Details</span>
          <input
            className="theme-select" value={formDetails} maxLength={500} aria-label="Details"
            onChange={(e) => setFormDetails(e.target.value)} placeholder="Optional details"
            style={{ flex: 1 }}
          />
        </div>
        <div className="btn-row">
          <button type="submit" className="btn-list-item secondary" disabled={submitting}>
            {submitting ? 'Sharing…' : 'Share with community'}
          </button>
        </div>
      </form>
      <div className="profile-alert-note">Community info never overrides official SRM data.</div>
      <div className="page-spacer" />
    </>
  )
}

// Question-paper library: metadata search, SHA-256 dedupe check, upload.
function ResourcesScreen({ isAdmin }: { isAdmin: boolean }) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const [subject, setSubject] = useState('')
  const [items, setItems] = useState<ArchResource[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [uploading, setUploading] = useState(false)
  const [metaYear, setMetaYear] = useState('2025')
  const [metaUnit, setMetaUnit] = useState('1')
  const [metaSubject, setMetaSubject] = useState('')
  const [metaExam, setMetaExam] = useState('')
  const [ratingFor, setRatingFor] = useState('')

  const handleDownload = async (id: string, filename: string) => {
    setError('')
    try {
      const blob = await downloadResourceBlob(id)
      trackLocalEvent('resource.download', { id })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = filename
      document.body.appendChild(a)
      a.click()
      a.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 5000)
    } catch (err) {
      setError((err as Error).message ?? 'Download failed')
    }
  }

  const handleRate = async (id: string, rating: number) => {
    setError('')
    try {
      await rateResource(id, rating)
      trackLocalEvent('resource.rate', { id })
      setRatingFor(id)
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Rating failed')
    }
  }

  const handleModerate = async (id: string, state: 'approved' | 'quarantined' | 'removed') => {
    setError('')
    try {
      await moderateResource(id, state)
      trackLocalEvent('resource.moderate', { id, state })
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Moderation failed')
    }
  }

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setItems(await listResources(subject.trim() ? { subject: subject.trim() } : undefined))
    } catch (err) {
      setError((err as Error).message ?? 'Failed to load resources')
    } finally {
      setLoading(false)
    }
  }, [subject])

  useEffect(() => { void load() }, [load])

  const handleFile = async (file: File) => {
    setUploading(true)
    setError('')
    setNotice('')
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      if (bytes.length < 5 || String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0, bytes[4] ?? 0) !== '%PDF-') {
        throw new Error('Only PDF files are accepted')
      }
      const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>)
      const sha = Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('')
      const dupe = await checkResourceDuplicate(sha)
      if (dupe.exists) {
        setNotice(`Already in the library as ${dupe.resource?.canonical_filename ?? dupe.resource?.id}. No duplicate stored.`)
        return
      }
      // Register metadata, then stream the bytes.
      const created = await fetch('/api/resources', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': getSessionToken() ?? '' },
        body: JSON.stringify({
          metadata: {
            year: metaYear.trim() || 'unknown',
            unit: metaUnit.trim() || 'unknown',
            subject: metaSubject.trim() || file.name.replace(/\.pdf$/i, ''),
            examType: metaExam.trim(),
            canonicalFilename: file.name,
          },
        }),
      })
      if (!created.ok) throw new Error(`Metadata rejected: HTTP ${created.status}`)
      const { id } = (await created.json()) as { id: string }
      const put = await fetch(`/api/resources/${encodeURIComponent(id)}/content`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream', 'X-Session-Token': getSessionToken() ?? '' },
        body: bytes as BodyInit,
      })
      if (put.status === 409) {
        setNotice('Exact duplicate detected on upload — linked to the existing resource instead.')
        return
      }
      if (!put.ok) throw new Error(`Upload failed: HTTP ${put.status}`)
      setNotice('Uploaded. It will appear in the library once moderated.')
      await load()
    } catch (err) {
      setError((err as Error).message ?? 'Upload failed')
    } finally {
      setUploading(false)
    }
  }

  return (
    <>
      <DesktopPageHeader title="Papers" subtitle="Question-paper library" />
      <div className="section-header">
        <span className="section-title">Library</span>
        <input
          className="theme-select" value={subject} maxLength={80} aria-label="Filter by subject"
          onChange={(e) => setSubject(e.target.value)} placeholder="Filter by subject"
          style={{ maxWidth: 170 }}
        />
      </div>
      {error && <div className="profile-alert-note">{error}</div>}
      {notice && <div className="profile-alert-note">{notice}</div>}
      <div className="card-group">
        {loading && <div className="card-row"><span className="card-row-key">Loading…</span></div>}
        {!loading && !error && items.length === 0 && (
          <div className="card-row"><span className="card-row-key">No papers yet for this filter.</span></div>
        )}
        {items.map((r) => (
          <div key={r.id} className="card-row" style={{ alignItems: 'flex-start', flexDirection: 'column', gap: 4 }}>
            <span className="card-row-key">{r.canonical_filename}</span>
            <span className="card-row-val">{r.year} · Unit {r.unit} · {r.subject} · {r.moderation_state} · ↓{r.access_count}</span>
            <span className="paper-actions">
              <button type="button" className="btn-list-item secondary" onClick={() => { void handleDownload(r.id, r.canonical_filename) }}>
                Download
              </button>
              {[1, 2, 3, 4, 5].map((n) => (
                <button key={n} type="button" className="btn-list-item secondary" aria-label={`Rate ${n}`} onClick={() => { void handleRate(r.id, n) }}>
                  {n}
                </button>
              ))}
              {isAdmin && (
                <>
                  <button type="button" className="btn-list-item secondary" onClick={() => { void handleModerate(r.id, 'approved') }}>Approve</button>
                  <button type="button" className="btn-list-item secondary" onClick={() => { void handleModerate(r.id, 'quarantined') }}>Quarantine</button>
                  <button type="button" className="btn-list-item secondary" onClick={() => { void handleModerate(r.id, 'removed') }}>Remove</button>
                </>
              )}
            </span>
            {ratingFor === r.id && <span className="card-row-val">Rated — thanks.</span>}
          </div>
        ))}
      </div>
      <div className="section-header"><span className="section-title">Contribute a paper</span></div>
      <div className="card-group">
        <div className="card-row">
          <span className="card-row-key">Year</span>
          <input className="theme-select" value={metaYear} maxLength={9} aria-label="Year" onChange={(e) => setMetaYear(e.target.value)} style={{ maxWidth: 120 }} />
        </div>
        <div className="card-row">
          <span className="card-row-key">Unit</span>
          <input className="theme-select" value={metaUnit} maxLength={24} aria-label="Unit" onChange={(e) => setMetaUnit(e.target.value)} style={{ maxWidth: 120 }} />
        </div>
        <div className="card-row">
          <span className="card-row-key">Subject</span>
          <input className="theme-select" value={metaSubject} maxLength={120} aria-label="Subject" onChange={(e) => setMetaSubject(e.target.value)} placeholder="e.g. Operating Systems" style={{ flex: 1 }} />
        </div>
        <div className="card-row">
          <span className="card-row-key">Exam</span>
          <input className="theme-select" value={metaExam} maxLength={80} aria-label="Exam" onChange={(e) => setMetaExam(e.target.value)} placeholder="e.g. Cycle Test 2" style={{ flex: 1 }} />
        </div>
        <div className="btn-row">
          <button type="button" className="btn-list-item secondary" disabled={uploading} onClick={() => fileInputRef.current?.click()}>
            {uploading ? 'Uploading…' : 'Choose PDF to upload'}
          </button>
            <input
              ref={fileInputRef} type="file" aria-label="PDF file" accept="application/pdf,.pdf" hidden disabled={uploading}
              onChange={(e) => {
                const file = e.target.files?.[0]
                e.target.value = ''
                if (file) void handleFile(file)
              }}
            />
        </div>
      </div>
      <div className="profile-alert-note">Exact duplicates are rejected automatically.</div>
      <div className="page-spacer" />
    </>
  )
}

function PortalScreen({ onSnapshot, snapshot, onDisconnected, netId }: {
  onSnapshot: (snapshot: PortalSnapshot) => void
  snapshot: PortalSnapshot | null
  onDisconnected: () => void
  netId: string
}) {
  const [password, setPassword] = useState('')
  const [captchaText, setCaptchaText] = useState('')
  const [manualCaptcha, setManualCaptcha] = useState(false)
  const [challenge, setChallenge] = useState<PortalCaptcha | null>(null)
  const [connected, setConnected] = useState<boolean>(() => getPortalToken() !== null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [details, setDetails] = useState<Record<string, PortalMarkComponent[]>>({})
  const [drillBusy, setDrillBusy] = useState('')
  const [telemetryTracker] = useState(() => createTelemetryTracker())

  useEffect(() => {
    const detach = attachTelemetryListeners(telemetryTracker)
    return detach
  }, [telemetryTracker])

  const fail = useCallback((err: unknown) => {
    const msg = err instanceof Error ? err.message : 'Portal request failed'
    setError(msg)
    if (msg.includes('portal_session_expired')) {
      setConnected(false)
      clearPortalToken()
      onDisconnected()
    }
  }, [onDisconnected])

  // SRM issues a CAPTCHA per login, never per report. Arch keeps the resulting
  // portal session, so this is a once-per-session step, not a per-sync step.
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!netId || !password || busy) return
    setBusy(true)
    setError('')
    try {
      const activeChallenge = challenge ?? await startPortalSession(netId)
      const answer = (challenge ? captchaText : activeChallenge.captchaText ?? '').trim()
      if (!answer) {
        setChallenge(activeChallenge)
        setManualCaptcha(true)
        setError('Automatic verification could not read this image. Enter it below or try a fresh image.')
        return
      }
      const now = Date.now()
      await submitPortalSession(activeChallenge.attemptId, netId, password, answer, {
        timeElapsedSec: Math.max(0, Math.floor((now - telemetryTracker.startTime) / 1000)),
        interactCount:
          telemetryTracker.mouseMovements + telemetryTracker.mouseClicks + telemetryTracker.keystrokeCount,
        telemetry: buildTelemetryPayload(telemetryTracker, 'sp.srmist.edu.in'),
      })
      // Password served its single purpose — drop it from memory immediately.
      setPassword('')
      setChallenge(null)
      setCaptchaText('')
      setConnected(true)
    } catch (err) {
      fail(err)
      setChallenge(null)
      setCaptchaText('')
      setManualCaptcha(false)
    } finally {
      setBusy(false)
    }
  }

  const refreshAll = useCallback(async () => {
    setBusy(true)
    setError('')
    try {
      const next = await fetchPortalSnapshot()
      onSnapshot(next)
      const reports = [next.attendance, next.marks, next.grades, next.courseStatus, next.calendar, next.examSlots]
      if (reports.some((report) => report.state === 'failed')) {
        setError('Some portal reports could not be read. Arch kept everything that did load.')
      }
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }, [onSnapshot, fail])

  useEffect(() => {
    if (connected) void refreshAll()
  }, [connected, refreshAll])

  const toggleDetails = async (code: string, subjectId: string | undefined) => {
    if (details[code]) {
      setDetails((prev) => {
        const next = { ...prev }
        delete next[code]
        return next
      })
      return
    }
    if (!subjectId) {
      setError('Drill-down unavailable for this row (the portal page changed shape)')
      return
    }
    setDrillBusy(code)
    try {
      const components = await fetchPortalMarkDrilldown(subjectId)
      setDetails((prev) => ({ ...prev, [code]: components }))
    } catch (err) {
      fail(err)
    } finally {
      setDrillBusy('')
    }
  }

  const disconnect = () => {
    clearPortalToken()
    setConnected(false)
    setDetails({})
    onDisconnected()
  }

  const attendance = snapshot?.attendance ?? null
  const marks = snapshot?.marks.data ?? []
  const grades = snapshot?.grades.data ?? null
  const gradeScale = snapshot?.gradeScale ?? []
  const courseStatus = snapshot?.courseStatus.data ?? null
  const calendar = snapshot?.calendar.data ?? null
  const examSlots = snapshot?.examSlots.data ?? null
  const subjectIds = snapshot?.subjectIds ?? []

  return (
    <>
      <DesktopPageHeader title="Student Portal" subtitle={connected ? 'Connected' : 'CAPTCHA sign-in'} />
      {!connected ? (
        <form className="card-group portal-connect-form" onSubmit={(e) => { void handleSubmit(e) }}>
          <div className="section-header"><span className="section-title">Connect Student Portal</span></div>
          {error && <div className="profile-alert-note">{error}</div>}
          <p className="portal-hint">
            The official source for attendance, marks, grades and the academic calendar. Your NetID is <strong>{netId || '—'}</strong> —
            enter your Portal password. Verification runs automatically. Your password is never stored.
          </p>
          <label className="portal-password-field">Portal password
            <input type="password" aria-label="Student Portal password" value={password} onChange={event => setPassword(event.target.value)} required autoComplete="current-password" disabled={busy} />
          </label>
          <div className="btn-row">
            <button type="submit" className="source-retry-btn" disabled={busy || !netId}>
              {busy ? 'Connecting securely…' : 'Connect & sync'}
            </button>
          </div>
        </form>
      ) : null}
      {challenge && manualCaptcha && (
        <form className="card-group" onSubmit={(e) => { void handleSubmit(e) }}>
          <div className="card-row" style={{ justifyContent: 'center' }}>
            <img src={`data:${challenge.mime};base64,${challenge.captchaPng}`} alt="Verification image for manual fallback" style={{ borderRadius: 8 }} />
          </div>
          <div className="card-row">
            <span className="card-row-key">CAPTCHA</span>
            <input className="theme-select" value={captchaText} maxLength={12} aria-label="Student Portal CAPTCHA" onChange={(e) => setCaptchaText(e.target.value)} placeholder="Type the characters above" style={{ flex: 1 }} required autoComplete="off" />
          </div>
          <div className="btn-row">
            <button type="submit" className="source-retry-btn" disabled={busy}>
              {busy ? 'Signing in…' : 'Sign in to portal'}
            </button>
            <button type="button" className="source-retry-btn" disabled={busy} onClick={() => { setChallenge(null); setCaptchaText(''); setManualCaptcha(false); setError(''); }}>Try fresh verification</button>
          </div>
        </form>
      )}
      {connected && (
        <>
          <div className="portal-status-bar">
            <span className="portal-status-dot" aria-hidden="true" />
            <span className="portal-status-text">
              Student Portal connected{snapshot ? ` · synced ${snapshot.fetchedAt.slice(0, 19).replace('T', ' ')}` : ''}
            </span>
            <button type="button" className="source-retry-btn" onClick={() => { void refreshAll() }} disabled={busy}>
              {busy ? 'Syncing…' : 'Sync now'}
            </button>
            <button type="button" className="source-retry-btn source-portal-btn" onClick={disconnect}>Disconnect</button>
          </div>
          {error && <div className="profile-alert-note">{error}</div>}

          <div className="portal-report-grid">
            <ReportCard title="Attendance" source="Student Portal" state={snapshot?.attendance.state ?? 'empty'}>
              {(attendance?.data?.courses.length ?? 0) === 0 && <EmptyReport text="No attendance rows returned by the portal." />}
              {(attendance?.data?.courses ?? []).map((c) => (
                <div key={c.code} className="report-line">
                  <span className="report-line-key">{c.code}</span>
                  <span className="report-line-title">{c.title}</span>
                  <span className="report-line-val">
                    {c.attendedHours.raw}/{c.maxHours.raw} hrs · <strong>{c.percent.raw}%</strong>
                  </span>
                </div>
              ))}
              {(attendance?.data?.months.length ?? 0) > 0 && (
                <div className="report-sub">
                  <div className="report-sub-title">Monthly history</div>
                  <div className="report-chips">
                    {(attendance?.data?.months ?? []).map((m) => (
                      <span key={m.monthYear} className="report-chip">
                        {m.monthYear} · +{m.present.raw} / -{m.absent.raw}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </ReportCard>

            <ReportCard title="Internal marks" source="Student Portal" state={snapshot?.marks.state ?? 'empty'}>
              {marks.length === 0 && <EmptyReport text="No internal marks returned by the portal." />}
              {marks.map((m, idx) => (
                <div key={m.code} className="report-line report-line-stack">
                  <div className="report-line-head">
                    <span className="report-line-key">{m.code}</span>
                    <span className="report-line-title">{m.title}</span>
                    <span className="report-line-val"><strong>{m.scored.raw} / {m.max.raw}</strong></span>
                  </div>
                  <button
                    type="button"
                    className="source-retry-btn"
                    onClick={() => { void toggleDetails(m.code, subjectIds[idx]) }}
                    disabled={drillBusy === m.code}
                  >
                    {drillBusy === m.code ? 'Loading…' : details[m.code] ? 'Hide tests' : 'View tests'}
                  </button>
                  {(details[m.code] ?? []).map((d, di) => (
                    <div key={di} className="report-drill-row">
                      <span>{d.enteredOn}</span>
                      <span>{d.component}</span>
                      <span>{d.scored.raw} / {d.max.raw}</span>
                    </div>
                  ))}
                </div>
              ))}
            </ReportCard>

            <ReportCard title="Grade history" source="Student Portal" state={snapshot?.grades.state ?? 'empty'}>
              {grades && grades.grades.length > 0 ? (
                <>
                  <div className="report-stat-row">
                    <span className="report-stat">registered <strong>{grades.creditsRegistered.raw}</strong></span>
                    <span className="report-stat">earned <strong>{grades.creditsEarned.raw}</strong></span>
                    <span className="report-stat">required <strong>{grades.creditsRequired.raw || '—'}</strong></span>
                  </div>
                  {grades.grades.map((g, gi) => (
                    <div key={`${g.code}-${gi}`} className="report-line">
                      <span className="report-line-key">Sem {g.semester}</span>
                      <span className="report-line-title">{g.code} · {g.title}</span>
                      <span className="report-line-val">{g.grade} · {g.credit.raw} cr · {g.monthYear}</span>
                    </div>
                  ))}
                  {gradeScale.length > 0 && (
                    <div className="report-sub">
                      <div className="report-sub-title">Grading scale</div>
                      <div className="report-chips">
                        {gradeScale.map((b) => (
                          <span key={b.grade} className="report-chip">
                            {b.grade} {b.minPercent.raw}–{b.maxPercent.raw}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <EmptyReport text="No grade history returned by the portal." />
              )}
            </ReportCard>

            <ReportCard title="Course status" source="Student Portal" state={snapshot?.courseStatus.state ?? 'empty'}>
              {courseStatus && courseStatus.courses.length > 0 ? (
                <>
                  <div className="report-stat-row">
                    <span className="report-stat">courses <strong>{courseStatus.courses.length}</strong></span>
                    <span className="report-stat">categories <strong>{courseStatus.categories.length}</strong></span>
                  </div>
                  {courseStatus.categories.map((c) => (
                    <div key={c.category} className="report-line">
                      <span className="report-line-title">{c.category}</span>
                      <span className="report-line-val">{c.acquiredCredits.raw} / {c.requiredCredits.raw} cr</span>
                    </div>
                  ))}
                </>
              ) : (
                <EmptyReport text="No course status rows returned by the portal." />
              )}
            </ReportCard>

            <ReportCard title="Academic calendar" source="Student Portal" state={snapshot?.calendar.state ?? 'empty'}>
              {calendar && calendar.days.length > 0 ? (
                <>
                  <div className="report-stat-row">
                    <span className="report-stat">days <strong>{calendar.days.length}</strong></span>
                    <span className="report-stat">working <strong>{calendar.days.filter((d) => d.workingDay).length}</strong></span>
                    <span className="report-stat">holidays <strong>{calendar.days.filter((d) => !d.workingDay).length}</strong></span>
                  </div>
                  {calendar.days.slice(0, 12).map((d) => (
                    <div key={d.isoDate} className="report-line">
                      <span className="report-line-key">{d.date}</span>
                      <span className="report-line-title">{d.weekday} · {d.week.raw}</span>
                      <span className="report-line-val">
                        {d.workingDay ? (d.dayOrder ? `Day ${d.dayOrder}` : 'Working day') : (d.remarks || 'Holiday')}
                      </span>
                    </div>
                  ))}
                  {calendar.days.length > 12 && (
                    <div className="report-note">Showing 12 of {calendar.days.length} calendar days. The Calendar tab has the full month view.</div>
                  )}
                </>
              ) : (
                <EmptyReport text="No academic calendar rows returned by the portal." />
              )}
            </ReportCard>

            <ReportCard title="Exam time table" source="Student Portal" state={snapshot?.examSlots.state ?? 'empty'}>
              {examSlots && examSlots.length > 0 ? examSlots.map((s, i) => (
                <div key={`${s.subjectCode}-${i}`} className="report-line">
                  <span className="report-line-key">{s.subjectCode}</span>
                  <span className="report-line-title">{s.subjectTitle}</span>
                  <span className="report-line-val">{s.dateSession} · Hall {s.hallNo || '—'} · Seat {s.seatNo || '—'}</span>
                </div>
              )) : (
                <EmptyReport text="The portal has no exam time table entries for this account yet." />
              )}
            </ReportCard>
          </div>
        </>
      )}
      <div className="profile-alert-note">Official portal data. Sessions expire independently of Academia.</div>
      <div className="page-spacer" />
    </>
  )
}

function ReportCard({ title, source, state, children }: {
  title: string
  source: string
  state: PortalReportState
  children: React.ReactNode
}) {
  return (
    <section className="report-card">
      <header className="report-card-head">
        <h3 className="report-card-title">{title}</h3>
        <span className={`report-state report-state-${state}`}>
          {state === 'data' ? source : state === 'empty' ? 'empty' : 'failed'}
        </span>
      </header>
      <div className="report-card-body">{children}</div>
    </section>
  )
}

function EmptyReport({ text }: { text: string }) {
  return <div className="report-empty">{text}</div>
}

function CookingScreen({ onBack }: { onBack: () => void }) {
  return (
    <div className="cooking-screen">
      <button className="cooking-floating-back" onClick={onBack} aria-label="Back to profile">
        <Icons.ChevronLeft />
        Profile
      </button>
      <div className="cooking-grainient-bg" aria-hidden="true">
        <Grainient
          color1="#FF9FFC"
          color2="#5227FF"
          color3="#B19EEF"
          timeSpeed={0.25}
          colorBalance={0}
          warpStrength={1}
          warpFrequency={5}
          warpSpeed={2}
          warpAmplitude={50}
          blendAngle={0}
          blendSoftness={0.05}
          rotationAmount={500}
          noiseScale={2}
          grainAmount={0.1}
          grainScale={2}
          grainAnimated={false}
          contrast={1.5}
          gamma={1}
          saturation={1}
          centerX={0}
          centerY={0}
          zoom={0.9}
        />
      </div>
      <div className="cooking-grainient-vignette" aria-hidden="true" />
      <div className="cooking-scroll">
        <div className="cooking-hero">
          <div className="cooking-hero-kicker">Arch Release Notes</div>
          <div className="cooking-hero-title">What changed, quickly.</div>
          <div className="cooking-subtitle">Concise updates optimized for mobile scanning.</div>
        </div>

        <div className="cooking-list">
          {CHANGELOG_ENTRIES.map((entry, idx) => (
            <details key={entry.version} className="cooking-item" open={idx === LATEST_CHANGELOG_INDEX}>
              <summary className="cooking-summary">
                <span className="cooking-version-text">{entry.version}</span>
                <span className="cooking-summary-text">({entry.summary})</span>
              </summary>
              <div className="cooking-body">
                {entry.added.map((line, lineIdx) => (
                  <div key={`${entry.version}-added-${lineIdx}`} className="cooking-row">
                    <span className="cooking-sign cooking-sign-plus" aria-hidden>+</span>
                    <span className="cooking-row-text">{line}</span>
                  </div>
                ))}
                {entry.improved.map((line, lineIdx) => (
                  <div key={`${entry.version}-improved-${lineIdx}`} className="cooking-row">
                    <span className="cooking-sign cooking-sign-plus" aria-hidden>+</span>
                    <span className="cooking-row-text">{line}</span>
                  </div>
                ))}
                {entry.removed?.map((line, lineIdx) => (
                  <div key={`${entry.version}-removed-${lineIdx}`} className="cooking-row">
                    <span className="cooking-sign cooking-sign-minus" aria-hidden>-</span>
                    <span className="cooking-row-text">{line}</span>
                  </div>
                ))}
              </div>
            </details>
          ))}
        </div>
        <div className="page-spacer" />
      </div>

      <GradualBlur
        className="cooking-gradual-blur"
        target="page"
        position="bottom"
        height="6.5rem"
        strength={1.05}
        divCount={4}
        curve="ease-out"
        exponential
        opacity={0.52}
      />
    </div>
  )
}

function NotFoundScreen() {
  return (
    <div className="not-found-screen">
      <div className="not-found-panel">
        <div className="not-found-code">404</div>
        <div className="not-found-title">Page not found</div>
        <div className="not-found-copy">The page you are trying to open does not exist.</div>
        <img src="/404-sad.jpg" alt="Sad 404 illustration" className="not-found-image" />
        <a href="/" className="not-found-home-link">Go to Arch home</a>
      </div>
    </div>
  )
}

// ─── App ───────────────────────────────────────────────────────────────────────
export default function App() {
  const [routePath] = useState(() => normalizeAppPath(window.location.pathname))
  const isNotFoundRoute = !APP_VALID_PATHS.has(routePath)
  const bootSnapshot = useMemo(() => loadSessionSnapshot(), [])
  const bootEmail = bootSnapshot?.email ?? ''
  const bootCache = useMemo(() => (bootEmail ? readTabCache(bootEmail) : null), [bootEmail])
  const bootLastUpdated = useMemo(() => {
    if (!bootCache?.lastUpdatedIso) return null
    const date = new Date(bootCache.lastUpdatedIso)
    return Number.isNaN(date.getTime()) ? null : date
  }, [bootCache])
  const [loggedIn, setLoggedIn] = useState(() => !!getSessionToken())
  const [loggedEmail, setLoggedEmail] = useState(() => bootEmail)
  // Cold-boot silent re-login: if the user previously opted in and we still
  // have an encrypted password vault on disk, attempt to restore the session
  // before showing the login screen. This is what makes the app feel "always
  // logged in" the way SRM's own portal doesn't (because of its 2-session cap).
  const [bootAutoRelogin, setBootAutoRelogin] = useState<boolean>(
    () => !getSessionToken() && isAutoReloginOptedIn() && hasStoredCredentials()
  )
  useEffect(() => {
    if (!bootAutoRelogin) return
    let cancelled = false
    void (async () => {
      try {
        const ok = await tryAutoRelogin()
        if (cancelled) return
        if (ok) {
          // Mirror what LoginScreen.onSuccess does at minimum: flip loggedIn
          // and let the existing post-login effects rehydrate caches.
          const email = loadSessionSnapshot()?.email ?? loggedEmail
          if (email) { setLoggedEmail(email); setPortalIdentity(email) }
          setLoggedIn(true)
        }
      } catch { /* fall through to login screen */ }
      finally {
        if (!cancelled) setBootAutoRelogin(false)
      }
    })()
    return () => { cancelled = true }
  }, [bootAutoRelogin, loggedEmail])
  const [loginNotice, setLoginNotice] = useState<string>("")
  const [screen, setScreen] = useState<Screen>("home")
  const [globalQuickMenuOpen, setGlobalQuickMenuOpen] = useState(false)
  const [dockDropActive, setDockDropActive] = useState(false)
  const [menuDropActive, setMenuDropActive] = useState(false)
  const [dockInsertIndex, setDockInsertIndex] = useState<number | null>(null)
  const [menuHasScroll, setMenuHasScroll] = useState(false)
  const [menuLiquidActive, setMenuLiquidActive] = useState(false)
  const [draggingFloatingTab, setDraggingFloatingTab] = useState<Screen | null>(null)
  const [dockedFloatingTabs, setDockedFloatingTabs] = useState<Screen[]>(() => {
    try {
      const layoutRaw = localStorage.getItem(FLOATING_LAYOUT_STORAGE_KEY)
      if (layoutRaw) {
        const parsedLayout = normalizeFloatingDockLayout(JSON.parse(layoutRaw) as unknown)
        if (parsedLayout.length > 0) return parsedLayout
      }
      const legacyQuickRaw = localStorage.getItem(QUICK_DOCK_STORAGE_KEY)
      const legacyQuick = legacyQuickRaw ? normalizeFloatingDockLayout(JSON.parse(legacyQuickRaw) as unknown) : []
      const migrated = [...FLOATING_DOCK_DEFAULT_ORDER]
      if (legacyQuick.includes('marks')) migrated.push('marks')
      if (legacyQuick.includes('mess')) migrated.push('mess')
      return migrated
    } catch {
      return [...FLOATING_DOCK_DEFAULT_ORDER]
    }
  })
  const globalQuickMenuRef = useRef<HTMLDivElement | null>(null)
  const globalQuickMenuPanelRef = useRef<HTMLDivElement | null>(null)
  const menuLiquidResetTimeoutRef = useRef<number | null>(null)
  const dragCleanupTimeoutRef = useRef<number | null>(null)
  const [student, setStudent] = useState<StudentInfo>(() => {
    if (!bootEmail) return EMPTY_STUDENT
    const saved = localStorage.getItem(`academia.student.${bootEmail}`)
    if (saved) {
      try { return JSON.parse(saved) as StudentInfo } catch { return EMPTY_STUDENT }
    }
    return EMPTY_STUDENT
  })
  const [lastUpdated, setLastUpdated] = useState<Date | null>(() => bootLastUpdated)
  const [dayOrder, setDayOrder] = useDayOrder()
  const [attendance, setAttendance] = useState<AttendanceCourse[]>(() => bootCache?.attendance ?? [])
  const [courseCredits, setCourseCredits] = useState<Record<string, number>>({})
  const [marks, setMarks] = useState<InternalMark[]>(() => bootCache?.marks ?? [])
  const [refreshing, setRefreshing] = useState(false)
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null)
  const [showPwa, setShowPwa] = useState(false)
  const [showIosPwa, setShowIosPwa] = useState(false)
  const [theme, setTheme] = useState<Theme>(getSavedTheme)
  const [calendarEvents, setCalendarEvents] = useState<AcademicCalendarEvent[]>(() => bootCache?.calendarEvents ?? [])
  const [calendarLoading, setCalendarLoading] = useState(false)
  const [calendarError, setCalendarError] = useState('')
  const [attendanceParserStatus, setAttendanceParserStatus] = useState<'ok' | 'structure_mismatch'>('ok')
  const [attendanceParserHint, setAttendanceParserHint] = useState('')
  const [sourceState, setSourceState] = useState<SourceSyncState>('idle')
  const [sourceMessage, setSourceMessage] = useState('')
  const [portalSnapshot, setPortalSnapshot] = useState<PortalSnapshot | null>(null)
  const portalSnapshotRef = useRef<PortalSnapshot | null>(null)
  const [portalDialogOpen, setPortalDialogOpen] = useState(false)
  const [firstLoadPending, setFirstLoadPending] = useState(() => (bootCache?.attendance?.length ?? 0) === 0)
  const [isOffline, setIsOffline] = useState(!navigator.onLine)
  const [needUpdate] = useState(false)
  const [timetableByDay, setTimetableByDay] = useState<TimetableByDay>(() => {
    return bootCache?.timetableByDay ?? {}
  })
  const [registeredCourses, setRegisteredCourses] = useState<RegisteredCourse[]>(() => bootCache?.registeredCourses ?? [])
  const [courseSlotOverrides, setCourseSlotOverrides] = useState<CourseSlotOverrides>(() => bootCache?.courseSlotOverrides ?? {})
  const [notificationCount, setNotificationCount] = useState(0)
  const [adminMetrics, setAdminMetrics] = useState<AdminSelfMetrics | null>(null)
  const [adminMetricsLoading, setAdminMetricsLoading] = useState(false)
  const [adminMetricsError, setAdminMetricsError] = useState('')
  const [reputation, setReputation] = useState<{ score: number | null; confidence: number; evidence: number } | null>(null)
  const [pushTestState, setPushTestState] = useState('')
  const [adminOverview, setAdminOverview] = useState<AdminOverview | null>(null)
  const [profilePhotoUrl, setProfilePhotoUrl] = useState<string | null>(null)
  const [attendanceAlertPermission, setAttendanceAlertPermission] = useState<NotificationPermission | 'unsupported'>(() => {
    if (!('Notification' in window)) return 'unsupported'
    return Notification.permission
  })
  const pollRef = useRef<number | null>(null)
  const mainRef = useRef<HTMLElement>(null)
  const pollInFlightRef = useRef(false)
  const dayOrderRef = useRef<number | null>(dayOrder)
  const dayOrderSyncedAtRef = useRef(0)
  const attendanceSnapshotRef = useRef<AttendanceSnapshot | null>(null)
  const loggedEmailRef = useRef(loggedEmail)
  const studentRef = useRef(student)
  const creditsRef = useRef(courseCredits)
  const courseSlotOverridesRef = useRef(courseSlotOverrides)
  const pushAutoEnrollAttemptedRef = useRef(false)
  const showAdminMetrics = useMemo(() => isAdminProfileUser(loggedEmail), [loggedEmail])
  useEffect(() => { dayOrderRef.current = dayOrder }, [dayOrder])
  useEffect(() => { loggedEmailRef.current = loggedEmail }, [loggedEmail])
  useEffect(() => { studentRef.current = student }, [student])
  useEffect(() => { creditsRef.current = courseCredits }, [courseCredits])
  useEffect(() => { courseSlotOverridesRef.current = courseSlotOverrides }, [courseSlotOverrides])
  useEffect(() => { setPortalIdentity(loggedEmail || null) }, [loggedEmail])
  useEffect(() => () => { if (profilePhotoUrl) URL.revokeObjectURL(profilePhotoUrl) }, [profilePhotoUrl])

  useEffect(() => {
    if (!loggedIn || !mainRef.current) return
    const content = mainRef.current
    content.scrollTo({ top: 0 })
    const media = gsap.matchMedia()
    media.add('(prefers-reduced-motion: no-preference)', () => {
      gsap.fromTo(content, { opacity: 0.8, y: 8 }, {
        opacity: 1, y: 0, duration: 0.28, ease: 'power2.out', clearProps: 'opacity,transform',
      })
    })
    return () => media.revert()
  }, [screen, loggedIn])

  useEffect(() => {
    const online = () => setIsOffline(!navigator.onLine)
    const installable = (event: Event) => {
      event.preventDefault()
      setInstallPrompt(event as BeforeInstallPromptEvent)
      setShowPwa(true)
    }
    const installed = () => { setShowPwa(false); setShowIosPwa(false); setInstallPrompt(null) }
    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent)
      || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    setShowIosPwa(isIos && !isStandalonePwaDisplayMode() && localStorage.getItem('ios-pwa-ok') !== '1')
    window.addEventListener('online', online)
    window.addEventListener('offline', online)
    window.addEventListener('beforeinstallprompt', installable)
    window.addEventListener('appinstalled', installed)
    return () => {
      window.removeEventListener('online', online)
      window.removeEventListener('offline', online)
      window.removeEventListener('beforeinstallprompt', installable)
      window.removeEventListener('appinstalled', installed)
    }
  }, [])

  useEffect(() => {
    cleanupStaleLocalEntries(loggedEmail || bootEmail || null)
  }, [loggedEmail, bootEmail])

  useEffect(() => {
    const previousVersion = localStorage.getItem(APP_RUNTIME_VERSION_KEY)
    const previousBuild = localStorage.getItem(APP_RUNTIME_BUILD_KEY)
    const isCurrentRuntime = previousVersion === CURRENT_APP_VERSION && previousBuild === CURRENT_RUNTIME_BUILD
    if (isCurrentRuntime) return

    const resetForVersionUpdate = async () => {
      const hadPreviousRuntime = Boolean(previousVersion || previousBuild)

      // Invalidate only derived caches; releases must preserve sessions and preferences.
      sessionStorageLib.clearDerivedCaches()
      localStorage.setItem(APP_RUNTIME_VERSION_KEY, CURRENT_APP_VERSION)
      localStorage.setItem(APP_RUNTIME_BUILD_KEY, CURRENT_RUNTIME_BUILD)

      try {
        if ('serviceWorker' in navigator) {
          const registrations = await navigator.serviceWorker.getRegistrations()
          await Promise.all(registrations.map((registration) => registration.update()))
        }
      } catch (err) {
        console.warn('[version-reset] Failed to refresh service worker registrations', err)
      }

      if (hadPreviousRuntime) {
        window.location.reload()
      }
    }

    void resetForVersionUpdate()
  }, [])

  useEffect(() => {
    if (!globalQuickMenuOpen) return
    const handleOutsideClick = (event: MouseEvent) => {
      if (!globalQuickMenuRef.current) return
      if (!globalQuickMenuRef.current.contains(event.target as Node)) {
        setGlobalQuickMenuOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutsideClick)
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setGlobalQuickMenuOpen(false)
      globalQuickMenuRef.current?.querySelector('button')?.focus()
    }
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick)
      document.removeEventListener('keydown', escape)
    }
  }, [globalQuickMenuOpen])

  useEffect(() => {
    localStorage.setItem(FLOATING_LAYOUT_STORAGE_KEY, JSON.stringify(dockedFloatingTabs))
    const legacyQuickTabs = dockedFloatingTabs.filter((tab) => tab === 'marks' || tab === 'mess')
    localStorage.setItem(QUICK_DOCK_STORAGE_KEY, JSON.stringify(legacyQuickTabs))
  }, [dockedFloatingTabs])

  useEffect(() => {
    return () => {
      if (menuLiquidResetTimeoutRef.current !== null) {
        window.clearTimeout(menuLiquidResetTimeoutRef.current)
      }
      if (dragCleanupTimeoutRef.current !== null) {
        window.clearTimeout(dragCleanupTimeoutRef.current)
      }
    }
  }, [])

  const triggerMenuLiquidEffect = useCallback(() => {
    setMenuLiquidActive(true)
    if (menuLiquidResetTimeoutRef.current !== null) {
      window.clearTimeout(menuLiquidResetTimeoutRef.current)
    }
    menuLiquidResetTimeoutRef.current = window.setTimeout(() => {
      setMenuLiquidActive(false)
      menuLiquidResetTimeoutRef.current = null
    }, 360)
  }, [])

  useEffect(() => {
    if (!globalQuickMenuOpen) {
      setMenuHasScroll(false)
      setMenuLiquidActive(false)
      return
    }
    const panel = globalQuickMenuPanelRef.current
    setMenuHasScroll((panel?.scrollTop ?? 0) > 1)
  }, [globalQuickMenuOpen, dockedFloatingTabs])

  useEffect(() => {
    attendanceSnapshotRef.current = null
    if (!loggedIn || !loggedEmail) return
    const key = getAttendanceSnapshotStorageKey(loggedEmail)
    const raw = localStorage.getItem(key)
    if (!raw) return
    try {
      const parsed = JSON.parse(raw) as AttendanceSnapshot
      if (parsed && typeof parsed === 'object') {
        attendanceSnapshotRef.current = parsed
      } else {
        localStorage.removeItem(key)
      }
    } catch {
      localStorage.removeItem(key)
    }
  }, [loggedIn, loggedEmail])

  useEffect(() => {
    if (!loggedIn || Object.keys(courseSlotOverrides).length === 0) return
    setAttendance((prev) => applyCourseSlotOverrides(prev, courseSlotOverrides))
  }, [loggedIn, courseSlotOverrides])

  // Portal snapshot → canonical state. Per product policy the Student Portal is
  // the official source for attendance and internal marks; Academia supplies the
  // timetable and (as fallback) the calendar. A portal report that fails never
  // erases Academia data, and an Academia 403 never erases portal data.
  const applyPortalSnapshot = useCallback((snapshot: PortalSnapshot) => {
    portalSnapshotRef.current = snapshot
    setPortalSnapshot(snapshot)
    const portalCourses = portalAttendanceToCourses(snapshot.attendance.data, courseSlotOverridesRef.current)
    if (portalCourses.length > 0) {
      setAttendance(portalCourses)
      setSourceState('data')
      setSourceMessage('')
    }
    const portalMarks = portalMarksToInternalMarks(snapshot.marks.data ?? [])
    if (portalMarks.length > 0) {
      setMarks(portalMarks)
    }
    const dayOrder = dayOrderForDate(snapshot, todayIsoDate())
    if (dayOrder !== null && dayOrderRef.current !== dayOrder) {
      dayOrderRef.current = dayOrder
      setDayOrder(dayOrder)
    }
  }, [setDayOrder])

  const clearPortalSnapshot = useCallback(() => {
    portalSnapshotRef.current = null
    setPortalSnapshot(null)
  }, [])

  useEffect(() => {
    if (!loggedIn || !loggedEmail || !getPortalToken()) return
    let cancelled = false
    fetchPortalSnapshot().then(snapshot => {
      if (!cancelled) applyPortalSnapshot(snapshot)
    }).catch(error => {
      if (!cancelled && String(error).includes('portal_session_expired')) clearPortalSnapshot()
    })
    return () => { cancelled = true }
  }, [loggedIn, loggedEmail, applyPortalSnapshot, clearPortalSnapshot])

  // Timetable needs a course list even when attendance is unavailable. Live
  // attendance rows win (they carry the freshest slot/faculty data); otherwise
  // the registered-course list parsed from the SRM timetable page is used.
  const timetableCourses = useMemo<TimetableCourseRef[]>(() => {
    if (attendance.length > 0) return attendance.map(course => {
      const known = registeredCourses.find(row => normalizeCourseCode(row.code) === normalizeCourseCode(course.code) && row.type === course.type)
      return { ...course, faculty: course.faculty || known?.faculty || '', room: course.room || known?.room || '', slot: course.slot || known?.slot || '' }
    })
    return registeredCourses.map((course) => ({
      code: course.code,
      title: course.title,
      type: course.type,
      faculty: course.faculty,
      slot: course.slot,
      room: course.room,
    }))
  }, [attendance, registeredCourses])

  // Academic year label straight from SRM's own timetable rows (e.g. AY2026-27-ODD).
  const academicYearLabel = useMemo(() => {
    const raw = registeredCourses.find((course) => course.academicYear.trim())?.academicYear.trim() ?? ''
    if (!raw) return student.academicYear.trim() || ''
    const match = raw.match(/AY\s*(\d{4})[-_](\d{2,4})[-_]?(ODD|EVEN)?/i)
    if (!match) return raw
    const year = `${match[1]}-${match[2]}`
    const term = match[3] ? match[3].toUpperCase() : ''
    return `AY ${year}${term ? ` · ${term}` : ''}`
  }, [registeredCourses, student.academicYear])

  useEffect(() => {
    if (!loggedIn || !loggedEmail) return
    writeTabCache(loggedEmail, {
      attendance,
      marks,
      calendarEvents,
      timetableByDay,
      registeredCourses,
      courseSlotOverrides,
      studentBatch: student.batch > 0 ? student.batch : null,
      dayOrder,
      lastUpdatedIso: lastUpdated ? lastUpdated.toISOString() : null,
      savedAt: Date.now(),
      cacheVersion: TAB_CACHE_VERSION,
    })
  }, [loggedIn, loggedEmail, attendance, marks, calendarEvents, timetableByDay, registeredCourses, courseSlotOverrides, student.batch, dayOrder, lastUpdated])

  useEffect(() => {
    const root = document.documentElement
    const viewport = window.visualViewport
    if (!viewport) {
      root.style.setProperty('--dynamic-safe-bottom', '0px')
      return
    }

    const syncDynamicBottomInset = () => {
      const inset = Math.max(0, Math.min(140, window.innerHeight - viewport.height - viewport.offsetTop))
      root.style.setProperty('--dynamic-safe-bottom', `${Math.round(inset)}px`)
    }

    syncDynamicBottomInset()
    viewport.addEventListener('resize', syncDynamicBottomInset)
    viewport.addEventListener('scroll', syncDynamicBottomInset)
    window.addEventListener('orientationchange', syncDynamicBottomInset)
    return () => {
      viewport.removeEventListener('resize', syncDynamicBottomInset)
      viewport.removeEventListener('scroll', syncDynamicBottomInset)
      window.removeEventListener('orientationchange', syncDynamicBottomInset)
      root.style.setProperty('--dynamic-safe-bottom', '0px')
    }
  }, [])

  function handleTheme(t: Theme) {
    setTheme(t)
    localStorage.setItem("theme", t)
    applyTheme(t)
  }

  const ensureClosedAppPushEnrollment = useCallback(async () => {
    if (!supportsWebPush()) return
    const pushStatus = await fetchPushDesignStatus()
    if (!pushStatus.enabled || !pushStatus.publicKeyAvailable) return

    const publicKey = pushStatus.publicKey || await fetchPushPublicKey()
    if (!publicKey) return

    let registration = await navigator.serviceWorker.getRegistration().catch((err) => {
      console.warn('[closed-push] Failed to access service worker registration', err)
      return null
    })
    if (!registration) {
      registration = await navigator.serviceWorker.register('/sw.js')
    }
    if (!registration.active) {
      registration = await navigator.serviceWorker.ready
    }

    let subscription = await registration.pushManager.getSubscription()
    if (!subscription) {
      subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: vapidBase64ToArrayBuffer(publicKey),
      })
    }
    await savePushSubscription(subscription.toJSON())
  }, [])

  const requestAttendanceAlertsPermission = useCallback(async () => {
    if (!('Notification' in window)) {
      setAttendanceAlertPermission('unsupported')
      return
    }
    let permission = Notification.permission
    if (permission !== 'granted') {
      permission = await Notification.requestPermission()
    }
    setAttendanceAlertPermission(permission)
    if (permission !== 'granted') return

    pushAutoEnrollAttemptedRef.current = true
    try {
      await ensureClosedAppPushEnrollment()
    } catch (err) {
      console.warn('[closed-push] Auto-enrollment skipped:', err)
    }
  }, [ensureClosedAppPushEnrollment])

  useEffect(() => {
    if (!loggedIn || attendanceAlertPermission !== 'granted') return
    if (pushAutoEnrollAttemptedRef.current) return
    pushAutoEnrollAttemptedRef.current = true
    ensureClosedAppPushEnrollment().catch((err) => {
      console.warn('[closed-push] Background auto-enrollment skipped:', err)
    })
  }, [loggedIn, attendanceAlertPermission, ensureClosedAppPushEnrollment])

  const sendAttendanceUpdateNotifications = useCallback(async (updates: AttendanceUpdateNotice[]) => {
    if (updates.length === 0) return
    if (!('Notification' in window) || Notification.permission !== 'granted') return
    if (!isStandalonePwaDisplayMode()) return

    const notify = async (title: string, body: string, tag: string) => {
      const options: NotificationOptions = {
        body,
        icon: '/pwa-192.png',
        badge: '/pwa-192.png',
        tag,
      }
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration().catch((err) => {
          console.warn('[attendance-alerts] Unable to access service worker registration', err)
          return null
        })
        if (reg) {
          await reg.showNotification(title, options)
          return
        }
      }
      new Notification(title, options)
    }

    for (const update of updates) {
      const statusText = update.status === 'present'
        ? 'Marked present'
        : update.status === 'absent'
          ? 'Marked absent'
          : 'Attendance updated'
      await notify(
        `Attendance update · ${update.courseLabel}`,
        `${update.title} · ${statusText}`,
        `attendance-update-${update.courseLabel}`,
      )
    }
  }, [])

  const hydrateProfile = useCallback(async () => {
    if (!loggedIn) return
    const [ttResult, addrResult] = await Promise.allSettled([
      fetchTimetableProfileAndCredits(),
      fetchProfilePatch(),
    ])
    if (ttResult.status === 'fulfilled') {
      setCourseCredits(ttResult.value.creditsByCode)
      setCourseSlotOverrides(normalizeCourseSlotOverrides(ttResult.value.slotByCourseKey))
      setRegisteredCourses(ttResult.value.registeredCourses)
      setTimetableByDay(normalizeTimetableByDay(ttResult.value.timetableByDay))
      setAttendance((prev) => applyCourseSlotOverrides(
        applyCreditsToAttendance(prev, ttResult.value.creditsByCode),
        ttResult.value.slotByCourseKey,
      ))
    }
    const timetablePatch = ttResult.status === 'fulfilled' ? ttResult.value.profilePatch : {}
    const addressPatch = addrResult.status === 'fulfilled' ? addrResult.value : {}
    if (!hasStudentPatchData(timetablePatch) && !hasStudentPatchData(addressPatch)) return

    const mergedPatch = mergeStudent(mergeStudent(EMPTY_STUDENT, timetablePatch), addressPatch)
    const next = mergeStudent(studentRef.current, mergedPatch)
    setStudent(next)
    const email = loggedEmailRef.current
    if (email) localStorage.setItem(`academia.student.${email}`, JSON.stringify(next))
  }, [loggedIn])

  useEffect(() => {
    if (!loggedIn) return
    hydrateProfile().catch(() => {})
  }, [loggedIn, hydrateProfile])

  // Fetch a protected photo for this session; release its blob URL on reset.
  useEffect(() => {
    if (!loggedIn) return
    if (profilePhotoUrl) return
    let disposed = false
    fetchStudentPhotoUrl().then((url) => {
      if (disposed) { if (url) URL.revokeObjectURL(url); return }
      if (url) setProfilePhotoUrl(url)
    }).catch(() => {
      // Some students have no photo on file (HAR confirmed 404 on
      // /profile/client/.../file). Silently fall back to initials avatar.
    })
    return () => { disposed = true }
  }, [loggedIn, profilePhotoUrl])

  useEffect(() => {
    if (!loggedIn || screen !== 'profile') return
    hydrateProfile().catch(() => {})
  }, [loggedIn, screen, hydrateProfile])

  const clearPollTimer = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearTimeout(pollRef.current)
      pollRef.current = null
    }
  }, [])

  const resetUserSessionState = useCallback(() => {
    clearSessionSnapshot()
    const email = loggedEmailRef.current
    if (email) localStorage.removeItem(`academia.student.${email}`)
    if (email) localStorage.removeItem(getTabCacheStorageKey(email))
    if (email) localStorage.removeItem(getAttendanceSnapshotStorageKey(email))
    localStorage.removeItem('academia.student') // legacy key cleanup
    localStorage.removeItem('academia.profilePhotoUrl')
    setProfilePhotoUrl(null)
    setStudent(EMPTY_STUDENT)
    setAttendance([])
    setMarks([])
    setCourseCredits({})
    setCourseSlotOverrides({})
    setCalendarEvents([])
    setCalendarError('')
    setAttendanceParserStatus('ok')
    setAttendanceParserHint('')
    setSourceState('idle')
    setSourceMessage('')
    setFirstLoadPending(false)
    setTimetableByDay({})
    setRegisteredCourses([])
    setNotificationCount(0)
    setAdminMetrics(null)
    setAdminMetricsLoading(false)
    setAdminMetricsError('')
    setLastUpdated(null)
    setLoggedEmail('')
    setPortalIdentity(null)
    portalSnapshotRef.current = null
    setPortalDialogOpen(false)
    setPortalSnapshot(null)
    setLoggedIn(false)
    setScreen('home')
    setDayOrder(null)
    dayOrderRef.current = null
    dayOrderSyncedAtRef.current = 0
    attendanceSnapshotRef.current = null
    pushAutoEnrollAttemptedRef.current = false
    pollInFlightRef.current = false
    clearPollTimer()
  }, [clearPollTimer, setDayOrder])

  // Silent re-auth before tearing down the session. Returns true when a fresh
  // token is acquired and the caller should retry the failing request; false
  // means the user must re-enter credentials.
  const handleSessionExpired = useCallback(async (): Promise<boolean> => {
    try {
      const ok = await tryAutoRelogin()
      if (ok) {
        console.info('[session] Auto re-login succeeded')
        return true
      }
    } catch (err) {
      console.warn('[session] Auto re-login threw', err)
    }
    logoutUser().catch(() => {})
    resetUserSessionState()
    return false
  }, [resetUserSessionState])

  useEffect(() => {
    if (!loggedIn) {
      setNotificationCount(0)
      return
    }

    let disposed = false
    let timer: number | null = null

    const run = async () => {
      try {
        const count = await fetchNotificationCount()
        if (disposed) return
        const safe = Number.isFinite(count) ? Math.max(0, Math.min(99, Math.floor(count))) : 0
        setNotificationCount(safe)
      } catch (err) {
        const msg = (err as Error).message ?? ''
        if (msg.includes('Session expired') || msg.includes('Not authenticated')) {
          // Silent recovery only — background badge counts never log out.
          let recovered = false
          try {
            recovered = await tryAutoRelogin()
          } catch {
            recovered = false
          }
          if (recovered) {
            // Token refreshed; reschedule a poll immediately.
            if (!disposed) {
              const delay = 1500
              timer = window.setTimeout(() => { void run() }, delay)
            }
            return
          }
          disposed = true
          return
        }
        console.warn('[notification] Count refresh failed', err)
      } finally {
        if (!disposed) {
          const delay = document.hidden ? 3 * 60 * 1000 : 90 * 1000
          timer = window.setTimeout(() => { void run() }, delay)
        }
      }
    }

    const wake = () => {
      if (disposed) return
      if (timer !== null) {
        window.clearTimeout(timer)
        timer = null
      }
      void run()
    }

    void run()
    document.addEventListener('visibilitychange', wake)
    window.addEventListener('focus', wake)
    return () => {
      disposed = true
      if (timer !== null) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', wake)
      window.removeEventListener('focus', wake)
    }
  }, [loggedIn, resetUserSessionState, handleSessionExpired])

  useEffect(() => {
    if (!loggedIn || !showAdminMetrics || screen !== 'profile') {
      if (!showAdminMetrics) {
        setAdminMetrics(null)
        setAdminMetricsError('')
      }
      setAdminMetricsLoading(false)
      return
    }

    let disposed = false
    setAdminMetricsLoading(true)
    setAdminMetricsError('')

    fetchAdminSelfMetrics()
      .then((metrics) => {
        if (disposed) return
        setAdminMetrics(metrics)
      })      .catch((err) => {
        if (disposed) return
        const msg = (err as Error).message ?? ''
        if (msg.includes('Session expired') || msg.includes('Not authenticated')) {
          // Never bounce to login from a background fetch — the attendance
          // failure card owns the visible auth state and the explicit action.
          void tryAutoRelogin().catch(() => false)
          disposed = true
          return
        }
        setAdminMetricsError(msg || 'Failed to load admin metrics')
      })
      .finally(() => {
        if (!disposed) setAdminMetricsLoading(false)
      })

    return () => {
      disposed = true
    }
  }, [loggedIn, showAdminMetrics, screen, resetUserSessionState, handleSessionExpired])

  // Contributor reputation (local API) + admin overview, loaded with metrics.
  useEffect(() => {
    if (!loggedIn) {
      setReputation(null)
      setAdminOverview(null)
      return
    }
    let disposed = false
    fetchMyReputation()
      .then((r) => { if (!disposed) setReputation(r) })
      .catch(() => { if (!disposed) setReputation(null) })
    if (showAdminMetrics && screen === 'profile') {
      fetchAdminOverview()
        .then((o) => { if (!disposed) setAdminOverview(o) })
        .catch(() => { if (!disposed) setAdminOverview(null) })
    }
    return () => {
      disposed = true
    }
  }, [loggedIn, showAdminMetrics, screen])

  const handleTestPush = useCallback(async () => {
    setPushTestState('Sending…')
    try {
      const result = await sendTestPush()
      const delivered = result.results.filter((r) => r.ok).length
      const pruned = result.results.filter((r) => r.reason === 'subscription_expired').length
      setPushTestState(
        delivered > 0
          ? `Delivered to ${delivered} device${delivered === 1 ? '' : 's'}. Check your notifications.`
          : pruned > 0
            ? 'Subscription expired on the push service and was removed. Re-enable alerts.'
            : 'Send failed — check server push configuration.',
      )
    } catch (err) {
      setPushTestState((err as Error).message ?? 'Send failed')
    }
  }, [])

  // First-party screen-view analytics (one lightweight call per navigation).
  useEffect(() => {
    if (loggedIn) trackLocalEvent('screen.view', { screen })
  }, [loggedIn, screen])

  const syncAttendanceState = useCallback(async (opts?: { forceDayOrderFetch?: boolean; notifyOnChange?: boolean }) => {
    const nowTs = Date.now()
    const shouldFetchDayOrder =
      opts?.forceDayOrderFetch === true ||
      dayOrderRef.current === null ||
      (nowTs - dayOrderSyncedAtRef.current) >= DAY_ORDER_REFRESH_MS

    if (shouldFetchDayOrder) dayOrderSyncedAtRef.current = nowTs

    const dayOrderPromise = shouldFetchDayOrder
      ? fetchCurrentDayOrder().catch((err) => {
        console.warn('[attendance] Day order refresh failed', err)
        return dayOrderRef.current
      })
      : Promise.resolve(dayOrderRef.current)

    setSourceState((prev) => (isSourceFailure(prev) ? prev : 'loading'))
    // The day order lives on the WELCOME page, not the attendance page. Read it
    // independently so an attendance 403 (or any single-source failure) cannot
    // discard a day order that SRM already gave us.
    const attendancePromise = fetchAttendance()
    attendancePromise.catch(() => { /* handled below; prevents unhandled rejection */ })
    const dayOrderResult = await dayOrderPromise
    const nextDayOrder = typeof dayOrderResult === 'number' && Number.isFinite(dayOrderResult) ? dayOrderResult : null
    if (dayOrderRef.current !== nextDayOrder) {
      dayOrderRef.current = nextDayOrder
      setDayOrder(nextDayOrder)
    }

    let res: Awaited<ReturnType<typeof fetchAttendance>>
    try {
      res = await attendancePromise
    } catch (err) {
      const failure = classifySourceError(err)
      setSourceState(failure.state)
      setSourceMessage(failure.message)
      setFirstLoadPending(false)
      throw err
    }
    setFirstLoadPending(false)
    setAttendanceParserStatus(res.parserStatus === 'structure_mismatch' ? 'structure_mismatch' : 'ok')
    setAttendanceParserHint(res.hint ?? '')

    const nextStudent = mergeStudent(studentRef.current, res.student)
    const nextAttendance = applyCourseSlotOverrides(
      applyCreditsToAttendance(res.attendance, creditsRef.current),
      courseSlotOverridesRef.current,
    )
    if (portalSnapshotRef.current?.attendance.state !== 'data') setAttendance(nextAttendance)
    if (portalSnapshotRef.current?.marks.state !== 'data') setMarks(res.marks)
    setStudent(nextStudent)
    refreshSessionSnapshot()

    const nextSnapshot = createAttendanceSnapshot(nextAttendance)
    const previousSnapshot = attendanceSnapshotRef.current
    attendanceSnapshotRef.current = nextSnapshot

    const email = loggedEmailRef.current
    if (email) {
      localStorage.setItem(`academia.student.${email}`, JSON.stringify(nextStudent))
      localStorage.setItem(getAttendanceSnapshotStorageKey(email), JSON.stringify(nextSnapshot))
    }

    if (opts?.notifyOnChange && previousSnapshot) {
      const updates = detectAttendanceUpdates(previousSnapshot, nextSnapshot)
      if (updates.length > 0) void sendAttendanceUpdateNotifications(updates)
    }

    setLastUpdated(new Date())
    setSourceState(nextAttendance.length > 0 ? 'data' : 'empty')
    setSourceMessage('')
    return { dayOrder: nextDayOrder, attendance: nextAttendance }
  }, [sendAttendanceUpdateNotifications, setDayOrder])

  // Attendance polling: fast only during active class windows, relaxed otherwise.
  useEffect(() => {
    if (!loggedIn) return
    let disposed = false

    const runPoll = async () => {
      if (disposed || pollInFlightRef.current) return
      pollInFlightRef.current = true
      try {
        const synced = await syncAttendanceState({ notifyOnChange: true })
        if (disposed) return
        const nextDelay = getAdaptiveAttendancePollIntervalMs(synced.dayOrder, timetableCourses, timetableByDay)
        pollRef.current = window.setTimeout(() => { void runPoll() }, nextDelay)
      } catch (err) {
        const msg = (err as Error).message ?? ''
        if (msg.includes('Session expired') || msg.includes('Not authenticated')) {
          // Silent recovery only (vault). Never bounce the user to the login
          // screen from a background poll — the failure card owns the visible
          // auth_failure state and the explicit "Sign in again" action.
          let recovered = false
          try {
            recovered = await tryAutoRelogin()
          } catch {
            recovered = false
          }
          if (recovered) {
            // Retry the poll cycle on the fresh token.
            pollRef.current = window.setTimeout(() => { void runPoll() }, 1200)
            return
          }
          // syncAttendanceState already recorded the auth_failure state; stop
          // polling and let the failure card offer "Sign in again".
          disposed = true
          return
        }
        console.warn('[attendance] Adaptive poll failed', err)
        const retryDelay = isOffline ? 3 * 60 * 1000 : 90 * 1000
        pollRef.current = window.setTimeout(() => { void runPoll() }, retryDelay)
      } finally {
        pollInFlightRef.current = false
      }
    }

    const wakePoll = () => {
      if (disposed || document.hidden) return
      clearPollTimer()
      void runPoll()
    }

    void runPoll()
    document.addEventListener('visibilitychange', wakePoll)
    window.addEventListener('focus', wakePoll)
    return () => {
      disposed = true
      clearPollTimer()
      document.removeEventListener('visibilitychange', wakePoll)
      window.removeEventListener('focus', wakePoll)
    }
  }, [loggedIn, isOffline, syncAttendanceState, clearPollTimer, resetUserSessionState, handleSessionExpired, timetableByDay, timetableCourses])

  // Academic planner calendar — fetch on demand when screen opens
  useEffect(() => {
    if (screen !== 'calendar' || !loggedIn) return
    let disposed = false
    setCalendarLoading(true)
    setCalendarError('')
    fetchAcademicCalendarEvents()
      .then(events => { if (!disposed) setCalendarEvents(events) })
      .catch(err => { if (!disposed) setCalendarError(err.message || 'Failed to load academic calendar') })
      .finally(() => { if (!disposed) setCalendarLoading(false) })
    return () => { disposed = true }
  }, [screen, loggedIn])

  const handleSignInAgain = useCallback(() => {
    // Explicit user action from a failure card: try a silent recovery first
    // (vault), otherwise tear down the dead session and land on login.
    // The password is not vaulted, so only the user can re-authenticate.
    void handleSessionExpired()
  }, [handleSessionExpired])

  async function handleRefresh() {
    setRefreshing(true)
    try {
      await syncAttendanceState({ forceDayOrderFetch: true, notifyOnChange: true })
    } catch (err) {
      const msg = (err as Error).message ?? ''
      if (msg.includes('Session expired') || msg.includes('Not authenticated')) {
        // Silent recovery only; the failure card owns the visible state and
        // the explicit "Sign in again" action (no surprise logouts).
        let recovered = false
        try {
          recovered = await tryAutoRelogin()
        } catch {
          recovered = false
        }
        if (recovered) {
          try {
            await syncAttendanceState({ forceDayOrderFetch: true, notifyOnChange: true })
          } catch { /* will surface in next poll */ }
        }
      }
    } finally {
      setRefreshing(false)
    }
  }

  const handleLogout = useCallback(() => {
    // Explicit user-initiated logout: drop persisted credentials and opt-out
    // of auto re-login so the next visit starts at the email step.
    clearCredentials()
    setAutoReloginOptIn(false)
    clearPortalToken(loggedEmailRef.current)
    logoutUser().catch(() => {})
    resetUserSessionState()
  }, [resetUserSessionState]) // all deps are stable setters or refs

  async function handleInstall() {
    if (!installPrompt) return
    await installPrompt.prompt()
    const r = await installPrompt.userChoice
    if (r.outcome === "accepted") {
      setShowPwa(false)
      void requestAttendanceAlertsPermission()
    }
    setInstallPrompt(null)
  }

  const pullPct = usePullToRefresh(handleRefresh, loggedIn && (screen === 'home' || screen === 'attendance'))

  if (isNotFoundRoute) {
    return <NotFoundScreen />
  }

  if (!loggedIn && bootAutoRelogin) {
    // Silent re-login in flight from cold boot. Keep the login chrome quiet —
    // show a minimal connecting state instead of flashing the full LoginScreen.
    return (
      <div className="login-screen" aria-busy="true">
        <div className="login-hero">
          <div className="login-title-big">Arch</div>
          <div className="login-subtitle">Restoring your session…</div>
        </div>
      </div>
    )
  }

  if (!loggedIn) return (
    <LoginScreen onSuccess={(email) => {
      // Keep only this user's scoped cache entries to prevent storage bloat.
      cleanupStaleLocalEntries(email)
      // Load THIS user's cached student for instant name display
      const saved = localStorage.getItem(`academia.student.${email}`)
      let cachedStudent = EMPTY_STUDENT
      if (saved) {
        try {
          cachedStudent = JSON.parse(saved) as StudentInfo
        } catch {
          cachedStudent = EMPTY_STUDENT
        }
      }
      setStudent(cachedStudent)
      const cache = readTabCache(email)
      setAttendance(cache?.attendance ?? [])
      setMarks(cache?.marks ?? [])
      setCalendarEvents(cache?.calendarEvents ?? [])
      setCourseSlotOverrides(cache?.courseSlotOverrides ?? {})
      setTimetableByDay(cache?.timetableByDay ?? {})
      setRegisteredCourses(cache?.registeredCourses ?? [])
      if (cache?.lastUpdatedIso) {
        const restored = new Date(cache.lastUpdatedIso)
        setLastUpdated(Number.isNaN(restored.getTime()) ? null : restored)
      } else {
        setLastUpdated(null)
      }
      setCalendarError('')
      dayOrderSyncedAtRef.current = 0
      attendanceSnapshotRef.current = null
      pollInFlightRef.current = false
      setSourceState('idle')
      setSourceMessage('')
      setFirstLoadPending(attendance.length === 0)
      setLoggedEmail(email)
      setPortalIdentity(email)
      setLoggedIn(true)
      try {
        const notice = sessionStorage.getItem('arch.loginNotice')
        if (notice) {
          sessionStorage.removeItem('arch.loginNotice')
          setLoginNotice(notice)
          window.setTimeout(() => setLoginNotice(""), 6000)
        }
      } catch { /* ignore */ }
    }} />
  )

  const floatingTabItems = [
    { key: 'home' as const, title: 'Home', icon: Home },
    { key: 'attendance' as const, title: 'Attendance', icon: BarChart2 },
    { key: 'schedule' as const, title: 'Timetable', icon: Clock3 },
    { key: 'calendar' as const, title: 'Calendar', icon: CalendarDays },
    { key: 'marks' as const, title: 'Marks', icon: TrendingUp },
    { key: 'mess' as const, title: 'Mess', icon: UtensilsCrossed },
    { key: 'community' as const, title: 'Community', icon: Users },
    { key: 'resources' as const, title: 'Papers', icon: BookOpen },
    { key: 'portal' as const, title: 'Portal', icon: Globe },
    { key: 'profile' as const, title: 'Profile', icon: User, badgeCount: notificationCount },
  ]

  const navTabs = dockedFloatingTabs
    .map((key) => floatingTabItems.find((tab) => tab.key === key))
    .filter((tab): tab is (typeof floatingTabItems)[number] => !!tab)
  const menuFloatingItems = FLOATING_TAB_ORDER
    .map((key) => floatingTabItems.find((tab) => tab.key === key))
    .filter((tab): tab is (typeof floatingTabItems)[number] => !!tab)
    .filter((tab) => !dockedFloatingTabs.includes(tab.key))
  const dockOrderWithoutDragged = draggingFloatingTab
    ? dockedFloatingTabs.filter((key) => key !== draggingFloatingTab)
    : dockedFloatingTabs

  const commitDropToDock = (draggedTab: Screen, insertIndex?: number) => {
    const next = dockedFloatingTabs.filter((key) => key !== draggedTab)
    const safeIndex = Math.max(0, Math.min(insertIndex ?? next.length, next.length))
    next.splice(safeIndex, 0, draggedTab)
    setDockedFloatingTabs(next)
  }

  const startFloatingDrag = (tabKey: string, origin: 'dock' | 'menu', event: React.DragEvent<HTMLElement>) => {
    if (!FLOATING_TAB_KEYS.has(tabKey as Screen)) return
    if (dragCleanupTimeoutRef.current !== null) {
      window.clearTimeout(dragCleanupTimeoutRef.current)
      dragCleanupTimeoutRef.current = null
    }
    const casted = tabKey as Screen
    event.dataTransfer.setData('text/arch-dock-tab', casted)
    event.dataTransfer.setData('text/plain', casted)
    event.dataTransfer.effectAllowed = 'move'
    setDraggingFloatingTab(casted)
    setMenuDropActive(origin === 'dock')
    setDockDropActive(true)
    setDockInsertIndex(Math.max(0, dockOrderWithoutDragged.length))
    setGlobalQuickMenuOpen(true)
  }

  const clearFloatingDragState = () => {
    if (dragCleanupTimeoutRef.current !== null) {
      window.clearTimeout(dragCleanupTimeoutRef.current)
      dragCleanupTimeoutRef.current = null
    }
    setDraggingFloatingTab(null)
    setDockDropActive(false)
    setMenuDropActive(false)
    setDockInsertIndex(null)
  }

  const scheduleClearFloatingDragState = () => {
    if (dragCleanupTimeoutRef.current !== null) {
      window.clearTimeout(dragCleanupTimeoutRef.current)
    }
    dragCleanupTimeoutRef.current = window.setTimeout(() => {
      clearFloatingDragState()
      dragCleanupTimeoutRef.current = null
    }, 16)
  }

  const resolveDraggedTab = (event?: React.DragEvent<HTMLElement>) => {
    if (draggingFloatingTab && FLOATING_TAB_KEYS.has(draggingFloatingTab)) return draggingFloatingTab
    if (!event) return null
    const fromCustom = event.dataTransfer.getData('text/arch-dock-tab')
    if (fromCustom && FLOATING_TAB_KEYS.has(fromCustom as Screen)) return fromCustom as Screen
    const fromText = event.dataTransfer.getData('text/plain')
    if (fromText && FLOATING_TAB_KEYS.has(fromText as Screen)) return fromText as Screen
    return null
  }

  const handleDockItemDragOver = (overKey: string, event: React.DragEvent<HTMLButtonElement>) => {
    if (!draggingFloatingTab) return
    const withoutDragged = dockedFloatingTabs.filter((key) => key !== draggingFloatingTab)
    const overIndex = withoutDragged.indexOf(overKey as Screen)
    if (overIndex < 0) return
    event.stopPropagation()
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const insertBefore = event.clientX < rect.left + (rect.width / 2)
    setDockInsertIndex(insertBefore ? overIndex : overIndex + 1)
    setDockDropActive(true)
  }

  const fallbackName = loggedEmail.split('@')[0] || 'Student'
  const installName = toTitle(firstName(student.name || loggedEmail.split('@')[0] || 'Student'))

  return (
    <div className={screen === 'cooking' ? 'app cooking-mode' : 'app'}>
      {/* Content */}
      <main ref={mainRef} className={screen === 'cooking' ? 'page-content cooking-page-content' : 'page-content'}>
        {loginNotice && (
          <div role="status" className="arch-login-notice">
            <span>{loginNotice}</span>
            <button type="button" aria-label="Dismiss" onClick={() => setLoginNotice("")}>×</button>
          </div>
        )}
        {/* PWA banner — Android */}
        {screen !== 'cooking' && showPwa && (
          <div className="pwa-banner">
            <span style={{ fontSize: 18, display: 'inline-flex' }}><Icons.Phone /></span>
            <div className="pwa-banner-text">
              <strong>{installName}, install your Arch app</strong>
              Get faster access with a personalized home-screen app
            </div>
            <button className="pwa-install-btn" onClick={handleInstall}>Install</button>
            <button className="pwa-dismiss" onClick={() => setShowPwa(false)} aria-label="Dismiss install prompt">
              <Icons.Close />
            </button>
          </div>
        )}

        {/* PWA banner — iOS Safari */}
        {screen !== 'cooking' && !showPwa && showIosPwa && (
          <div className="pwa-banner">
            <span style={{ fontSize: 18, display: 'inline-flex' }}><Icons.Phone /></span>
            <div className="pwa-banner-text">
              <strong>{installName}, install your Arch app</strong>
              Tap <strong style={{ color: "rgba(255,255,255,0.9)" }}>Share →</strong> "Add to Home Screen"
            </div>
            <button
              className="pwa-dismiss"
              onClick={() => { localStorage.setItem("ios-pwa-ok", "1"); setShowIosPwa(false) }}
              aria-label="Dismiss install prompt"
            >
              <Icons.Close />
            </button>
          </div>
        )}

        {/* Status banners — offline / update */}
        {screen !== 'cooking' && isOffline && (
          <div className="status-banner offline">
            <span>No internet — showing cached data</span>
          </div>
        )}
        {screen !== 'cooking' && !isOffline && needUpdate && (
          <div className="status-banner update">
            <span>Update available</span>
            <button className="status-banner-btn" onClick={() => window.location.reload()}>Reload</button>
          </div>
        )}

        {/* Pull-to-refresh indicator */}
        {screen !== 'cooking' && pullPct > 0 && (
          <div style={{ height: `${Math.round(pullPct * 44)}px`, display: 'flex', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', opacity: pullPct, transition: 'opacity 0.1s' }}>
            <div className="ptr-spinner" style={{ transform: `rotate(${Math.round(pullPct * 270)}deg)` }} />
          </div>
        )}
        {screen === "home" && (
          <HomeScreen
            student={student}
            fallbackName={fallbackName}
            attendance={attendance}
            timetableCourses={timetableCourses}
            timetableByDay={timetableByDay}
            refreshing={refreshing}
            onRefresh={handleRefresh}
            dayOrder={dayOrder}
            onDayOrderChange={setDayOrder}
            lastUpdated={lastUpdated}
            dataLoading={loggedIn && firstLoadPending && attendance.length === 0}
            sourceState={sourceState}
            sourceMessage={sourceMessage}
            portalConnected={Boolean(getPortalToken())}
            onOpenPortal={() => setPortalDialogOpen(true)}
            onReconnect={handleSignInAgain}
          />
        )}
        {screen === "attendance" && (
          <AttendanceScreen
            attendance={attendance}
            parserStatus={attendanceParserStatus}
            parserHint={attendanceParserHint}
            sourceState={sourceState}
            sourceMessage={sourceMessage}
            loading={loggedIn && firstLoadPending && attendance.length === 0}
            refreshing={refreshing}
            onRetry={handleRefresh}
            portalConnected={Boolean(getPortalToken())}
            onOpenPortal={() => setPortalDialogOpen(true)}
            onReconnect={handleSignInAgain}
          />
        )}
        {screen === "schedule" && (
          <ScheduleScreen
            key={dayOrder ?? 'none'}
            initialDay={dayOrder}
            timetableCourses={timetableCourses}
            timetableByDay={timetableByDay}
            academicYearLabel={academicYearLabel}
            onOpenCalendar={() => setScreen('calendar')}
          />
        )}
        {screen === "calendar" && (
          <CalendarScreen
            events={calendarEvents}
            loading={calendarLoading}
            error={calendarError}
            onDayOrderSync={setDayOrder}
          />
        )}
        {screen === "marks" && <MarksScreen attendance={attendance} marks={marks} />}
        {screen === "mess" && <MessScreen />}
        {screen === "community" && <CommunityScreen isAdmin={showAdminMetrics} />}
        {screen === "resources" && <ResourcesScreen isAdmin={showAdminMetrics} />}
        {screen === "portal" && (
          <PortalScreen
            onSnapshot={applyPortalSnapshot}
            snapshot={portalSnapshot}
            onDisconnected={clearPortalSnapshot}
            netId={loggedEmail.split('@')[0] ?? ''}
          />
        )}
        {screen === "profile" && (
          <ProfileScreen
            student={student}
            photoUrl={profilePhotoUrl}
            theme={theme}
            onTheme={handleTheme}
            onLogout={handleLogout}
            attendanceAlertPermission={attendanceAlertPermission}
            onEnableAttendanceAlerts={() => { void requestAttendanceAlertsPermission() }}
            onOpenCooking={() => setScreen('cooking')}
            onOpenPortal={() => setPortalDialogOpen(true)}
            portalConnected={Boolean(getPortalToken())}
            portalSyncedAt={portalSnapshot ? portalSnapshot.fetchedAt.slice(0, 16).replace('T', ' ') : null}
            showAdminMetrics={showAdminMetrics}
            adminMetrics={adminMetrics}
            adminMetricsLoading={adminMetricsLoading}
            adminMetricsError={adminMetricsError}
            reputation={reputation}
            onTestPush={() => { void handleTestPush() }}
            pushTestState={pushTestState}
            adminOverview={adminOverview}
          />
        )}
        {screen === "cooking" && (
          <CookingScreen onBack={() => setScreen('profile')} />
        )}
      </main>
      {portalDialogOpen && (
        <ModalSheet label="Connect Student Portal" onClose={() => setPortalDialogOpen(false)}>
          <div className="sheet-panel portal-connect-dialog">
            <div className="portal-dialog-heading"><h2>Student Portal</h2><button type="button" aria-label="Close Portal dialog" onClick={() => setPortalDialogOpen(false)}>×</button></div>
            <PortalScreen onSnapshot={applyPortalSnapshot} snapshot={portalSnapshot} onDisconnected={clearPortalSnapshot} netId={loggedEmail.split('@')[0] ?? ''} />
          </div>
        </ModalSheet>
      )}

      {screen !== 'cooking' && (
        <ExpandableNav
          tabs={navTabs}
          draggableTabKeys={dockedFloatingTabs}
          dockPlaceholderIndex={dockDropActive ? (dockInsertIndex ?? dockOrderWithoutDragged.length) : null}
          activeKey={screen}
          onTabDragStart={(key, event) => {
            startFloatingDrag(key, 'dock', event)
          }}
          onTabDragOver={(key, event) => {
            handleDockItemDragOver(key, event)
          }}
          onTabDragEnd={() => {
            scheduleClearFloatingDragState()
          }}
          onSelect={(key) => {
            setGlobalQuickMenuOpen(false)
            setScreen(key as Screen)
          }}
          dockDropActive={dockDropActive}
          onDockDragOver={(event) => {
            const dragged = resolveDraggedTab(event)
            if (dragged) {
              if (!draggingFloatingTab) setDraggingFloatingTab(dragged)
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              if (event.target === event.currentTarget) {
                const withoutDragged = dockedFloatingTabs.filter((key) => key !== dragged)
                setDockInsertIndex(withoutDragged.length)
              }
              setDockDropActive(true)
            }
          }}
          onDockDrop={(event) => {
            const dragged = resolveDraggedTab(event)
            if (!dragged) return
            event.preventDefault()
            if (!draggingFloatingTab) setDraggingFloatingTab(dragged)
            const withoutDragged = dockedFloatingTabs.filter((key) => key !== dragged)
            commitDropToDock(dragged, dockInsertIndex ?? withoutDragged.length)
            setGlobalQuickMenuOpen(false)
            clearFloatingDragState()
          }}
          trailing={(
            <>
            <div className="sidebar-user-section">
              <div className="sidebar-user-sep" />
              <div className="sidebar-user-row">
                <div className="sidebar-user-avatar">
                  {(toTitle(firstName(student.name || fallbackName)) || '?')[0]}
                </div>
                <div className="sidebar-user-info">
                  <span className="sidebar-user-name">{toTitle(firstName(student.name || fallbackName))}</span>
                  <span className="sidebar-user-reg">{student.regNo || loggedEmail.split('@')[0]}</span>
                </div>
              </div>
            </div>
            {menuFloatingItems.length > 0 && (
              <nav className="sidebar-more-section" aria-label="More sections">
                <div className="sidebar-more-label">More</div>
                {menuFloatingItems.map((item) => {
                  const Icon = item.icon
                  const isActive = screen === item.key
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`expandable-nav-btn sidebar-more-item${isActive ? ' active' : ''}`}
                      onClick={() => setScreen(item.key as Screen)}
                      aria-current={isActive ? 'page' : undefined}
                    >
                      <Icon size={17} strokeWidth={2} />
                      <span className="expandable-nav-label">{item.title}</span>
                      {typeof item.badgeCount === 'number' && item.badgeCount > 0 && (
                        <span className="expandable-nav-badge">{item.badgeCount}</span>
                      )}
                    </button>
                  )
                })}
              </nav>
            )}
            <div ref={globalQuickMenuRef} className={`global-smooth-menu${globalQuickMenuOpen ? ' open' : ''}`}>
              <button
                className="global-smooth-trigger"
                onClick={() => setGlobalQuickMenuOpen((prev) => !prev)}
                aria-label="Open quick tabs menu"
                aria-expanded={globalQuickMenuOpen}
                aria-controls="quick-tabs-panel"
              >
                <span className="global-smooth-trigger-dots">•••</span>
              </button>
              <div
                ref={globalQuickMenuPanelRef}
                id="quick-tabs-panel"
                inert={!globalQuickMenuOpen}
                aria-hidden={!globalQuickMenuOpen}
                className={`global-smooth-panel${menuDropActive ? ' menu-drop-active' : ''}${menuHasScroll ? ' menu-has-scroll' : ''}${menuLiquidActive ? ' menu-liquid-active' : ''}`}
                onWheel={() => {
                  triggerMenuLiquidEffect()
                }}
                onTouchMove={() => {
                  triggerMenuLiquidEffect()
                }}
                onScroll={(event) => {
                  setMenuHasScroll(event.currentTarget.scrollTop > 1)
                  triggerMenuLiquidEffect()
                }}
                onDragOver={(event) => {
                  const dragged = resolveDraggedTab(event)
                  if (!dragged) return
                  event.preventDefault()
                  event.dataTransfer.dropEffect = 'move'
                  if (dockedFloatingTabs.includes(dragged)) {
                    event.stopPropagation()
                    if (!draggingFloatingTab) setDraggingFloatingTab(dragged)
                    setMenuDropActive(true)
                    triggerMenuLiquidEffect()
                  }
                }}
                onDragLeave={(event) => {
                  const panelRect = event.currentTarget.getBoundingClientRect()
                  const stillInsidePanel =
                    event.clientX >= panelRect.left &&
                    event.clientX <= panelRect.right &&
                    event.clientY >= panelRect.top &&
                    event.clientY <= panelRect.bottom
                  if (!stillInsidePanel) {
                    setMenuDropActive(false)
                  }
                }}
                onDrop={(event) => {
                  const dragged = resolveDraggedTab(event)
                  if (dragged && dockedFloatingTabs.includes(dragged)) {
                    event.stopPropagation()
                    event.preventDefault()
                    setDockedFloatingTabs((prev) => prev.filter((tab) => tab !== dragged))
                    setGlobalQuickMenuOpen(true)
                    triggerMenuLiquidEffect()
                  }
                  clearFloatingDragState()
                }}
              >
                {menuFloatingItems.length === 0 ? (
                  <div className="global-smooth-empty">All tabs are in the dock</div>
                ) : menuFloatingItems.map((item) => {
                  const Icon = item.icon
                  const isDragging = draggingFloatingTab === item.key
                  return (
                    <div key={item.key} className="global-smooth-item-wrap">
                      <button
                        draggable
                        className={`global-smooth-item${isDragging ? ' dragging' : ''}`}
                        onDragStart={(event) => {
                          startFloatingDrag(item.key, 'menu', event)
                          setMenuDropActive(true)
                        }}
                        onDragEnd={() => {
                          scheduleClearFloatingDragState()
                        }}
                        onClick={() => {
                          setGlobalQuickMenuOpen(false)
                          setScreen(item.key as Screen)
                        }}
                      >
                        <span className="global-smooth-item-icon"><Icon size={16} strokeWidth={2.2} /></span>
                        <span>{item.title}</span>
                      </button>
                    </div>
                  )
                })}
              </div>
            </div>
            </>
          )}
        />
      )}
    </div>
  )
}

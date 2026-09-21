// Canonical attendance merge: portal preferred, academia fallback,
// conflicts preserved with both observations (never silently destroyed).

import type { ExactValue } from './exact'
import type { ConflictRecord } from './types'
import type { PortalAttendance } from '../lib/adapters/portalParse'

export interface CanonicalCourseAttendance {
  code: string
  title: string
  conducted: ExactValue
  absent: ExactValue
  percent: ExactValue
  sourceUsed: 'student-portal' | 'academia'
  portalPercent: ExactValue | null
  academiaPercent: ExactValue | null
}

export interface AttendanceInput {
  code: string
  title: string
  conducted: ExactValue
  absent: ExactValue
  percent: ExactValue
}

export interface MergedAttendance {
  courses: CanonicalCourseAttendance[]
  conflicts: ConflictRecord[]
  portalCourseCount: number
  academiaCourseCount: number
  retrievedAt: string
}

const CONFLICT_THRESHOLD_PCT = 0.5

function key(code: string): string {
  return code.trim().toUpperCase()
}

/**
 * Merge portal (preferred) and academia (fallback) attendance.
 * Missing on either side is fallback, never zero. A >0.5pt percentage
 * disagreement with both sides present becomes a conflict record.
 */
export function mergeAttendance(
  portal: PortalAttendance | null,
  academia: AttendanceInput[] | null,
): MergedAttendance {
  const retrievedAt = new Date().toISOString()
  const academiaByCode = new Map<string, AttendanceInput>()
  for (const c of academia ?? []) academiaByCode.set(key(c.code), c)

  const courses: CanonicalCourseAttendance[] = []
  const conflicts: ConflictRecord[] = []
  const seen = new Set<string>()

  for (const p of portal?.courses ?? []) {
    const k = key(p.code)
    seen.add(k)
    const a = academiaByCode.get(k)
    const entry: CanonicalCourseAttendance = {
      code: p.code,
      title: p.title,
      conducted: p.maxHours,
      absent: p.absentHours,
      percent: p.percent,
      sourceUsed: 'student-portal',
      portalPercent: p.percent,
      academiaPercent: a ? a.percent : null,
    }
    if (a && p.percent.numeric !== null && a.percent.numeric !== null) {
      if (Math.abs(p.percent.numeric - a.percent.numeric) > CONFLICT_THRESHOLD_PCT) {
        conflicts.push({
          id: `att-${k}-${Date.now()}`,
          entity: 'attendance',
          entityKey: k,
          academiaValue: a.percent.raw,
          portalValue: p.percent.raw,
          academiaRetrievedAt: null,
          portalRetrievedAt: retrievedAt,
          canonicalChoice: 'student-portal',
          reason: `portal preferred; differs by ${Math.abs(p.percent.numeric - a.percent.numeric).toFixed(2)}pt`,
          resolvedAt: retrievedAt,
        })
      }
    }
    if (!a) {
      entry.conducted = p.maxHours
    }
    courses.push(entry)
  }

  // Academia-only courses survive as fallback rows.
  for (const a of academia ?? []) {
    if (seen.has(key(a.code))) continue
    courses.push({
      code: a.code,
      title: a.title,
      conducted: a.conducted,
      absent: a.absent,
      percent: a.percent,
      sourceUsed: 'academia',
      portalPercent: null,
      academiaPercent: a.percent,
    })
  }

  return {
    courses,
    conflicts,
    portalCourseCount: portal?.courses.length ?? 0,
    academiaCourseCount: academia?.length ?? 0,
    retrievedAt,
  }
}

// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { parsePlannerEvents, plannerYearFromLink } from '../api'

function plannerFixture(): string {
  const cells: string[] = []
  for (let b = 0; b < 6; b++) {
    cells.push(`<td>${b + 1}</td>`, '<td></td>', `<td>Fixture Event ${b}</td>`, `<td>${(b % 5) + 1}</td>`, '<td></td>')
  }
  const inner = `<table><tbody><tr><td>header</td></tr><tr>${cells.join('')}</tr></tbody></table>`
  return `<html><body><script>pageSanitizer.sanitize('${inner}')</script></body></html>`
}

describe('planner rollover', () => {
  it('derives the academic year from the link name', () => {
    expect(plannerYearFromLink('Academic_Planner_2026_27_ODD', 'odd')).toBe(2026)
    expect(plannerYearFromLink('Academic_Planner_2025_26_EVEN', 'even')).toBe(2026)
    expect(plannerYearFromLink('Academic_Planner_2025_26_ODD', 'odd')).toBe(2025)
    expect(plannerYearFromLink('weird-name', 'odd')).toBe(2025)
    expect(plannerYearFromLink('weird-name', 'even')).toBe(2026)
  })

  it('parses dated events with day orders for the derived year', () => {
    const events = parsePlannerEvents(plannerFixture(), 'odd', 2026)
    expect(events).toHaveLength(6)
    expect(events[0]?.date).toBe('2026-07-01')
    expect(events[0]?.dayOrder).toBe(1)
    expect(events[0]?.title).toBe('Fixture Event 0')
    expect(events[5]?.date).toBe('2026-12-06')
  })
})

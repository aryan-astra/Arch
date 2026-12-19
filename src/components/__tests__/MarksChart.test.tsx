// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { MarksChart } from '../MarksChart'

const tests = [
  { label: 'Quiz', scored: 1, max: 3, pct: (1 / 3) * 100 },
  { label: 'Quiz', scored: 5.25, max: 10.5, pct: 50 },
  { label: 'Final', scored: 11, max: 10, pct: 110 },
]

it('exposes only real assessments and the exact scores to keyboard and pointer users', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const tooltip = () => host.querySelector('.marks-tooltip')?.textContent
  try {
    await act(() => root.render(<MarksChart courseCode="CS" tests={tests} formatNumber={String} />))
    const points = host.querySelectorAll('button')
    expect(points).toHaveLength(tests.length)
    expect(points[0].getAttribute('aria-label')).toContain('1 out of 3')
    expect(tooltip()).toBeUndefined()

    await act(() => points[0].focus())
    expect(tooltip()).toContain(`1/3 (${tests[0].pct}%)`)
    expect(tooltip()).toContain('Below pass threshold')
    await act(() => { points[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })) })
    expect(document.activeElement).toBe(points[1])
    expect(tooltip()).toContain('5.25/10.5 (50%)')
    expect(tooltip()).not.toContain('Below pass threshold')
    await act(() => { points[1].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    expect(tooltip()).toBeUndefined()

    await act(() => { points[2].dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })) })
    expect(tooltip()).toContain('11/10 (110%)')
    await act(() => { points[2].dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' })) })
    expect(tooltip()).toBeUndefined()

    await act(() => points[0].click())
    await act(() => { points[0].dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'touch' })) })
    expect(tooltip()).toContain('Below pass threshold')
    await act(() => points[0].blur())
    expect(tooltip()).toBeUndefined()
  } finally {
    await act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  }
})

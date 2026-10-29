// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { useReducedMotion } from '../useReducedMotion'

it('reacts to preference changes and removes its listener on unmount', async () => {
  const media = new EventTarget()
  let reduced = false
  const remove = vi.spyOn(media, 'removeEventListener')
  const match = vi.spyOn(window, 'matchMedia').mockReturnValue(
    Object.defineProperty(media, 'matches', { get: () => reduced }) as MediaQueryList)
  const host = document.createElement('div')
  const root = createRoot(host)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  function Preference() { return <span>{String(useReducedMotion())}</span> }
  try {
    await act(async () => root.render(<Preference />))
    expect(host.textContent).toBe('false')
    await act(async () => { reduced = true; media.dispatchEvent(new Event('change')) })
    expect(host.textContent).toBe('true')
  } finally {
    await act(async () => root.unmount())
    expect(remove).toHaveBeenCalled()
    match.mockRestore()
    vi.unstubAllGlobals()
  }
})

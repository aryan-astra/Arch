// @vitest-environment happy-dom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import PortalPlanner from '../PortalPlanner'

const header = 'Code\tDescription\tMax. hours\tAtt. hours\tAbsent hours\tTotal Percentage'
const theory = '99XXX101T\tSample Theory\t25\t17\t8\t68.00'
const lab = '99XXX102J\tSample Lab\t30\t30\t0\t100.00%'
let host: HTMLDivElement
let root: Root
let input: HTMLTextAreaElement

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  host = document.body.appendChild(document.createElement('div'))
  root = createRoot(host)
  await act(() => root.render(<PortalPlanner />))
  host.querySelector('details')!.open = true
  input = host.querySelector('textarea')!
})

afterEach(async () => {
  await act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})

async function calculate(value: string) {
  input.value = value
  await act(() => host.querySelector('button')!.click())
  return host.querySelector('[role=status]')!
}

it('reads the optional eVarsity header and plans each subject separately', async () => {
  const status = await calculate([header, theory, lab].join('\r\n'))
  const subjects = status.querySelectorAll('li')
  expect(subjects).toHaveLength(2)
  expect(subjects[0].textContent).toContain('99XXX101T · Sample Theory')
  expect(subjects[0].textContent).toContain('Attend 7 more hours to reach 75%')
  expect(subjects[1].textContent).toContain('miss up to 10 hours')
})

it('accepts manual hours and removes stale results when editing or clearing', async () => {
  const status = await calculate('3 / 4')
  expect(status.textContent).toContain('Attend the next hour')
  await act(() => {
    input.value = '0/1'
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  expect(status.textContent).toBe('')
  expect((await calculate('0/1')).textContent).toContain('Attend 3 more hours')
  await act(() => host.querySelectorAll('button')[1].click())
  expect(input.value).toBe('')
  expect(status.textContent).toBe('')
  expect(document.activeElement).toBe(input)
})

it('rejects inconsistent reports without offering a partial plan or rendering markup', async () => {
  for (const row of [
    theory.replace('68.00', '80'),
    theory.replace('\t8\t', '\t7\t'),
    theory.replace('\t8\t', '\t\t'),
    theory.replace('Sample Theory', '<img src=x>'),
    theory.replace('68.00', ''),
  ]) {
    const status = await calculate(`${lab}\n${row}`)
    expect(status.textContent).toContain('row 2')
    expect(status.querySelector('li, img')).toBeNull()
  }
})

it('rejects invalid ratios, empty reports and oversized input', async () => {
  for (const value of ['4/3', '0/0', '-1/8', '2.5/5', header, ' '.repeat(8192) + '3/4', (lab + '\n').repeat(51)]) {
    const status = await calculate(value)
    expect(status.querySelector('li')).toBeNull()
    expect(input.getAttribute('aria-invalid')).toBe('true')
  }
})

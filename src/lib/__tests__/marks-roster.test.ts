import { expect, it } from 'vitest'
import { marksRoster } from '../marksRoster'

it('keeps marks visible when attendance is unavailable and deduplicates assessments', () => {
  const marks = [
    { courseCode: 'TEST101', test: 'CT1', max: 15, scored: 12 },
    { courseCode: 'TEST101', test: 'CT2', max: 15, scored: 0 },
  ]
  expect(marksRoster([], marks).map(row => row.code)).toEqual(['TEST101'])
  expect(marks[1].scored).toBe(0)
})

it('retains known course metadata and the original attendance input', () => {
  const input = marksRoster([], [{ courseCode: 'TEST101', test: 'CT1', max: 15, scored: 12 }])
  input[0].title = 'Known title'
  const result = marksRoster(input, [{ courseCode: 'test101', test: 'CT2', max: 15, scored: 13 }])
  expect(result).toHaveLength(1)
  expect(result[0].title).toBe('Known title')
  expect(input).toHaveLength(1)
})

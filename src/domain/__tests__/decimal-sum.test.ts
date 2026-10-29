import { expect, it } from 'vitest'
import { sumDecimals } from '../exact'
it('does not expose binary tails in derived marks totals', () => {
  expect(sumDecimals([0.1, 0.2])).toBe(0.3)
  expect(sumDecimals([12.345, 6.789])).toBe(19.134)
})
it('handles scientific notation, negative values and an empty total', () => {
  expect(sumDecimals([1e-7, 2e-7])).toBe(3e-7)
  expect(sumDecimals([-0.3, 0.1, 0.2])).toBe(0)
  expect(sumDecimals([])).toBe(0)
})

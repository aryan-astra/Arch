import { expect, it } from 'vitest'
import * as THREE from 'three'
import { createCardGeometry } from './cardGeometry'

it('maps the complete generated face without modifying the shared GLB atlas', () => {
  const source = new THREE.PlaneGeometry(2, 3)
  source.getAttribute('uv').setXY(0, 0.1, 0.2)
  const geometry = createCardGeometry(source)
  expect(Array.from(geometry.getAttribute('uv').array)).toEqual([0, 0, 1, 0, 0, 1, 1, 1])
  expect(source.getAttribute('uv').getX(0)).toBeCloseTo(0.1)
  geometry.dispose()
  source.dispose()
})

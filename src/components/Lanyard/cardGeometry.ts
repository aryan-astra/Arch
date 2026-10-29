import * as THREE from 'three'

// The supplied GLB uses a two-face atlas; the generated canvas is a single face.
export function createCardGeometry(source: THREE.BufferGeometry): THREE.BufferGeometry {
  const geometry = source.clone()
  const position = geometry.getAttribute('position')
  const bounds = new THREE.Box3().setFromBufferAttribute(position as THREE.BufferAttribute)
  const uv = geometry.getAttribute('uv')
  for (let i = 0; i < position.count; i++) {
    uv.setXY(i,
      (position.getX(i) - bounds.min.x) / (bounds.max.x - bounds.min.x),
      1 - (position.getY(i) - bounds.min.y) / (bounds.max.y - bounds.min.y))
  }
  uv.needsUpdate = true
  return geometry
}

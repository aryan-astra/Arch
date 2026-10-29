/* eslint-disable @typescript-eslint/no-explicit-any */
// TypeScript port of the React Bits Lanyard component.
// Source: https://reactbits.dev (vendored verbatim for the JSX + CSS variant,
// then adapted to bind a dynamic CanvasTexture instead of the static GLB map
// so the Arch ID card renders per-student data.
import { useEffect, useMemo, useRef, useState } from 'react'
import { Canvas, extend, useFrame, useThree, type ThreeEvent } from '@react-three/fiber'
import { Environment, Lightformer, useGLTF, useTexture } from '@react-three/drei'
import {
  BallCollider,
  CuboidCollider,
  Physics,
  RigidBody,
  useRopeJoint,
  useSphericalJoint,
  type RapierRigidBody,
} from '@react-three/rapier'
import { MeshLineGeometry, MeshLineMaterial } from 'meshline'
import * as THREE from 'three'

import cardGLB from '../../assets/lanyard/card.glb'
import lanyardTexture from '../../assets/lanyard/lanyard.png'
import { useCardTexture } from './useCardTexture'
import { createCardGeometry } from './cardGeometry'
import type { CardData, CardState, CardTheme } from './cardTextureDrawer'
import './Lanyard.css'

extend({ MeshLineGeometry, MeshLineMaterial })

export type LanyardProps = {
  position?: [number, number, number]
  gravity?: [number, number, number]
  fov?: number
  transparent?: boolean
  state?: CardState
  data?: CardData
  theme?: CardTheme
}

export default function Lanyard({
  position = [0, 0, 30],
  gravity = [0, -40, 0],
  fov = 20,
  transparent = true,
  state = 'blank',
  data = {},
  theme,
}: LanyardProps) {
  const [isMobile, setIsMobile] = useState<boolean>(
    () => typeof window !== 'undefined' && window.innerWidth < 900,
  )

  useEffect(() => {
    const handleResize = () => setIsMobile(window.innerWidth < 900)
    window.addEventListener('resize', handleResize)
    return () => window.removeEventListener('resize', handleResize)
  }, [])

  const cardTexture = useCardTexture(state, data, theme)

  // The camera adapts to the slot's aspect ratio; keep mesh and physics at one scale.
  return (
    <div className="lanyard-wrapper">
      <Canvas
        camera={{ position, fov: isMobile ? Math.max(fov, 17) : fov }}
        dpr={[1, isMobile ? 1.5 : 2]}
        gl={{ alpha: transparent }}
        onCreated={({ gl }) => gl.setClearColor(new THREE.Color(0x000000), transparent ? 0 : 1)}
      >
        <ambientLight intensity={Math.PI} />
        <Physics gravity={gravity} timeStep={isMobile ? 1 / 30 : 1 / 60}>
          <Band isMobile={isMobile} cardTexture={cardTexture} celebrating={state === 'ready'} />
        </Physics>
        <Environment blur={0.75}>
          <Lightformer
            intensity={2}
            color="white"
            position={[0, -1, 5]}
            rotation={[0, 0, Math.PI / 3]}
            scale={[100, 0.1, 1]}
          />
          <Lightformer
            intensity={3}
            color="white"
            position={[-1, -1, 1]}
            rotation={[0, 0, Math.PI / 3]}
            scale={[100, 0.1, 1]}
          />
          <Lightformer
            intensity={3}
            color="white"
            position={[1, 1, 1]}
            rotation={[0, 0, Math.PI / 3]}
            scale={[100, 0.1, 1]}
          />
          <Lightformer
            intensity={10}
            color="white"
            position={[-10, 0, 14]}
            rotation={[0, Math.PI / 2, Math.PI / 3]}
            scale={[100, 10, 1]}
          />
        </Environment>
      </Canvas>
    </div>
  )
}



type BandProps = {
  celebrating?: boolean
  maxSpeed?: number
  minSpeed?: number
  isMobile?: boolean
  cardTexture?: THREE.Texture | null
}

function Band({ maxSpeed = 50, minSpeed = 0, isMobile = false, cardTexture, celebrating = false }: BandProps) {
  const visual = useRef<THREE.Group>(null)
  const spinStarted = useRef(0)
  useEffect(() => { spinStarted.current = performance.now() }, [celebrating])
  const band = useRef<any>(null)
  const fixed = useRef<RapierRigidBody | null>(null)
  const j1 = useRef<RapierRigidBody | null>(null)
  const j2 = useRef<RapierRigidBody | null>(null)
  const j3 = useRef<RapierRigidBody | null>(null)
  const card = useRef<RapierRigidBody | null>(null)

  const vec = useMemo(() => new THREE.Vector3(), [])
  const ang = useMemo(() => new THREE.Vector3(), [])
  const rot = useMemo(() => new THREE.Vector3(), [])
  const dir = useMemo(() => new THREE.Vector3(), [])
  const cardTop = useMemo(() => new THREE.Vector3(), [])
  const cardRotation = useMemo(() => new THREE.Quaternion(), [])

  const segmentProps = {
    type: 'dynamic' as const,
    canSleep: true,
    colliders: false as const,
    angularDamping: 4,
    linearDamping: 4,
  }

  const { nodes, materials } = useGLTF(cardGLB) as any
  const cardGeometry = useMemo(() => createCardGeometry(nodes.card.geometry), [nodes.card.geometry])
  useEffect(() => () => cardGeometry.dispose(), [cardGeometry])
  const bounds = useMemo(() => new THREE.Box3().setFromBufferAttribute(nodes.card.geometry.attributes.position), [nodes.card.geometry])
  const cardScale = isMobile ? 3.8 : 2.5
  const centerY = (bounds.min.y + bounds.max.y) / 2
  const attachmentY = ((nodes.clip.geometry.boundingBox?.max.y ?? bounds.max.y) - centerY) * cardScale
  const bandTexture = useTexture(lanyardTexture)
  const [curve] = useState(
    () =>
      new THREE.CatmullRomCurve3([
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        new THREE.Vector3(),
        // Fifth point tracks the card itself so the rope visibly plugs into
        // the card instead of ending in mid-air above it.
        new THREE.Vector3(),
      ]),
  )
  const [dragged, drag] = useState<false | THREE.Vector3>(false)
  const [hovered, hover] = useState(false)
  // MeshLine widths are computed against this resolution — a hardcoded guess
  // renders the rope as giant bands whenever the canvas differs (the cause
  // of the full-screen black bars on mobile). Always use the live size.
  const canvasSize = useThree((s) => s.size)
  const canvasDpr = useThree((s) => s.viewport.dpr)

  useRopeJoint(fixed as any, j1 as any, [[0, 0, 0], [0, 0, 0], 1])
  useRopeJoint(j1 as any, j2 as any, [[0, 0, 0], [0, 0, 0], 1])
  useRopeJoint(j2 as any, j3 as any, [[0, 0, 0], [0, 0, 0], 1])
  useSphericalJoint(j3 as any, card as any, [
    [0, 0, 0],
    [0, attachmentY, 0],
  ])

  useEffect(() => {
    if (hovered) {
      document.body.style.cursor = dragged ? 'grabbing' : 'grab'
      return () => {
        document.body.style.cursor = 'auto'
      }
    }
  }, [hovered, dragged])

  useFrame((state, delta) => {
    if (visual.current) {
      const progress = celebrating ? Math.min(1, (performance.now() - spinStarted.current) / 900) : 0
      visual.current.rotation.y = (1 - Math.pow(1 - progress, 3)) * Math.PI * 2
    }
    if (dragged && card.current) {
      vec.set(state.pointer.x, state.pointer.y, 0.5).unproject(state.camera)
      dir.copy(vec).sub(state.camera.position).normalize()
      vec.add(dir.multiplyScalar(state.camera.position.length()))
      ;[card, j1, j2, j3, fixed].forEach(ref => ref.current?.wakeUp())
      card.current.setNextKinematicTranslation({
        x: vec.x - (dragged as THREE.Vector3).x,
        y: vec.y - (dragged as THREE.Vector3).y,
        z: vec.z - (dragged as THREE.Vector3).z,
      })
    }
    if (fixed.current && j1.current && j2.current && j3.current && card.current && band.current) {
      ;[j1, j2].forEach(ref => {
        const current = ref.current as any
        if (!current.lerped) current.lerped = new THREE.Vector3().copy(current.translation())
        const clampedDistance = Math.max(
          0.1,
          Math.min(1, current.lerped.distanceTo(current.translation())),
        )
        current.lerped.lerp(
          current.translation(),
          Math.min(1, delta * (minSpeed + clampedDistance * (maxSpeed - minSpeed))),
        )
      })
      // The rope and joint share the model's clip anchor, including card rotation.
      vec.copy(card.current.translation() as any)
      cardRotation.copy(card.current.rotation() as THREE.Quaternion)
      vec.add(cardTop.set(0, attachmentY, 0).applyQuaternion(cardRotation))
      curve.points[0].copy(vec)
      curve.points[1].copy(j3.current.translation() as any)
      curve.points[2].copy((j2.current as any).lerped)
      curve.points[3].copy((j1.current as any).lerped)
      curve.points[4].copy(fixed.current.translation() as any)
      band.current.geometry.setPoints(curve.getPoints(isMobile ? 20 : 40))
      ang.copy(card.current.angvel() as any)
      rot.copy(card.current.rotation() as any)
      card.current.setAngvel({ x: ang.x, y: ang.y - rot.y * 0.25, z: ang.z }, true)
    }
  })

  // Three.js requires us to flip a few flags on mutable refs returned from
  // hooks. We do it inside an effect so the eslint react-compiler immutability
  // rule does not flag it as a render-time write.
  useEffect(() => {
    /* eslint-disable react-hooks/immutability -- three.js objects are owned by
       this component and must be mutated to apply curve/wrap config. */
    curve.curveType = 'chordal'
    bandTexture.wrapS = THREE.RepeatWrapping
    bandTexture.wrapT = THREE.RepeatWrapping
    /* eslint-enable react-hooks/immutability */
  }, [curve, bandTexture])

  // Use the custom canvas card texture so each student sees their own ID card.
  // Falls back to the original card.glb baked texture if the canvas texture
  // hasn't been generated yet (e.g. on first render before the hook fires).
  const baseMap = materials?.base?.map

  return (
    <>
      <group position={[0, isMobile ? 5.6 : 4.6, 0]}>
        <RigidBody ref={fixed} {...segmentProps} type="fixed" />
        <RigidBody position={[0, -1, 0]} ref={j1} {...segmentProps}>
          <BallCollider args={[0.1]} />
        </RigidBody>
        <RigidBody position={[0, -2, 0]} ref={j2} {...segmentProps}>
          <BallCollider args={[0.1]} />
        </RigidBody>
        <RigidBody position={[0, -3, 0]} ref={j3} {...segmentProps}>
          <BallCollider args={[0.1]} />
        </RigidBody>
        <RigidBody
          position={[0.2, -3 - attachmentY, 0]}
          ref={card}
          {...segmentProps}
          type={dragged ? 'kinematicPosition' : 'dynamic'}
        >
          <CuboidCollider args={[(bounds.max.x - bounds.min.x) * cardScale / 2, (bounds.max.y - bounds.min.y) * cardScale / 2, 0.02]} />
          <group
            ref={visual}
            scale={cardScale}
            position={[0, -centerY * cardScale, 0]}
            onPointerOver={() => hover(true)}
            onPointerOut={() => hover(false)}
            onPointerUp={(e: ThreeEvent<PointerEvent>) => {
              ;(e.target as Element).releasePointerCapture(e.pointerId)
              drag(false)
            }}
            onPointerCancel={() => drag(false)}
            onLostPointerCapture={() => drag(false)}
            onPointerDown={(e: ThreeEvent<PointerEvent>) => {
              ;(e.target as Element).setPointerCapture(e.pointerId)
              if (card.current) {
                drag(
                  new THREE.Vector3()
                    .copy(e.point)
                    .sub(vec.copy(card.current.translation() as any)),
                )
              }
            }}
          >
            {/* Front face */}
            <mesh geometry={cardGeometry}>
              <meshPhysicalMaterial
                map={cardTexture ?? baseMap}
                map-anisotropy={16}
                clearcoat={isMobile ? 0 : 0.4}
                clearcoatRoughness={0.3}
                roughness={0.55}
                metalness={0.1}
                emissive="#67dbc6"
                emissiveIntensity={celebrating ? 0.22 : 0.025}
                side={THREE.FrontSide}
              />
            </mesh>
            {/* Back face — plain dark card */}
            <mesh geometry={cardGeometry} position={[0, 0, -0.001]}>
              <meshStandardMaterial
                color="#0a0a12"
                roughness={0.6}
                metalness={0.08}
                side={THREE.BackSide}
              />
            </mesh>
            <mesh geometry={nodes.clip.geometry} material={materials.metal} />
            <mesh geometry={nodes.clamp.geometry} material={materials.metal} />
          </group>
        </RigidBody>
      </group>
      <mesh ref={band}>
        <meshLineGeometry />
        <meshLineMaterial
          color="white"
          depthTest={true}
          resolution={[Math.max(1, Math.round(canvasSize.width * canvasDpr)), Math.max(1, Math.round(canvasSize.height * canvasDpr))]}
          useMap
          map={bandTexture}
          repeat={[-4, 1]}
          lineWidth={1}
        />
      </mesh>
    </>
  )
}

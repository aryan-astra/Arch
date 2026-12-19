import { useEffect, useId, useRef } from 'react'
import { useReducedMotion } from '../lib/useReducedMotion'
import { User } from './NavIcons'
import './StudentPass.css'

export default function StudentPass({ data, palette }: {
  data: { name: string; regNo: string; program?: string }
  palette: string
}) {
  const ribbonId = useId()
  const still = useReducedMotion()
  const card = useRef<HTMLDivElement>(null)
  const front = useRef<SVGPathElement>(null)
  const back = useRef<SVGPathElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const frame = useRef(0)

  // Update only the strap and card. Dragging never re-renders the login form.
  function position(x: number, y: number) {
    const drop = 58 + y
    front.current?.setAttribute('d', `M-42 -7 C-36 20 ${x * .55 - 16} ${drop - 18} ${x} ${drop}`)
    back.current?.setAttribute('d', `M34 -7 C32 18 ${x * .55 + 22} ${drop - 14} ${x} ${drop}`)
    if (card.current) card.current.style.transform = `translate(${x}px,${y}px) rotate(${x * .18}deg)`
  }

  useEffect(() => {
    position(0, 0)
    return () => cancelAnimationFrame(frame.current)
  }, [still])

  function settle(x: number, y: number) {
    cancelAnimationFrame(frame.current)
    const start = performance.now()
    function step(now: number) {
      const t = (now - start) / 1000
      const amplitude = t < .7 ? Math.exp(-8 * t) * Math.cos(14 * t) : 0
      position(x * amplitude, y * amplitude)
      if (t < .7) frame.current = requestAnimationFrame(step)
    }
    frame.current = requestAnimationFrame(step)
  }
  const initials = data.name?.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('')

  return (
    <div className="student-pass" data-palette={palette}>
      <svg className="student-pass-strap" width="1" height="68" aria-hidden="true">
        <path ref={back} className="student-pass-ribbon-back" />
        <path ref={front} id={ribbonId} className="student-pass-ribbon" />
        <text><textPath href={`#${ribbonId}`} startOffset="7%">SRM • SRMIST</textPath></text>
      </svg>
      <div ref={card} className="student-pass-hang"
        onPointerDown={event => {
          if (still || !event.isPrimary || event.button !== 0) return
          cancelAnimationFrame(frame.current)
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = { x: event.clientX, y: event.clientY }
        }}
        onPointerMove={event => {
          if (!drag.current || still || !event.currentTarget.hasPointerCapture(event.pointerId)) return
          const x = Math.max(-64, Math.min(64, event.clientX - drag.current.x))
          const y = Math.max(-14, Math.min(36, event.clientY - drag.current.y))
          position(x, y)
        }}
        onLostPointerCapture={event => {
          drag.current = null
          if (still) return
          const matrix = new DOMMatrix(getComputedStyle(event.currentTarget).transform)
          settle(matrix.e, matrix.f)
        }}
      >
        <div className="student-pass-sleeve">
          <div className="student-pass-clip" aria-hidden="true" />
          <div className="student-pass-face">
            <div className="student-pass-header">
              <strong>SRM</strong>
              <span>Institute of Science &amp; Technology</span>
              <b>Engineering &amp; Technology</b>
            </div>
            <div className="student-pass-insert">
              <div className="student-pass-portrait" aria-hidden="true">
                {initials || <User size="54%" />}
              </div>
              <strong className="student-pass-name">{data.name || 'Student preview'}</strong>
              {data.program && <span>{data.program}</span>}
              {data.regNo && <span>{data.regNo}</span>}
            </div>
            <div className="student-pass-footer"><strong>STUDENT</strong><span>ARCH · PREVIEW</span></div>
          </div>
        </div>
      </div>
      {!still && (
        <button className="student-pass-tug" type="button" onClick={() => settle(22, 16)}>Tug lanyard</button>
      )}
    </div>
  )
}

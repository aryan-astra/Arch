import { useId } from 'react'
import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'framer-motion'
import { UserRound } from 'lucide-react'
import type { CardData, CardState } from './Lanyard/cardTextureDrawer'
import './StudentPass.css'

export default function StudentPass({ data, state, palette }: {
  data: CardData
  state: CardState
  palette: string
}) {
  const ribbonId = useId()
  const still = useReducedMotion()
  const x = useMotionValue(0)
  const y = useMotionValue(0)
  const tilt = useTransform(x, [-70, 70], [-13, 13])
  const ribbon = useTransform(() => {
    const end = x.get()
    const drop = 58 + y.get()
    return `M -42 -7 C -31 20 ${end * .55 - 16} ${drop - 18} ${end} ${drop}`
  })
  const ribbonBack = useTransform(() => {
    const end = x.get()
    const drop = 58 + y.get()
    return `M 34 -7 C 37 18 ${end * .55 + 22} ${drop - 14} ${end} ${drop}`
  })
  const settle = () => {
    const spring = { type: 'spring', stiffness: 250, damping: 16 } as const
    animate(x, 0, spring)
    animate(y, 0, spring)
  }
  const initials = data.name?.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('')

  return (
    <div className="student-pass" data-state={state} data-palette={palette}>
      <svg className="student-pass-strap" width="1" height="68" aria-hidden="true">
        <motion.path className="student-pass-ribbon-back" d={ribbonBack} />
        <motion.path id={ribbonId} className="student-pass-ribbon" d={ribbon} />
        <text><textPath href={`#${ribbonId}`} startOffset="7%">SRM • SRMIST</textPath></text>
      </svg>
      <motion.div
        className="student-pass-hang"
        style={{ x, y, rotate: tilt }}
        drag={still ? false : true}
        dragConstraints={{ left: -64, right: 64, top: -14, bottom: 36 }}
        dragElastic={0.08}
        dragMomentum={false}
        onDragEnd={settle}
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
                {initials || <UserRound size="54%" />}
              </div>
              <strong className="student-pass-name">{data.name || 'Student preview'}</strong>
              {data.program && <span>{data.program}</span>}
              {data.regNo && <span>{data.regNo}</span>}
            </div>
            <div className="student-pass-footer"><strong>STUDENT</strong><span>ARCH · PREVIEW</span></div>
          </div>
        </div>
      </motion.div>
      {!still && (
        <button className="student-pass-tug" type="button" onClick={() => {
          x.set(22)
          y.set(16)
          settle()
        }}>Tug lanyard</button>
      )}
    </div>
  )
}

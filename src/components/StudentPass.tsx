import { UserRound } from 'lucide-react'
import type { CardData, CardState } from './Lanyard/cardTextureDrawer'
import './StudentPass.css'

export default function StudentPass({ data, state, palette }: {
  data: CardData
  state: CardState
  palette: string
}) {
  const initials = data.name?.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('')
  return (
    <div className="student-pass" data-state={state} data-palette={palette}>
      <div className="student-pass-strap" aria-hidden="true">SRMIST · SRMIST</div>
      <div className="student-pass-face">
        <div className="student-pass-header">
          <strong>SRMIST</strong>
          <span>Student pass</span>
        </div>
        <div className="student-pass-portrait" aria-hidden="true">
          {initials || <UserRound size="52%" />}
        </div>
        <strong className="student-pass-name">{data.name || 'Your campus, in reach'}</strong>
        <span className="student-pass-detail">{data.program || data.regNo || 'SRM Institute of Science and Technology'}</span>
        {data.program && data.regNo && <span className="student-pass-detail">{data.regNo}</span>}
        <div className="student-pass-footer"><strong>ARCH</strong><span>APP PREVIEW</span></div>
      </div>
    </div>
  )
}

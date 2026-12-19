import { useId, useState } from 'react'
import './MarksChart.css'

type MarksChartProps = {
  courseCode: string
  tests: readonly { label: string; scored: number; max: number; pct: number }[]
  formatNumber: (value: number) => string
}

export function MarksChart({ courseCode, tests, formatNumber }: MarksChartProps) {
  const gradient = useId()
  const [active, setActive] = useState<number | null>(null)
  if (!tests.length) return null

  // SVG units and CSS percentages share a coordinate system. Keep the zero
  // anchor out of the test list and allow extra-credit marks above 100%.
  const ceiling = Math.max(100, ...tests.map(test => test.pct))
  const y = (pct: number) => 100 - pct / ceiling * 100
  const step = 100 / tests.length
  let path = 'M0 100'
  tests.forEach((test, i) => {
    const mid = (i + 0.5) * step
    const previous = i === 0 ? 0 : tests[i - 1].pct
    path += ` C${mid} ${y(previous)} ${mid} ${y(test.pct)} ${(i + 1) * step} ${y(test.pct)}`
  })

  const selected = active === null ? undefined : tests[active]
  return (
    <div className="marks-mini-chart-plot" role="group" aria-label={`${courseCode} assessment scores, pass threshold 50%`}>
      <div className="marks-plot">
        {[100, 50, 0].map(tick => (
          <div key={tick} aria-hidden="true" className="marks-plot-tick" style={{ top: `${y(tick)}%` }}>
            <span>{tick}%</span>
          </div>
        ))}
        <svg aria-hidden="true" width="100%" height="100%" viewBox="0 0 100 100" preserveAspectRatio="none">
          <defs>
            <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="currentColor" stopOpacity=".42" />
              <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
            </linearGradient>
          </defs>
          <path d={`${path} V100 Z`} fill={`url(#${gradient})`} />
          <path d={path} fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        </svg>
        {tests.map((test, i) => (
          <button
            key={i}
            type="button"
            className="marks-plot-point"
            style={{ left: `${(i + 1) * step}%`, width: `${step}%` }}
            aria-label={`${test.label}, ${formatNumber(test.scored)} out of ${formatNumber(test.max)} (${formatNumber(test.pct)}%)${test.pct < 50 ? ', below pass threshold' : ''}`}
            data-active={active === i}
            onPointerEnter={event => { if (event.pointerType !== 'touch') setActive(i) }}
            onPointerLeave={event => { if (event.pointerType !== 'touch') setActive(null) }}
            onFocus={() => setActive(i)}
            onClick={event => {
              event.currentTarget.focus({ preventScroll: true })
              setActive(i)
            }}
            onBlur={() => setActive(null)}
            onKeyDown={event => {
              if (event.key === 'Escape') setActive(null)
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                const next = event.key === 'ArrowLeft' ? event.currentTarget.previousElementSibling : event.currentTarget.nextElementSibling
                if (next instanceof HTMLButtonElement) next.focus()
              }
            }}
          >
            <span className="marks-plot-guide" style={{ top: `${y(test.pct)}%` }} />
            <span className="marks-plot-label">{test.label}</span>
          </button>
        ))}
      </div>
      {selected && active !== null && (
        <div className="marks-tooltip" aria-hidden="true" style={{
          [active + 1 > tests.length / 2 ? 'left' : 'right']: 6,
          [selected.pct > ceiling / 2 ? 'bottom' : 'top']: 6,
        }}>
          <div className="marks-tooltip-label">{selected.label}</div>
          <div className="marks-tooltip-value">
            {formatNumber(selected.scored)}/{formatNumber(selected.max)} ({formatNumber(selected.pct)}%)
          </div>
          {selected.pct < 50 && <div className="marks-tooltip-fail">Below pass threshold</div>}
        </div>
      )}
    </div>
  )
}

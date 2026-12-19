import { useId, useRef, useState } from 'react'
import { attendancePlan, ATTENDANCE_THRESHOLD_PCT } from '../domain/attendance'
import './PortalPlanner.css'

const MAX_LENGTH = 8192
const MAX_ROWS = 50
const HEADER = 'code\tdescription\tmax. hours\tatt. hours\tabsent hours\ttotal percentage'
const HOURS = /^\d{1,4}(?:\.0+)?$/

function calculate(input: string) {
  if (input.length > MAX_LENGTH) return 'Paste a smaller selection of attendance rows.'
  const rows = input.split(/\r\n?|\n/).filter(row => row.trim())
  if (rows[0]?.trim().toLowerCase() === HEADER) rows.shift()
  if (!rows.length) return 'Enter attended/total hours or paste your attendance rows.'
  if (rows.length > MAX_ROWS) return `Calculate up to ${MAX_ROWS} subjects at once.`

  const results = []
  for (const [index, row] of rows.entries()) {
    const ratio = rows.length === 1 && row.trim().match(/^(\d{1,4}) *\/ *(\d{1,4})$/)
    const cells = row.split('\t').map(cell => cell.trim())
    const [code, title, total, present, missed, rate] = cells
    if (!ratio && (cells.length !== 6 || !code || !title || /[<>]/.test(row)
      || ![total, present, missed].every(value => HOURS.test(value))
      || !/^\d{1,3}(?:\.\d+)?\s*%?$/.test(rate))) {
      return `Check row ${index + 1}. Copy all six columns or enter a single ratio such as 17/25.`
    }

    const attended = Number(ratio ? ratio[1] : present)
    const conducted = Number(ratio ? ratio[2] : total)
    const absent = ratio ? conducted - attended : Number(missed)
    const percent = ratio ? attended / conducted * 100 : Number(rate.replace('%', ''))
    const plan = attendancePlan({ conducted, absent, percent })
    if (!plan || attended + absent !== conducted || percent > 100) {
      return ratio
        ? 'Total hours must be positive and at least as large as attended hours.'
        : `Check row ${index + 1}. The hours and percentage must agree.`
    }
    results.push({
      label: ratio ? 'Attendance' : `${code} · ${title}`,
      attended, conducted, percent: ratio ? Number(percent.toFixed(3)) : percent,
      need: plan.need, safe: plan.safe,
    })
  }
  return results
}

export default function PortalPlanner({ expanded = false }: { expanded?: boolean }) {
  const hint = useId()
  const input = useRef<HTMLTextAreaElement>(null)
  const [result, setResult] = useState<ReturnType<typeof calculate> | null>(null)
  const error = typeof result === 'string'

  return (
    <details className="portal-planner" open={expanded || undefined}>
      <summary>Plan attendance offline</summary>
      <p id={hint}>
        Type attended/total hours, or paste the six columns from Code through Total Percentage
        in your eVarsity attendance report. Nothing is uploaded or saved.
      </p>
      <textarea
        ref={input}
        aria-label="Attendance hours or report rows"
        aria-describedby={hint}
        aria-invalid={error}
        autoComplete="off"
        spellCheck={false}
        placeholder="17/25"
        rows={2}
        maxLength={MAX_LENGTH + 1}
        onInput={() => setResult(null)}
      />
      <div className="portal-planner-actions">
        <button type="button" className="source-retry-btn" onClick={() => setResult(calculate(input.current!.value))}>
          Calculate
        </button>
        <button type="button" onClick={() => {
          input.current!.value = ''
          setResult(null)
          input.current!.focus()
        }}>Clear</button>
      </div>
      <div role="status" aria-atomic="true">
        {error && <p>{result}</p>}
        {Array.isArray(result) && (
          <ul>
            {result.map(({ label, attended, conducted, percent, need, safe }, index) => (
              <li key={index}>
                <strong>{label}</strong>
                <span>{attended}/{conducted} hours · {percent}%</span>
                {need > 0
                  ? `Attend ${need} more ${need === 1 ? 'hour' : 'hours'} to reach ${ATTENDANCE_THRESHOLD_PCT}%.`
                  : safe > 0
                    ? `You can miss up to ${safe} ${safe === 1 ? 'hour' : 'hours'} and stay at or above ${ATTENDANCE_THRESHOLD_PCT}%.`
                    : `Attend the next hour to stay at or above ${ATTENDANCE_THRESHOLD_PCT}%.`}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  )
}

import { describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const rep = require('../reputation.cjs') as {
  CONFIG_VERSION: number
  clusterId: (kind: string, seed: string) => string
  eventWeight: (e: { kind: string; isSelf?: boolean }) => number
  independenceMultipliers: (v: { voter: string; cluster?: string }[]) => number[]
  disputeFactor: (c: number, r: number) => number
  submissionConfidence: (c: number, r: number) => number
  latestByVersion: (o: { version: number; value: string }[]) => {
    latest: { version: number; value: string } | null
    history: { version: number; value: string }[]
  }
  suggestVisibility: (e: number) => string
  scoreAccount: (i: {
    resolutions: { kind: string; outcome: 'confirmed' | 'contested' | 'removed'; isSelf?: boolean; ageDays?: number; pairKey?: string }[]
    frozen?: boolean
    frozenScore?: number | null
    daysSinceActivity?: number
  }) => { score: number | null; confidence: number; evidence: number; visibility: string; configVersion: number }
}

const confirmed = (n: number, kind = 'submission') =>
  Array.from({ length: n }, () => ({ kind, outcome: 'confirmed' as const }))

describe('reputation v2 R = p_hat x phi(N)', () => {
  it('is versioned at config v2', () => {
    expect(rep.CONFIG_VERSION).toBe(2)
  })

  it('cold-starts NULL with unproven visibility (no faked evidence)', () => {
    const r = rep.scoreAccount({ resolutions: confirmed(2) })
    expect(r.score).toBeNull()
    expect(r.visibility).toBe('unproven')
    expect(rep.suggestVisibility(0)).toBe('unproven')
    expect(rep.suggestVisibility(5)).toBe('provisional')
    expect(rep.suggestVisibility(9)).toBe('established')
  })

  it('scores bounded [0,1] with diminishing returns', () => {
    const mid = rep.scoreAccount({ resolutions: confirmed(5) })
    const big = rep.scoreAccount({ resolutions: confirmed(40) })
    expect(mid.score).not.toBeNull()
    expect(big.score!).toBeGreaterThan(mid.score!)
    expect(big.score!).toBeLessThanOrEqual(1)
    // Diminishing: 8x evidence must less than double the score.
    expect(big.score! / mid.score!).toBeLessThan(2)
  })

  it('punishes false info below neutral', () => {
    const bad = rep.scoreAccount({
      resolutions: [
        ...confirmed(3),
        { kind: 'submission', outcome: 'removed' as const },
        { kind: 'submission', outcome: 'removed' as const },
      ],
    })
    const good = rep.scoreAccount({ resolutions: confirmed(5) })
    expect(bad.score!).toBeLessThan(good.score!)
  })

  it('freezes accounts: pinned, no decay, failures excluded', () => {
    expect(rep.scoreAccount({ resolutions: [], frozen: true, frozenScore: 0.7 }).score).toBeCloseTo(0.7, 6)
    expect(rep.scoreAccount({ resolutions: [], frozen: true }).score).toBeNull()
  })

  it('ignores self-actions as evidence', () => {
    const r = rep.scoreAccount({
      resolutions: [
        ...confirmed(2),
        { kind: 'submission', outcome: 'confirmed' as const, isSelf: true },
        { kind: 'submission', outcome: 'confirmed' as const, isSelf: true },
      ],
    })
    expect(r.score).toBeNull()
    expect(rep.eventWeight({ kind: 'submission', isSelf: true })).toBe(0)
  })

  it('clips ratings and caps pairs', () => {
    expect(rep.eventWeight({ kind: 'rating' })).toBeLessThanOrEqual(0.3)
    expect(rep.eventWeight({ kind: 'mystery' })).toBe(0)
    // Ballot-stuffing one pair gains no confidence, however many ratings.
    const stuffed = rep.scoreAccount({
      resolutions: Array.from({ length: 30 }, () => ({
        kind: 'rating' as const,
        outcome: 'confirmed' as const,
        pairKey: 'same-pair',
      })),
    })
    expect(stuffed.score).toBeNull()
    // Per-unit review weight stays below submission weight at equal breadth.
    const reviews = rep.scoreAccount({
      resolutions: [
        { kind: 'rating' as const, outcome: 'confirmed' as const, pairKey: 'p1' },
        { kind: 'rating' as const, outcome: 'confirmed' as const, pairKey: 'p2' },
        { kind: 'rating' as const, outcome: 'confirmed' as const, pairKey: 'p3' },
      ],
    })
    const diverse = rep.scoreAccount({
      resolutions: [
        { kind: 'submission' as const, outcome: 'confirmed' as const, pairKey: 'q1' },
        { kind: 'submission' as const, outcome: 'confirmed' as const, pairKey: 'q2' },
        { kind: 'submission' as const, outcome: 'confirmed' as const, pairKey: 'q3' },
      ],
    })
    expect(reviews.score!).toBeLessThan(diverse.score!)
  })

  it('discounts correlated clusters and quantifies disputes', () => {
    const ms = rep.independenceMultipliers([
      { voter: 'a', cluster: 'cluster:voter:abc' },
      { voter: 'b', cluster: 'cluster:voter:abc' },
      { voter: 'c' },
    ])
    expect(ms[0]).toBeCloseTo(1 / Math.sqrt(2), 6)
    expect(ms[2]).toBe(1)
    expect(rep.disputeFactor(3, 0)).toBe(0)
    expect(rep.disputeFactor(3, 1)).toBeCloseTo(0.5, 6)
  })

  it('keeps submission confidence separate from user reputation', () => {
    // No evidence → neutral prior, never fake confidence.
    expect(rep.submissionConfidence(0, 0)).toBe(0.5)
    // One reputable user alone cannot authorize: confidence needs breadth.
    expect(rep.submissionConfidence(1, 0)).toBeLessThan(0.7)
    expect(rep.submissionConfidence(10, 0)).toBeGreaterThan(rep.submissionConfidence(1, 0))
    expect(rep.submissionConfidence(2, 6)).toBeLessThan(0.5)
  })

  it('versions official observations without mutating history', () => {
    const { latest, history } = rep.latestByVersion([
      { version: 1, value: '68.00' },
      { version: 3, value: '70.00' },
      { version: 2, value: '69.00' },
    ])
    expect(latest?.value).toBe('70.00')
    expect(history.map((h) => h.value)).toEqual(['68.00', '69.00'])
    expect(rep.latestByVersion([]).latest).toBeNull()
  })

  it('builds single-schema cluster ids', () => {
    expect(rep.clusterId('voter', 'a')).toMatch(/^cluster:voter:[0-9a-f]{12}$/)
  })
})

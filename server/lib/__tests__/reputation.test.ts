import { describe, expect, it } from 'vitest'

// eslint-disable-next-line @typescript-eslint/no-require-imports
const rep = require('../reputation.cjs') as {
  CONFIG_VERSION: number
  clusterId: (kind: string, seed: string) => string
  eventWeight: (e: { kind: string }) => number
  independenceMultipliers: (v: { voter: string; cluster?: string }[]) => number[]
  disputeFactor: (c: number, r: number) => number
  scoreAccount: (i: {
    resolutions: { kind: string; outcome: 'confirmed' | 'contested' | 'removed' }[]
    frozen?: boolean
    frozenScore?: number | null
    daysSinceActivity?: number
  }) => { score: number | null; confidence: number; evidence: number }
}

describe('reputation v1', () => {
  it('exposes a config version for auditability', () => {
    expect(rep.CONFIG_VERSION).toBe(1)
  })

  it('cold-starts at NULL until minimum evidence (never zero)', () => {
    const r = rep.scoreAccount({
      resolutions: [
        { kind: 'submission', outcome: 'confirmed' },
        { kind: 'submission', outcome: 'confirmed' },
      ],
    })
    expect(r.score).toBeNull()
    expect(r.evidence).toBe(2)
  })

  it('scores bounded [0,1] with pessimistic prior', () => {
    const good = rep.scoreAccount({
      resolutions: Array.from({ length: 5 }, () => ({ kind: 'submission', outcome: 'confirmed' as const })),
    })
    expect(good.score).not.toBeNull()
    expect(good.score!).toBeGreaterThan(0.5)
    expect(good.score!).toBeLessThanOrEqual(1)
    const bad = rep.scoreAccount({
      resolutions: Array.from({ length: 5 }, () => ({ kind: 'submission', outcome: 'removed' as const })),
    })
    expect(bad.score!).toBeLessThan(0.5)
  })

  it('freezes accounts: pinned score, no decay, no failure counting', () => {
    const r = rep.scoreAccount({ resolutions: [], frozen: true, frozenScore: 0.7 })
    expect(r.score).toBeCloseTo(0.7, 6)
  })

  it('decays with inactivity', () => {
    const fresh = rep.scoreAccount({
      resolutions: Array.from({ length: 4 }, () => ({ kind: 'submission', outcome: 'confirmed' as const })),
      daysSinceActivity: 0,
    })
    const stale = rep.scoreAccount({
      resolutions: Array.from({ length: 4 }, () => ({ kind: 'submission', outcome: 'confirmed' as const })),
      daysSinceActivity: 100,
    })
    expect(stale.score!).toBeLessThan(fresh.score!)
  })

  it('clips rating weight and builds single-schema cluster ids', () => {
    expect(rep.eventWeight({ kind: 'rating' })).toBeLessThanOrEqual(0.3)
    expect(rep.eventWeight({ kind: 'mystery' })).toBe(0)
    expect(rep.clusterId('voter', 'a')).toMatch(/^cluster:voter:[0-9a-f]{12}$/)
  })

  it('discounts correlated voter clusters', () => {
    const ms = rep.independenceMultipliers([
      { voter: 'a', cluster: 'cluster:voter:abc' },
      { voter: 'b', cluster: 'cluster:voter:abc' },
      { voter: 'c' },
    ])
    expect(ms[0]).toBeCloseTo(1 / Math.sqrt(2), 6)
    expect(ms[2]).toBe(1)
  })

  it('quantifies disputes explicitly, uncontested stays neutral', () => {
    expect(rep.disputeFactor(3, 0)).toBe(0)
    expect(rep.disputeFactor(0, 0)).toBe(0)
    expect(rep.disputeFactor(3, 1)).toBeCloseTo(0.5, 6)
    expect(rep.disputeFactor(1, 3)).toBeCloseTo(-0.5, 6)
  })
})

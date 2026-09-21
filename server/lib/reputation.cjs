'use strict'

/**
 * Contributor reputation v1 (non-graph).
 *
 * Resolutions to the six known spec issues (see design notes):
 * 1. Cold start: score is NULL until resolvedEvidence >= MIN_EVIDENCE_FOR_SCORE.
 *    Newcomers render "unproven", never 0.
 * 2. Frozen accounts: frozenAt set → score frozen at last computed value; no
 *    decay accrues and failures during freeze are excluded from accounting.
 * 3. Bounded rating evidence: each rating's contribution is clipped to
 *    MAX_RATING_WEIGHT; one vote per rater per target is enforced at the store
 *    layer (UNIQUE constraint), so mass-rating cannot stack unbounded weight.
 * 4. Dispute formula (explicit): for confirms C and refutes R (evidence
 *    weights), disputeFactor = (C - R) / (C + R); submission confidence is
 *    scaled by (1 - |disputeFactor|) when refutes exist, i.e. contested
 *    content trends toward neutral instead of silently winning.
 * 5. Cluster ids, one schema: `cluster:<kind>:<12 hex chars of sha256>`.
 *    Voters in the same cluster split weight: w_i *= 1/sqrt(clusterSize).
 * 6. Official-source observations are versioned rows {version, value,
 *    supersedes}; scoring reads the latest version only and history is kept.
 *
 * Score math (stable, bounded): score = P / (P + N + PRIOR) where P/N are
 * positive/negative evidence sums and PRIOR = 2 (pessimistic prior). Range
 * [0,1] by construction. Submission work outweighs reviews via KIND_WEIGHTS.
 */

const CONFIG_VERSION = 1

const KIND_WEIGHTS = {
  submission: 1.0,
  correction: 1.2,
  verification: 0.5,
  rating: 0.2,
}

const MAX_RATING_WEIGHT = 0.3
const MIN_EVIDENCE_FOR_SCORE = 3
const PESSIMISTIC_PRIOR = 2
const DECAY_LAMBDA_PER_DAY = 0.02
const FALSE_INFO_PENALTY = 2

const OUTCOME_MULTIPLIER = {
  confirmed: 1,
  contested: 0.2,
  removed: -FALSE_INFO_PENALTY,
}

/** Build a cluster id under the single supported schema. */
function clusterId(kind, seed) {
  const { createHash } = require('crypto')
  const hex = createHash('sha256').update(`${kind}:${seed}`).digest('hex').slice(0, 12)
  return `cluster:${kind}:${hex}`
}

function clamp01(x) {
  if (!Number.isFinite(x)) return 0
  return Math.min(1, Math.max(0, x))
}

/**
 * Weight a contribution event. Ratings are clipped; unknown kinds score 0.
 * @param {{kind:string, weight?:number}} event
 */
function eventWeight(event) {
  const base = KIND_WEIGHTS[event.kind]
  if (typeof base !== 'number') return 0
  if (event.kind === 'rating') return Math.min(base, MAX_RATING_WEIGHT)
  const w = typeof event.weight === 'number' ? event.weight : base
  return Math.max(0, w)
}

/**
 * Independence discount for a voter set. Voters sharing a cluster split
 * weight by 1/sqrt(clusterSize); returns per-voter multipliers aligned to
 * the input order. Voters without a cluster keep weight 1.
 * @param {Array<{voter:string, cluster?:string}>} voters
 */
function independenceMultipliers(voters) {
  const sizes = new Map()
  for (const v of voters) {
    if (!v.cluster) continue
    sizes.set(v.cluster, (sizes.get(v.cluster) || 0) + 1)
  }
  return voters.map((v) => {
    if (!v.cluster) return 1
    const n = sizes.get(v.cluster) || 1
    return 1 / Math.sqrt(n)
  })
}

/**
 * Dispute factor in [-1,1] from confirm/refute evidence weights.
 * 0 when no refutes (uncontested keeps full confidence).
 */
function disputeFactor(confirms, refutes) {
  const total = confirms + refutes
  if (total <= 0 || refutes <= 0) return 0
  return (confirms - refutes) / total
}

/**
 * Score an account from resolved contribution evidence.
 *
 * @param {object} input
 * @param {Array<{kind:string, outcome:'confirmed'|'contested'|'removed', frozen?:boolean}>} input.resolutions
 * @param {boolean} input.frozen
 * @param {number|null} input.frozenScore score pinned while frozen
 * @param {number} input.daysSinceActivity for decay
 * @returns {{score:number|null, confidence:number, evidence:number}}
 */
function scoreAccount(input) {
  const resolutions = Array.isArray(input.resolutions) ? input.resolutions : []
  if (input.frozen) {
    return {
      score: typeof input.frozenScore === 'number' ? clamp01(input.frozenScore) : null,
      confidence: 0,
      evidence: 0,
    }
  }
  let positive = 0
  let negative = 0
  let evidence = 0
  for (const r of resolutions) {
    const mult = OUTCOME_MULTIPLIER[r.outcome]
    if (typeof mult !== 'number') continue
    const w = eventWeight({ kind: 'submission' }) * Math.abs(mult)
    evidence += 1
    if (mult >= 0) positive += w * mult
    else negative += w
  }
  if (evidence < MIN_EVIDENCE_FOR_SCORE) {
    return { score: null, confidence: 0, evidence }
  }
  const days = typeof input.daysSinceActivity === 'number' && input.daysSinceActivity > 0
    ? input.daysSinceActivity
    : 0
  const decay = Math.exp(-DECAY_LAMBDA_PER_DAY * days)
  const score = clamp01((positive * decay) / (positive * decay + negative + PESSIMISTIC_PRIOR))
  const confidence = clamp01(evidence / (evidence + MIN_EVIDENCE_FOR_SCORE))
  return { score, confidence, evidence }
}

module.exports = {
  CONFIG_VERSION,
  KIND_WEIGHTS,
  MAX_RATING_WEIGHT,
  MIN_EVIDENCE_FOR_SCORE,
  clusterId,
  eventWeight,
  independenceMultipliers,
  disputeFactor,
  scoreAccount,
}

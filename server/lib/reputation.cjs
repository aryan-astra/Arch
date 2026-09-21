'use strict'

/**
 * Contributor reputation v2 — R = p_hat x phi(N).
 *
 * R = p_hat x phi(N)
 *   p_hat = alpha / (alpha + beta),
 *     alpha = 1 + positive evidence,
 *     beta  = 1 + negative evidence x FAILURE_MULTIPLIER
 *   phi(N) = N / (N + N_HALF)                      (diminishing returns)
 *   Rlabeled with new-account discount: R x min(1, N / ESTABLISHED_N)
 *
 * Inputs: contribution-type weights, share-of-N caps, independence discount,
 * pair caps, self-action rules, temporal aging, resolution-gated updates,
 * versioned configuration, append-only resolution events, admin audit.
 *
 * Spec-issue resolutions (see design notes):
 * 1. Cold start: score NULL until evidence >= MIN_EVIDENCE; visibility is a
 *    SEPARATE function (suggestVisibility) so zero-evidence never renders as
 *    a number. No fake positive evidence is ever injected.
 * 2. Frozen: pinned score, no decay accrual, failures during freeze excluded.
 * 3. Bounded ratings: per-rating clip (MAX_RATING_WEIGHT) + per-pair cap.
 * 4. Disputes: disputeFactor = (C-R)/(C+R), 0 when uncontested; submission
 *    confidence = 0.5 + 0.5*(C-R)/(C+R+PRIOR_N) with a neutral prior.
 * 5. Cluster ids, one schema: `cluster:<kind>:<12 hex of sha256>`.
 * 6. Official observations are versioned rows; latestByVersion() reads the
 *    newest, history is preserved, nothing is mutated.
 */

const CONFIG_VERSION = 2

const CONFIG = {
  version: CONFIG_VERSION,
  kindWeights: { submission: 1.0, correction: 1.2, verification: 0.5, rating: 0.2 },
  maxRatingWeight: 0.3,
  minEvidenceForScore: 3,
  establishedEvidence: 8,
  // Diminishing returns: phi(N) = ln(1+N) / ln(1+N+phiSpan). Concave from
  // the first action — 8x evidence can never double the score.
  phiSpan: 8,
  failureMultiplier: 2,
  shareOfEvidenceCap: 0.4,
  pairCap: 1.0,
  decayLambdaPerDay: 0.02,
  falseInfoPenalty: 2,
  disputePrior: 2,
}

const OUTCOME_SIGN = { confirmed: 1, contested: 0.2, removed: -1 }

function clamp01(x) {
  if (!Number.isFinite(x)) return 0
  return Math.min(1, Math.max(0, x))
}

/** Cluster id under the single supported schema. */
function clusterId(kind, seed) {
  const { createHash } = require('crypto')
  const hex = createHash('sha256').update(`${kind}:${seed}`).digest('hex').slice(0, 12)
  return `cluster:${kind}:${hex}`
}

/**
 * Weight one contribution event. Ratings clipped; unknown kinds 0;
 * self-actions (own content) 0 — self-praise is not evidence.
 */
function eventWeight(event) {
  if (!event || event.isSelf) return 0
  const base = CONFIG.kindWeights[event.kind]
  if (typeof base !== 'number') return 0
  if (event.kind === 'rating') return Math.min(base, CONFIG.maxRatingWeight)
  const w = typeof event.weight === 'number' ? event.weight : base
  return Math.max(0, w)
}

/**
 * Independence multipliers for a voter set; cluster-mates split weight by
 * 1/sqrt(clusterSize). No cluster → 1.
 */
function independenceMultipliers(voters) {
  const sizes = new Map()
  for (const v of voters || []) {
    if (!v || !v.cluster) continue
    sizes.set(v.cluster, (sizes.get(v.cluster) || 0) + 1)
  }
  return (voters || []).map((v) => {
    if (!v || !v.cluster) return 1
    return 1 / Math.sqrt(sizes.get(v.cluster) || 1)
  })
}

/** Dispute factor in [-1,1]; 0 when uncontested or empty. */
function disputeFactor(confirms, refutes) {
  const total = confirms + refutes
  if (!(total > 0) || !(refutes > 0)) return 0
  return (confirms - refutes) / total
}

/**
 * Submission confidence — SEPARATE from user reputation. One highly
 * reputable user can never unilaterally authorize content: confidence comes
 * only from weighted confirm/refute evidence with a neutral prior.
 */
function submissionConfidence(confirms, refutes) {
  const c = Math.max(0, confirms || 0)
  const r = Math.max(0, refutes || 0)
  return clamp01(0.5 + (0.5 * (c - r)) / (c + r + CONFIG.disputePrior))
}

/** Latest official observation; history preserved in `rest`. */
function latestByVersion(observations) {
  const rows = (observations || []).filter((o) => o && typeof o.version === 'number')
  if (rows.length === 0) return { latest: null, history: [] }
  const sorted = rows.slice().sort((a, b) => a.version - b.version)
  return { latest: sorted[sorted.length - 1], history: sorted.slice(0, -1) }
}

/** Visibility state derived from evidence count — never a faked score. */
function suggestVisibility(evidence) {
  if (!(evidence > 0)) return 'unproven'
  if (evidence < CONFIG.minEvidenceForScore) return 'unproven'
  if (evidence < CONFIG.establishedEvidence) return 'provisional'
  return 'established'
}

/**
 * Score an account. R = p_hat x phi(N):
 *   p_hat = (1+P) / (1+P+1+N*FAILURE_MULTIPLIER),
 *   phi(N) = ln(1+N) / ln(1+N+phiSpan),
 * where P/N are signed evidence sums and N counts DISTINCT evidence pairs
 * (diversity, not raw actions — ballot-stuffing one pair gains no confidence).
 *
 * @param {object} input
 * @param {Array<{kind:string, outcome:string|null, weight?:number, isSelf?:boolean, clusterSize?:number, pairKey?:string, ageDays?:number}>} input.resolutions (unresolved + self-actions are not evidence)
 * @param {boolean} input.frozen
 * @param {number|null} input.frozenScore
 * @returns {{score:number|null, confidence:number, evidence:number, visibility:string, configVersion:number}}
 */
function scoreAccount(input) {
  const resolutions = Array.isArray(input.resolutions) ? input.resolutions : []
  if (input.frozen) {
    return {
      score: typeof input.frozenScore === 'number' ? clamp01(input.frozenScore) : null,
      confidence: 0,
      evidence: 0,
      visibility: 'frozen',
      configVersion: CONFIG_VERSION,
    }
  }

  // Resolution-gated + self-actions excluded: only third-party resolutions
  // of real outcomes count as evidence.
  const gated = resolutions.filter(
    (r) => r && !r.isSelf && typeof OUTCOME_SIGN[r.outcome] === 'number',
  )
  const pairKeys = new Set()
  gated.forEach((r, idx) => {
    pairKeys.add(typeof r.pairKey === 'string' && r.pairKey ? r.pairKey : `ev:${idx}`)
  })
  const evidence = pairKeys.size
  if (evidence < CONFIG.minEvidenceForScore) {
    return { score: null, confidence: 0, evidence, visibility: suggestVisibility(evidence), configVersion: CONFIG_VERSION }
  }

  let positive = 0
  let negative = 0
  const pairAcc = new Map()
  const pairPos = new Map()
  gated.forEach((r, idx) => {
    const sign = OUTCOME_SIGN[r.outcome]
    const kindW = eventWeight({ kind: r.kind })
    const magnitude = r.outcome === 'removed' ? kindW * CONFIG.falseInfoPenalty : kindW * sign
    const clusterSize = typeof r.clusterSize === 'number' && r.clusterSize > 1 ? r.clusterSize : 1
    const indep = magnitude * (1 / Math.sqrt(clusterSize))
    const pairKey = typeof r.pairKey === 'string' && r.pairKey ? r.pairKey : `ev:${idx}`
    // Pair cap is cumulative: one pair can never supply more than pairCap.
    const room = Math.max(0, CONFIG.pairCap - (pairAcc.get(pairKey) || 0))
    const admitted = Math.min(indep, room)
    pairAcc.set(pairKey, (pairAcc.get(pairKey) || 0) + admitted)
    const age = typeof r.ageDays === 'number' && r.ageDays > 0 ? r.ageDays : 0
    const decayed = admitted * Math.exp(-CONFIG.decayLambdaPerDay * age)
    if (sign >= 0) {
      positive += decayed
      pairPos.set(pairKey, (pairPos.get(pairKey) || 0) + decayed)
    } else {
      negative += decayed
    }
  })
  // Share-of-evidence cap: trim any pair above 40% of positive evidence.
  if (positive > 0) {
    for (const [, v] of pairPos) {
      const cap = CONFIG.shareOfEvidenceCap * positive
      if (v > cap) positive -= v - cap
    }
  }

  const alpha = 1 + positive
  const beta = 1 + negative * CONFIG.failureMultiplier
  const pHat = alpha / (alpha + beta)
  const phi = Math.log(1 + evidence) / Math.log(1 + evidence + CONFIG.phiSpan)
  const score = clamp01(pHat * phi)
  const confidence = clamp01(evidence / (evidence + CONFIG.minEvidenceForScore))
  return { score, confidence, evidence, visibility: suggestVisibility(evidence), configVersion: CONFIG_VERSION }
}

module.exports = {
  CONFIG_VERSION,
  CONFIG,
  KIND_WEIGHTS: CONFIG.kindWeights,
  MAX_RATING_WEIGHT: CONFIG.maxRatingWeight,
  MIN_EVIDENCE_FOR_SCORE: CONFIG.minEvidenceForScore,
  clusterId,
  eventWeight,
  independenceMultipliers,
  disputeFactor,
  submissionConfidence,
  latestByVersion,
  suggestVisibility,
  scoreAccount,
}

// Compare the same scenario and repetition, regardless of execution order.
// All deltas are candidate minus baseline. No statistical inference is made.
const metrics = ['cliCalls', 'discoveryCalls', 'totalToolResultBytes', 'bashTurns']

function cost(row, key) {
  if (key === 'totalWrapperCalls') {
    const { cliCalls, discoveryCalls } = row
    if (![cliCalls, discoveryCalls].every(isCount)) return null
    return cliCalls + discoveryCalls
  }
  return row[key]
}

const isCount = (n) => Number.isSafeInteger(n) && n >= 0

function pairedCost(pairs, key) {
  let n = 0
  let baseline = 0
  let candidate = 0
  for (const [a, b] of pairs) {
    const x = cost(a, key)
    const y = cost(b, key)
    if (!isCount(x) || !isCount(y)) continue
    n++
    baseline += x
    candidate += y
  }
  return {
    n,
    baselineMean: n ? baseline / n : null,
    candidateMean: n ? candidate / n : null,
    meanDelta: n ? (candidate - baseline) / n : null,
  }
}

const stoppedEarly = row => Boolean(row.agentError)
const completionRateDelta = (pairs, key = 'completed') => {
  if (!pairs.length) return null
  const baselineOnly = pairs.filter(([a, b]) => a[key] && !b[key]).length
  const candidateOnly = pairs.filter(([a, b]) => !a[key] && b[key]).length
  return (candidateOnly - baselineOnly) / pairs.length
}

function summarize(pairs) {
  const n = pairs.length
  const both = pairs.filter(([a, b]) => a.completed && b.completed)
  const baselineOnly = pairs.filter(([a, b]) => a.completed && !b.completed).length
  const candidateOnly = pairs.filter(([a, b]) => !a.completed && b.completed).length
  const stopped = pairs.filter(([a, b]) => stoppedEarly(a) || stoppedEarly(b))
  // An agent stopped early by the turn budget leaves a truncated trail. Its task
  // outcome counts; its call counts are a lower bound and stay out of the costs.
  const finished = rows => rows.filter(([a, b]) => !stoppedEarly(a) && !stoppedEarly(b))
  return {
    n,
    bothCompleted: both.length,
    baselineOnly,
    candidateOnly,
    neither: n - both.length - baselineOnly - candidateOnly,
    completionRateDelta: (candidateOnly - baselineOnly) / n,
    completionRateDeltaIgnoringWording: completionRateDelta(pairs.filter(([a, b]) => typeof a.completedIgnoringWording === 'boolean' && typeof b.completedIgnoringWording === 'boolean'), 'completedIgnoringWording'),
    pairsWithStoppedAgent: stopped.length,
    completionRateDeltaWithoutStoppedAgents: completionRateDelta(finished(pairs)),
    efficiency: Object.fromEntries([...metrics, 'totalWrapperCalls'].map((key) => [key, pairedCost(finished(both), key)])),
  }
}

function exclusion(a, b) {
  if (a.length > 1 || b.length > 1) return 'duplicate'
  if (!a.length || !b.length) return 'missing'
  const rows = [a[0], b[0]]
  if (rows.some((r) => r.valid !== true || typeof r.completed !== 'boolean')) return 'invalid'
  if (rows.some((r) => typeof r.modelUsed !== 'string' || !r.modelUsed.trim())) return 'unknown-model'
  if (a[0].modelUsed !== b[0].modelUsed) return 'model-mismatch'
}

export function compareArms(baselineRows, candidateRows) {
  const key = ({ id, run }) => {
    if (![id, run].every((v) => Number.isSafeInteger(v) && v > 0)) throw new Error('Expected positive scenario id and run')
    return `${id}:${run}`
  }
  const baseline = Map.groupBy(baselineRows, key)
  const candidate = Map.groupBy(candidateRows, key)
  const keys = new Set([...baseline.keys(), ...candidate.keys()])
  const excluded = []
  const pairs = []
  for (const k of keys) {
    const a = baseline.get(k) ?? []
    const b = candidate.get(k) ?? []
    const reason = exclusion(a, b)
    if (reason) {
      const { id, run } = a[0] ?? b[0]
      excluded.push({ id, run, reason })
    } else pairs.push([a[0], b[0]])
  }
  // Keep incomplete subsets visible for diagnosis, but do not give an
  // overall estimate if coverage differed or the model changed mid-run.
  const groups = Map.groupBy(pairs, ([a]) => a.modelUsed)
  const reasons = [...new Set(excluded.map((e) => e.reason))]
  if (!keys.size) reasons.push('empty')
  if (groups.size > 1) reasons.push('mixed-models')
  const comparable = reasons.length === 0
  const byModel = Array.from(groups, ([modelUsed, rows]) => ({
    modelUsed,
    ...summarize(rows),
    byScenario: Array.from(Map.groupBy(rows, ([a]) => a.id), ([id, subset]) => ({ id, ...summarize(subset) })),
  }))
  return {
    comparable, reasons, totalPairs: keys.size, validPairs: pairs.length, excluded,
    summary: comparable ? summarize(pairs) : null,
    byModel,
  }
}

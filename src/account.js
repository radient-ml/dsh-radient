/**
 * Pure mapping of Radient account API shapes into the host↔client contract
 * shapes. Every function takes the already-unwrapped `result` object and only
 * projects named, safe fields (upstream bodies are untrusted input).
 */
import { CONSOLE_ORIGIN, consoleLinks } from './constants.js'
import { asNumber, asString, nowIso } from './util.js'

function iso(value) {
  if (typeof value !== 'string' || value.length === 0) return null
  if (value.startsWith('0001-01-01')) return null
  return value
}

export function mapMembershipPlan(plan) {
  const source = plan && typeof plan === 'object' ? plan : {}
  return {
    status: asString(source.status) ?? 'none',
    seats: typeof source.seats === 'number' ? source.seats : null,
    trialEnd: iso(source.trial_end),
    entitlementSource: asString(source.entitlement_source) ?? null,
  }
}

export function mapMembership(membership) {
  const row = membership && typeof membership === 'object' ? membership : {}
  return {
    tenantId: asString(row.tenant_id) ?? '',
    tenantName: asString(row.tenant_name) ?? '',
    role: asString(row.role) ?? '',
    status: asString(row.status) ?? '',
    isHome: row.is_home === true,
    plan: mapMembershipPlan(row.plan),
  }
}

export function mapMe(me) {
  const root = me && typeof me === 'object' ? me : {}
  const account = root.account && typeof root.account === 'object' ? root.account : {}
  const identity = root.identity && typeof root.identity === 'object' ? root.identity : {}
  const memberships = Array.isArray(root.memberships) ? root.memberships.map(mapMembership) : []
  return {
    account: {
      accountId: asString(account.id) ?? asString(identity.account_id) ?? '',
      name: asString(account.name) ?? asString(identity.name) ?? '',
      email: asString(account.email) ?? asString(identity.email) ?? '',
      tenantId: asString(account.tenant_id) ?? asString(identity.tenant_id) ?? null,
    },
    memberships,
  }
}

export function mapCapacity(capacity, now) {
  const root = capacity && typeof capacity === 'object' ? capacity : {}
  const sources = Array.isArray(root.sources) ? root.sources : []
  return {
    total: asNumber(root.total_balance),
    totalHeld: asNumber(root.total_held_credits),
    asOf: now == null ? null : nowIso(now),
    sources: sources.map(source => ({
      tenantId: asString(source.tenant_id) ?? '',
      tenantName: asString(source.tenant_name) ?? '',
      kind: source.kind === 'team' ? 'team' : 'own',
      role: asString(source.role) ?? '',
      available: source.available === true,
      credits: asNumber(source.credits?.balance),
      heldCredits: asNumber(source.held_credits),
    })),
  }
}

export function mapUsage(usage, { start, end }) {
  const root = usage && typeof usage === 'object' ? usage : {}
  const total = root.total && typeof root.total === 'object' ? root.total : {}
  const window = root.window && typeof root.window === 'object' ? root.window : {}
  const sources = Array.isArray(root.sources) ? root.sources : []
  return {
    start: asString(window.start) ?? start,
    end: asString(window.end) ?? end,
    totalCost: asNumber(total.total_cost, 0),
    totalRequests: asNumber(total.total_requests, 0),
    totalTokens: asNumber(total.total_tokens, 0),
    sources: sources.map(source => ({
      tenantId: asString(source.tenant_id) ?? '',
      tenantName: asString(source.tenant_name) ?? '',
      kind: asString(source.kind) ?? 'own',
      role: asString(source.role) ?? '',
      consumable: source.consumable === true,
      totalCost: asNumber(source.total_cost, 0),
      totalRequests: asNumber(source.total_requests, 0),
      totalTokens: asNumber(source.total_tokens, 0),
    })),
  }
}

export function mapPlanTrial(trial) {
  if (!trial || typeof trial !== 'object') return null
  const state = asString(trial.state)
  if (!state) return null
  const out = { state }
  const trialStart = iso(trial.trial_start)
  const trialEnd = iso(trial.trial_end)
  if (trialStart) out.trialStart = trialStart
  if (trialEnd) out.trialEnd = trialEnd
  if (typeof trial.days_left === 'number') out.daysLeft = trial.days_left
  const endedAt = iso(trial.ended_at)
  if (endedAt) out.endedAt = endedAt
  return out
}

function fallbackEntitlement(plan) {
  if (asString(plan.entitlement_source)) return plan.entitlement_source
  if (plan.trial?.state === 'active') return 'trial'
  if (plan.source === 'internal') return 'internal'
  if (plan.status === 'active') return 'paid'
  return 'none'
}

export function mapPlan(plan) {
  if (!plan || typeof plan !== 'object') return null
  return {
    plan: asString(plan.plan),
    status: asString(plan.status) ?? 'none',
    seats: typeof plan.seats === 'number' ? plan.seats : null,
    cancelAtPeriodEnd: typeof plan.cancel_at_period_end === 'boolean' ? plan.cancel_at_period_end : null,
    currentPeriodEnd: iso(plan.current_period_end),
    source: asString(plan.source),
    entitlementSource: fallbackEntitlement(plan),
    trial: mapPlanTrial(plan.trial),
  }
}

export function mapTrialEligibility(eligibility) {
  if (!eligibility || typeof eligibility !== 'object') return null
  if (typeof eligibility.eligible !== 'boolean') return null
  const trialSource = eligibility.trial && typeof eligibility.trial === 'object' ? eligibility.trial : null
  let trial = null
  if (trialSource && typeof trialSource.state === 'string') {
    trial = { state: trialSource.state }
    const trialEnd = iso(trialSource.trial_end)
    if (trialEnd) trial.trialEnd = trialEnd
    if (typeof trialSource.days_left === 'number') trial.daysLeft = trialSource.days_left
  }
  return {
    eligible: eligibility.eligible,
    reason: asString(eligibility.reason),
    tenantId: asString(eligibility.tenant_id),
    tenantName: asString(eligibility.tenant_name),
    trialDays: typeof eligibility.trial_days === 'number' ? eligibility.trial_days : null,
    wouldEndAt: iso(eligibility.would_end_at),
    termsVersion: asString(eligibility.terms_version),
    termsUrl: asString(eligibility.terms_url),
    subscribeUrl: asString(eligibility.subscribe_url),
    trial,
  }
}

export function emptyCredits() {
  return { total: null, totalHeld: null, asOf: null, sources: [] }
}

export function emptyUsage(start, end) {
  return { start, end, totalCost: 0, totalRequests: 0, totalTokens: 0, sources: [] }
}

export function buildOverview({ me, capacity, usage, trial, plan, selectedTenantId, now, startIso, endIso, partialErrors }) {
  // The host passes an already mapped `/v1/me` projection so the account cache
  // and the overview cannot drift; accept a raw snake_case body too for tests.
  const mappedMe = me && me.account && typeof me.account.accountId === 'string' && Array.isArray(me.memberships)
    ? me
    : mapMe(me)
  const memberships = mappedMe.memberships
  const account = {
    accountId: mappedMe.account.accountId,
    name: mappedMe.account.name,
    email: mappedMe.account.email,
  }
  let trialValue = null
  if (trial && trial.ok) trialValue = mapTrialEligibility(trial.value)
  return {
    account,
    memberships,
    selectedTenantId,
    plan: plan && plan.ok ? mapPlan(plan.value) : null,
    credits: capacity && capacity.ok ? mapCapacity(capacity.value, now) : emptyCredits(),
    usage: usage && usage.ok
      ? mapUsage(usage.value, { start: startIso, end: endIso })
      : emptyUsage(startIso, endIso),
    trial: trialValue,
    links: consoleLinks(CONSOLE_ORIGIN, selectedTenantId),
    partialErrors,
  }
}

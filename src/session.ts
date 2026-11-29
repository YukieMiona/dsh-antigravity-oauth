import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CALLBACK_PATH,
  CALLBACK_PORT,
  CALLBACK_URI,
  CCA_ENDPOINTS,
  FETCH_AVAILABLE_MODELS_PATH,
  MANAGER_FILENAME,
  OAUTH_REFRESH_COOLDOWN_MS,
  OAUTH_REFRESH_SOON_MS,
  PRECHECK_INTERVAL_MS,
  QUOTA_SUMMARY_PATH,
  RATE_LIMIT_COOLDOWN_MAX_MS,
  RATE_LIMIT_COOLDOWN_MS,
  THOUGHT_SIGNATURE_MAX_ENTRIES,
} from './ids.ts'
import { CcaClient } from './cca-client.ts'
import { createCcaSession } from './envelope.ts'
import {
  authorizationUrl,
  completeOAuthLogin,
  discoverProject,
  extractOAuthCode,
  newOAuthState,
  refreshAccessToken,
} from './oauth.ts'
import { isSafeAuthUrl, safeMessage } from './redact.ts'
import type { AdvancedSettings, AntigravityCredentialStore, StoredAccount } from './store.ts'
import type {
  AccountQuotaSummary,
  AccountSummary,
  AntigravityGrant,
  AntigravityLease,
  AntigravityOAuth,
  AntigravityStatus,
  EligibilitySummary,
  QuotaGroup,
} from './types.ts'
import { AntigravityNetwork } from './network.ts'
import { AntigravityWeb2ApiStore } from './web2api/store.ts'
import { AntigravityApiServerStore, AntigravityApiServer } from './api-server/index.ts'
import { AntigravityManagerStore } from './manager/store.ts'
import { evaluateQuotaMetrics } from './quota-core.ts'
import { antigravityUserAgent, ensureAntigravityVersion } from './user-agent.ts'
import { DEFAULT_CATALOG_MODELS, type ModelCatalogItem } from './models.ts'

export type FetchImpl = typeof fetch

function html(ok: boolean, authorized = false): string {
  const title = ok ? 'Signed in' : authorized ? 'Google authorized' : 'Sign-in failed'
  const body = ok ? 'You can close this window and return to DeepSeek Harness.' : authorized
    ? 'Google authorization is saved. Return to DeepSeek Harness to check Antigravity service eligibility.'
    : 'Authorization failed. Return to DeepSeek Harness and try again.'
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><p>${body}</p></body></html>`
}

type LoginFlow =
  | { status: 'idle' }
  | { status: 'signing-in', url?: string }
  | { status: 'error', message: string }

type AccountRuntime = {
  cca: CcaClient
  limitedUntil?: number
  limitedStrikes?: number
  dead?: boolean
  argonIneligible?: boolean
}


export class ThoughtSignatureStore implements ReadonlyMap<string, string> {
  private readonly signatures = new Map<string, string>()
  private readonly filename: string
  private saveTimer: NodeJS.Timeout | undefined

  constructor(filename: string) {
    this.filename = filename
    this.load()
  }

  private load(): void {
    try {
      if (existsSync(this.filename)) {
        const raw = JSON.parse(readFileSync(this.filename, 'utf8'))
        if (raw && typeof raw === 'object') {
          for (const [k, v] of Object.entries(raw)) {
            if (typeof v === 'string') this.signatures.set(k, v)
          }
        }
      }
    } catch {}
  }

  get(id: string): string | undefined {
    return this.signatures.get(id)
  }

  set(id: string, signature: string): this {
    this.signatures.set(id, signature)
    if (this.signatures.size > THOUGHT_SIGNATURE_MAX_ENTRIES) {
      const first = this.signatures.keys().next().value
      if (first !== undefined) this.signatures.delete(first)
    }
    this.scheduleSave()
    return this
  }

  has(id: string): boolean {
    return this.signatures.has(id)
  }

  delete(id: string): boolean {
    const res = this.signatures.delete(id)
    if (res) this.scheduleSave()
    return res
  }

  clear(): void {
    this.signatures.clear()
    this.scheduleSave()
  }

  get size(): number {
    return this.signatures.size
  }

  forEach(callbackfn: (value: string, key: string, map: ReadonlyMap<string, string>) => void, thisArg?: unknown): void {
    this.signatures.forEach((v, k) => callbackfn.call(thisArg, v, k, this))
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.signatures[Symbol.iterator]()
  }

  entries(): IterableIterator<[string, string]> {
    return this.signatures.entries()
  }

  keys(): IterableIterator<string> {
    return this.signatures.keys()
  }

  values(): IterableIterator<string> {
    return this.signatures.values()
  }

  private scheduleSave(): void {
    if (this.saveTimer) return
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined
      try {
        const obj = Object.fromEntries(this.signatures)
        void writeFileAtomic(this.filename, `${JSON.stringify(obj)}\n`, { mode: 0o600, dirMode: 0o700 }).catch(() => {})
      } catch {}
    }, 1000)
  }
}


/** An account the plugin may send requests for: not turned off by the user, not disabled by Google. */
function isUsable(account: StoredAccount): boolean {
  return account.disabled !== true && account.bannedAt === undefined
}

export class AntigravitySession {
  readonly store: AntigravityCredentialStore
  readonly thoughtSignatures: ThoughtSignatureStore
  readonly network: AntigravityNetwork
  readonly web2api: AntigravityWeb2ApiStore
  readonly apiServerStore: AntigravityApiServerStore
  readonly manager: AntigravityManagerStore
  readonly apiServer: AntigravityApiServer
  private readonly fetchImpl: FetchImpl
  private readonly runtimes = new Map<string, AccountRuntime>()
  private readonly precheckAt = new Map<string, number>()
  private readonly precheckInFlight = new Map<string, Promise<void>>()
  private readonly refreshAttempts = new Map<string, number>()
  private login: LoginFlow = { status: 'idle' }
  private operation: Promise<void> | undefined
  private cancellation: AbortController | undefined
  private listening: Promise<void> | undefined
  private pendingUrl: string | undefined
  private pendingState: string | undefined
  private callbackServer: ReturnType<typeof createServer> | undefined
  private serviceError: string | undefined
  private completing = false
  private eligibility: EligibilitySummary | undefined

  constructor(store: AntigravityCredentialStore, fetchImpl?: FetchImpl) {
    this.store = store
    this.network = new AntigravityNetwork(store.filename + '.network.json')
    this.web2api = new AntigravityWeb2ApiStore(store.filename + '.web2api.json')
    this.apiServerStore = new AntigravityApiServerStore(store.filename + '.api-server.json')
    // Next to the auth file. String() keeps minimal test stores (no filename) constructible.
    this.manager = new AntigravityManagerStore(join(dirname(String(store.filename)), MANAGER_FILENAME))
    this.fetchImpl = fetchImpl ?? this.network.fetch
    this.thoughtSignatures = new ThoughtSignatureStore(store.filename + '.signatures.json')
    this.apiServer = new AntigravityApiServer(this, this.apiServerStore)
  }

  private runtimeFor(accountId: string): AccountRuntime {
    let runtime = this.runtimes.get(accountId)
    if (runtime === undefined) {
      runtime = { cca: new CcaClient({ session: createCcaSession(), fetch: this.fetchImpl }) }
      this.runtimes.set(accountId, runtime)
    }
    return runtime
  }

  isArgonCapable(account: StoredAccount): boolean {
    return account.hasArgon === true && this.runtimes.get(account.id)?.argonIneligible !== true
  }

  noteArgonRejected(accountId: string): void {
    this.runtimeFor(accountId).argonIneligible = true
  }

  async findArgonAccount(exclude?: string | ReadonlySet<string>): Promise<StoredAccount | undefined> {
    const excluded = typeof exclude === 'string' ? new Set([exclude]) : exclude
    const all = await this.store.list()
    const requireExplicit = all.some(account => account.hasArgon === true)
    const now = Date.now()
    const available = all.filter(account => {
      if (account.projectId === undefined) return false
      if (account.hasArgon === false) return false
      if (requireExplicit && account.hasArgon !== true) return false
      if (excluded?.has(account.id)) return false
      const runtime = this.runtimes.get(account.id)
      if (runtime?.dead || account.bannedAt !== undefined || account.disabled === true) return false
      if (runtime?.argonIneligible) return false
      if (runtime?.limitedUntil !== undefined && runtime.limitedUntil > now) return false
      return true
    })
    if (available.length === 0) return undefined
    const active = await this.store.active()
    if (excluded && excluded.size > 0) {
      const activeMatch = active !== undefined ? available.find(a => a.id === active.id) : undefined
      return activeMatch ?? available[0]
    }
    const adv = await this.getAdvancedSettings().catch(() => ({ switchingStrategy: 'failover_429', proactiveThreshold: 20 } as AdvancedSettings))
    return this.selectAccountForStrategy(available, active, adv.switchingStrategy, adv.proactiveThreshold)
  }

  private async selectAccountForStrategy(
    candidates: StoredAccount[],
    active: StoredAccount | undefined,
    strategy: AdvancedSettings['switchingStrategy'],
    threshold: number,
  ): Promise<StoredAccount | undefined> {
    if (candidates.length === 0) return undefined
    if (candidates.length === 1) return candidates[0]

    // 1. Manual strategy: keep active account if present in candidates; otherwise first candidate
    if (strategy === 'manual') {
      const activeMatch = active !== undefined ? candidates.find(a => a.id === active.id) : undefined
      return activeMatch ?? candidates[0]
    }

    // 2. Round-Robin strategy: rotate in memory across candidates without disk write storms
    if (strategy === 'round_robin') {
      const activeIndex = active !== undefined ? candidates.findIndex(a => a.id === active.id) : -1
      const offset = (this.roundRobinCursor++) % candidates.length
      const index = (activeIndex + 1 + offset) % candidates.length
      return candidates[index]!
    }

    // 3. Proactive Threshold strategy: check active account's quota score; if below threshold, pick best
    if (strategy === 'proactive_threshold') {
      const activeMatch = active !== undefined ? candidates.find(a => a.id === active.id) : undefined
      if (activeMatch !== undefined) {
        try {
          const summaries = await this.retrieveAllQuotas()
          const activeSummary = summaries[activeMatch.id]
          const metrics = activeSummary?.ok && activeSummary.groups ? evaluateQuotaMetrics(activeSummary) : undefined
          const currentScore = metrics?.score ?? 100
          if (currentScore < threshold) {
            let bestAccount = candidates.find(a => a.id !== activeMatch.id)
            let bestScore = -1
            for (const cand of candidates) {
              if (cand.id === activeMatch.id) continue
              const s = summaries[cand.id]
              const m = s?.ok && s.groups ? evaluateQuotaMetrics(s)?.score ?? 50 : 50
              if (m > bestScore) {
                bestScore = m
                bestAccount = cand
              }
            }
            if (bestAccount !== undefined && bestScore > currentScore) {
              await Promise.resolve(this.store.setActive(bestAccount.id)).catch(() => {})
              return bestAccount
            }
          }
        } catch {}
        return activeMatch
      }
    }

    // 4. Default ('failover_429'): keep active if candidate, otherwise first available candidate
    const activeHealthy = active !== undefined ? candidates.find(a => a.id === active.id) : undefined
    return activeHealthy ?? candidates[0]
  }

  async acquire(options?: { model?: string }): Promise<AntigravityLease | undefined> {
    if (options?.model === 'gemini-4-argon') {
      const excluded = new Set<string>()
      while (true) {
        const argonAccount = await this.findArgonAccount(excluded)
        if (argonAccount === undefined) break
        const lease = await this.acquireForAccount(argonAccount.id)
        if (lease !== undefined) return lease
        excluded.add(argonAccount.id)
      }
      // If all Argon-capable accounts are in cooldown or previously rejected, still try the first
      // ready Argon-marked account before giving up so stream() surfaces the real HTTP error rather than MISSING_CREDENTIAL.
      const all = await this.store.list()
      const explicitArgon = all.filter(a => a.projectId !== undefined && a.hasArgon === true && a.bannedAt === undefined && a.disabled !== true)
      for (const candidate of explicitArgon) {
        if (excluded.has(candidate.id)) continue
        const lease = await this.acquireForAccount(candidate.id)
        if (lease !== undefined) return lease
      }
      if (explicitArgon.length > 0) return undefined
    }
    const all = await this.store.list()
    const active = await this.store.active()
    const now = Date.now()
    const readyAccounts = all.filter(account => {
      if (account.projectId === undefined) return false
      const runtime = this.runtimes.get(account.id)
      if (runtime?.dead || account.bannedAt !== undefined || account.disabled === true) return false
      if (runtime?.limitedUntil !== undefined && runtime.limitedUntil > now) return false
      return true
    })
    const adv = await this.getAdvancedSettings().catch(() => ({ switchingStrategy: 'failover_429', proactiveThreshold: 20 } as AdvancedSettings))
    const excluded = new Set<string>()
    while (true) {
      const candidates = readyAccounts.filter(a => !excluded.has(a.id))
      if (candidates.length === 0) break
      const selectedAccount = await this.selectAccountForStrategy(candidates, active, adv.switchingStrategy, adv.proactiveThreshold)
      if (selectedAccount === undefined) break
      const grant = await this.refreshGrantForAccount(selectedAccount.id)
      if (grant !== undefined && grant.projectId !== undefined) {
        const runtime = this.runtimeFor(selectedAccount.id)
        return {
          oauth: { ...grant, projectId: grant.projectId },
          accountId: selectedAccount.id,
          ...grant.email === undefined ? {} : { email: grant.email },
          cca: runtime.cca,
        }
      }
      excluded.add(selectedAccount.id)
    }
    return undefined
  }

  async acquireForAccount(accountId: string): Promise<AntigravityLease | undefined> {
    // Test doubles of the store may not implement `get`.
    if (typeof this.store.get === 'function' && (await this.store.get(accountId).catch(() => undefined))?.disabled === true) return undefined
    const grant = await this.refreshGrantForAccount(accountId)
    if (grant === undefined || grant.projectId === undefined) return undefined
    const runtime = this.runtimeFor(accountId)
    return {
      oauth: { ...grant, projectId: grant.projectId },
      accountId,
      ...grant.email === undefined ? {} : { email: grant.email },
      cca: runtime.cca,
    }
  }

  /**
   * Find the account with the best remaining quota (optionally excluding one account or filtering by min threshold).
   * Inspired by ~/.dsh/scripts/antigravity_quota.mjs.
   */
  async findBestAccount(options?: { excludeId?: string, minScore?: number, family?: 'gemini' | '3p' | 'any' }): Promise<StoredAccount | undefined> {
    const all = await this.store.list()
    const ready = all.filter(a => a.projectId !== undefined && a.id !== options?.excludeId)
    if (ready.length === 0) return undefined
    const now = Date.now()

    // Filter out dead or rate-limited accounts
    const available = ready.filter(account => {
      const runtime = this.runtimes.get(account.id)
      if (runtime?.dead || account.bannedAt !== undefined || account.disabled === true) return false
      if (runtime?.limitedUntil !== undefined && runtime.limitedUntil > now) return false
      return true
    })
    if (available.length <= 1) return available[0]

    // Fetch quotas to pick highest score
    try {
      const summaries = await this.retrieveAllQuotas()
      const scores = new Map<string, number>()
      for (const acc of available) {
        const q = summaries[acc.id]
        if (!q?.ok || !q.groups) {
          scores.set(acc.id, 50) // unknown defaults to 50%
          continue
        }
        const metrics = evaluateQuotaMetrics(q)
        scores.set(acc.id, metrics?.score ?? 50)
      }
      available.sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0))
      const best = available[0]
      if (options?.minScore !== undefined && (scores.get(best.id) ?? 0) < options.minScore) {
        return undefined
      }
      return best
    } catch {
      return available[0]
    }
  }

  async findFailoverAccount(excludeAccountId: string, now = Date.now()): Promise<StoredAccount | undefined> {
    const all = await this.store.list()
    return all.find((account) => {
      if (account.id === excludeAccountId) return false
      if (account.projectId === undefined) return false
      const runtime = this.runtimes.get(account.id)
      if (runtime?.dead === true || account.bannedAt !== undefined || account.disabled === true) return false
      if (runtime?.limitedUntil !== undefined && runtime.limitedUntil > now) return false
      return true
    })
  }

  async hasReadyAccount(): Promise<boolean> {
    const accounts = await this.store.list()
    return accounts.some(account => account.projectId !== undefined && account.bannedAt === undefined && account.disabled !== true)
  }

  noteRateLimited(accountId: string): void {
    const runtime = this.runtimeFor(accountId)
    runtime.limitedStrikes = (runtime.limitedStrikes ?? 0) + 1
    const cooldown = Math.min(
      RATE_LIMIT_COOLDOWN_MS * 2 ** (runtime.limitedStrikes - 1),
      RATE_LIMIT_COOLDOWN_MAX_MS,
    )
    runtime.limitedUntil = Date.now() + cooldown
  }

  noteAuthRejected(accountId: string): void {
    this.runtimeFor(accountId).dead = true
  }

  /**
   * Google disabled this account (`TOS_VIOLATION`). Persist it: token refresh keeps working for a
   * banned account, so a runtime flag alone would be cleared and the account picked again.
   */
  async noteBanned(accountId: string): Promise<void> {
    this.runtimeFor(accountId).dead = true
    const account = await this.store.get(accountId).catch(() => undefined)
    if (account === undefined) return
    if (account.bannedAt === undefined) {
      console.warn(`[dsh-antigravity-oauth] account ${account.email ?? accountId} disabled by Google (ToS); it will no longer be used`)
      await this.store.update(accountId, { bannedAt: new Date().toISOString() }).catch(() => undefined)
    }
    // A banned account must not stay "current" in the UI; hand that role to a healthy one if any.
    const active = await this.store.active().catch(() => undefined)
    if (active?.id === accountId) {
      const next = await this.findBestAccount({ excludeId: accountId }).catch(() => undefined)
      if (next !== undefined) await this.switchAccount(next.id).catch(() => undefined)
    }
  }

  async snapshot(): Promise<AntigravityStatus> {
    const accounts = await this.summarizeAccounts()
    if (this.login.status === 'signing-in') {
      return { status: 'signing-in', ...this.login.url === undefined ? {} : { url: this.login.url }, accounts }
    }
    if (this.login.status === 'error' && accounts.length === 0) {
      return { status: 'error', message: this.login.message, accounts }
    }
    const active = await this.store.active()
    if (active === undefined) return { status: 'signed-out', accounts: [] }
    const ready = active.projectId !== undefined
    const message = this.serviceError ?? (ready
      ? undefined
      : 'Google authorization saved. Check Antigravity service eligibility to continue.')
    return {
      status: 'signed-in',
      activeId: active.id,
      accounts,
      ...message === undefined ? {} : { message },
    }
  }

  private async summarizeAccounts(): Promise<AccountSummary[]> {
    const all = await this.store.list()
    const active = await this.store.active()
    const now = Date.now()
    for (const account of all) {
      if (account.id === active?.id) continue
      if (!isUsable(account)) continue
      if (account.expires >= now - OAUTH_REFRESH_SOON_MS) continue
      if ((this.precheckAt.get(account.id) ?? 0) > now - PRECHECK_INTERVAL_MS) continue
      this.precheckAt.set(account.id, now)
      if (this.precheckInFlight.has(account.id)) continue
      const task = this.precheckAccount(account.id).finally(() => {
        this.precheckInFlight.delete(account.id)
      })
      this.precheckInFlight.set(account.id, task)
    }
    return all.map((account) => {
      const runtime = this.runtimes.get(account.id)
      return {
        id: account.id,
        ...account.email === undefined ? {} : { email: account.email },
        ...account.projectId === undefined ? {} : { projectId: account.projectId },
        ...Number.isNaN(account.expires) ? {} : { expiresAt: new Date(account.expires).toISOString() },
        ready: account.projectId !== undefined,
        limited: runtime?.limitedUntil !== undefined && runtime.limitedUntil > now,
        dead: runtime?.dead === true || account.bannedAt !== undefined,
        ...account.bannedAt === undefined ? {} : { banned: true },
        ...account.disabled === true ? { disabled: true } : {},
        ...account.hasArgon === undefined ? {} : { hasArgon: account.hasArgon },
      }
    })
  }

  private async precheckAccount(accountId: string): Promise<void> {
    try {
      const grant = await this.store.get(accountId)
      if (grant === undefined) return
      const next = await refreshAccessToken(grant, this.fetchImpl)
      await this.store.update(accountId, {
        access: next.access,
        refresh: next.refresh,
        expires: next.expires,
      })
      const runtime = this.runtimes.get(accountId)
      if (runtime !== undefined) runtime.dead = false
    } catch (error) {
      if (/invalid_grant/i.test(safeMessage(error))) this.runtimeFor(accountId).dead = true
      // network or proxy failures leave the account unknown; the next window retries
    }
  }

  async credential(): Promise<AntigravityOAuth | undefined> {
    const grant = await this.store.active()
    return grant?.projectId === undefined ? undefined : { ...grant, projectId: grant.projectId }
  }

  async refreshIfNeeded(now = Date.now()): Promise<AntigravityOAuth | undefined> {
    const grant = await this.refreshGrant(now)
    return grant?.projectId === undefined ? undefined : { ...grant, projectId: grant.projectId }
  }

  private async refreshGrant(now = Date.now()): Promise<AntigravityGrant | undefined> {
    const current = await this.store.active()
    if (current === undefined) return undefined
    return this.refreshGrantForAccount(current.id, now)
  }

  private async refreshGrantForAccount(accountId: string, now = Date.now()): Promise<AntigravityGrant | undefined> {
    const target = await this.store.get(accountId)
    if (target === undefined) return undefined
    // No request to Google for an account the user turned off or Google disabled.
    if (!isUsable(target)) return undefined
    if (now < target.expires - OAUTH_REFRESH_SOON_MS) return target
    if (now - (this.refreshAttempts.get(target.id) ?? 0) < OAUTH_REFRESH_COOLDOWN_MS) return target
    this.refreshAttempts.set(target.id, now)
    try {
      const next = await refreshAccessToken(target, this.fetchImpl, now)
      return await this.store.update(target.id, {
        access: next.access,
        refresh: next.refresh,
        expires: next.expires,
      })
    } catch (error) {
      if (/invalid_grant/i.test(safeMessage(error))) this.runtimeFor(target.id).dead = true
      return target
    }
  }

  async switchAccount(accountId: string): Promise<AntigravityStatus> {
    if ((await this.store.get(accountId).catch(() => undefined))?.disabled === true) {
      throw new Error('This account is turned off. Turn it on before you select it.')
    }
    await this.store.setActive(accountId)
    return this.snapshot()
  }

  /**
   * The user's off switch for one account. An account that is off is never selected, and the
   * plugin makes no request for it (no model call, no quota check, no token refresh).
   */
  async setAccountEnabled(accountId: string, enabled: boolean): Promise<AntigravityStatus> {
    await this.store.update(accountId, { disabled: !enabled })
    this.cachedQuotas = undefined
    if (!enabled) {
      // The current role moves to an account that can still be used, if there is one.
      const active = await this.store.active().catch(() => undefined)
      if (active?.id === accountId) {
        const next = await this.findBestAccount({ excludeId: accountId }).catch(() => undefined)
          ?? await this.findFailoverAccount(accountId).catch(() => undefined)
          // A rate-limited account is still a better current account than one that is off.
          ?? (await this.store.list()).find(account => account.id !== accountId && isUsable(account) && account.projectId !== undefined)
        if (next !== undefined) await this.store.setActive(next.id)
      }
    }
    return this.snapshot()
  }

  async removeAccount(accountId: string): Promise<AntigravityStatus> {
    await this.store.remove(accountId)
    this.runtimes.delete(accountId)
    this.precheckAt.delete(accountId)
    this.refreshAttempts.delete(accountId)
    return this.snapshot()
  }

  async signIn(): Promise<{ url: string }> {
    if (this.operation === undefined) this.startLogin()
    try {
      await this.listening
    } catch {
      await this.operation?.catch(() => undefined)
    }
    if (this.pendingUrl !== undefined && this.login.status === 'signing-in') return { url: this.pendingUrl }
    await this.operation?.catch(() => undefined)
    if (this.pendingUrl !== undefined && this.login.status === 'signing-in') return { url: this.pendingUrl }
    if (this.login.status === 'error') throw new Error(this.login.message)
    throw new Error('login did not produce an authorization URL')
  }

  async waitUntilSettled(): Promise<void> {
    await this.operation?.catch(() => undefined)
  }

  async complete(raw: string): Promise<AntigravityStatus> {
    if (!this.pendingState || this.completing) throw new Error('Start a new login before submitting a callback')
    const extracted = extractOAuthCode(raw)
    if (this.pendingState !== undefined && extracted.state !== undefined && extracted.state !== this.pendingState) {
      throw new Error('OAuth state mismatch')
    }
    const signal = this.cancellation!.signal
    this.completing = true
    try {
      await this.finishCode(extracted.code, signal)
    } finally {
      this.cancellation?.abort(new Error('Antigravity login completed'))
      await this.waitUntilSettled()
      this.completing = false
    }
    return this.snapshot()
  }

  private async finishCode(code: string, signal: AbortSignal): Promise<void> {
    this.serviceError = undefined
    try {
      const loginFetch: FetchImpl = (input, init) => this.fetchImpl(input, {
        ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
      })
      const credential = await completeOAuthLogin(code, loginFetch, Date.now(), signal,
        async grant => { signal.throwIfAborted(); await this.store.add(grant) },
        summary => { this.eligibility = summary })
      signal.throwIfAborted()
      await this.store.add(credential)
      this.login = { status: 'idle' }
    } catch (error) {
      if (signal.aborted) return
      this.serviceError = safeMessage(error)
      const accounts = await this.store.list()
      if (accounts.length === 0) {
        this.login = { status: 'error', message: this.serviceError }
        return
      }
      // Eligibility failed for the freshly added account. Keep a working
      // account active instead of stranding requests on the broken one.
      const active = await this.store.active()
      if (active?.projectId === undefined || !isUsable(active)) {
        const ready = accounts.find(account => account.projectId !== undefined && isUsable(account))
        if (ready !== undefined) await this.store.setActive(ready.id)
      }
      this.login = { status: 'idle' }
    }
  }

  async retryEligibility(): Promise<AntigravityStatus> {
    if (this.operation) throw new Error('Cancel the active login before retrying eligibility')
    const cancellation = new AbortController()
    this.cancellation = cancellation
    this.operation = (async () => {
      try {
        const active = await this.store.active()
        const grant = await this.refreshGrant()
        if (active === undefined || grant === undefined) throw new Error('Sign in to Google first')
        const projectId = await discoverProject(grant.access, this.fetchImpl, cancellation.signal,
          summary => { this.eligibility = summary })
        cancellation.signal.throwIfAborted()
        await this.store.update(active.id, { projectId })
        this.serviceError = undefined
      } catch (error) {
        if (!cancellation.signal.aborted) this.serviceError = safeMessage(error)
      }
    })()
    try { await this.operation } finally { this.operation = undefined; this.cancellation = undefined }
    return this.snapshot()
  }

  async cancel(): Promise<void> {
    this.cancellation?.abort(new Error('Antigravity login cancelled'))
    await this.operation?.catch(() => undefined)
    await this.stopCallbackServer()
    this.pendingUrl = undefined
    this.pendingState = undefined
    this.login = { status: 'idle' }
  }

  async signOut(): Promise<void> {
    this.cancellation?.abort(new Error('Antigravity login cancelled'))
    await this.operation?.catch(() => undefined)
    await this.stopCallbackServer()
    const active = await this.store.active()
    if (active !== undefined) {
      await this.store.remove(active.id)
      this.runtimes.delete(active.id)
      this.precheckAt.delete(active.id)
      this.refreshAttempts.delete(active.id)
    }
    this.login = { status: 'idle' }
    this.pendingUrl = undefined
    this.pendingState = undefined
    this.operation = undefined
    this.cancellation = undefined
    this.listening = undefined
  }

  async dispose(): Promise<void> {
    this.cancellation?.abort(new Error('Antigravity plugin disposed'))
    await this.operation?.catch(() => undefined)
    await this.stopCallbackServer()
    this.operation = undefined
    this.cancellation = undefined
    this.listening = undefined
    await this.apiServer.stop().catch(() => undefined)
    await this.network.dispose()
  }

  private startLogin(): void {
    const cancellation = new AbortController()
    this.cancellation = cancellation
    const state = newOAuthState()
    this.pendingState = state
    const url = authorizationUrl(state)
    if (!isSafeAuthUrl(url)) {
      this.login = { status: 'error', message: 'authorization URL is outside Google accounts' }
      return
    }
    this.pendingUrl = url
    this.login = { status: 'signing-in', url }
    void ensureAntigravityVersion(this.fetchImpl, cancellation.signal)
    let markListening: () => void = () => undefined
    let failListening: (error: Error) => void = () => undefined
    this.listening = new Promise<void>((resolve, reject) => {
      markListening = resolve
      failListening = reject
    })
    this.operation = this.runLogin(state, cancellation.signal, markListening, failListening)
    void this.operation.finally(() => {
      this.operation = undefined
    })
  }

  private async runLogin(
    state: string,
    signal: AbortSignal,
    markListening: () => void,
    failListening: (error: Error) => void,
  ): Promise<void> {
    try {
      const hit = await this.listenForCallback(state, signal, markListening, failListening)
      try {
        this.completing = true
        await this.finishCode(hit.code, signal)
        const snapshot = await this.snapshot()
        const activeAccount = snapshot.status === 'signed-in'
          ? snapshot.accounts.find(account => account.id === snapshot.activeId)
          : undefined
        hit.reply(activeAccount?.ready === true, snapshot.status === 'signed-in')
      } catch (error: unknown) {
        hit.reply(false, false)
        throw error
      }
    } catch (error: unknown) {
      if (signal.aborted) return
      this.login = { status: 'error', message: safeMessage(error) }
      console.error('[dsh-antigravity-oauth] login failed:', safeMessage(error))
    } finally {
      this.cancellation = undefined
      this.completing = false
      this.listening = undefined
      this.pendingUrl = undefined
      this.pendingState = undefined
      await this.stopCallbackServer()
    }
  }

  private listenForCallback(
    state: string,
    signal: AbortSignal,
    onListening: () => void,
    onListenError: (error: Error) => void,
  ): Promise<{ code: string, reply: (ok: boolean, authorized: boolean) => void }> {
    return new Promise((resolve, reject) => {
      let settled = false
      const fail = (error: unknown): void => {
        const err = error instanceof Error ? error : new Error(String(error))
        if (!settled) {
          settled = true
          reject(err)
        }
      }
      const server = createServer((req: IncomingMessage, res: ServerResponse) => {
        try {
          const requestUrl = new URL(req.url ?? '/', CALLBACK_URI)
          if (requestUrl.pathname !== CALLBACK_PATH) {
            res.writeHead(404, { 'content-type': 'text/plain' })
            res.end('not found')
            return
          }
          const oauthError = requestUrl.searchParams.get('error')
          if (oauthError !== null && oauthError.length > 0) {
            if (!res.writableEnded) {
              res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
              res.end(html(false))
            }
            const description = requestUrl.searchParams.get('error_description')
            fail(new Error(
              description !== null && description.length > 0 ? `${oauthError}: ${description}` : oauthError,
            ))
            return
          }
          const code = requestUrl.searchParams.get('code')
          const returnedState = requestUrl.searchParams.get('state')
          if (code === null || code.length === 0 || returnedState !== state) {
            if (!res.writableEnded) {
              res.writeHead(404, { 'content-type': 'text/plain' })
              res.end('not found')
            }
            return
          }
          if (settled || this.completing) {
            if (!res.writableEnded) {
              res.writeHead(409, { 'content-type': 'text/plain' })
              res.end('already handled')
            }
            return
          }
          settled = true
          resolve({
            code,
            reply: (ok: boolean, authorized: boolean) => {
              if (res.writableEnded) return
              res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' })
              res.end(html(ok, authorized))
            },
          })
        } catch (error: unknown) {
          fail(error)
        }
      })
      this.callbackServer = server
      const onAbort = (): void => {
        void this.stopCallbackServer()
        fail(signal.reason instanceof Error ? signal.reason : new Error('login cancelled'))
      }
      signal.addEventListener('abort', onAbort, { once: true })
      server.once('error', (error: Error) => {
        onListenError(error)
        fail(error)
      })
      server.listen(CALLBACK_PORT, '127.0.0.1', onListening)
    })
  }

  private async stopCallbackServer(): Promise<void> {
    const server = this.callbackServer
    this.callbackServer = undefined
    if (server === undefined) return
    await new Promise<void>(resolve => {
      server.close(() => resolve())
    })
  }

  private cachedAdvanced?: AdvancedSettings
  private cachedQuotas?: { timestamp: number, data: Record<string, AccountQuotaSummary> }
  private roundRobinCursor = 0

  async getAdvancedSettings(): Promise<AdvancedSettings> {
    if (this.cachedAdvanced) return this.cachedAdvanced
    this.cachedAdvanced = await this.store.getAdvanced()
    return this.cachedAdvanced
  }

  async saveAdvancedSettings(settings: Partial<AdvancedSettings>): Promise<AdvancedSettings> {
    // Only for the log line; a failed read must not fail the save.
    const before = (this.cachedAdvanced ?? await this.store.getAdvanced().catch(() => undefined))?.enabledModels ?? []
    const saved = await this.store.setAdvanced(settings)
    const after = saved.enabledModels ?? []
    if (before.join(',') !== after.join(',')) {
      // The API server refuses every model that is not in this list, so a change here can stop a client.
      console.info(`[dsh-antigravity-oauth] enabled models changed: ${before.join(', ') || '(none)'} -> ${after.join(', ') || '(none)'}`)
    }
    this.cachedAdvanced = saved
    return saved
  }

  async retrieveAllQuotas(options?: { force?: boolean }): Promise<Record<string, AccountQuotaSummary>> {
    if (options?.force !== true && this.cachedQuotas && Date.now() - this.cachedQuotas.timestamp < 60_000) {
      return this.cachedQuotas.data
    }
    const accounts = (await this.store.list()).filter(account => account.disabled !== true)
    const result: Record<string, AccountQuotaSummary> = {}
    await Promise.all(accounts.map(async account => {
      try {
        let access = account.access
        if (account.expires <= Date.now() + 60_000) {
          const refreshed = await refreshAccessToken(account, this.fetchImpl)
          await this.store.update(account.id, {
            access: refreshed.access,
            refresh: refreshed.refresh,
            expires: refreshed.expires,
          })
          access = refreshed.access
        }
        const body = JSON.stringify({ project: account.projectId || 'aicode-consumers' })
        let data: unknown
        for (const endpoint of CCA_ENDPOINTS) {
          try {
            const resp = await this.fetchImpl(`${endpoint}${QUOTA_SUMMARY_PATH}`, {
              method: 'POST',
              headers: {
                Authorization: `Bearer ${access}`,
                'Content-Type': 'application/json',
                'User-Agent': antigravityUserAgent(),
              },
              body,
              signal: AbortSignal.timeout(5000),
            })
            if (resp.ok) {
              data = await resp.json()
              break
            }
          } catch {
            /* try next endpoint */
          }
        }
        if (data && typeof data === 'object' && 'groups' in data && Array.isArray((data as { groups: unknown }).groups)) {
          const rawGroups = (data as { groups: unknown[] }).groups
          const groups: QuotaGroup[] = rawGroups.map((g: any) => ({
            displayName: typeof g.displayName === 'string' ? g.displayName : '',
            description: typeof g.description === 'string' ? g.description : undefined,
            buckets: Array.isArray(g.buckets) ? g.buckets.map((b: any) => ({
              bucketId: String(b.bucketId ?? ''),
              displayName: typeof b.displayName === 'string' ? b.displayName : undefined,
              window: String(b.window ?? ''),
              remainingFraction: typeof b.remainingFraction === 'number' ? b.remainingFraction : 1,
              resetTime: typeof b.resetTime === 'string' ? b.resetTime : undefined,
              description: typeof b.description === 'string' ? b.description : undefined,
            })) : [],
          }))
          result[account.id] = { accountId: account.id, email: account.email, ok: true, groups }
        } else {
          result[account.id] = { accountId: account.id, email: account.email, ok: false, error: 'Quota response invalid' }
        }
      } catch (err: unknown) {
        result[account.id] = { accountId: account.id, email: account.email, ok: false, error: safeMessage(err) }
      }
    }))
    this.cachedQuotas = { timestamp: Date.now(), data: result }
    return result
  }

  private availableModelsCache?: { models: ModelCatalogItem[]; fetchedAt: number }
  private availableModelsFailedAt = 0
  private availableModelsInflight?: Promise<ModelCatalogItem[]>

  /**
   * The model picker calls this often. A failed upstream fetch backs off for a minute, and
   * concurrent callers share one fetch, so a flaky upstream never stalls every model lookup.
   */
  async getAvailableModels(): Promise<ModelCatalogItem[]> {
    const now = Date.now()
    const fallback = (): ModelCatalogItem[] => this.availableModelsCache?.models ?? [...DEFAULT_CATALOG_MODELS]
    if (this.availableModelsCache && now - this.availableModelsCache.fetchedAt < 300_000) {
      return this.availableModelsCache.models
    }
    if (now - this.availableModelsFailedAt < 60_000) return fallback()
    this.availableModelsInflight ??= (async () => {
      try {
        const fetched = await this.fetchAvailableModelsFromUpstream().catch(() => null)
        if (fetched && fetched.length > 0) {
          this.availableModelsCache = { models: fetched, fetchedAt: Date.now() }
          return fetched
        }
        this.availableModelsFailedAt = Date.now()
        return fallback()
      } finally {
        this.availableModelsInflight = undefined
      }
    })()
    return this.availableModelsInflight
  }

  private async fetchAvailableModelsFromUpstream(): Promise<ModelCatalogItem[] | null> {
    const current = await this.store.active()
    const active = current !== undefined && isUsable(current) && current.projectId !== undefined
      ? current
      : (await this.store.list()).find(account => isUsable(account) && account.projectId !== undefined)
    if (!active) return null
    let access = active.access
    if (Date.now() >= active.expires - 30_000) {
      try {
        const refreshed = await refreshAccessToken(active, this.fetchImpl)
        await this.store.update(active.id, {
          access: refreshed.access,
          refresh: refreshed.refresh,
          expires: refreshed.expires,
        })
        access = refreshed.access
      } catch {}
    }
    const body = JSON.stringify({ project: active.projectId || 'aicode-consumers' })
    let data: any = null
    for (const endpoint of CCA_ENDPOINTS) {
      try {
        const resp = await this.fetchImpl(`${endpoint}${FETCH_AVAILABLE_MODELS_PATH}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${access}`,
            'Content-Type': 'application/json',
            'User-Agent': antigravityUserAgent(),
          },
          body,
          signal: AbortSignal.timeout(5000),
        })
        if (resp.ok) {
          data = await resp.json()
          break
        }
      } catch {}
    }
    if (!data || typeof data !== 'object') return null
    const rawModels = typeof data.models === 'object' && data.models !== null ? data.models : {}
    const list: ModelCatalogItem[] = []

    // Ensure default gemini-3.8-flash entry
    list.push({
      id: 'gemini-3.8-flash',
      name: 'Gemini 3.8 Flash',
      contextWindow: 1_048_576,
      maxTokens: 65_536,
      supportsImages: true,
      supportsThinking: true,
    })

    for (const [id, info] of Object.entries(rawModels)) {
      if (!info || typeof info !== 'object') continue
      const rec = info as any
      if (rec.isInternal || id.startsWith('chat_') || id.startsWith('tab_')) continue
      if (id === 'gemini-3.8-flash' || list.some(m => m.id === id)) continue
      const contextWindow = Number(rec.maxTokens ?? rec.inputTokenLimit ?? rec.contextWindow) || 1048576
      const maxTokens = Number(rec.maxOutputTokens ?? rec.outputTokenLimit) || 65536
      list.push({
        id,
        name: typeof rec.displayName === 'string' && rec.displayName.length > 0 ? rec.displayName : id,
        description: typeof rec.description === 'string' ? rec.description : undefined,
        contextWindow,
        maxTokens,
        supportsImages: Boolean(rec.supportsImages),
        supportsThinking: Boolean(rec.supportsThinking),
        thinkingBudget: typeof rec.thinkingBudget === 'number' ? rec.thinkingBudget : undefined,
      })
    }
    return list
  }
}

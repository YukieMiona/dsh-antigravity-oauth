import { agyAccountHome, listAgyAccounts } from './agy/accounts.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import {
  ACCOUNT_QUOTAS_PATH,
  ADVANCED_SETTINGS_PATH,
  API_SERVER_PATH,
  ACCOUNT_REMOVE_PATH,
  ACCOUNT_SWITCH_PATH,
  ACCOUNT_SET_ENABLED_PATH,
  ACCOUNT_TOGGLE_ARGON_PATH,
  AUTH_COMPLETE_PATH,
  AUTH_LOGIN_PATH,
  AUTH_LOGOUT_PATH,
  AUTH_STATUS_PATH,
  AVAILABLE_MODELS_PATH,
  MANAGER_SETTINGS_PATH,
  MANAGER_TEST_PATH,
  WEB2API_SETTINGS_PATH,
  WEB2API_TEST_PATH,
} from './ids.ts'
import { isSafeAuthUrl, safeMessage } from './redact.ts'
import type { AntigravitySession } from './session.ts'
import { NETWORK_PATH } from './network.ts'
import { probeBridge } from './manager/probe.ts'
import { checkAgy } from './agy/run.ts'
import { normalizeBaseUrl, viewOf } from './manager/store.ts'

function trustedRequest(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') return false
  if (req.headers['sec-fetch-site'] === 'cross-site') return false
  const host = req.headers.host
  if (host === undefined) return false
  const origin = req.headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === new URL(`http://${host}`).host
  } catch {
    return false
  }
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 4096) throw new Error('request body too large')
    chunks.push(chunk as Buffer)
  }
  if (chunks.length === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
}

function codeFrom(value: unknown): string {
  if (typeof value !== 'object' || value === null) throw new Error('expected a JSON object')
  if ('code' in value && typeof value.code === 'string') return value.code
  if ('url' in value && typeof value.url === 'string') return value.url
  if ('value' in value && typeof value.value === 'string') return value.value
  throw new Error('expected { "code": "..." } or { "url": "..." }')
}

export interface AuthRouteOptions {
  onAuthChanged?: () => void | Promise<void>
}

export function registerAntigravityAuthRoutes(
  ctx: Context,
  session: AntigravitySession,
  options: AuthRouteOptions = {},
): void {
  const notify = async (): Promise<void> => {
    await options.onAuthChanged?.()
  }
  ctx.effect(() => {
    const routes = [
      ctx.webServer.register({
        kind: 'exact', path: NETWORK_PATH,
        handler: async (req, res) => {
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            if (req.method === 'GET') return json(res, 200, await session.network.snapshot())
            const hostname = new URL(`http://${req.headers.host}`).hostname
            if (!['127.0.0.1', 'localhost', '[::1]'].includes(hostname)) return json(res, 403, { error: 'forbidden' })
            if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
            if (req.headers['content-type']?.split(';')[0] !== 'application/json') return json(res, 415, { error: 'application/json required' })
            await session.network.save(await readJson(req))
            json(res, 200, await session.network.snapshot())
          } catch (error) { json(res, 400, { error: safeMessage(error) }) }
        },
      }),
      ctx.webServer.register({
        kind: 'exact', path: WEB2API_SETTINGS_PATH,
        handler: async (req, res) => {
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            if (req.method === 'GET') {
              return json(res, 200, await session.web2api.read())
            }
            if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
            if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
              return json(res, 415, { error: 'application/json required' })
            }
            const saved = await session.web2api.save(await readJson(req))
            await notify()
            json(res, 200, saved)
          } catch (error) {
            json(res, 400, { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact', path: WEB2API_TEST_PATH,
        handler: async (req, res) => {
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          try {
            const body = await readJson(req)
            const result = await session.web2api.testConnection(body as Record<string, unknown>)
            json(res, 200, result)
          } catch (error) {
            json(res, 400, { error: safeMessage(error) })
          }
        },
      }),
      ...(['cancel', 'retry'] as const).map(action => ctx.webServer.register({
        kind: 'exact', path: `/plugins/dsh-antigravity-oauth/auth/${action}`,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            if (action === 'cancel') await session.cancel()
            else await session.retryEligibility()
            await notify()
            json(res, 200, { ok: true, account: await session.snapshot() })
          } catch (error) { json(res, 500, { error: safeMessage(error) }) }
        },
      })),
      ctx.webServer.register({
        kind: 'exact',
        path: AUTH_STATUS_PATH,
        handler: async (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          json(res, 200, await session.snapshot())
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: AUTH_LOGIN_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const challenge = await session.signIn()
            if (!isSafeAuthUrl(challenge.url)) throw new Error('authorization URL is outside Google accounts')
            json(res, 200, challenge)
            void session.waitUntilSettled().then(async () => {
              await notify()
            })
          } catch (error: unknown) {
            json(res, 500, { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: AUTH_COMPLETE_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const account = await session.complete(codeFrom(await readJson(req)))
            await notify()
            json(res, 200, { ok: true, account })
          } catch (error: unknown) {
            json(res, 500, { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: ACCOUNT_SWITCH_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const body = await readJson(req)
            const id = typeof (body as Record<string, unknown>).id === 'string'
              ? (body as Record<string, unknown>).id as string
              : ''
            if (id.length === 0) throw new Error('expected { "id": "..." }')
            await session.switchAccount(id)
            await notify()
            json(res, 200, { ok: true, account: await session.snapshot() })
          } catch (error) { json(res, 400, { error: safeMessage(error) }) }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: ACCOUNT_REMOVE_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const body = await readJson(req)
            const id = typeof (body as Record<string, unknown>).id === 'string'
              ? (body as Record<string, unknown>).id as string
              : ''
            if (id.length === 0) throw new Error('expected { "id": "..." }')
            await session.removeAccount(id)
            await notify()
            json(res, 200, { ok: true, account: await session.snapshot() })
          } catch (error) { json(res, 400, { error: safeMessage(error) }) }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: ACCOUNT_SET_ENABLED_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const body = await readJson(req) as Record<string, unknown>
            if (typeof body.id !== 'string' || body.id.length === 0 || typeof body.enabled !== 'boolean') {
              throw new Error('expected { "id": "...", "enabled": true | false }')
            }
            const account = await session.setAccountEnabled(body.id, body.enabled)
            await notify()
            json(res, 200, { ok: true, account })
          } catch (error) { json(res, 400, { error: safeMessage(error) }) }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: ACCOUNT_TOGGLE_ARGON_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const body = await readJson(req)
            const id = typeof (body as Record<string, unknown>).id === 'string'
              ? (body as Record<string, unknown>).id as string
              : ''
            if (id.length === 0) throw new Error('expected { "id": "..." }')
            const acc = await session.store.get(id)
            if (!acc) throw new Error('account not found')
            const nextVal = acc.hasArgon !== true
            await session.store.update(id, { hasArgon: nextVal })
            await notify()
            json(res, 200, { ok: true, hasArgon: nextVal, account: await session.snapshot() })
          } catch (error) { json(res, 400, { error: safeMessage(error) }) }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: MANAGER_SETTINGS_PATH,
        handler: async (req, res) => {
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const withAccounts = async (view: ReturnType<typeof viewOf>) => ({ ...view, agyAccounts: await listAgyAccounts(String(session.store?.filename)) })
            if (req.method === 'GET') return json(res, 200, await withAccounts(viewOf(await session.manager.read())))
            if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
            if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
              return json(res, 415, { error: 'application/json required' })
            }
            const saved = await session.manager.save(await readJson(req))
            // The model route depends on the bridge switch, so refresh it before answering.
            await notify()
            json(res, 200, await withAccounts(viewOf(saved)))
          } catch (error) {
            json(res, 400, { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: MANAGER_TEST_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const body = await readJson(req) as Record<string, unknown>
            const stored = await session.manager.read()
            const baseUrl = body.baseUrl === undefined ? stored.baseUrl : normalizeBaseUrl(body.baseUrl)
            // An empty key field in the UI means "use the saved key", so the key never has to round-trip.
            const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0 ? body.apiKey.trim() : stored.apiKey
            // Gateway and agy checks are independent; run them side by side.
            const [bridge, agy] = await Promise.all([probeBridge({ baseUrl, apiKey }), checkAgy(stored.agyPath, 30_000, agyAccountHome(String(session.store?.filename), stored.agyAccount))])
            json(res, 200, { ...bridge, agy })
          } catch (error) {
            json(res, 400, { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: ACCOUNT_QUOTAS_PATH,
        handler: async (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const quotas = await session.retrieveAllQuotas()
            json(res, 200, { ok: true, quotas })
          } catch (error: unknown) {
            json(res, 500, { error: safeMessage(error) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: ADVANCED_SETTINGS_PATH,
        handler: async (req, res) => {
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (req.method === 'GET') {
            try {
              const settings = await session.getAdvancedSettings()
              json(res, 200, { ok: true, settings })
            } catch (err: unknown) {
              json(res, 500, { error: safeMessage(err) })
            }
            return
          }
          if (req.method === 'POST') {
            try {
              const body = await readJson(req)
              const settings = await session.saveAdvancedSettings(body as any)
              await notify()
              json(res, 200, { ok: true, settings })
            } catch (err: unknown) {
              json(res, 500, { error: safeMessage(err) })
            }
            return
          }
          json(res, 405, { error: 'method not allowed' })
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: API_SERVER_PATH,
        handler: async (req, res) => {
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          if (req.method === 'GET') {
            try {
              const settings = await session.apiServerStore.read()
              const status = session.apiServer.getStatus()
              json(res, 200, { ok: true, settings, status })
            } catch (err: unknown) {
              json(res, 500, { error: safeMessage(err) })
            }
            return
          }
          if (req.method === 'POST') {
            try {
              const body = await readJson(req)
              const settings = await session.apiServerStore.save(body)
              const status = await session.apiServer.start()
              json(res, 200, { ok: true, settings, status })
            } catch (err: unknown) {
              json(res, 500, { error: safeMessage(err) })
            }
            return
          }
          json(res, 405, { error: 'method not allowed' })
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: AVAILABLE_MODELS_PATH,
        handler: async (req, res) => {
          if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            const models = await session.getAvailableModels()
            json(res, 200, { ok: true, models })
          } catch (err: unknown) {
            json(res, 500, { error: safeMessage(err) })
          }
        },
      }),
      ctx.webServer.register({
        kind: 'exact',
        path: AUTH_LOGOUT_PATH,
        handler: async (req, res) => {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
          if (!trustedRequest(req)) return json(res, 403, { error: 'forbidden' })
          try {
            await session.signOut()
            await notify()
            json(res, 200, { ok: true })
          } catch (error: unknown) {
            json(res, 500, { error: safeMessage(error) })
          }
        },
      }),
    ]
    return async () => {
      for (const dispose of routes) dispose()
      await session.dispose()
    }
  }, 'dsh-antigravity-oauth: Web OAuth routes')
}

// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ManagerTab } from '../src/client/tabs/ManagerTab.tsx'
import { en, type AntigravityKey } from '../src/client/locales.ts'

describe('ManagerTab', () => {
  let root: Root | undefined
  afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = '' })
  const t = (key: AntigravityKey, params?: Record<string, unknown>) =>
    String(en[key]).replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name] ?? ''))

  async function mount(props: Partial<Parameters<typeof ManagerTab>[0]>) {
    const host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
    const full = {
      t,
      settings: { route: 'direct' as const, enabled: false, agyPath: '/root/.local/bin/agy', agyTitles: true, agyPromptRewrite: false, agyPromptRewriteRules: 0, agyAccount: '', baseUrl: 'http://127.0.0.1:8045/v1', hasApiKey: true, apiKeyHint: '…4e5f' },
      enabledModels: ['gemini-3.8-flash', 'gemini-3.7-flash'],
      save: vi.fn(async () => ({ route: 'gateway' as const, enabled: true, agyPath: '/root/.local/bin/agy', agyTitles: true, agyPromptRewrite: false, agyPromptRewriteRules: 0, agyAccount: '', baseUrl: 'http://127.0.0.1:8045/v1', hasApiKey: true, apiKeyHint: '…4e5f' })),
      test: vi.fn(async () => ({
        ok: true, latencyMs: 42, gatewayUp: true,
        models: ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium', 'gemini-3.8-flash-high'],
        agy: { installed: true, signedIn: true, models: ['gemini-3.8-flash-low', 'claude-sonnet-4-6'], version: '1.5.9', quota: { weekly: 0.979, fiveHour: 0.99 } },
      })),
      ...props,
    }
    await act(async () => { root!.render(createElement(ManagerTab, full)) })
    return { host, props: full }
  }

  it('probes on open, warns about models the gateway lacks, and never shows the saved key', async () => {
    const { host, props } = await mount({})
    expect(props.test).toHaveBeenCalledOnce()
    const warning = host.querySelector('.dsh-agy-callout.is-warn')?.textContent ?? ''
    expect(warning).toContain('gemini-3.7-flash')
    expect(warning).not.toContain('gemini-3.8-flash')
    expect(host.textContent).toContain('…4e5f')
    expect(host.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('')
  })

  it('switches route immediately and sends a typed key only when present', async () => {
    const { host, props } = await mount({})
    const gateway = host.querySelector<HTMLInputElement>('input[name="agy-route"][value="gateway"]')!
    expect(host.querySelector<HTMLInputElement>('input[name="agy-route"][value="direct"]')!.checked).toBe(true)
    expect(gateway.closest('label')?.textContent).toContain(en.routeGatewayDesc)
    await act(async () => { gateway.click() })
    expect(props.save).toHaveBeenLastCalledWith({ route: 'gateway' })
    const save = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === en.bridgeSave)!
    await act(async () => { save.click() })
    expect(props.save).toHaveBeenLastCalledWith({ baseUrl: 'http://127.0.0.1:8045/v1' })
  })
  it('offers the official CLI route and shows its sign-in state', async () => {
    const { host, props } = await mount({})
    expect(host.textContent).toContain(`${t('agySignedIn', { count: 2 })} · v1.5.9 · ${t('agyQuota', { weekly: 98, fiveHour: 99 })}`)
    expect(host.textContent).not.toContain('release line')
    const agy = host.querySelector<HTMLInputElement>('input[name="agy-route"][value="agy"]')!
    expect(agy.closest('label')?.textContent).toContain(en.routeAgy)
    await act(async () => { agy.click() })
    expect(props.save).toHaveBeenLastCalledWith({ route: 'agy' })
  })
  it('shows the session-title switch on the official CLI route only', async () => {
    const { host: direct } = await mount({})
    expect(direct.textContent).not.toContain(en.agyTitles)
    act(() => root?.unmount()); document.body.innerHTML = ''
    const { host, props } = await mount({ settings: { route: 'agy', enabled: false, agyPath: '/root/.local/bin/agy', agyTitles: true, agyPromptRewrite: false, agyPromptRewriteRules: 0, agyAccount: '', baseUrl: '', hasApiKey: false, apiKeyHint: '' } })
    const toggle = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find(i => i.closest('label')?.textContent?.includes(en.agyTitles))!
    expect(toggle.checked).toBe(true)
    await act(async () => { toggle.click() })
    expect(props.save).toHaveBeenLastCalledWith({ agyTitles: false })
  })
  it('shows the prompt rewrite switch on the official CLI route and saves it', async () => {
    const { host, props } = await mount({ settings: { route: 'agy', enabled: false, agyPath: '/root/.local/bin/agy', agyTitles: true, agyPromptRewrite: false, agyPromptRewriteRules: 2, agyAccount: '', baseUrl: '', hasApiKey: false, apiKeyHint: '' } })
    const toggle = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find(i => i.closest('label')?.textContent?.includes(en.agyPromptRewrite))!
    expect(toggle.checked).toBe(false)
    expect(toggle.closest('label')?.textContent).toContain(': 2.')
    await act(async () => { toggle.click() })
    expect(props.save).toHaveBeenLastCalledWith({ agyPromptRewrite: true })
  })
  it('lists the agy accounts on the official CLI route and saves the selected one', async () => {
    const { host, props } = await mount({ settings: { route: 'agy', enabled: false, agyPath: '/root/.local/bin/agy', agyTitles: true, agyPromptRewrite: false, agyPromptRewriteRules: 0, agyAccount: '', agyAccounts: [{ name: '', signedIn: true }, { name: 'second', signedIn: false }], baseUrl: '', hasApiKey: false, apiKeyHint: '' } })
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en.agyAccount}"]`)!
    expect(Array.from(select.options).map(o => o.textContent)).toEqual([en.agyAccountDefault, `second (${en.agyAccountSignedOut})`])
    await act(async () => {
      select.value = 'second'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(props.save).toHaveBeenLastCalledWith({ agyAccount: 'second' })
  })
  it('flags an agy version outside the tested release line', async () => {
    const { host } = await mount({
      test: vi.fn(async () => ({ ok: false, latencyMs: 0, models: [], gatewayUp: false, agy: { installed: true, signedIn: true, models: ['gemini-3.8-flash-low'], version: '1.6.0' } })),
    })
    expect(host.textContent).toContain(t('agyUntested', { version: '1.6.0', tested: '1.5' }))
  })
})

import { useEffect, useRef, useState } from 'react'
import type { AntigravityKey } from '../locales.ts'
import type { ManagerSettingsView, RouteKind } from '../../manager/store.ts'
import type { BridgeProbeResult } from '../../manager/probe.ts'
import { REASONING_EFFORTS, routeChatModel } from '../../models.ts'
import { AGY_TESTED_LINE, isTestedAgyVersion } from '../../agy/version.ts'

export type BridgePatch = { route?: RouteKind, enabled?: boolean, baseUrl?: string, apiKey?: string, agyTitles?: boolean, agyPromptRewrite?: boolean, agyAccount?: string }

export interface ManagerTabProps {
  t: (key: AntigravityKey, params?: Record<string, unknown>) => string
  settings?: ManagerSettingsView
  /** Public model ids enabled on the Advanced tab; used to warn about models the gateway lacks. */
  enabledModels: readonly string[]
  save: (patch: BridgePatch) => Promise<ManagerSettingsView>
  test: (target: { baseUrl: string, apiKey?: string }) => Promise<BridgeProbeResult>
}

type Feedback = { ok: boolean, msg: string } | null

function hostOf(url: string): string {
  try { return new URL(url).host } catch { return url }
}

function HealthTile({ name, up, detail }: { name: string, up?: boolean, detail: string }) {
  const dot = up === undefined ? '' : up ? 'is-signed-in' : 'is-error'
  return (
    <div className="dsh-agy-health-tile">
      <span className="dsh-agy-health-name"><span className={'dsh-agy-dot ' + dot} />{name}</span>
      <span className="dsh-agy-health-detail">{detail}</span>
    </div>
  )
}

export function ManagerTab({ t, settings, enabledModels, save, test }: ManagerTabProps) {
  const [baseUrl, setBaseUrl] = useState(settings?.baseUrl ?? '')
  const [apiKey, setApiKey] = useState('')
  const [reveal, setReveal] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [probe, setProbe] = useState<BridgeProbeResult>()
  const [feedback, setFeedback] = useState<Feedback>(null)
  const probedOnce = useRef(false)

  useEffect(() => {
    if (settings !== undefined) setBaseUrl(settings.baseUrl)
  }, [settings?.baseUrl])

  const runTest = async (quiet = false): Promise<void> => {
    setTesting(true)
    if (!quiet) setFeedback(null)
    try {
      const result = await test({ baseUrl: baseUrl.trim(), ...apiKey.trim() ? { apiKey: apiKey.trim() } : {} })
      setProbe(result)
      if (!quiet) {
        setFeedback(result.ok
          ? { ok: true, msg: t('bridgeConnected', { latency: result.latencyMs, count: result.models.length }) }
          : { ok: false, msg: t('bridgeFailed', { error: result.error ?? t('unknownError') }) })
      }
    } catch (error) {
      if (!quiet) setFeedback({ ok: false, msg: t('bridgeFailed', { error: error instanceof Error ? error.message : t('unknownError') }) })
    } finally {
      setTesting(false)
    }
  }

  // A loopback health check is cheap, so show live status as soon as the tab opens.
  useEffect(() => {
    if (settings === undefined || probedOnce.current) return
    probedOnce.current = true
    void runTest(true)
  }, [settings])

  const persist = async (patch: BridgePatch): Promise<void> => {
    setSaving(true)
    setFeedback(null)
    try {
      await save(patch)
      setApiKey('')
      setFeedback({ ok: true, msg: t('bridgeSaved') })
    } catch (error) {
      setFeedback({ ok: false, msg: error instanceof Error ? error.message : t('saveFailed') })
    } finally {
      setSaving(false)
    }
  }

  if (settings === undefined) return null
  const busy = saving || testing
  const route: RouteKind = settings.route ?? (settings.enabled ? 'gateway' : 'direct')
  const enabled = route === 'gateway'
  const agy = probe?.agy
  // The bridge sends the effort-specific wire id, so every effort's id must exist on the gateway.
  const offered = new Set(probe?.models ?? [])
  const missing = probe?.ok
    ? enabledModels.filter(id => REASONING_EFFORTS.some(effort => !offered.has(routeChatModel(id, effort))))
    : []

  return (
    <div className="dsh-agy-stack">
      <div className="dsh-agy-card">
        <fieldset className="dsh-agy-fieldset" disabled={busy}>
          <legend className="dsh-agy-section-text">
            <span className="dsh-agy-section-title">{t('routeTitle')}</span>
            <span className="dsh-agy-section-desc">{t('routeDesc')}</span>
          </legend>
          <div className="dsh-agy-option-list">
            {([
              ['direct', 'routeDirect', 'routeDirectDesc'],
              ['gateway', 'routeBridge', 'routeGatewayDesc'],
              ['agy', 'routeAgy', 'routeAgyDesc'],
            ] as const).map(([value, label, desc]) => {
              const selected = value === route
              return (
                <label key={value} className={'dsh-agy-option ' + (selected ? 'is-active' : '')}>
                  <input
                    type="radio"
                    name="agy-route"
                    value={value}
                    checked={selected}
                    onChange={() => { void persist({ route: value }) }}
                  />
                  <span className="dsh-agy-option-text">
                    <span className="dsh-agy-option-name">{t(label)}</span>
                    <span className="dsh-agy-option-desc">{t(desc)}</span>
                  </span>
                  {selected && value === 'gateway' && settings.baseUrl.length > 0 ? (
                    <span className={'dsh-agy-pill ' + (probe?.ok === false ? 'is-error' : 'is-success')}>{hostOf(settings.baseUrl)}</span>
                  ) : <span />}
                </label>
              )
            })}
          </div>
        </fieldset>
        <div className="dsh-agy-health">
          <HealthTile
            name={t('bridgeGateway')}
            up={probe === undefined || settings.baseUrl.length === 0 ? undefined : probe.gatewayUp}
            detail={settings.baseUrl.length === 0
              ? t('gatewayNotSet')
              : probe === undefined
              ? (testing ? t('bridgeTesting') : t('bridgeNotTested'))
              : probe.ok
                ? `${t('bridgeUp')} · ${probe.latencyMs} ms · ${probe.models.length} models`
                : probe.gatewayUp ? (probe.error ?? t('bridgeDown')) : t('bridgeDown')}
          />
          <HealthTile
            name={t('agyTile')}
            up={agy === undefined ? undefined : agy.signedIn}
            detail={agy === undefined
              ? (testing ? t('bridgeTesting') : t('bridgeNotTested'))
              : agy.signedIn
                ? [
                    t('agySignedIn', { count: agy.models.length }),
                    ...agy.version === undefined ? [] : [`v${agy.version}`],
                    ...agy.quota?.weekly === undefined || agy.quota.fiveHour === undefined ? [] : [t('agyQuota', {
                      weekly: Math.round(agy.quota.weekly * 100),
                      fiveHour: Math.round(agy.quota.fiveHour * 100),
                    })],
                  ].join(' · ')
                : agy.installed ? t('agyNotSignedIn') : t('agyNotInstalled')}
          />
        </div>
        {route === 'agy' ? (
          <label className="dsh-agy-field">
            <span className="dsh-agy-control-label">{t('agyAccount')}</span>
            <select
              className="dsh-agy-select"
              aria-label={t('agyAccount')}
              value={settings.agyAccount ?? ''}
              disabled={busy}
              onChange={event => { void persist({ agyAccount: event.target.value }) }}
            >
              {(settings.agyAccounts ?? [{ name: settings.agyAccount ?? '', signedIn: true }]).map(account => (
                <option key={account.name} value={account.name}>
                  {(account.name === '' ? t('agyAccountDefault') : account.name) + (account.signedIn ? '' : ` (${t('agyAccountSignedOut')})`)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {route === 'agy' ? (
          <label className="dsh-agy-option">
            <input
              type="checkbox"
              checked={settings.agyTitles !== false}
              disabled={busy}
              onChange={event => { void persist({ agyTitles: event.target.checked }) }}
            />
            <span className="dsh-agy-option-text">
              <span className="dsh-agy-option-name">{t('agyTitles')}</span>
              <span className="dsh-agy-option-desc">{t('agyTitlesDesc')}</span>
            </span>
          </label>
        ) : null}
        {route === 'agy' ? (
          <label className="dsh-agy-option">
            <input
              type="checkbox"
              checked={settings.agyPromptRewrite === true}
              disabled={busy}
              onChange={event => { void persist({ agyPromptRewrite: event.target.checked }) }}
            />
            <span className="dsh-agy-option-text">
              <span className="dsh-agy-option-name">{t('agyPromptRewrite')}</span>
              <span className="dsh-agy-option-desc">{t('agyPromptRewriteDesc', { count: settings.agyPromptRewriteRules ?? 0 })}</span>
            </span>
          </label>
        ) : null}
        {agy?.version !== undefined && !isTestedAgyVersion(agy.version) ? (
          <p className="dsh-agy-callout is-warn" role="status">{t('agyUntested', { version: agy.version, tested: AGY_TESTED_LINE })}</p>
        ) : null}
        {missing.length > 0 ? (
          <p className="dsh-agy-callout is-warn" role="status">{t('bridgeModelsMissing', { models: missing.join(', ') })}</p>
        ) : null}
      </div>

      <div className="dsh-agy-card">
        <div className="dsh-agy-section-text">
          <p className="dsh-agy-section-title">{t('bridgeTitle')}</p>
          <p className="dsh-agy-section-desc">{t('bridgeHelp')}</p>
        </div>

        <label className="dsh-agy-field">
          <span className="dsh-agy-control-label">{t('bridgeBaseUrl')}</span>
          <input
            type="text"
            className="dsh-agy-input dsh-agy-mono"
            placeholder="http://127.0.0.1:8000/v1"
            value={baseUrl}
            disabled={busy}
            spellCheck={false}
            onChange={e => setBaseUrl(e.target.value)}
          />
        </label>

        <div className="dsh-agy-field">
          <label className="dsh-agy-field">
            <span className="dsh-agy-control-label">{t('bridgeApiKey')}</span>
            <span className="dsh-agy-input-row">
              <input
                type={reveal ? 'text' : 'password'}
                className="dsh-agy-input dsh-agy-mono"
                placeholder={settings.hasApiKey ? '••••••••' : 'sk-…'}
                value={apiKey}
                disabled={busy}
                autoComplete="off"
                spellCheck={false}
                onChange={e => setApiKey(e.target.value)}
              />
              <button
                type="button"
                className="dsh-agy-btn dsh-agy-btn-secondary dsh-agy-btn-compact"
                aria-pressed={reveal}
                disabled={apiKey.length === 0}
                onClick={() => setReveal(!reveal)}
              >
                {reveal ? t('bridgeHide') : t('bridgeReveal')}
              </button>
            </span>
          </label>
          <span className="dsh-agy-hint">
            {settings.hasApiKey ? t('bridgeApiKeySaved', { hint: settings.apiKeyHint }) : t('bridgeApiKeyNone')}
            {settings.hasApiKey ? (
              <>
                {' '}
                <button type="button" className="dsh-agy-link dsh-agy-link-btn" disabled={busy} onClick={() => { void persist({ apiKey: '' }) }}>
                  {t('bridgeClearKey')}
                </button>
              </>
            ) : null}
          </span>
        </div>

        <div className="dsh-agy-actions">
          <button
            type="button"
            className="dsh-agy-btn dsh-agy-btn-primary dsh-agy-btn-compact"
            disabled={busy}
            onClick={() => { void persist({ baseUrl: baseUrl.trim(), ...apiKey.trim() ? { apiKey: apiKey.trim() } : {} }) }}
          >
            {saving ? t('working') : t('bridgeSave')}
          </button>
          <button
            type="button"
            className="dsh-agy-btn dsh-agy-btn-secondary dsh-agy-btn-compact"
            disabled={busy || baseUrl.trim().length === 0}
            onClick={() => { void runTest() }}
          >
            {testing ? t('bridgeTesting') : t('bridgeTest')}
          </button>
          {probe?.ok ? (
            <span className="dsh-agy-pills">
              <span className={'dsh-agy-pill ' + (probe.latencyMs < 300 ? 'is-success' : 'is-warn')}>{probe.latencyMs} ms</span>
              <span className="dsh-agy-pill">{probe.models.length} models</span>
            </span>
          ) : null}
        </div>
        {feedback ? (
          <span role={feedback.ok ? 'status' : 'alert'} className={'dsh-agy-feedback ' + (feedback.ok ? 'is-success' : 'is-error')}>
            {feedback.msg}
          </span>
        ) : null}

        <p className="dsh-agy-callout">{t('bridgeCallout')}</p>
      </div>
    </div>
  )
}

import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agyAccountHome, agyAccountsDir, agyTokenFile, ensureAgyAccountDir, listAgyAccounts } from '../src/agy/accounts.ts'
import { agyEnv } from '../src/agy/run.ts'

describe('agy accounts', () => {
  let dir: string | undefined
  afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined })

  it('lists the default account and each account folder with its sign-in state', async () => {
    dir = await mkdtemp(join(tmpdir(), 'agy-accounts-'))
    const auth = join(dir, '.dsh-antigravity-oauth.json')
    const signed = await ensureAgyAccountDir(auth, 'work@example.com')
    await ensureAgyAccountDir(auth, 'spare-2')
    await mkdir(join(signed, '.gemini', 'antigravity-cli'), { recursive: true })
    await writeFile(agyTokenFile(signed), 'token')
    await mkdir(join(agyAccountsDir(auth), '..bad'), { recursive: true })
    const accounts = await listAgyAccounts(auth)
    expect(accounts.slice(1)).toEqual([{ name: 'spare-2', signedIn: false }, { name: 'work@example.com', signedIn: true }])
    expect(accounts[0]!.name).toBe('')
    expect((await stat(signed)).mode & 0o777).toBe(0o700)
  })

  it('maps a name to its HOME, the default account to none, and refuses unsafe names', () => {
    expect(agyAccountHome('/d/.dsh-antigravity-oauth.json', '')).toBeUndefined()
    expect(agyAccountHome('/d/.dsh-antigravity-oauth.json', 'a.b')).toBe('/d/.dsh-antigravity-oauth.agy-accounts/a.b')
    for (const bad of ['../x', 'a/b', '.hidden', '']) {
      if (bad === '') continue
      expect(() => agyAccountHome('/d/x.json', bad)).toThrow()
    }
    expect(agyEnv({ HOME: '/root' }, '/d/h').HOME).toBe('/d/h')
    expect(agyEnv({ HOME: '/root' }).HOME).toBe('/root')
  })
})

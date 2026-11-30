import { access, mkdir, readdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Accounts of the Official CLI route. agy keeps its sign-in under $HOME (`.gemini/antigravity-cli/
 * antigravity-oauth-token`, verified on agy 1.5.20: an empty HOME answers "Please sign in"), so each
 * account is a folder used as HOME for the agy processes the plugin starts. The owner picks the
 * account on the Route tab; the plugin never switches by itself. "" is the default account: the
 * sign-in of the user that runs DSH.
 */
export const AGY_ACCOUNTS_DIRNAME = '.dsh-antigravity-oauth.agy-accounts'
export const AGY_ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9._@+-]{0,63}$/

export interface AgyAccount {
  /** "" for the default account. */
  name: string
  signedIn: boolean
}

/** Folder that holds one HOME folder for each account, next to the plugin's account file. */
export function agyAccountsDir(authFilename: string): string {
  return join(dirname(authFilename), AGY_ACCOUNTS_DIRNAME)
}

/** HOME for an account; undefined for the default account (agy then uses the real HOME). */
export function agyAccountHome(authFilename: string, name: string): string | undefined {
  if (name === '') return undefined
  if (!AGY_ACCOUNT_NAME.test(name)) throw new Error(`invalid agy account name: ${JSON.stringify(name).slice(0, 80)}`)
  return join(agyAccountsDir(authFilename), name)
}

/** The token file agy writes when it is signed in, below a HOME. */
export function agyTokenFile(home: string = homedir()): string {
  return join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token')
}

async function exists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

/** The default account and every account folder, with whether agy is signed in there. No call to Google. */
export async function listAgyAccounts(authFilename: string): Promise<AgyAccount[]> {
  const dir = agyAccountsDir(authFilename)
  const names = (await readdir(dir, { withFileTypes: true }).catch(() => []))
    .filter(entry => entry.isDirectory() && AGY_ACCOUNT_NAME.test(entry.name))
    .map(entry => entry.name)
    .sort()
  return [
    { name: '', signedIn: await exists(agyTokenFile()) },
    ...await Promise.all(names.map(async name => ({ name, signedIn: await exists(agyTokenFile(join(dir, name))) }))),
  ]
}

/** Create the folder of an account (mode 0700); the owner then signs in with scripts/agy-account.sh. */
export async function ensureAgyAccountDir(authFilename: string, name: string): Promise<string> {
  const home = agyAccountHome(authFilename, name)
  if (home === undefined) throw new Error('the default account has no folder of its own')
  await mkdir(home, { recursive: true, mode: 0o700 })
  return home
}

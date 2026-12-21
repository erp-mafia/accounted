/**
 * Where the load test finds the local stack (npm run local:up) and its own
 * files. Everything here is local: the URLs must be loopback, and the files
 * live under .local/load/, which git ignores and npm run local:down deletes.
 */
import fs from 'node:fs'
import path from 'node:path'

export const LOAD_DIR = path.join('.local', 'load')
/** Keys, passwords and the users' ids: secrets of the throwaway stack, never committed. */
export const SECRETS_FILE = path.join(LOAD_DIR, 'secrets.json')
/** Every request the load test and the contract lock make (plan.ts). */
export const PLAN_FILE = path.join(LOAD_DIR, 'plan.json')
/** The contract lock's one recording (contract.ts record). Never re-recorded. */
export const CONTRACT_FILE = path.join(LOAD_DIR, 'contract.json')

export interface LocalStack {
  appUrl: string
  supabaseUrl: string
  databaseUrl: string
  serviceRoleKey: string
  anonKey: string
  /** The seed user local:up created (user B), and its password. */
  seedEmail: string
  seedPassword: string
  /** The simulated company local:up built for user B (--sim). */
  simCompanyId: string
}

function isLoopback(url: string): boolean {
  const host = new URL(url).hostname
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim())
    if (m) out[m[1]] = m[2]
  }
  return out
}

/** The stack of this checkout, refusing anything that is not on this machine. */
export function readLocalStack(repoRoot = process.cwd()): LocalStack {
  const stateFile = path.join(repoRoot, '.local', 'state.json')
  if (!fs.existsSync(stateFile)) throw new Error('no local stack here: run npm run local:up -- --sim first')
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as {
    appUrl: string
    supabaseUrl: string
    email: string
    password: string
    companyId: string
    ports: { db: number }
  }
  const env = readEnvFile(path.join(repoRoot, '.env.development.local'))
  const stack: LocalStack = {
    appUrl: state.appUrl,
    supabaseUrl: state.supabaseUrl,
    databaseUrl: `postgresql://postgres:postgres@127.0.0.1:${state.ports.db}/postgres`,
    serviceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY ?? '',
    anonKey: env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? '',
    seedEmail: state.email,
    seedPassword: state.password,
    simCompanyId: state.companyId,
  }
  for (const url of [stack.appUrl, stack.supabaseUrl, stack.databaseUrl]) {
    if (!isLoopback(url)) throw new Error(`refusing a non-local URL: ${url}`)
  }
  if (!stack.serviceRoleKey || !stack.anonKey) throw new Error('.env.development.local has no Supabase keys')
  return stack
}

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T
}

export function writeJson(file: string, value: unknown, mode = 0o600): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 1) + '\n', { mode })
}

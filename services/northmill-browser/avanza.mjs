import { createHash } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Refusal, MAX_DOWNLOAD } from './policy.mjs'
import { openSite, readDownload, SitePage, optionChecks, sameDeviceLaunchUrl } from './site.mjs'

export { sameDeviceLaunchUrl }

export const AVANZA_LOGIN_URL = 'https://www.avanza.se/logga-in.html'
export const TRANSACTIONS_URL = 'https://www.avanza.se/min-ekonomi/transaktioner.html'
const QR_SELECTOR = 'img.qr-code-image, img[aria-label="BankID QR-kod"]'
// Read-only navigation labels. Anything that trades, transfers or changes settings is never exposed.
const READ_LABEL = /^(?:Min ekonomi|Översikt|Konton|Mina konton|Transaktioner|Visa transaktioner|Visa alla transaktioner|Företag|Byt till företag|Välj konto|Alla konton|Hämta fler)$/i
// Period filter on the transaction list (read-only): the date-range button and its presets.
const PERIOD_LABEL = /^(?:\d{1,2} [a-zåäö]{3,4}\.? \d{4} [–-] \d{1,2} [a-zåäö]{3,4}\.? \d{4}|Från start|Sedan start|Max|Alla datum|Hela perioden|I år|Förra året|Senaste året|Senaste 3 åren|Senaste 5 åren|Senaste 10 åren|Visa|Använd|Tillämpa)$/i
const WRITE_WORDS = /köp|sälj|överför|insättning|uttag|order|flytta|avsluta|ändra|inställningar|logga ut|teckna|öppna konto/i

export function allowedAvanzaUrl(raw) {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password &&
      (url.hostname === 'avanza.se' || url.hostname === 'www.avanza.se') && (!url.port || url.port === '443')
  } catch { return false }
}

/** Read-only areas of the logged-in site: account overview and transaction lists. */
export function readOnlyAvanzaLink(raw) {
  if (!allowedAvanzaUrl(raw)) return false
  const path = new URL(raw).pathname
  return /^\/(?:min-ekonomi\/(?:oversikt|transaktioner)(?:\.html)?|min-ekonomi\/?|konto\/[^/]+\/?(?:oversikt|transaktioner)?)\/?$/i.test(path)
}

/** Avanza's transaction export: semicolon CSV with Datum;Konto;Typ av transaktion;...;Belopp. */
export function avanzaHeader(line) {
  const cols = line.replace(/^﻿/, '').split(';').map(c => c.trim().toLowerCase())
  return cols[0] === 'datum' && cols.includes('konto') && cols.includes('typ av transaktion') && cols.includes('belopp')
}

/**
 * Keep only rows of the company's depå. A personal Avanza login also lists private accounts:
 * their rows are dropped here, inside the worker, and never reach the app.
 */
const normalizeName = value => String(value || '').trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Names Avanza shows for the account with this number, read from its account overview JSON.
 * Only the matching account's own name fields are returned; other accounts are ignored.
 */
export function accountNamesFor(json, accountNumber) {
  const wanted = String(accountNumber || '').replace(/\D/g, '')
  const names = new Set()
  const nameFields = ['name', 'accountName', 'defaultName', 'userDefinedName', 'alias', 'displayName']
  const visit = node => {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!node || typeof node !== 'object') return
    const own = Object.entries(node).some(([key, value]) =>
      /number|id$/i.test(key) && (typeof value === 'string' || typeof value === 'number') && String(value).replace(/\D/g, '') === wanted)
    if (own && wanted) {
      for (const field of nameFields) {
        const value = node[field]
        if (typeof value === 'string' && value.trim()) names.add(normalizeName(value))
        if (value && typeof value === 'object') {
          for (const inner of ['defaultName', 'userDefinedName', 'name']) {
            if (typeof value[inner] === 'string' && value[inner].trim()) names.add(normalizeName(value[inner]))
          }
        }
      }
    }
    Object.values(node).forEach(visit)
  }
  visit(json)
  return [...names]
}

const ACCOUNT_NUMBER_KEY = /^(?:number|accountNumber|accountId|id)$/i
const ACCOUNT_NAME_KEYS = ['name', 'accountName', 'displayName', 'alias']
const accountNumberOf = node => {
  for (const [key, value] of Object.entries(node)) {
    if (ACCOUNT_NUMBER_KEY.test(key) && (typeof value === 'string' || typeof value === 'number') && /^\d{5,12}$/.test(String(value))) return String(value)
  }
  return null
}
const accountNameOf = node => {
  for (const key of ACCOUNT_NAME_KEYS) {
    const value = node[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (value && typeof value === 'object') {
      for (const inner of ['userDefinedName', 'defaultName', 'name']) if (typeof value[inner] === 'string' && value[inner].trim()) return value[inner].trim()
    }
  }
  return null
}
/** Some field anywhere in the node holds the organisation number (digits, with or without a dash). */
const holdsOrganizationNumber = (node, organizationNumber) => {
  let found = false
  const visit = value => {
    if (found) return
    if (Array.isArray(value)) { value.forEach(visit); return }
    if (value && typeof value === 'object') { Object.values(value).forEach(visit); return }
    if ((typeof value === 'string' || typeof value === 'number') && String(value).replace(/\D/g, '') === organizationNumber) found = true
  }
  visit(node)
  return found
}

/**
 * The accounts of Avanza's account overview JSON: every object with an account number and a
 * name, once per number, marked with whether it names the company's organisation number.
 */
export function overviewAccounts(json, organizationNumber) {
  const accounts = new Map()
  const visit = node => {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!node || typeof node !== 'object') return
    const number = accountNumberOf(node)
    const name = accountNameOf(node)
    if (number && name && !accounts.has(number)) {
      const type = typeof node.type === 'string' ? node.type : (node.type && typeof node.type === 'object' && typeof node.type.name === 'string' ? node.type.name : null)
      const urlParameterId = typeof node.urlParameterId === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(node.urlParameterId) ? node.urlParameterId : null
      const id = (typeof node.id === 'string' || typeof node.id === 'number') && /^[A-Za-z0-9_-]{1,64}$/.test(String(node.id)) ? String(node.id) : null
      accounts.set(number, { number, name, type, urlParameterId, id, company: holdsOrganizationNumber(node, organizationNumber) })
    }
    Object.values(node).forEach(visit)
  }
  visit(json)
  return [...accounts.values()]
}

/**
 * The overview's shape without its data: per account object the keys, value types, booleans and
 * upper-case code values (ACCOUNT_TYPE-like), plus whether the organisation number occurs. No
 * names, numbers or amounts. For working out how Avanza marks a company's accounts.
 */
/** Whether an account number is one the company already has (with or without the clearing number). */
export function knownAccount(number, known) {
  const digits = String(number || '').replace(/\D/g, '')
  return digits.length >= 4 && known.some(k => k === digits || (k.length >= 5 && digits.endsWith(k)) || (digits.length >= 5 && k.endsWith(digits)))
}

/**
 * The company's accounts from Avanza's /accounts/categories/attorneys answer: each entry of
 * `accounts` names its owner in `attorneyInfo.ownerName` (the company for an account the person
 * manages by power of attorney). Matched to the overview's accounts by urlParameterId or id.
 * Null when the answer has no such list.
 */
export function attorneyAccounts(json, companyName, accounts) {
  const list = json && Array.isArray(json.accounts) ? json.accounts : null
  if (!list || !companyName) return null
  const owned = list.filter(e => e && typeof e === 'object' && e.attorneyInfo && typeof e.attorneyInfo.ownerName === 'string'
    && sameCompanyName(e.attorneyInfo.ownerName, companyName))
  return accounts.filter(a => owned.some(e => (a.urlParameterId && e.urlParameterId === a.urlParameterId) || (a.id && String(e.id) === a.id)))
}

/** The kind of account in words, for the dialog and the new account's default name. */
export function avanzaTypeLabel(type) {
  return { AKTIEFONDKONTO: 'depå', KAPITALFORSAKRING: 'kapitalförsäkring', INVESTERINGSSPARKONTO: 'ISK' }[type] || 'konto'
}

/** A company name compared loosely: case, punctuation, spacing and "AB"/"aktiebolag" do not matter. */
export function normalizeCompanyName(name) {
  return String(name || '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(?:ab|aktiebolag|publ)\b/g, ' ').replace(/\s+/g, ' ').trim()
}

export function sameCompanyName(a, b) {
  // Digits dropped: Avanza may print the organisation number next to the name.
  const x = normalizeCompanyName(String(a || '').replace(/\d/g, ' ')), y = normalizeCompanyName(String(b || '').replace(/\d/g, ' '))
  return x.length >= 2 && x === y
}

/** The form of a text without its content, for the log: letters become x, digits 9. */
export function textShape(text) {
  return String(text || '').replace(/\p{L}/gu, 'x').replace(/\d/g, '9').slice(0, 80)
}

/**
 * Who the logged-in person holds a power of attorney for on an account page ("Behörighet":
 * "Fullmakt" then "För <name>"), from the page text. Null when the account has no such line,
 * which is the case for the person's own accounts.
 */
export function fullmaktHolder(text) {
  const lines = String(text || '').split(/\n/).map(l => l.trim()).filter(Boolean)
  for (let i = 0; i < lines.length; i++) {
    const same = /^Fullmakt\s+För\s+(.+)$/i.exec(lines[i])
    if (same) return same[1].trim()
    if (/^Fullmakt$/i.test(lines[i])) {
      const next = /^För\s+(.+)$/i.exec(lines[i + 1] || '')
      if (next) return next[1].trim()
    }
  }
  return null
}

export function overviewShape(json, organizationNumber) {
  const shape = (value, depth) => {
    if (Array.isArray(value)) return depth > 3 ? 'array' : [value.length ? shape(value[0], depth + 1) : 'empty']
    if (value === null) return 'null'
    if (typeof value === 'boolean') return value
    if (typeof value === 'number') return 'number'
    if (typeof value === 'string') return /^[A-Z][A-Z0-9_]{1,40}$/.test(value) ? value : `string(${value.length})`
    if (typeof value === 'object') return depth > 3 ? 'object' : Object.fromEntries(Object.entries(value).slice(0, 60).map(([k, v]) => [k, shape(v, depth + 1)]))
    return typeof value
  }
  const accounts = []
  const visit = node => {
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!node || typeof node !== 'object') return
    if (accountNumberOf(node) && accountNameOf(node)) accounts.push({ holdsOrganizationNumber: holdsOrganizationNumber(node, organizationNumber), shape: shape(node, 0) })
    Object.values(node).forEach(visit)
  }
  visit(json)
  return { topKeys: json && typeof json === 'object' ? Object.keys(json).slice(0, 40) : [], organizationNumberAnywhere: holdsOrganizationNumber(json, organizationNumber), accounts }
}

/** Data rows of an Avanza CSV (the header line excluded). */
export function dataRows(buffer) {
  return buffer.toString('utf8').split(/\r?\n/).slice(1).filter(line => line.trim() !== '').length
}

/** The CSV with only the rows dated on or after `fromDate` (ISO, first column). */
export function rowsFrom(buffer, fromDate) {
  const lines = buffer.toString('utf8').split(/\r?\n/)
  const kept = lines.slice(1).filter(line => line.trim() !== '' && (line.split(';')[0] || '').trim() >= fromDate)
  return Buffer.from([lines[0], ...kept].join('\n') + '\n', 'utf8')
}

/**
 * The cash balance Avanza reports for the account with this number in its account overview
 * (`balance`, a number or { value }), or null when the overview has no such field.
 */
export function accountBalanceFor(json, accountNumber) {
  const wanted = String(accountNumber || '').replace(/\D/g, '')
  if (!wanted) return null
  let found = null
  const amount = value => {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (value && typeof value === 'object' && typeof value.value === 'number' && Number.isFinite(value.value)) return value.value
    return null
  }
  const visit = node => {
    if (found !== null) return
    if (Array.isArray(node)) { node.forEach(visit); return }
    if (!node || typeof node !== 'object') return
    const own = Object.entries(node).some(([key, value]) =>
      /number|id$/i.test(key) && (typeof value === 'string' || typeof value === 'number') && String(value).replace(/\D/g, '') === wanted)
    if (own) {
      const balance = amount(node.balance)
      if (balance !== null) { found = balance; return }
    }
    Object.values(node).forEach(visit)
  }
  visit(json)
  return found
}

export function filterAvanzaCsv(buffer, accountNumber, accountNames = []) {
  if (buffer.length > MAX_DOWNLOAD) throw new Refusal('FILE_TOO_LARGE', 413)
  const text = buffer.toString('utf8').replace(/^﻿/, '')
  const lines = text.split(/\r?\n/)
  if (!lines.length || !avanzaHeader(lines[0])) throw new Refusal('INVALID_BANK_FILE', 422)
  const kontoIndex = lines[0].split(';').map(c => c.trim().toLowerCase()).indexOf('konto')
  const wanted = String(accountNumber || '').replace(/\D/g, '')
  if (!/^\d{4,12}$/.test(wanted)) throw new Refusal('ACCOUNT_NUMBER_REQUIRED')
  const rows = lines.slice(1).filter(line => line.trim() !== '')
  const names = new Set(accountNames.map(normalizeName).filter(Boolean))
  const kept = []
  for (const line of rows) {
    const fields = line.split(';')
    const konto = (fields[kontoIndex] || '').replace(/^"|"$/g, '')
    if (konto.replace(/\D/g, '') === wanted) { kept.push(line); continue }
    if (!names.has(normalizeName(konto))) continue
    // Name-only rows get the depå number, so the import binds the file to its bank account.
    fields[kontoIndex] = `${konto.replace(/[();]/g, '')} (${wanted})`
    kept.push(fields.join(';'))
  }
  if (rows.length > 0 && kept.length === 0) throw new Refusal('COMPANY_MISMATCH', 409)
  return Buffer.from([lines[0], ...kept].join('\n') + '\n', 'utf8')
}

/** Earliest date asked for: before the company existed, so Avanza returns everything it has. */
export const FULL_HISTORY_FROM = '2000-01-01'

/**
 * The export URL with its start date moved to FULL_HISTORY_FROM, or null when the export is not
 * a dated avanza.se request. Only the start-date parameter changes; nothing else is added.
 */
export function fullHistoryUrl(raw, fromDate = FULL_HISTORY_FROM) {
  if (!allowedAvanzaUrl(raw)) return null
  const url = new URL(raw)
  const dateParams = [...url.searchParams.keys()].filter(key => /^\d{4}-\d{2}-\d{2}/.test(url.searchParams.get(key) || ''))
  const start = dateParams.find(key => /^(?:from|fromDate|start|startDate|dateFrom)$/i.test(key))
  if (!start) return null
  url.searchParams.set(start, fromDate)
  return { url: url.href, path: url.pathname, dateParams }
}

/**
 * Ways to ask the same avanza.se export for a period. A URL with a start-date parameter gets that
 * parameter moved; a bare export (the page's saved filter) gets the common spellings tried.
 */
export function periodCandidates(raw, fromDate, toDate) {
  if (!allowedAvanzaUrl(raw)) return []
  const dated = fullHistoryUrl(raw, fromDate)
  if (dated) return [{ url: dated.url, params: dated.dateParams }]
  const pairs = [['from', 'to'], ['fromDate', 'toDate'], ['startDate', 'endDate']]
  return pairs.map(([start, end]) => {
    const url = new URL(raw)
    url.searchParams.set(start, fromDate)
    url.searchParams.set(end, toDate)
    return { url: url.href, params: [start, end] }
  })
}

/** Field names of a form or JSON body, for the log: never values. */
export function bodyKeys(body, contentType = '') {
  if (!body) return []
  if (/x-www-form-urlencoded/i.test(contentType)) return [...new URLSearchParams(body).keys()]
  return jsonKeys(body)
}

/** Top-level and nested key names of a JSON body, for the log: never values. */
export function jsonKeys(body) {
  try {
    const keys = []
    const visit = (node, prefix) => {
      if (!node || typeof node !== 'object' || Array.isArray(node)) return
      for (const [key, value] of Object.entries(node)) { keys.push(prefix + key); visit(value, `${prefix}${key}.`) }
    }
    visit(JSON.parse(body || 'null'), '')
    return keys
  } catch { return body ? ['<not json>'] : [] }
}

/**
 * The page's POST export with every date-valued field that starts a period moved to fromDate
 * (and one that ends it to toDate). Other fields, such as the chosen accounts, stay as sent.
 */
export function postPeriodCandidates(exportRequest, fromDate, toDate) {
  if (!allowedAvanzaUrl(exportRequest.url)) return []
  if (/x-www-form-urlencoded/i.test(exportRequest.contentType || '')) {
    const form = new URLSearchParams(exportRequest.body || '')
    const changed = []
    for (const [key, value] of [...form.entries()]) {
      if (!/^\d{4}-\d{2}-\d{2}/.test(value)) continue
      if (/from|start|after|min/i.test(key)) { form.set(key, fromDate + value.slice(10)); changed.push(key) }
      else if (/^to(?=[A-Z_]|$)|To$|_to$|end|before|max|until/i.test(key) && !/^tot/i.test(key)) { form.set(key, toDate + value.slice(10)); changed.push(key) }
    }
    return changed.length ? [{ url: exportRequest.url, method: 'POST', body: form.toString(), form: true, params: changed }] : []
  }
  let body
  try { body = JSON.parse(exportRequest.body || 'null') } catch { return [] }
  if (!body || typeof body !== 'object') return []
  const changed = []
  const visit = node => {
    if (!node || typeof node !== 'object') return
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) {
        if (/from|start|after|min/i.test(key)) { node[key] = fromDate + value.slice(10); changed.push(key) }
        else if (/^to(?=[A-Z_]|$)|To$|_to$|end|before|max|until/i.test(key) && !/^tot/i.test(key)) { node[key] = toDate + value.slice(10); changed.push(key) }
      } else visit(value)
    }
  }
  visit(body)
  return changed.length ? [{ url: exportRequest.url, method: 'POST', body, params: changed }] : []
}

/** What kind of export the page made, for the log: never parameter values or tokens. */
export function describeExportUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:') return { kind: url.protocol.replace(':', '') }
    return { kind: 'https', host: url.hostname, path: url.pathname.replace(/\d{4,}/g, '<n>'), params: [...url.searchParams.keys()] }
  } catch { return { kind: 'unparsable' } }
}

export class AvanzaAdapter {
  constructor(chromium) { this.chromium = chromium }
  open(_organizationNumber, options = {}) {
    // The organisation number picks the company's accounts when adding one (discover).
    return openSite(this.chromium, {
      name: 'Avanza', allowedUrl: allowedAvanzaUrl, startUrl: AVANZA_LOGIN_URL, locale: 'sv-SE',
      steps: async (page, stage) => {
        stage('cookies')
        await page.getByRole('button', { name: 'Endast nödvändiga cookies', exact: true }).click({ timeout: 6000 }).catch(() => { /* No dialog when already chosen. */ })
        stage('qr')
        await page.getByRole('button', { name: 'Visa QR-kod', exact: true }).click({ timeout: 15_000 })
        await page.locator(QR_SELECTOR).first().waitFor({ state: 'visible', timeout: 15_000 })
      },
      makePage: (browser, page) => new AvanzaPage(browser, page, options.accountNumber, options.fromDate, { organizationNumber: _organizationNumber, discover: options.discover === true, companyName: options.companyName || null, knownAccounts: options.knownAccounts || [] }),
    })
  }
}

export class AvanzaPage extends SitePage {
  constructor(browser, page, accountNumber, fromDate, { organizationNumber = null, discover = false, companyName = null, knownAccounts = [] } = {}) {
    super(browser, page, allowedAvanzaUrl)
    this.accountNumber = accountNumber
    this.fromDate = /^\d{4}-\d{2}-\d{2}$/.test(fromDate || '') ? fromDate : FULL_HISTORY_FROM
    this.organizationNumber = organizationNumber
    this.companyName = companyName
    // The company's accounts already in Accounted: never offered again, their pages not opened.
    this.knownAccounts = knownAccounts
    // Adding an account: list the company's accounts after login, export the one picked.
    this.discoverMode = discover
    this.choices = []
  }
  /** The account overview JSON, read-only, inside the logged-in browser context. Null when unavailable. */
  async overview() {
    try {
      const response = await this.page.request.get('https://www.avanza.se/_api/account-overview/overview/categorizedAccounts', { timeout: 10_000 })
      return response.ok() ? await response.json() : null
    } catch { return null }
  }
  /**
   * Adding an account: the company's accounts in Avanza's overview (those naming its
   * organisation number). Private accounts of the login are never offered. Null while at login.
   * None found: refused, and in dev the overview's shape (no data) is kept for diagnosis.
   */
  async listAccounts() {
    const { state } = await this.status()
    if (state !== 'accounts') return null
    let json = null
    for (let attempt = 0; attempt < 5 && !json; attempt++) {
      json = await this.overview()
      if (!json) await this.page.waitForTimeout(1500)
    }
    if (!json) throw new Refusal('NO_ACCOUNTS', 409)
    const all = overviewAccounts(json, this.organizationNumber)
    const known = all.filter(a => knownAccount(a.number, this.knownAccounts))
    const fresh = all.filter(a => !known.includes(a))
    let company = fresh.filter(a => a.company)
    console.log('Avanza accounts listed', { step: 'overview', accounts: all.length, known: known.length, company: company.length })
    // The overview names no owner: Avanza's attorneys answer does (attorneyInfo.ownerName).
    if (company.length === 0 && this.companyName) company = (await this.attorneyAccounts(fresh)) || []
    // Fallback when that answer is missing or names nothing: read the account pages themselves.
    if (company.length === 0) company = await this.exploreAccountPages(fresh)
    // Every company account found is already in Accounted: say so rather than "none found".
    if (company.length === 0 && known.length > 0) throw new Refusal('NO_NEW_COMPANY_ACCOUNTS', 409)
    if (company.length === 0) {
      const dir = process.env.BANK_FETCH_DEBUG_DIR
      if (dir) {
        const stamp = new Date().toISOString().replace(/[:.]/g, '-')
        await writeFile(join(dir, `avanza-overview-shape-${stamp}.json`), JSON.stringify(overviewShape(json, this.organizationNumber), null, 1), { mode: 0o600 }).catch(() => {})
      }
      throw new Refusal('NO_COMPANY_ACCOUNTS', 409)
    }
    this.choices = company.map(a => ({
      id: createHash('sha256').update(`avanza:${a.number}`).digest('hex').slice(0, 24),
      label: `${a.name} · ${a.number}`.slice(0, 120),
      type: avanzaTypeLabel(a.type),
      // The name the account has at Avanza, the new account's default name.
      name: String(a.name || '').slice(0, 100),
      number: a.number,
    }))
    return this.choices
  }
  /**
   * The overview names no owner, so the account pages are read: each account is opened read-only
   * from the overview's own link and its "Konto" tab is shown. An account the person manages for a
   * company says "Fullmakt: För <company>" there; it counts as the company's when that name equals
   * the company's name in Accounted (or the page holds the organisation number); those are returned. Logged per account:
   * its type, whether a fullmakt line exists and whether it matched. Never names, numbers or amounts.
   */
  /** The company's accounts from /accounts/categories/attorneys, or null when that answer is unusable. */
  async attorneyAccounts(accounts) {
    const started = Date.now()
    try {
      const response = await this.page.request.get('https://www.avanza.se/_api/account-overview/accounts/categories/attorneys', { timeout: 10_000 })
      if (!response.ok()) { console.log('Avanza attorneys', { status: response.status() }); return null }
      const found = attorneyAccounts(await response.json(), this.companyName, accounts)
      console.log('Avanza attorneys', { usable: found !== null, accounts: found?.length ?? 0, types: (found || []).map(a => a.type), ms: Date.now() - started })
      return found && found.map(a => ({ ...a, company: true }))
    } catch (error) {
      console.log('Avanza attorneys', { failed: error?.name })
      return null
    }
  }

  async exploreAccountPages(accounts) {
    const OVERVIEW_URL = 'https://www.avanza.se/min-ekonomi/oversikt.html'
    // Account types a company cannot hold: never opened.
    const PRIVATE_ONLY = /^(?:INVESTERINGSSPARKONTO|KAPITALFORSAKRING_BARN|TJANSTEPENSION|SUPERBOLANEKONTO|PENSIONSFORSAKRING|IPS)$/
    const candidates = accounts.filter(a => a.urlParameterId && !PRIVATE_ONLY.test(a.type || ''))
    const org = this.organizationNumber
    const orgPattern = /^\d{10}$/.test(org || '') ? new RegExp(`(?<!\\d)${org.slice(0, 6)}[-\\s]?${org.slice(6)}(?!\\d)`) : null
    const holds = text => orgPattern !== null && orgPattern.test(text)
    const wanted = this.companyName ? normalizeCompanyName(this.companyName) : null
    // Every account link from the overview at once, instead of going back to it per account.
    if (!this.page.url().includes('/min-ekonomi/oversikt')) {
      await this.page.goto(OVERVIEW_URL, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
    }
    await this.page.locator('a[href*="/min-ekonomi/konton.html/"]').first().waitFor({ timeout: 10_000 }).catch(() => {})
    const links = await this.page.locator('a[href]').evaluateAll(els => els.map(e => e.href))
    const apiHits = new Set()
    const onResponse = async response => {
      try {
        if (!wanted || !allowedAvanzaUrl(response.url()) || !/json/i.test(response.headers()['content-type'] || '')) return
        const body = await response.text()
        if (body.length < 2_000_000 && normalizeCompanyName(body).includes(wanted)) {
          apiHits.add(new URL(response.url()).pathname.replace(/\d{4,}/g, '<n>').replace(/[A-Za-z0-9_-]{16,}/g, '<id>'))
        }
      } catch { /* Body gone with a navigation. */ }
    }
    this.page.on('response', onResponse)
    const company = []
    const started = Date.now()
    try {
      for (const account of candidates.slice(0, 30)) {
        const href = links.find(h => h.includes(account.urlParameterId) && allowedAvanzaUrl(h) && !WRITE_WORDS.test(h))
        if (!href) { console.log('Avanza account page', { type: account.type, link: false }); continue }
        await this.page.goto(href, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
        if (!allowedAvanzaUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
        // The Konto view is the default: wait for its details, then briefly for a fullmakt line.
        await this.page.getByText(/^Kontotyp$/).first().waitFor({ timeout: 6000 }).catch(() => {})
        await this.page.getByText(/^Fullmakt/).first().waitFor({ timeout: 800 }).catch(() => {})
        const text = await this.page.locator('body').innerText().catch(() => '')
        const holder = fullmaktHolder(text)
        const nameMatch = holder !== null && this.companyName !== null && sameCompanyName(holder, this.companyName)
        const orgOnPage = holds(text) || (holder !== null && holds(holder))
        console.log('Avanza account page', { type: account.type, fullmakt: holder !== null, nameMatch, orgOnPage,
          ...(holder !== null && !nameMatch ? { holderShape: textShape(holder), companyShape: textShape(this.companyName) } : {}) })
        if (nameMatch || orgOnPage) company.push({ ...account, company: true })
      }
    } finally {
      this.page.off('response', onResponse)
    }
    await this.page.goto(OVERVIEW_URL, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => {})
    console.log('Avanza account pages', { checked: Math.min(candidates.length, 30), skippedPrivateTypes: accounts.length - candidates.length,
      company: company.length, seconds: Math.round((Date.now() - started) / 1000), companyNameInApi: [...apiHits].slice(0, 10) })
    return company
  }


  /** The picked account: its number is the one exported (and named to the app as the statement's). */
  async chooseAccount(id) {
    const choice = this.choices.find(c => c.id === id)
    if (!choice) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    this.accountNumber = choice.number
    return this.autoExport()
  }
  /** Which account the statement is for: the chosen (or asked-for) depå. */
  statementAccount() {
    return /^\d{5,12}$/.test(String(this.accountNumber || '')) ? { clearing: null, number: String(this.accountNumber) } : null
  }
  async discover() {
    if (!allowedAvanzaUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    this.actions.clear()
    // One round trip: Avanza's logged-in pages hold hundreds of controls, and a per-element
    // visibility check took seconds while the session lock blocked the user's clicks.
    const candidates = this.page.locator('a[href],button,[role="button"],[role="tab"]')
    const rows = await candidates.evaluateAll(els => els.slice(0, 400).map((el, index) => {
      const rect = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      const visible = rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
      const disabled = el.disabled === true || el.getAttribute('aria-disabled') === 'true'
      return { index, visible: visible && !disabled, label: (el.innerText || '').trim().replace(/\s+/g, ' '), href: el.getAttribute('href') }
    }))
    for (const { index, visible, label, href } of rows) {
      if (!visible || !label || WRITE_WORDS.test(label)) continue
      const readLink = href && readOnlyAvanzaLink(new URL(href, this.page.url()).href)
      const accountLink = href && allowedAvanzaUrl(new URL(href, this.page.url()).href) && this.accountNumber &&
        label.replace(/\D/g, '').includes(String(this.accountNumber).replace(/\D/g, ''))
      if (!(readLink || accountLink || READ_LABEL.test(label) || PERIOD_LABEL.test(label))) continue
      const id = createHash('sha256').update(`${index}:${href}:${label}`).digest('hex').slice(0, 24)
      this.actions.set(id, { locator: candidates.nth(index), label: label.slice(0, 180) })
    }
    return [...this.actions].map(([id, { label }]) => ({ id, label }))
  }

  exportButton() {
    return this.page.locator('button,a,[role="button"]').filter({ hasText: /^\s*Exportera transaktioner\s*$/i })
  }
  /** Read-only GET of Avanza's own account overview, inside the logged-in browser context. */
  async accountNames() {
    try {
      const response = await this.page.request.get('https://www.avanza.se/_api/account-overview/overview/categorizedAccounts', { timeout: 10_000 })
      if (!response.ok()) return []
      const overview = await response.json()
      this.balance = accountBalanceFor(overview, this.accountNumber)
      // Key names only, never values: tells a missing balance field apart from a moved one.
      if (this.balance === null) console.log('Avanza overview without balance', { keys: jsonKeys(JSON.stringify(overview)).filter(k => /balance|value|cash|buying/i.test(k)).slice(0, 30) })
      return accountNamesFor(overview, this.accountNumber)
    } catch { return [] }
  }
  async status() {
    const actions = await this.discover()
    const qr = await this.page.locator(QR_SELECTOR).first().isVisible().catch(() => false)
    const path = new URL(this.page.url()).pathname
    const canExport = /transaktioner/i.test(path) && await this.exportButton().first().isVisible().catch(() => false)
    return { state: qr || /logga-in/i.test(path) ? 'login' : 'accounts', actions, canExport }
  }
  qr() { return this.page.locator(QR_SELECTOR).first() }
  async action(input) {
    if (input.type === 'choose' && typeof input.id === 'string' && Object.keys(input).length === 2) return this.chooseAccount(input.id)
    if (input.type === 'navigate' && typeof input.id === 'string' && Object.keys(input).length === 2) {
      await this.discover()
      const action = this.actions.get(input.id)
      if (!action) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
      await action.locator.click()
      await this.page.waitForLoadState('domcontentloaded').catch(() => {})
      return null
    }
    if (input.type !== 'export' || Object.keys(input).length !== 1) throw new Refusal('INVALID_ACTION')
    if (!(await this.status()).canExport) throw new Refusal('BANK_LAYOUT_CHANGED', 409)
    const names = await this.accountNames()
    const exportRequests = []
    const onRequest = request => {
      if (allowedAvanzaUrl(request.url()) && /\/_api\/transactions\/export\//.test(new URL(request.url()).pathname)) {
        exportRequests.push({ url: request.url(), method: request.method(), body: request.postData(), contentType: request.headers()['content-type'] || '' })
      }
    }
    // Context-wide: the export may come from a form or window other than the page itself.
    const context = this.page.context()
    context.on('request', onRequest)
    const downloadPromise = this.page.waitForEvent('download', { timeout: 25_000 })
    await this.exportButton().first().click()
    // Some exports ask for a format first; confirm only inside that dialog.
    const confirm = this.page.locator('[role="dialog"] button').filter({ hasText: /^\s*(?:Exportera|Ladda ner|CSV)\b/i })
    await confirm.first().waitFor({ state: 'visible', timeout: 4000 }).then(() => confirm.first().click(), () => {})
    const download = await downloadPromise
    const pageFile = await readDownload(download)
    context.off('request', onRequest)
    console.log('Avanza export requests', exportRequests.map(r => ({ method: r.method, contentType: r.contentType.split(';')[0], bodyKeys: bodyKeys(r.body, r.contentType) })))
    const exportRequest = exportRequests.find(r => r.method === 'POST') ?? exportRequests[0] ?? { url: download.url(), method: 'GET', body: null, contentType: '' }
    const fullHistory = await this.fullHistory(exportRequest, pageFile)
    const depot = filterAvanzaCsv(fullHistory ?? pageFile, this.accountNumber, names)
    // An incremental fetch keeps only the rows from its start date on, whatever period Avanza
    // answered with. Nothing left: say so instead of handing over a file with nothing new.
    const fresh = this.fromDate === FULL_HISTORY_FROM ? depot : rowsFrom(depot, this.fromDate)
    if (dataRows(fresh) === 0) throw new Refusal('NO_NEW_ROWS', 409)
    return fresh
  }
  /**
   * The page exports only its selected period (the last year by default). When the export is a
   * plain avanza.se request with date parameters, request the same export from FULL_HISTORY_FROM.
   * Anything else (a blob built in the page) keeps the page's own file.
   */
  async fullHistory(exportRequest, pageFile) {
    console.log('Avanza export source', { ...describeExportUrl(exportRequest.url), method: exportRequest.method, bodyKeys: bodyKeys(exportRequest.body, exportRequest.contentType) })
    const today = new Date().toISOString().slice(0, 10)
    const candidates = exportRequest.method === 'POST'
      ? postPeriodCandidates(exportRequest, this.fromDate, today)
      : [{ url: exportRequest.url, params: ['baseline'], method: 'GET' }, ...periodCandidates(exportRequest.url, this.fromDate, today).map(c => ({ ...c, method: 'GET' }))]
    const rowsIn = buffer => buffer.toString('utf8').split(/\r?\n/).filter(line => line.trim() !== '').length - 1
    let best = null
    for (const candidate of candidates) {
      try {
        // Inside the page, like Avanza's own scripts: same headers and cookies as the export.
        const result = await this.page.evaluate(async ({ url, method, body, form }) => {
          const response = await fetch(url, { method, credentials: 'include',
            ...(method === 'POST' && form ? { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body } : {}),
            ...(method === 'POST' && !form ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) })
          return { status: response.status, ok: response.ok, text: response.ok ? await response.text() : '' }
        }, { url: candidate.url, method: candidate.method, body: candidate.body ?? null, form: Boolean(candidate.form) })
        const body = Buffer.from(result.text, 'utf8')
        const first = result.text.replace(/^\uFEFF/, '').split(/\r?\n/)[0]
        const valid = result.ok && body.length <= MAX_DOWNLOAD && avanzaHeader(first)
        console.log('Avanza period candidate', { params: candidate.params, status: result.status, rows: valid ? rowsIn(body) : null })
        if (valid && (!best || rowsIn(body) > best.rows)) best = { body, rows: rowsIn(body) }
      } catch (error) { console.log('Avanza period candidate', { params: candidate.params, error: error?.name }) }
    }
    // A shorter answer means the parameters were ignored or misread: keep the page's file.
    return best && best.rows >= rowsIn(pageFile) ? best.body : null
  }


  /**
   * The contract note (nota) of each new buy, sell, dividend, currency exchange and foreign tax
   * row of this depå, as Avanza's own transaction list names it, newest first and at most
   * MAX_NOTES. Read in the page like Avanza's own scripts, before the login closes. A note that
   * cannot be read is left out: the row came in all the same.
   */
  async collectDocuments() {
    const wanted = String(this.accountNumber || '').replace(/\D/g, '')
    if (!/^\d{4,12}$/.test(wanted)) return []
    const today = new Date().toISOString().slice(0, 10)
    const from = this.fromDate === FULL_HISTORY_FROM ? FULL_HISTORY_FROM : this.fromDate
    const list = await this.page.evaluate(async ({ from, to }) => {
      const url = `/_api/transactions/list?from=${from}&to=${to}&maxElements=1000&includeResult=false`
      const response = await fetch(url, { credentials: 'include' })
      return response.ok ? response.json() : null
    }, { from, to: today })
    const notes = avanzaNotes(list, wanted, from).slice(0, MAX_NOTES)
    const documents = []
    for (const note of notes) {
      const pdf = await this.page.evaluate(async ({ url, max }) => {
        const response = await fetch(url, { credentials: 'include' })
        if (!response.ok) return null
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes.length === 0 || bytes.length > max) return null
        let binary = ''
        for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        return btoa(binary)
      }, { url: noteUrl(note), max: MAX_NOTE_BYTES }).catch(() => null)
      if (pdf && Buffer.from(pdf.slice(0, 12), 'base64').subarray(0, 5).toString() === '%PDF-') documents.push({ ...note, pdf })
    }
    // Which kinds the list holds (Avanza's own type codes only, no amounts or texts): an interest
    // charge that gets no screenshot can then be traced to its type name.
    console.log('Avanza transaction types', { types: [...new Set((Array.isArray(list?.transactions) ? list.transactions : []).map(t => String(t?.type ?? '')))].slice(0, 30) })
    // An interest charge has no nota: its underlag is Avanza's transaction list with the row in
    // view, as a person saved it by hand.
    for (const charge of avanzaInterestRows(list, wanted, from).slice(0, MAX_INTEREST_SHOTS)) {
      const png = await this.interestScreenshot(charge).catch(error => { console.log('Avanza interest screenshot', { error: error?.name }); return null })
      if (png) documents.push({ ...charge, png })
    }
    return documents
  }

  /**
   * A PNG of the transaction list (a read-only page) showing the depå's rows only, the charge's
   * row in the middle of the view under the mouse (hovered, as a person points it out). The row
   * is the one of that day whose type says ränta and whose amount is the charge's; none or
   * several such rows: no screenshot. Rows further back are loaded with the list's own "Hämta
   * fler" or by scrolling, a few times at most.
   */
  async interestScreenshot(charge) {
    if (!/\/min-ekonomi\/transaktioner/i.test(new URL(this.page.url()).pathname)) {
      await this.page.goto(TRANSACTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    }
    if (!allowedAvanzaUrl(this.page.url())) throw new Refusal('BANK_ORIGIN_CHANGED', 502)
    this.depotNames ??= await this.accountNames()
    if (this.depotNames.length === 0) return null
    const rows = this.page.locator('tr, [role="row"]').filter({ hasText: charge.date }).filter({ hasText: /ränta/i })
    for (let round = 0; round < MAX_LIST_LOADS && await rows.count() === 0; round++) {
      const more = this.page.locator('button,a,[role="button"]').filter({ hasText: /^\s*(?:Hämta fler|Visa fler)\s*$/i }).first()
      if (await more.isVisible().catch(() => false)) await more.click()
      else await this.page.mouse.wheel(0, 4000)
      await this.page.waitForTimeout(1200)
    }
    if (await rows.count() === 0) return null
    // The list holds every account the login sees, a person's own and their family's: only the
    // depå's rows stay in view (rows are hidden in this page only, nothing is changed at Avanza).
    await this.page.evaluate(names => {
      for (const row of document.querySelectorAll('tr, [role="row"]')) {
        const text = (row.innerText || '').replace(/\s+/g, ' ').trim()
        if (!/^\d{4}-\d{2}-\d{2}\b/.test(text)) continue
        if (!names.some(name => text.toLowerCase().includes(name))) row.style.display = 'none'
      }
    }, this.depotNames)
    const amount = amountDigits(charge.amount)
    const texts = await rows.evaluateAll(els => els.map(e => (e.offsetParent === null ? '' : (e.innerText || '').replace(/\s+/g, ''))))
    const hits = texts.map((text, i) => (text.includes(amount) ? i : -1)).filter(i => i >= 0)
    if (hits.length !== 1) return null
    const row = rows.nth(hits[0])
    await row.evaluate(e => e.scrollIntoView({ block: 'center' }))
    await row.hover()
    await this.page.waitForTimeout(300)
    const png = await this.page.screenshot({ type: 'png', timeout: 5000 })
    return png.toString('base64')
  }

  /**
   * Straight to the CSV once logged in: open the transaction list (a read-only page) and export.
   * Returns null while still at the login step or when the list has no export button yet.
   */
  async autoExport() {
    const { state } = await this.status()
    if (state !== 'accounts') return null
    if (!/\/min-ekonomi\/transaktioner/i.test(new URL(this.page.url()).pathname)) {
      await this.page.goto(TRANSACTIONS_URL, { waitUntil: 'domcontentloaded', timeout: 25_000 })
    }
    await this.exportButton().first().waitFor({ state: 'visible', timeout: 20_000 })
    await this.logPeriodChoices()
    return this.action({ type: 'export' })
  }
  /** Log the period filter's choices (generic UI labels only) and close it again. */
  async logPeriodChoices() {
    try {
      const range = this.page.getByText(/^\s*\d{1,2}\s+[a-zåäö]{3,4}\.?\s+\d{4}\s*[–—-]\s*\d{1,2}\s+[a-zåäö]{3,4}\.?\s+\d{4}\s*$/i).first()
      if (!await range.isVisible().catch(() => false)) {
        // Structure of short date-like texts only (no amounts, names or account data).
        const dateLike = await this.page.evaluate(() => [...document.querySelectorAll('button,a,[role],span,div,input')]
          .filter(e => { const t = (e.innerText || e.value || '').trim(); return t.length < 40 && /\b20\d{2}\b/.test(t) && !/\d[\d\s]*,\d{2}/.test(t) && e.children.length < 3 })
          .slice(0, 12).map(e => ({ tag: e.tagName, role: e.getAttribute('role'), aria: e.getAttribute('aria-label'), cls: String(e.className || '').slice(0, 60), text: (e.innerText || e.value || '').trim().replace(/\d/g, '9') })))
        console.log('Avanza period filter', { found: false, dateLike })
        return
      }
      await range.click()
      await this.page.waitForTimeout(800)
      const labels = await this.page.locator('[role="dialog"] button,[role="listbox"] [role="option"],[role="menu"] [role="menuitem"],.cdk-overlay-container button,.cdk-overlay-container [role="option"],.cdk-overlay-container li')
        .evaluateAll(els => els.map(e => (e.innerText || '').trim().replace(/\s+/g, ' ')).filter(t => t && t.length < 40))
      const inputs = await this.page.locator('.cdk-overlay-container input,[role="dialog"] input').evaluateAll(els => els.map(e => ({ type: e.type, name: e.name || null, aria: e.getAttribute('aria-label'), placeholder: e.placeholder || null })))
      console.log('Avanza period filter', { found: true, labels: [...new Set(labels)].slice(0, 40), inputs: inputs.slice(0, 6) })
      await this.page.keyboard.press('Escape')
      await this.page.waitForTimeout(300)
    } catch (error) { console.log('Avanza period filter', { error: error?.name }) }
  }
  sameDeviceChoice() { return this.page.locator('button').filter({ hasText: /Öppna BankID på (?:samma enhet|den här enheten)/ }).first() }
}

const NOTE_TYPES = new Set(['BUY', 'SELL', 'DIVIDEND', 'FOREX', 'FOREIGN_TAX'])
export const MAX_NOTES = 40
export const MAX_INTEREST_SHOTS = 12
const MAX_LIST_LOADS = 6

const INTEREST_TYPE = /INTEREST/i

/** An amount as Avanza's list writes it, spaces dropped: two decimals after a comma, no sign. */
export function amountDigits(value) {
  return Math.abs(value).toFixed(2).replace('.', ',')
}

/**
 * The interest rows (Utlåningsränta and the like) of Avanza's transaction list for one depå from a
 * date, newest first: the row's date, amount and text to find it, and an id per day and amount
 * so a second sync stores no copy.
 */
export function avanzaInterestRows(list, accountNumber, from) {
  const rows = Array.isArray(list?.transactions) ? list.transactions : []
  return rows
    .filter(t => String(t?.account?.id ?? '') === accountNumber && INTEREST_TYPE.test(String(t?.type ?? '')) &&
      typeof t?.date === 'string' && t.date.slice(0, 10) >= from && t.cancelled !== true && Number.isFinite(t?.amount?.value) && t.amount.value !== 0)
    .map(t => {
      const date = t.date.slice(0, 10)
      return { noteId: `interest_${date.replace(/-/g, '')}_${Math.round(Math.abs(t.amount.value) * 100)}`, accountId: accountNumber, type: 'INTEREST', date,
        amount: t.amount.value, currency: typeof t.amount.unit === 'string' ? t.amount.unit : null,
        description: String(t.description || 'Utlåningsränta').slice(0, 120) }
    })
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}
const MAX_NOTE_BYTES = 3 * 1024 * 1024

/**
 * The rows of Avanza's transaction list that have a nota, for one depå from a date: the row's date
 * and amount (as the CSV states them, to find the row), its type and text, and the nota's ids.
 */
export function avanzaNotes(list, accountNumber, from) {
  const rows = Array.isArray(list?.transactions) ? list.transactions : []
  return rows
    .filter(t => String(t?.account?.id ?? '') === accountNumber && NOTE_TYPES.has(t?.type) && /^[A-Za-z0-9_]{1,40}$/.test(t?.noteId ?? '') &&
      typeof t?.date === 'string' && t.date.slice(0, 10) >= from && t.cancelled !== true && Number.isFinite(t?.amount?.value))
    .map(t => ({ noteId: t.noteId, accountId: accountNumber, type: t.type, date: t.date.slice(0, 10), amount: t.amount.value, currency: typeof t.amount.unit === 'string' ? t.amount.unit : null,
      description: String(t.description || t.instrumentName || t.orderbook?.name || '').slice(0, 120) }))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
}

/** Where Avanza serves a nota: the depå number written as letters (0 = a … 9 = j), then the nota id. */
export function noteUrl({ accountId, noteId }) {
  const account = String(accountId).replace(/\d/g, d => String.fromCharCode(97 + Number(d)))
  return `/_api/contract-notes/documents/${account}/${encodeURIComponent(noteId)}/note.pdf`
}

/** Avanza: BankID, one depå by its number (other accounts of the login are dropped), CSV transactions from a date; or the company's depåer listed to pick one (discover). */
export const connector = {
  id: 'avanza',
  Adapter: AvanzaAdapter,
  fileType: 'csv',
  parseOptions(body) {
    // Adding an account: no number yet, the company's accounts are listed after login.
    if (body.discover !== undefined) {
      if (body.discover !== true || body.accountNumber !== undefined || body.fromDate !== undefined) throw new Refusal('INVALID_ACTION')
      const options = { discover: true }
      if (body.companyName !== undefined) {
        if (typeof body.companyName !== 'string' || !/\S/.test(body.companyName) || body.companyName.length > 200) throw new Refusal('INVALID_ACTION')
        options.companyName = body.companyName.trim()
      }
      if (body.knownAccounts !== undefined) {
        if (!Array.isArray(body.knownAccounts) || body.knownAccounts.length > 100 || !body.knownAccounts.every(n => typeof n === 'string' && /^\d{4,25}$/.test(n))) throw new Refusal('INVALID_ACTION')
        options.knownAccounts = [...body.knownAccounts]
      }
      return options
    }
    const options = { accountNumber: optionChecks.accountNumber(body.accountNumber) }
    if (body.fromDate !== undefined) options.fromDate = optionChecks.date(body.fromDate)
    return options
  },
}

/**
 * DSH FOFA — Host half. Two independent account kinds, one file.
 *
 *   auth: "cookie"   — a browser session (Cookie header carrying `fofa_token`).
 *                      Quota, query and download all go through the web endpoints on
 *                      api.fofa.info (signed with the front-end RSA key), and consume the
 *                      web quota (`web_query` / `web_data`). No API key is read or stored.
 *   auth: "api_key"  — an official API key from accounts.json.
 *                      Quota, query and download all go through https://fofa.info/api/v1/.
 *
 * Web endpoints (cookie accounts)
 *   GET  /v1/m/data_usage/consumption   quota pools ("本月余额")
 *   GET  /v1/m/profile, /v1/m/data_usage/month   quota fallback
 *   GET  /v1/search                     query
 *   POST /v1/m/search/download          submit an export
 *   GET  /v1/m/downloads                poll the export record
 *   GET  https://fofa.info<link_path>   fetch the exported file
 *
 * Official API (api_key accounts): info/my, search/all, search/next.
 *
 * Routes and tools
 *   GET /api/local-fofa-quota/quota    authenticated quota read for the sidebar panel
 *   fofa_quota / fofa_search / fofa_download
 */
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { createPrivateKey, sign as rsaSign } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const QUOTA_PATH = '/api/local-fofa-quota/quota'
export const ACCOUNTS_PATH = '/api/local-fofa-quota/accounts'
export const inject = ['connection', 'tools', 'workingDirectory']

const APP_ID = '9e9fb94330d97833acfbc041ee1a76793f1bc691'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0'
const SESSION_BASE = 'https://api.fofa.info/v1'
const WEB_BASE = 'https://fofa.info'
const OFFICIAL_BASE = 'https://fofa.info/api/v1'
const ACCOUNTS_FILE = fileURLToPath(new URL('./accounts.json', import.meta.url))
const SIGNING_KEY_FILE = fileURLToPath(new URL('./signing_key.pem', import.meta.url))
const DEFAULT_FIELDS = 'host,ip,port'
const DEFAULT_DOWNLOAD_FIELDS = ['ip', 'port', 'protocol', 'title', 'host', 'domain', 'country', 'city', 'link', 'org']
/** The official docs ask for < 2 requests per second. */
const MIN_INTERVAL_MS = 550
const REQUEST_TIMEOUT_MS = 30000
const DOWNLOAD_POLL_MS = 3000
const DOWNLOAD_POLL_TRIES = 80

let signingKeyPromise

function getSigningKey() {
  if (!signingKeyPromise) {
    signingKeyPromise = readFile(SIGNING_KEY_FILE, 'utf8').then((pem) => createPrivateKey(pem))
  }
  return signingKeyPromise
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

function messageOf(error) {
  return String(error?.message ?? error)
}

function sleep(ms, signal) {
  return new Promise((resolve_, reject) => {
    const timer = setTimeout(resolve_, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }, { once: true })
  })
}

function withTimeout(signal) {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

/** HTTP status plus FOFA's `errmsg`, so callers can tell a refusal from a transport failure. */
class FofaApiError extends Error {
  constructor(text, status = 200) {
    super(text)
    this.name = 'FofaApiError'
    this.errmsg = text
    this.status = status
  }
}

/** Fetch JSON with a per-attempt timeout; retries throttling, 5xx and network failures. */
async function fetchJson(url, init, signal) {
  let lastError
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let retryable = false
    try {
      const response = await fetch(url, { ...init, signal: withTimeout(signal) })
      if (response.ok) return await response.json()
      const body = await response.text().catch(() => '')
      lastError = new FofaApiError(`FOFA HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`, response.status)
      retryable = response.status === 429 || response.status >= 500
      if (retryable) {
        const retryAfter = Number(response.headers.get('retry-after'))
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : 1000 * (attempt + 1), signal)
      }
    } catch (error) {
      lastError = error
      if (signal?.aborted || error?.name === 'AbortError' || error?.name === 'TimeoutError') throw error
      retryable = true
      await sleep(1000 * (attempt + 1), signal).catch(() => {})
    }
    if (!retryable) break
  }
  throw lastError
}

// ── accounts ────────────────────────────────────────────────────────────────

export async function loadAccounts() {
  const config = JSON.parse(await readFile(ACCOUNTS_FILE, 'utf8'))
  return (config.accounts ?? []).filter((account) => account.enabled !== false).map((account) => ({
    ...account,
    kind: accountKind(account),
  }))
}

/** Which endpoint family an account uses: `cookie` (web) or `api_key` (official API). */
function accountKind(account) {
  if (account.auth === 'api_key') return 'api_key'
  if (account.auth === 'cookie') return 'cookie'
  if (account.cookie || account.token) return 'cookie'
  return account.api_key ? 'api_key' : 'cookie'
}

function maskKey(key) {
  return key.length <= 8 ? '****' : `${key.slice(0, 4)}…${key.slice(-4)}`
}

// ── web session transport (cookie accounts) ──────────────────────────────────

/** FOFA front-end signature input: non-empty params, key-sorted, key+value concatenated. */
function signedString(params) {
  return Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '' && params[key] !== false)
    .sort()
    .map((key) => key + String(params[key]))
    .join('')
}

function tokenFromCookie(cookie = '') {
  for (const part of cookie.split(';')) {
    const trimmed = part.trim()
    if (trimmed.startsWith('fofa_token=')) return trimmed.slice('fofa_token='.length)
  }
  return ''
}

async function sessionRequest(account, method, endpoint, { params = {}, body } = {}, signal) {
  const query = { ...params, ts: String(Date.now()), lang: 'zh-CN' }
  query.sign = rsaSign('RSA-SHA256', Buffer.from(signedString(query), 'utf8'), await getSigningKey()).toString('base64')
  query.app_id = APP_ID
  const url = `${SESSION_BASE}/${endpoint}?${new URLSearchParams(query).toString()}`
  const headers = {
    accept: 'application/json',
    'user-agent': USER_AGENT,
    referer: 'https://fofa.info/',
    'x-fofa-timezone': 'Asia/Shanghai',
    authorization: account.token || tokenFromCookie(account.cookie),
    cookie: account.cookie,
  }
  const init = { method, headers }
  if (body !== undefined) {
    const signed = { ...body, ts: Date.now(), lang: 'zh-CN' }
    signed.sign = rsaSign('RSA-SHA256', Buffer.from(signedString(signed), 'utf8'), await getSigningKey()).toString('base64')
    signed.app_id = APP_ID
    init.body = JSON.stringify(signed)
    init.headers = { ...headers, 'content-type': 'application/json' }
  }
  const payload = await fetchJson(url, init, signal)
  const code = String(payload.code ?? 0)
  if (code !== '0' && code !== '200') throw new FofaApiError(payload.message || `FOFA code ${code}`)
  return payload.data ?? {}
}

/** GET /v1/search — one page of the web query, consuming web quota. */
export async function webSearch(account, { query, page = 1, size = 10, filterType = 'last_year' }, signal) {
  return sessionRequest(account, 'GET', 'search', {
    params: { qbase64: Buffer.from(query, 'utf8').toString('base64'), filter_type: filterType, page, size },
  }, signal)
}

// ── official API transport (api_key accounts) ────────────────────────────────

let lastOfficialAt = 0

async function officialGet(path, params, signal) {
  const wait = MIN_INTERVAL_MS - (Date.now() - lastOfficialAt)
  if (wait > 0) await sleep(wait, signal)
  lastOfficialAt = Date.now()
  const url = new URL(`${OFFICIAL_BASE}/${path}`)
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value))
  }
  const payload = await fetchJson(url, {
    headers: { accept: 'application/json', 'user-agent': USER_AGENT, referer: 'https://fofa.info/' },
  }, signal)
  if (payload.error === true) throw new FofaApiError(payload.errmsg || 'FOFA API error')
  return payload
}

function toBase64(query) {
  return Buffer.from(query, 'utf8').toString('base64')
}

function normalizeFields(fields) {
  const columns = String(fields ?? DEFAULT_FIELDS).split(',').map((column) => column.trim()).filter(Boolean)
  return columns.length ? columns : DEFAULT_FIELDS.split(',')
}

function toRow(columns, raw) {
  if (Array.isArray(raw)) return Object.fromEntries(columns.map((column, index) => [column, raw[index] ?? null]))
  return raw && typeof raw === 'object' ? raw : { value: raw }
}

/** GET /api/v1/search/all — one page of the official query. */
export async function searchAll({ key, query, fields = DEFAULT_FIELDS, page = 1, size = 100, full = false, signal }) {
  return officialGet('search/all', {
    key, qbase64: toBase64(query), fields, page, size, full: full ? 'true' : 'false', r_type: 'json',
  }, signal)
}

/** GET /api/v1/search/next — every page through the `next` cursor, handed to `onRow` in order. */
export async function downloadRows({ key, query, fields = DEFAULT_FIELDS, size = 100, full = false, maxRows = 0, signal, onRow }) {
  let token = ''
  let total = 0
  let written = 0
  let pages = 0
  for (;;) {
    signal?.throwIfAborted()
    const params = { key, qbase64: toBase64(query), fields, size, full: full ? 'true' : 'false', r_type: 'json' }
    if (token) params.next = token
    const data = await officialGet('search/next', params, signal)
    pages += 1
    if (Number.isFinite(Number(data.size))) total = Number(data.size)
    const results = Array.isArray(data.results) ? data.results : []
    for (const raw of results) {
      if (maxRows > 0 && written >= maxRows) break
      await onRow(raw)
      written += 1
    }
    token = typeof data.next === 'string' ? data.next : ''
    if (!token || results.length === 0 || (maxRows > 0 && written >= maxRows) || (total > 0 && written >= total)) break
  }
  return { total, written, pages }
}

// ── web quota and download (cookie accounts) ─────────────────────────────────

/** Web quota: consumption pools first, profile - usage as fallback. */
async function readWebQuota(account, signal) {
  const [consumption, profile, usage] = await Promise.allSettled([
    sessionRequest(account, 'GET', 'm/data_usage/consumption', {}, signal),
    sessionRequest(account, 'GET', 'm/profile', {}, signal),
    sessionRequest(account, 'GET', 'm/data_usage/month', {}, signal),
  ])
  if (consumption.status === 'rejected' && profile.status === 'rejected' && usage.status === 'rejected') {
    throw consumption.reason
  }
  const current = consumption.status === 'fulfilled' ? (consumption.value.current ?? {}) : {}
  const pools = Array.isArray(current.pools) ? current.pools : null
  const info = profile.status === 'fulfilled' ? (profile.value.info ?? {}) : {}
  const limit = info.data_limit ?? {}
  const used = usage.status === 'fulfilled' ? usage.value : {}
  const limitOf = (key) => num(limit[key])
  const usedOf = (key) => num(used[key])
  const pool = pools?.find((entry) => entry.key === 'web_data')
  const webData = pool
    ? { total: num(pool.total), remaining: num(pool.remaining), percent: Number.isFinite(Number(pool.percent)) ? Number(pool.percent) : null }
    : { total: limitOf('web_data'), remaining: Math.max(0, limitOf('web_data') - usedOf('web_data')), percent: null }
  const queryLimit = limitOf('web_query')
  const queryUsed = usedOf('web_query')
  return {
    status: 'ok',
    source: pool ? 'consumption' : 'profile+usage',
    username: info.username || account.username || null,
    email: info.email || account.email || null,
    web_data: webData,
    web_query: queryLimit > 0 ? { limit: queryLimit, used: queryUsed, remaining: Math.max(0, queryLimit - queryUsed) } : null,
    f_balance: pools ? num(current.fBalance) : num(info.fofa_point),
  }
}

/** GET /v1/m/downloads/fields — the fields this account may export, with `free_num`. */
export async function webDownloadFields(account, signal) {
  return sessionRequest(account, 'GET', 'm/downloads/fields', {}, signal)
}

/**
 * Export a query through the web pipeline: submit, poll the record, fetch the file.
 * Consumes `web_data`.
 * @returns `{ id, linkPath, amount, csv }`.
 */
export async function webDownload(account, { query, fields, limit, filterType = 'last_year', fileName, signal }) {
  const submitted = await sessionRequest(account, 'POST', 'm/search/download', {
    body: {
      query,
      qbase64: Buffer.from(query, 'utf8').toString('base64'),
      limit: Number(limit),
      format: 'csv',
      fields,
      file_name: fileName,
      filter_type: filterType,
    },
  }, signal)
  const id = typeof submitted === 'object' && submitted !== null
    ? Number(submitted.id ?? submitted.task_id ?? 0)
    : Number(submitted ?? 0)
  if (!Number.isFinite(id) || id <= 0) throw new FofaApiError(`导出任务提交失败：${JSON.stringify(submitted).slice(0, 200)}`)
  let record
  for (let attempt = 0; attempt < DOWNLOAD_POLL_TRIES; attempt += 1) {
    signal?.throwIfAborted()
    await sleep(DOWNLOAD_POLL_MS, signal)
    const list = await sessionRequest(account, 'GET', 'm/downloads', { params: { page: 1, size: 100 } }, signal)
    record = (list.downloads ?? []).find((entry) => Number(entry.id) === id)
    if (record && record.link_path) break
  }
  if (!record?.link_path) throw new FofaApiError(`导出任务 ${id} 未在 ${(DOWNLOAD_POLL_TRIES * DOWNLOAD_POLL_MS) / 1000}s 内完成`)
  const url = record.link_path.startsWith('http') ? record.link_path : WEB_BASE + record.link_path
  const response = await fetch(url, {
    headers: {
      'user-agent': USER_AGENT,
      accept: '*/*',
      cookie: account.cookie,
      authorization: account.token || tokenFromCookie(account.cookie),
      referer: 'https://fofa.info/userInfo/downloadRecords',
    },
    signal: withTimeout(signal),
  })
  if (!response.ok) throw new FofaApiError(`下载导出文件失败：HTTP ${response.status}`, response.status)
  return { id, linkPath: record.link_path, amount: num(record.amount), csv: await response.text() }
}

/** The web export endpoint accepts only Chinese, letters, digits, `-` and `_` in a file name. */
function safeFileName(value) {
  const cleaned = String(value).replace(/[^0-9A-Za-z\u4e00-\u9fa5_-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  return cleaned || 'fofa-export'
}

// ── CSV helpers ─────────────────────────────────────────────────────────────

function csvCell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** Parse an RFC-4180 CSV document into rows of cells (quotes and embedded newlines included). */
function parseCsv(text) {
  const rows = []
  let row = []
  let cell = ''
  let quoted = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { cell += '"'; index += 1 } else quoted = false
      } else cell += char
      continue
    }
    if (char === '"') { quoted = true; continue }
    if (char === ',') { row.push(cell); cell = ''; continue }
    if (char === '\r') continue
    if (char === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue }
    cell += char
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}

// ── account store: add and remove logins ─────────────────────────────────────

/** Write accounts.json through a temp file so a concurrent reader never sees a partial file. */
async function writeAccounts(accounts) {
  const temp = `${ACCOUNTS_FILE}.${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify({ accounts }, null, 2)}\n`, { mode: 0o600 })
  await rename(temp, ACCOUNTS_FILE)
}

/** Accept either a raw Cookie header or the browser's copied `requestHeaders` JSON blob. */
export function cookieHeaderFromInput(input) {
  const text = String(input ?? '').trim()
  if (!text) throw new FofaApiError('Cookie 不能为空')
  if (text.startsWith('{') && text.includes('requestHeaders')) {
    let parsed
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new FofaApiError('requestHeaders JSON 解析失败')
    }
    const headers = parsed?.requestHeaders?.headers
    const cookie = Array.isArray(headers)
      ? headers.find((header) => String(header?.name ?? '').toLowerCase() === 'cookie')?.value
      : undefined
    if (!cookie) throw new FofaApiError('requestHeaders 里没有 Cookie 头')
    return String(cookie).trim()
  }
  return text
}

function userInfoFromCookie(cookie) {
  const raw = cookieValue(cookie, 'user')
  if (!raw) return {}
  try {
    const user = JSON.parse(decodeURIComponent(raw))
    return { username: user.username ?? null, email: user.email ?? null }
  } catch {
    return {}
  }
}

function uniqueId(accounts, base, suffix) {
  const taken = new Set(accounts.map((account) => account.id))
  if (!taken.has(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${suffix}`
}

/** Verify a cookie against the web profile, then store it as a cookie account. */
async function addCookieAccount(input, name) {
  const cookie = cookieHeaderFromInput(input)
  if (!tokenFromCookie(cookie)) throw new FofaApiError('Cookie 里没有 fofa_token，无法用于网页端点')
  const account = { cookie }
  const profile = await sessionRequest(account, 'GET', 'm/profile', {}).catch((error) => {
    throw new FofaApiError(`Cookie 验证失败：${messageOf(error)}`)
  })
  const info = profile.info ?? {}
  if (!info.username) throw new FofaApiError('Cookie 验证失败：profile 未返回 username')
  const accounts = await loadAccounts()
  const existing = accounts.find((entry) => entry.kind === 'cookie' && entry.id === info.username)
  const record = {
    id: existing?.id ?? uniqueId(accounts, info.username, String(Date.now())),
    name: name || existing?.name || info.username,
    auth: 'cookie',
    cookie,
    enabled: true,
  }
  const next = accounts.map((entry) => (entry.id === record.id ? record : entry))
  if (!existing) next.push(record)
  await writeAccounts(next.map(({ kind, ...rest }) => rest))
  return { id: record.id, kind: 'cookie', username: info.username, email: info.email ?? null, replaced: Boolean(existing) }
}

/** Verify an API key against the official API, then store it as an api_key account. */
async function addApiKeyAccount(input, name) {
  const key = String(input ?? '').trim()
  if (!key) throw new FofaApiError('API Key 不能为空')
  if (/\s/.test(key)) throw new FofaApiError('API Key 不能包含空白字符')
  const payload = await officialGet('info/my', { key }).catch((error) => {
    throw new FofaApiError(`API Key 验证失败：${messageOf(error)}`)
  })
  if (!payload.username) throw new FofaApiError('API Key 验证失败：info/my 未返回 username')
  const accounts = await loadAccounts()
  const existing = accounts.find((entry) => entry.kind === 'api_key' && entry.id === payload.username)
  const record = {
    id: existing?.id ?? uniqueId(accounts, payload.username, String(Date.now())),
    name: name || existing?.name || payload.username,
    auth: 'api_key',
    api_key: key,
    enabled: true,
  }
  const next = accounts.map((entry) => (entry.id === record.id ? record : entry))
  if (!existing) next.push(record)
  await writeAccounts(next.map(({ kind, ...rest }) => rest))
  return { id: record.id, kind: 'api_key', username: payload.username, email: payload.email ?? null, replaced: Boolean(existing) }
}

/** Classify one pasted line. A 32-hex string is an API key; cookie-ish text is a cookie. */
function classifyCredential(text) {
  const value = String(text ?? '').trim()
  if (!value) return null
  if (/^[0-9a-fA-F]{32}$/.test(value)) return 'api_key'
  if (value.startsWith('{') || value.includes('fofa_token=') || value.includes('user=')) return 'cookie'
  if (value.includes('=') && value.includes(';')) return 'cookie'
  return null
}

/** Add several credentials at once, recognising each line independently. */
async function addBatchCredentials(input) {
  const lines = String(input ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const results = []
  for (const line of lines) {
    const kind = classifyCredential(line)
    if (!kind) {
      results.push({ ok: false, kind: 'unknown', input: `${line.slice(0, 24)}${line.length > 24 ? '…' : ''}`, error: '无法识别：既不是 32 位 API Key，也不是 Cookie' })
      continue
    }
    try {
      const added = kind === 'api_key' ? await addApiKeyAccount(line) : await addCookieAccount(line)
      results.push({ ok: true, ...added })
    } catch (error) {
      results.push({ ok: false, kind, input: `${line.slice(0, 24)}${line.length > 24 ? '…' : ''}`, error: messageOf(error) })
    }
  }
  const addedCount = results.filter((entry) => entry.ok).length
  return { ok: true, total: lines.length, added: addedCount, failed: results.length - addedCount, results }
}

/** Remove one account by id; the last account may be removed too. */
async function removeAccount(id) {
  const accounts = await loadAccounts()
  if (!accounts.some((account) => account.id === id)) throw new FofaApiError(`未找到账号 ${id}`)
  const next = accounts.filter((account) => account.id !== id)
  await writeAccounts(next.map(({ kind, ...rest }) => rest))
  return { id, removed: true, remaining: next.map((account) => account.id) }
}

// ── quota ────────────────────────────────────────────────────────────────────

async function readApiQuota(key, signal) {
  const payload = await officialGet('info/my', { key }, signal)
  return {
    status: 'ok',
    username: payload.username || null,
    email: payload.email || null,
    remain_api_query: num(payload.remain_api_query),
    remain_api_data: num(payload.remain_api_data),
    remain_free_point: num(payload.remain_free_point),
    fofa_point: num(payload.fofa_point),
    fcoin: num(payload.fcoin),
    vip_level: num(payload.vip_level),
    isvip: payload.isvip === true,
  }
}

async function readAccount(account) {
  if (account.kind === 'api_key') {
    const key = typeof account.api_key === 'string' ? account.api_key : ''
    if (!key) {
      return { id: account.id, name: account.name || account.id, kind: 'api_key', status: 'error', error: 'accounts.json 缺少 api_key' }
    }
    const api = await readApiQuota(key).then(
      (quota) => quota,
      (error) => ({ status: 'error', error: messageOf(error) }),
    )
    const apiOk = api.status === 'ok'
    return {
      id: account.id,
      name: account.name || account.id,
      kind: 'api_key',
      status: apiOk ? 'ok' : 'error',
      auth: 'api_key',
      username: (apiOk && api.username) || account.username || null,
      email: (apiOk && api.email) || account.email || null,
      api_key: { masked: maskKey(key) },
      web_quota: null,
      api_quota: api,
      remaining: apiOk ? api.remain_api_data : null,
      remaining_source: apiOk ? 'api_data' : null,
    }
  }
  const web = await readWebQuota(account).then(
    (quota) => quota,
    (error) => ({ status: 'error', error: messageOf(error) }),
  )
  const webOk = web.status === 'ok'
  return {
    id: account.id,
    name: account.name || account.id,
    kind: 'cookie',
    status: webOk ? 'ok' : 'error',
    auth: 'cookie',
    username: (webOk && web.username) || account.username || null,
    email: (webOk && web.email) || account.email || null,
    api_key: null,
    web_quota: web,
    api_quota: null,
    remaining: webOk ? web.web_data.remaining : null,
    remaining_source: webOk ? 'web_data' : null,
  }
}

/** One account's download and query allowances, whichever endpoint family it uses. */
function allowancesOf(account) {
  if (account.kind === 'cookie') {
    const web = account.web_quota ?? {}
    if (web.status !== 'ok') return null
    return { download: num(web.web_data?.remaining), query: web.web_query ? num(web.web_query.remaining) : null }
  }
  const api = account.api_quota ?? {}
  if (api.status !== 'ok') return null
  return { download: num(api.remain_api_data), query: num(api.remain_api_query) }
}

export async function collectQuota() {
  const accounts = await loadAccounts()
  const results = await Promise.all(accounts.map((account) => readAccount(account).catch((error) => ({
    id: account.id,
    name: account.name || account.id,
    kind: account.kind,
    status: 'error',
    error: messageOf(error),
  }))))
  // Valid accounts first, invalid ones after; stable within each group.
  results.sort((left, right) => Number(right.status === 'ok') - Number(left.status === 'ok'))
  const totals = { download: 0, query: 0, download_accounts: 0, query_accounts: 0 }
  for (const account of results) {
    const allowance = allowancesOf(account)
    if (!allowance) continue
    totals.download += allowance.download
    totals.download_accounts += 1
    if (allowance.query !== null) {
      totals.query += allowance.query
      totals.query_accounts += 1
    }
  }
  return { timestamp: Date.now(), totals, accounts: results }
}

// ── HTTP route ───────────────────────────────────────────────────────────────

/** Quota is cached indefinitely; only an explicit force (refresh / before download) re-reads FOFA. */
let cachedQuota = null
let activeSample

/** Forget the cached sample; the next read talks to FOFA again. */
function invalidateQuotaCache() {
  cachedQuota = null
}

async function sample(force = false) {
  if (!force && cachedQuota) return cachedQuota
  if (!activeSample) {
    activeSample = collectQuota().then((quota) => {
      cachedQuota = quota
      return quota
    }).finally(() => { activeSample = undefined })
  }
  return activeSample
}

/** POST /api/local-fofa-quota/accounts — add or remove one login. */
async function serveAccounts(request) {
  let body
  try {
    body = await request.json()
  } catch {
    return jsonResponse({ error: 'invalid-json' }, 400)
  }
  const action = String(body?.action ?? '')
  try {
    if (action === 'add-cookie') {
      const result = await addCookieAccount(body.value, body.name)
      invalidateQuotaCache()
      return jsonResponse({ ok: true, ...result })
    }
    if (action === 'add-api-key') {
      const result = await addApiKeyAccount(body.value, body.name)
      invalidateQuotaCache()
      return jsonResponse({ ok: true, ...result })
    }
    if (action === 'add-batch') {
      const result = await addBatchCredentials(body.value)
      if (result.added > 0) invalidateQuotaCache()
      return jsonResponse(result)
    }
    if (action === 'remove') {
      const result = await removeAccount(String(body.id ?? ''))
      invalidateQuotaCache()
      return jsonResponse({ ok: true, ...result })
    }
    return jsonResponse({ error: 'unknown-action', action }, 400)
  } catch (error) {
    return jsonResponse({ ok: false, error: messageOf(error) }, 400)
  }
}

function jsonResponse(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
  })
}

async function serveQuota(request) {
  try {
    const force = new URL(request.url).searchParams.get('force') === '1'
    const quota = await sample(force)
    return new Response(JSON.stringify(quota), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    })
  } catch {
    return new Response(JSON.stringify({ error: 'quota-unavailable' }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
  }
}

// ── agent tools ──────────────────────────────────────────────────────────────

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function pickAccount(accounts, id) {
  if (id !== undefined && id !== null && id !== '') {
    const found = accounts.find((account) => account.id === id || account.name === id)
    if (!found) throw new Error(`未找到账号 ${id}；已配置：${accounts.map((account) => account.id).join('、') || '无'}`)
    return found
  }
  if (accounts.length === 0) throw new Error('accounts.json 中没有启用的账号')
  return accounts[0]
}

function resolveOutputPath(cwd, outputPath, accountId, format) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '_')
  const target = typeof outputPath === 'string' && outputPath
    ? (isAbsolute(outputPath) ? outputPath : resolve(cwd, outputPath))
    : join(cwd, `fofa_${accountId}_${stamp}.${format}`)
  const rel = relative(cwd, target)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`output_path 必须位于会话工作目录内：${cwd}`)
  return target
}

async function writeText(target, text) {
  await mkdir(dirname(target), { recursive: true })
  const handle = await open(target, 'w')
  try {
    await handle.write(text)
  } finally {
    await handle.close()
  }
}

function registerTools(ctx) {
  const quotaTool = {
    name: 'fofa_quota',
    description: '读取已配置 FOFA 账号的剩余额度。cookie 账号返回 Web 额度（网页「本月余额」）；api_key 账号返回官方 API 额度。不返回 Cookie 和完整 API Key。无参数。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: TEXT_OUTPUT,
    async execute() {
      return JSON.stringify(await sample(), null, 2)
    },
  }

  const searchTool = {
    name: 'fofa_search',
    description: '执行一次 FOFA 查询。cookie 账号走网页端点 /v1/search（消耗 Web 额度）；api_key 账号走官方 API /api/v1/search/all。返回命中总数和前 max_rows 行。账号缺省取 accounts.json 中第一个启用的账号。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'FOFA 查询语法，例如 domain="example.com"' },
        account: { type: 'string', description: '账号 id；缺省取第一个启用的账号' },
        fields: { type: 'string', description: '逗号分隔字段，默认 host,ip,port' },
        page: { type: 'integer', description: '页码，从 1 开始，默认 1' },
        size: { type: 'integer', description: '每页条数，默认 100（网页端点上限 100）' },
        full: { type: 'boolean', description: 'api_key 账号：true 搜索全部数据，默认 false（一年内）' },
        filter_type: { type: 'string', enum: ['last_week', 'last_month', 'half_year', 'last_year', 'all', 'custom'], description: 'cookie 账号的时间筛选：last_week（最近一周）/ last_month / half_year / last_year / all / custom，默认 last_year' },
        max_rows: { type: 'integer', description: '返回给模型的最大行数，默认 20，最大 1000' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const query = String(args.query ?? '').trim()
      if (!query) throw new Error('query 不能为空')
      // Refresh the cached quota before a download so the web-export limit uses current data.
      await sample(true)
      const account = pickAccount(await loadAccounts(), args.account)
      const columns = normalizeFields(args.fields)
      const maxRows = clampInt(args.max_rows, 20, 1, 1000)
      const size = clampInt(args.size, 100, 2, account.kind === 'cookie' ? 100 : 10000)
      const page = clampInt(args.page, 1, 1, 1_000_000)

      if (account.kind === 'cookie') {
        const data = await webSearch(account, {
          query, page, size, filterType: args.filter_type || 'last_year',
        }, exec.signal).catch((error) => { throw new Error(`FOFA 网页端点（账号 ${account.id}）：${messageOf(error)}`) })
        const assets = Array.isArray(data.assets) ? data.assets : []
        const rows = assets.slice(0, maxRows).map((raw) => toRow(columns, raw))
        return JSON.stringify({
          account: account.id,
          endpoint: 'web /v1/search',
          query,
          total: num(data.page?.total),
          page: data.page?.num ?? page,
          fields: columns,
          returned: rows.length,
          rows,
          consumed_fpoint: data.consumed_fpoint ?? null,
        }, null, 2)
      }

      const key = String(account.api_key ?? '')
      const data = await searchAll({
        key, query, fields: columns.join(','), page, size, full: args.full === true, signal: exec.signal,
      }).catch((error) => { throw new Error(`FOFA API（账号 ${account.id}）：${messageOf(error)}`) })
      const results = Array.isArray(data.results) ? data.results : []
      const rows = results.slice(0, maxRows).map((raw) => toRow(columns, raw))
      return JSON.stringify({
        account: account.id,
        endpoint: 'api /v1/search/all',
        query,
        total: num(data.size),
        page: data.page ?? page,
        fields: columns,
        returned: rows.length,
        rows,
        consumed_fpoint: data.consumed_fpoint ?? null,
        required_fpoints: data.required_fpoints ?? null,
      }, null, 2)
    },
  }

  const downloadTool = {
    name: 'fofa_download',
    description: '把一条 FOFA 查询的结果下载到会话工作目录。cookie 账号走网页导出（/v1/m/search/download 提交、轮询记录、取文件，消耗 Web 额度，服务端 CSV）；api_key 账号走官方 API /api/v1/search/next 游标翻页。max_rows=0 表示全部。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'FOFA 查询语法' },
        account: { type: 'string', description: '账号 id；缺省取第一个启用的账号' },
        fields: { type: 'string', description: '逗号分隔字段；cookie 账号缺省为网页导出的常用字段' },
        format: { type: 'string', enum: ['csv', 'jsonl'], description: '文件格式，默认 csv' },
        size: { type: 'integer', description: 'api_key 账号的每页条数，默认 100' },
        max_rows: { type: 'integer', description: '最多写入行数，0 表示全部（默认）' },
        full: { type: 'boolean', description: 'api_key 账号：true 搜索全部数据，默认 false（一年内）' },
        filter_type: { type: 'string', enum: ['last_week', 'last_month', 'half_year', 'last_year', 'all', 'custom'], description: 'cookie 账号的时间筛选：last_week（最近一周）/ last_month / half_year / last_year / all / custom，默认 last_year' },
        output_path: { type: 'string', description: '输出文件路径，相对会话工作目录；缺省自动命名' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const query = String(args.query ?? '').trim()
      if (!query) throw new Error('query 不能为空')
      const account = pickAccount(await loadAccounts(), args.account)
      const format = args.format === 'jsonl' ? 'jsonl' : 'csv'
      const maxRows = clampInt(args.max_rows, 0, 0, 10_000_000)
      const cwd = exec.agent === undefined ? process.cwd() : await ctx.workingDirectory.ensure(exec.agent, exec.signal)

      if (account.kind === 'cookie') {
        const columns = args.fields
          ? normalizeFields(args.fields)
          : (await webDownloadFields(account, exec.signal).catch(() => ({ fields: [] }))).fields
              ?.filter((field) => field.have_perm !== false)
              .map((field) => field.field)
              .filter((field) => DEFAULT_DOWNLOAD_FIELDS.includes(field)) ?? DEFAULT_DOWNLOAD_FIELDS
        const chosen = columns.length ? columns : DEFAULT_DOWNLOAD_FIELDS
        let limit = maxRows
        if (limit === 0) {
          const probe = await webSearch(account, { query, page: 1, size: 2, filterType: args.filter_type || 'last_year' }, exec.signal)
            .catch((error) => { throw new Error(`FOFA 网页端点（账号 ${account.id}）：${messageOf(error)}`) })
          const total = num(probe.page?.total)
          const quota = await readWebQuota(account, exec.signal).catch(() => null)
          const free = quota?.web_data?.remaining ?? total
          limit = Math.max(1, Math.min(total || free, free))
        }
        const target = resolveOutputPath(cwd, args.output_path, account.id, format)
        const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '')
        const exported = await webDownload(account, {
          query,
          fields: chosen,
          limit,
          filterType: args.filter_type || 'last_year',
          fileName: safeFileName(`fofa-${account.id}-${stamp}`),
          signal: exec.signal,
        }).catch((error) => { throw new Error(`FOFA 网页导出（账号 ${account.id}）：${messageOf(error)}`) })
        let rowsWritten = 0
        if (format === 'csv') {
          await writeText(target, exported.csv)
          rowsWritten = Math.max(0, parseCsv(exported.csv).length - 1)
        } else {
          const parsed = parseCsv(exported.csv)
          const header = parsed.shift() ?? []
          const lines = parsed
            .filter((row) => row.some((cell) => cell !== ''))
            .map((row) => JSON.stringify(Object.fromEntries(header.map((column, index) => [column, row[index] ?? null]))))
          await writeText(target, lines.length ? `${lines.join('\n')}\n` : '')
          rowsWritten = lines.length
        }
        if (rowsWritten === 0) await rm(target, { force: true }).catch(() => {})
        return JSON.stringify({
          account: account.id,
          endpoint: 'web /v1/m/search/download',
          query,
          total: exported.amount,
          rows_written: rowsWritten,
          export_id: exported.id,
          limit,
          format,
          fields: chosen,
          path: rowsWritten > 0 ? target : null,
        }, null, 2)
      }

      const key = String(account.api_key ?? '')
      const columns = normalizeFields(args.fields)
      const size = clampInt(args.size, 100, 1, 10000)
      const target = resolveOutputPath(cwd, args.output_path, account.id, format)
      await mkdir(dirname(target), { recursive: true })
      const handle = await open(target, 'w')
      let linesWritten = 0
      try {
        if (format === 'csv') await handle.write(`${columns.join(',')}\n`)
        const result = await downloadRows({
          key,
          query,
          fields: columns.join(','),
          size,
          full: args.full === true,
          maxRows,
          signal: exec.signal,
          onRow: async (raw) => {
            const row = toRow(columns, raw)
            const line = format === 'csv'
              ? `${columns.map((column) => csvCell(row[column])).join(',')}\n`
              : `${JSON.stringify(row)}\n`
            await handle.write(line)
            linesWritten += 1
          },
        }).catch((error) => { throw new Error(`FOFA API（账号 ${account.id}）：${messageOf(error)}`) })
        return JSON.stringify({
          account: account.id,
          endpoint: 'api /v1/search/next',
          query,
          total: result.total,
          rows_written: result.written,
          pages: result.pages,
          format,
          fields: columns,
          path: target,
        }, null, 2)
      } catch (error) {
        if (linesWritten === 0) await rm(target, { force: true }).catch(() => {})
        throw error
      } finally {
        await handle.close()
      }
    },
  }

  ctx.effect(() => ctx.tools.register(quotaTool), 'local-fofa-quota: fofa_quota tool')
  ctx.effect(() => ctx.tools.register(searchTool), 'local-fofa-quota: fofa_search tool')
  ctx.effect(() => ctx.tools.register(downloadTool), 'local-fofa-quota: fofa_download tool')
}

/** Host half: the authenticated quota route and the FOFA agent tools. */
export function apply(ctx) {
  ctx.effect(() => ctx.connection.fetch.register({
    path: QUOTA_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: serveQuota,
  }), 'local-fofa-quota: quota route')
  ctx.effect(() => ctx.connection.fetch.register({
    path: ACCOUNTS_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: serveAccounts,
  }), 'local-fofa-quota: accounts route')
  registerTools(ctx)
}

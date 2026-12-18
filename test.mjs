import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

// Offline smoke test: no network access and no real accounts.json required.
// A stub React + stub DSH context drive the real client.js panel so we can
// assert the structural markers the sidebar UI relies on.

const fakeSnapshot = {
  timestamp: new Date().toISOString(),
  totals: { download: 1234, query: 5678 },
  accounts: [
    {
      id: 'account-a', name: 'account-a', kind: 'cookie', status: 'ok',
      web_quota: { status: 'ok', web_data: { remaining: 100 }, web_query: { remaining: 200 } },
    },
    {
      id: 'account-b', name: 'account-b', kind: 'api_key', status: 'ok',
      api_quota: { status: 'ok', remain_api_data: 300, remain_api_query: 400 },
    },
  ],
}

function makeReact() {
  const Fragment = Symbol('Fragment')
  const createElement = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children
      .flat(Infinity)
      .filter((child) => child !== null && child !== undefined && typeof child !== 'boolean'),
  })
  return {
    Fragment,
    createElement,
    useState: (initial) => [initial, () => {}],
    useCallback: (fn) => fn,
    useEffect: () => {},
    useSyncExternalStore: () => ({
      snapshot: fakeSnapshot, pending: false, error: null, notice: null,
    }),
  }
}

let registered = null
globalThis.window = {
  __ModuleLoader__: {
    load(mod) {
      assert.equal(mod.id, '@local/dsh-fofa-quota', 'client module id')
      registered = mod
    },
  },
}
globalThis.document = { baseURI: 'http://localhost/' }
globalThis.fetch = () => { throw new Error('offline test must not access the network') }

await import('./client.js')
assert.ok(registered && typeof registered.factory === 'function', 'client.js must register a factory')

const clientModule = registered.factory((name) => {
  if (name === 'react') return makeReact()
  throw new Error(`unexpected dependency: ${name}`)
})
assert.ok(Array.isArray(clientModule.inject) && clientModule.inject.includes('slots'))

// Minimal DSH context: capture registrations made by apply().
const registrations = []
const ctx = {
  locale: {
    bind: () => (key, vars = {}) => String(key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')),
    register: () => {},
  },
  slots: {
    register: (meta, component) => {
      registrations.push({ meta, component })
      return { meta, component }
    },
    inject: (_name, factory) => {
      const produced = factory()
      // 'main' injects via a generator; drive it so register() is invoked.
      if (produced && typeof produced.next === 'function') for (const _item of produced) { /* collected */ }
      return produced
    },
  },
  effect: (fn) => { fn() },
}
clientModule.apply(ctx)

const main = registrations.find((entry) => entry.meta && entry.meta.name === 'main')
assert.ok(main && typeof main.component === 'function', 'main panel component must be registered')

// Expand the stub-React tree into plain nodes.
function render(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return null
  if (Array.isArray(node)) return node.map(render).filter(Boolean)
  if (typeof node === 'string' || typeof node === 'number') return node
  if (typeof node.type === 'function') return render(node.type(node.props))
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map(render).filter(Boolean),
  }
}

const tree = render(main.component())
assert.ok(tree, 'panel must render a tree')

const markers = {}
function walk(node) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { node.forEach(walk); return }
  if (typeof node !== 'object') return
  for (const key of Object.keys(node.props || {})) {
    if (key.startsWith('data-fofa-')) {
      if (!markers[key]) markers[key] = new Set()
      markers[key].add(String(node.props[key]))
    }
  }
  for (const child of node.children || []) walk(child)
}
walk(tree)

function expectMarker(name, values) {
  assert.ok(markers[name], `missing panel marker: ${name}`)
  for (const value of values) {
    assert.ok(
      markers[name].has(value),
      `${name}=${value} not found (got: ${[...markers[name]].join(', ')})`,
    )
  }
}

expectMarker('data-fofa-panel', ['true'])
expectMarker('data-fofa-total', ['download', 'query'])
expectMarker('data-fofa-login', ['cookie', 'api'])
expectMarker('data-fofa-account', ['account-a', 'account-b'])
expectMarker('data-fofa-kind', ['cookie', 'api_key'])
expectMarker('data-fofa-action', ['refresh', 'login-cookie', 'login-api', 'remove'])

// Static export / syntax check of index.js (import also verifies it parses).
const indexSource = await readFile(new URL('./index.js', import.meta.url), 'utf8')
for (const declaration of [
  'export const QUOTA_PATH',
  'export const ACCOUNTS_PATH',
  'export async function loadAccounts',
  'export async function collectQuota',
  'export function apply',
]) {
  assert.ok(indexSource.includes(declaration), `index.js must export: ${declaration}`)
}
const indexModule = await import('./index.js')
assert.equal(indexModule.QUOTA_PATH, '/api/local-fofa-quota/quota')
assert.equal(typeof indexModule.apply, 'function')

console.log('panel markers:', Object.fromEntries(
  Object.entries(markers).map(([key, value]) => [key, [...value].sort()]),
))
console.log('index.js exports: OK')
console.log('FOFA offline test: OK')

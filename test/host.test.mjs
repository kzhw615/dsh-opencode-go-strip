/**
 * Host half, exercised through the HTTP route it registers.
 *
 * `fetch` is stubbed, so these run offline and never touch a real key.
 */
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { apply } = await import(new URL('../index.js', import.meta.url).href)

const failures = []
function check(name, ok, detail) {
  if (!ok) failures.push(`${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const KEYS = 'opencode-go-usage/keys'
const LEGACY = 'opencode-go-usage/api-key'
const SECRET = 'test-key-0123456789'
const SECOND = 'second-key-9876543210'

const usageBody = {
  usage: {
    rolling: { status: 'ok', percent: 11.4, resetsAt: '2026-11-11T18:10:09.580Z' },
    weekly: { status: 'ok', percent: 71, resetsAt: '2026-11-15T00:00:00.580Z' },
    monthly: { status: 'rate-limited', percent: 93.2, resetsAt: '2026-12-01T00:00:00.580Z' },
  },
  plan: 'go',
}

let fetchCalls = 0
let fetchMode = 'ok'
let failedResponse
const releaseIndex = {
  format: 1,
  title: 'Releases',
  plugins: [{
    name: 'dsh-opencode-go-strip',
    versions: [{
      version: '1.2.0',
      publishTimestamp: 1_760_000_000,
      source: { type: 'git', url: 'https://github.com/kzhw615/dsh-opencode-go-strip.git', commit: 'a'.repeat(40) },
    }],
  }],
}
let releaseReachable = true
const fakeFetch = async (url) => {
  if (String(url).includes('raw.githubusercontent.com')) {
    if (!releaseReachable) throw new Error('offline')
    return new Response(JSON.stringify(releaseIndex), { status: 200 })
  }
  fetchCalls += 1
  if (fetchMode === 'unauthorized') return new Response('{}', { status: 401 })
  if (fetchMode === 'not-json') return new Response('<html>nope</html>', { status: 200 })
  if (fetchMode === 'garbage') return new Response(JSON.stringify({ hello: 'world' }), { status: 200 })
  if (fetchMode === 'server-error') {
    failedResponse = new Response('upstream failure details', { status: 500 })
    return failedResponse
  }
  return new Response(JSON.stringify(usageBody), { status: 200 })
}

/** An in-memory credential store that speaks both api-key and grant records. */
function makeStore() {
  const records = new Map()
  return {
    records,
    async readRecord(key) { return records.get(key) },
    async describeRecord() { return { configured: true, writable: true } },
    async modifyRecord(key, mutate) {
      const next = await mutate(records.get(key))
      if (next === undefined) records.delete(key)
      else records.set(key, next)
      return next
    },
    async deleteRecord(key) { records.delete(key) },
  }
}
const savedItems = (store) => store.records.get(KEYS)?.payload?.items ?? []

function makeHost({ credentials, fetchImpl = fakeFetch } = {}) {
  const registered = []
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    get(name) {
      if (name === 'connection') {
        // Connection's shared `/api` channel: the exact route is registered here
        // and reached only after Connection admitted the owner Peer.
        return { fetch: { register(route) { registered.push(route); return () => {} } } }
      }
      if (name === 'credentials') return credentials
      return undefined
    },
    on() { return () => {} },
    effect(callback) { const dispose = callback(); return () => { if (typeof dispose === 'function') dispose() } },
    inject(services, callback) {
      for (const service of services) if (ctx.get(service) === undefined) return
      callback({ get: (name) => ctx.get(name), effect: ctx.effect, on: ctx.on })
    },
  }
  globalThis.fetch = fetchImpl
  apply(ctx)
  return { route: registered[0] }
}

/** Drive the registered exact route the way Connection's shared handler does. */
async function call(host, path, { body = '{}' } = {}) {
  const endpoint = path.split('/').filter(Boolean).at(-1) ?? ''
  let fields = {}
  try {
    const parsed = JSON.parse(body)
    if (parsed !== null && typeof parsed === 'object') fields = parsed
  } catch {
    // A malformed body is forwarded verbatim so the handler's own refusal is exercised.
    const response = await host.route.fetch(new Request(`http://127.0.0.1${host.route.path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    }))
    const text = await response.text()
    let json
    try { json = JSON.parse(text) } catch { json = undefined }
    return { status: response.status, headers: { 'cache-control': response.headers.get('cache-control') }, body: text, json }
  }
  const response = await host.route.fetch(new Request(`http://127.0.0.1${host.route.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ endpoint, ...fields }),
  }))
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = undefined }
  return { status: response.status, headers: { 'cache-control': response.headers.get('cache-control') }, body: text, json }
}

const home = await mkdtemp(join(tmpdir(), 'ocg-test-'))
process.env.HOME = home
process.env.XDG_DATA_HOME = join(home, '.local', 'share')
process.env.OPENCODE_GO_API_KEY = SECRET

// ---- route shape and fences -------------------------------------------------
const host = makeHost()
check('registers one exact route on the /api channel', host.route?.path === '/api/opencode-go-usage', host.route?.path)
check('the route takes POST only', Array.isArray(host.route?.methods) && host.route.methods.join(',') === 'POST', JSON.stringify(host.route?.methods))
check('the route buffers its JSON body', host.route?.requestBody === 'buffered', String(host.route?.requestBody))
const malformed = await call(host, '/opencode-go-usage/usage', { body: '{oops' })
check('malformed body rejected', malformed.status === 400 && malformed.json?.error?.code === 'bad-request', String(malformed.status))

// ---- usage -----------------------------------------------------------------
const usage = await call(host, '/opencode-go-usage/usage')
check('usage answered', usage.status === 200 && usage.json?.ok === true, usage.body.slice(0, 120))
check('three windows in order', usage.json?.value?.windows?.map((w) => w.id).join(',') === 'rolling,weekly,monthly')
check('percent is preserved', usage.json?.value?.windows?.[2]?.percent === 93.2)
check('the key never appears in the payload', !usage.body.includes(SECRET))
check('responses are no-store', usage.headers['cache-control'] === 'no-store')

const beforeCache = fetchCalls
await call(host, '/opencode-go-usage/usage')
check('repeat calls are cached', fetchCalls === beforeCache, `${beforeCache} -> ${fetchCalls}`)
await call(host, '/opencode-go-usage/refresh')
check('refresh bypasses the cache', fetchCalls === beforeCache + 1)

// ---- failure mapping -------------------------------------------------------
fetchMode = 'unauthorized'
check('401 maps to unauthorized', (await call(host, '/opencode-go-usage/refresh')).json?.error?.code === 'unauthorized')
fetchMode = 'garbage'
check('unknown payload reported', (await call(host, '/opencode-go-usage/refresh')).json?.error?.code === 'unexpected-payload')
fetchMode = 'not-json'
check('non-JSON body reported as payload problem', (await call(host, '/opencode-go-usage/refresh')).json?.error?.code === 'unexpected-payload')
fetchMode = 'server-error'
const serverError = (await call(host, '/opencode-go-usage/refresh')).json
check('other non-2xx statuses map to http', serverError?.error?.code === 'http' && serverError?.error?.details?.status === 500, JSON.stringify(serverError))
check('a failed response body is not read', failedResponse?.bodyUsed === false, String(failedResponse?.bodyUsed))
fetchMode = 'ok'

// ---- windows[] variant ------------------------------------------------------
const arrayHost = makeHost({
  fetchImpl: async () => new Response(JSON.stringify({
    windows: [{ name: 'rolling-5h', percent: 5, resetsAt: null }, { name: 'weekly', percent: 20 }, { name: 'monthly', percent: 40, status: 'ok' }],
  }), { status: 200 }),
})
check('windows[] variant accepted', (await call(arrayHost, '/opencode-go-usage/usage')).json?.value?.windows?.length === 3)

// ---- endpoints --------------------------------------------------------------
check('unknown endpoint reported', (await call(host, '/opencode-go-usage/nope')).json?.error?.code === 'unknown-endpoint')
const nameless = await host.route.fetch(new Request(`http://127.0.0.1${host.route.path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({}),
}))
check('a body naming no endpoint is refused', (await nameless.json()).error?.code === 'unknown-endpoint')

// ---- saved keys beat the environment ---------------------------------------
delete process.env.OPENCODE_GO_API_KEY
const store = makeStore()
const storeHost = makeHost({ credentials: store })
check('missing key reported', (await call(storeHost, '/opencode-go-usage/usage')).json?.error?.code === 'no-key')

const first = await call(storeHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: `  ${SECRET}  ` }) })
check('setKey trims and stores', first.json?.ok === true && savedItems(store)[0]?.key === SECRET)
check('setKey masks the value', typeof first.json?.value?.masked === 'string' && !first.json.value.masked.includes(SECRET))
check('the first key becomes active', first.json?.value?.activeId === savedItems(store)[0]?.id)
check('empty key rejected', (await call(storeHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: '  ' }) })).json?.error?.code === 'invalid-key')
check('quota works after saving a key', (await call(storeHost, '/opencode-go-usage/usage')).json?.value?.keySource === 'stored')

// ---- several keys, one active ----------------------------------------------
const second = await call(storeHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: SECOND, label: 'Work' }) })
check('a second key is appended', savedItems(store).length === 2 && savedItems(store)[1].label === 'Work')
check('the newest key becomes active', second.json?.value?.activeId === savedItems(store)[1].id)
check('both keys are listed', second.json?.value?.items?.length === 2)
check('every listed key is masked', second.json?.value?.items?.every((item) => typeof item.masked === 'string' && !item.masked.includes(SECRET) && !item.masked.includes(SECOND)))

const firstId = savedItems(store)[0].id
const secondId = savedItems(store)[1].id
const switched = await call(storeHost, '/opencode-go-usage/selectKey', { body: JSON.stringify({ id: firstId }) })
check('selectKey switches the active key', switched.json?.value?.activeId === firstId)
check('the switch is persisted', store.records.get(KEYS).payload.active === firstId)
check('selecting an unknown key is refused', (await call(storeHost, '/opencode-go-usage/selectKey', { body: JSON.stringify({ id: 'nope' }) })).json?.error?.code === 'unknown-key')

const replaced = await call(storeHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ id: secondId, key: `${SECOND}-rotated`, label: 'Work 2' }) })
check('editing a saved key replaces it in place', savedItems(store).length === 2 && savedItems(store)[1].key === `${SECOND}-rotated`)
check('editing keeps the label update', savedItems(store)[1].label === 'Work 2' && replaced.json?.value?.activeId === secondId)

const removed = await call(storeHost, '/opencode-go-usage/clearKey', { body: JSON.stringify({ id: secondId }) })
check('clearKey removes only that key', savedItems(store).length === 1 && removed.json?.ok === true)
check('the remaining key becomes active', removed.json?.value?.activeId === firstId)

// ---- session-only key -------------------------------------------------------
const memoryStore = makeStore()
const memoryHost = makeHost({ credentials: memoryStore })
const memorySave = await call(memoryHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: SECRET, persist: false }) })
check('session-only save reports the memory source', memorySave.json?.value?.source === 'memory')
check('session-only save writes nothing', memoryStore.records.get(KEYS) === undefined)
check('the session key is listed', memorySave.json?.value?.items?.[0]?.id === 'session')
check('the session key is active', memorySave.json?.value?.activeId === 'session')
check('session-only key is used for queries', (await call(memoryHost, '/opencode-go-usage/usage')).json?.value?.keySource === 'memory')

await call(memoryHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: SECOND }) })
check('saving a stored key drops the session one', (await call(memoryHost, '/opencode-go-usage/key')).json?.value?.source === 'stored')

// a session key coexists with a stored one and can be switched back to
const bothHost = makeHost({ credentials: makeStore() })
await call(bothHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: SECOND }) })
const withSession = await call(bothHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: SECRET, persist: false }) })
check('a session key is listed alongside stored keys', withSession.json?.value?.items?.length === 2)
check('the session key wins while it exists', withSession.json?.value?.source === 'memory')
check('selecting the stored key clears the session one',
  (await call(bothHost, '/opencode-go-usage/selectKey', { body: JSON.stringify({ id: withSession.json.value.items[1].id }) })).json?.value?.source === 'stored')
check('clearing everything leaves no key', (await call(bothHost, '/opencode-go-usage/clearKey')).json?.value?.configured === false)

// ---- auth.json fallback -----------------------------------------------------
const authDir = join(process.env.XDG_DATA_HOME, 'opencode')
await mkdir(authDir, { recursive: true })
await writeFile(join(authDir, 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: SECRET } }))
const fileHost = makeHost()
const fromFile = await call(fileHost, '/opencode-go-usage/usage')
check('auth.json fallback works', fromFile.json?.ok === true && String(fromFile.json?.value?.keySource).endsWith('auth.json'))
check('auth.json keys are reported as a fallback, not a saved item',
  (await call(fileHost, '/opencode-go-usage/key')).json?.value?.fallback !== null)
await rm(join(authDir, 'auth.json'), { force: true })

// ---- keys saved by the previous single-key version --------------------------
const legacyStore = makeStore()
legacyStore.records.set(LEGACY, { kind: 'api-key', key: SECRET })
const legacyHost = makeHost({ credentials: legacyStore })
const legacyKey = await call(legacyHost, '/opencode-go-usage/key')
check('a legacy api-key record is adopted', legacyKey.json?.value?.configured === true && legacyKey.json?.value?.source === 'stored')
check('the adopted key is selectable', legacyKey.json?.value?.items?.[0]?.id === 'saved')
check('the legacy record is left untouched', legacyStore.records.get(LEGACY)?.key === SECRET)
const migrated = await call(legacyHost, '/opencode-go-usage/selectKey', { body: JSON.stringify({ id: 'saved' }) })
check('selecting it migrates to the new record', savedItems(legacyStore).length === 1 && migrated.json?.ok === true)

// ---- update check -----------------------------------------------------------
const plain = makeHost()
const checked = (await call(plain, '/opencode-go-usage/update')).json?.value
check('the update check reports the running version', typeof checked?.current === 'string', String(checked?.current))
check('the update check reports the published version', checked?.latest === '1.2.0', String(checked?.latest))
check('a newer version is offered', checked?.available === true)
check('without a plugin manager it cannot be applied', checked?.canApply === false && checked?.reason === 'no-manager', String(checked?.reason))

function managerHost({ updateKind = 'git', failWith } = {}) {
  const calls = []
  const registered = []
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    get(name) {
      if (name === 'connection') return { fetch: { register(route) { registered.push(route); return () => {} } } }
      if (name === 'pluginManager') {
        return {
          async listBundles() { return [{ name: 'dsh-opencode-go-strip', update: updateKind }] },
          updateBundle(name, version, options) {
            calls.push({ name, version, options })
            if (failWith !== undefined) throw new Error(failWith)
            return Promise.resolve({ from: checked.current, to: version, step: 'check', result: { changed: true } })
          },
        }
      }
      return undefined
    },
    on() { return () => {} },
    effect(callback) { const dispose = callback(); return () => { if (typeof dispose === 'function') dispose() } },
    inject(services, callback) {
      for (const service of services) if (ctx.get(service) === undefined) return
      callback({ get: (name) => ctx.get(name), effect: ctx.effect, on: ctx.on })
    },
  }
  globalThis.fetch = fakeFetch
  apply(ctx)
  return { route: registered[0], calls }
}

const gitHost = managerHost()
const gitState = (await call(gitHost, '/opencode-go-usage/update')).json?.value
check('a git-installed bundle can be updated', gitState?.canApply === true && gitState?.reason === 'ready', String(gitState?.reason))
check('the update spec pins the published commit', gitState?.spec === `git+https://github.com/kzhw615/dsh-opencode-go-strip.git#${'a'.repeat(40)}`, gitState?.spec)

const applied = await call(gitHost, '/opencode-go-usage/update', { body: JSON.stringify({ action: 'apply' }) })
check('applying asks the manager to replace the bundle', applied.json?.value?.started === true)
check('the manager receives the exact target', gitHost.calls.length === 1
  && gitHost.calls[0].name === 'dsh-opencode-go-strip'
  && gitHost.calls[0].version === '1.2.0'
  && gitHost.calls[0].options.spec.startsWith('git+https://github.com/kzhw615/dsh-opencode-go-strip.git#'), JSON.stringify(gitHost.calls[0] ?? {}))

const registryHost = managerHost({ updateKind: 'registry' })
check('a registry copy is not updated by this check', (await call(registryHost, '/opencode-go-usage/update')).json?.value?.reason === 'not-git')
const linkHost = managerHost({ updateKind: null })
check('a local directory copy is not updated either', (await call(linkHost, '/opencode-go-usage/update')).json?.value?.reason === 'not-git')
const refused = await call(registryHost, '/opencode-go-usage/update', { body: JSON.stringify({ action: 'apply' }) })
check('applying a refused state changes nothing', refused.json?.value?.started === undefined && registryHost.calls.length === 0)

const brokenHost = managerHost({ failWith: 'manager exploded' })
check('a manager failure is reported', (await call(brokenHost, '/opencode-go-usage/update', { body: JSON.stringify({ action: 'apply' }) })).json?.error?.code === 'update-failed')

releaseReachable = false
const offlineHost = makeHost()
const offline = (await call(offlineHost, '/opencode-go-usage/update')).json?.value
check('an unreachable index is not an error', offline?.latest === null && offline?.available === null && offline?.reason === 'unreachable', String(offline?.reason))
releaseReachable = true

// ---- profile without a credential store -------------------------------------
const bare = makeHost()
const bareKey = await call(bare, '/opencode-go-usage/key')
check('a store-less profile reports writable=false', bareKey.json?.value?.writable === false)
check('...but still allows a session-only key', bareKey.json?.value?.memoryOnly === true)
check('...and saving to the store fails cleanly',
  (await call(bare, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: SECRET }) })).json?.error?.code === 'no-credential-store')

await rm(home, { recursive: true, force: true })

if (failures.length > 0) {
  console.error(`${failures.length} host check(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('host: route, cache, error mapping, key list — all checks passed')

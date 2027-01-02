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

function makeHost({ credentials, fetchImpl = fakeFetch, manager } = {}) {
  const registered = []
  const listeners = new Map()
  const ctx = {
    logger: { warn() {}, info() {}, error() {} },
    get(name) {
      if (name === 'connection') {
        // Connection's shared `/api` channel: the exact route is registered here
        // and reached only after Connection admitted the owner Peer.
        return { fetch: { register(route) { registered.push(route); return () => {} } } }
      }
      if (name === 'credentials') return credentials
      if (name === 'pluginManager') return manager
      return undefined
    },
    on(event, listener) {
      listeners.set(event, listener)
      return () => { if (listeners.get(event) === listener) listeners.delete(event) }
    },
    effect(callback) { const dispose = callback(); return () => { if (typeof dispose === 'function') dispose() } },
    inject(services, callback) {
      for (const service of services) if (ctx.get(service) === undefined) return
      callback({ get: (name) => ctx.get(name), effect: ctx.effect, on: ctx.on })
    },
  }
  globalThis.fetch = fetchImpl
  apply(ctx)
  return {
    route: registered[0],
    emit(event, ...args) { listeners.get(event)?.(...args) },
  }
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

// ---- cache lifetime, concurrency and reset generations (fake clock) ---------
// Everything below runs on a virtual clock; fetch is still stubbed, so no
// network or real credential is involved.
process.env.OPENCODE_GO_API_KEY = SECRET
const realDateNow = Date.now
let virtualNow = 1_000_000
Date.now = () => virtualNow
const flush = () => new Promise((resolve) => setImmediate(resolve))
const rollingResponse = (percent, status = 200) => new Response(JSON.stringify({
  usage: {
    rolling: { status: 'ok', percent, resetsAt: null },
    weekly: { status: 'ok', percent: 1, resetsAt: null },
    monthly: { status: 'ok', percent: 2, resetsAt: null },
  },
  plan: 'go',
}), { status })
const keyOf = (init) => String(init?.headers?.authorization ?? '').replace(/^Bearer\s+/i, '')
const ALPHA = 'offline-test-key-alpha-0001'
const BETA = 'offline-test-key-beta-0002'
const selectSessionKey = (target, key) => call(target, '/opencode-go-usage/setKey', {
  body: JSON.stringify({ key, persist: false }),
})

// Success TTL is five minutes; failures keep their own 15 s TTL.
let ttlFetches = 0
const ttlHost = makeHost({
  fetchImpl: async () => {
    ttlFetches += 1
    return new Response(JSON.stringify(usageBody), { status: 200 })
  },
})
const ttlCall = async (time, endpoint = 'usage') => {
  virtualNow = time
  return call(ttlHost, `/opencode-go-usage/${endpoint}`)
}
const TTL_START = 1_000_000
const ttlFirst = await ttlCall(TTL_START)
check('success populates the cache with one request', ttlFirst.json?.ok === true && ttlFetches === 1, `${ttlFetches}`)
const ttlHit = await ttlCall(TTL_START + 299_999)
check('a success is served from cache just under five minutes', ttlHit.json?.ok === true
  && ttlHit.json?.value?.windows?.[0]?.percent === 11.4 && ttlFetches === 1, `${ttlFetches}`)
const ttlExpired = await ttlCall(TTL_START + 300_000)
check('the success cache expires at five minutes', ttlExpired.json?.ok === true && ttlFetches === 2, `${ttlFetches}`)
const ttlRefresh = await ttlCall(TTL_START + 310_000, 'refresh')
check('refresh bypasses a still-valid success cache', ttlRefresh.json?.ok === true && ttlFetches === 3, `${ttlFetches}`)
const ttlAfterRefreshHit = await ttlCall(TTL_START + 310_000 + 299_999)
check('refresh restarts the five-minute window', ttlAfterRefreshHit.json?.ok === true && ttlFetches === 3, `${ttlFetches}`)
const ttlAfterRefreshExpired = await ttlCall(TTL_START + 310_000 + 300_000)
check('the cache expires five minutes after the refresh', ttlAfterRefreshExpired.json?.ok === true && ttlFetches === 4, `${ttlFetches}`)

let failureFetches = 0
let failMode = true
const failureHost = makeHost({
  fetchImpl: async () => {
    failureFetches += 1
    if (failMode) return new Response('{}', { status: 500 })
    return new Response(JSON.stringify(usageBody), { status: 200 })
  },
})
const failureCall = async (time) => {
  virtualNow = time
  return call(failureHost, '/opencode-go-usage/usage')
}
const FAIL_START = 2_000_000
const failFirst = await failureCall(FAIL_START)
check('a failed query is cached as a failure', failFirst.json?.ok === false
  && failFirst.json?.error?.code === 'http' && failureFetches === 1, `${failureFetches}`)
const failCached = await failureCall(FAIL_START + 14_999)
check('a failure is reused within its 15 s TTL', failCached.json?.error?.code === 'http' && failureFetches === 1, `${failureFetches}`)
const failExpired = await failureCall(FAIL_START + 15_000)
check('the failure cache expires at 15 s', failExpired.json?.error?.code === 'http' && failureFetches === 2, `${failureFetches}`)
failMode = false
const failRecovered = await failureCall(FAIL_START + 30_000)
check('a later poll recovers after the failure TTL', failRecovered.json?.ok === true && failureFetches === 3, `${failureFetches}`)

// Concurrent readers share one upstream request, including a joining refresh.
let mergeFetches = 0
let releaseMerge
const mergeGate = new Promise((resolve) => { releaseMerge = resolve })
const mergeHost = makeHost({
  fetchImpl: async () => {
    mergeFetches += 1
    await mergeGate
    return new Response(JSON.stringify(usageBody), { status: 200 })
  },
})
const MERGE_START = 3_000_000
virtualNow = MERGE_START
const mergeFirst = call(mergeHost, '/opencode-go-usage/usage')
await flush()
const mergeSecond = call(mergeHost, '/opencode-go-usage/usage')
const mergeRefresh = call(mergeHost, '/opencode-go-usage/refresh')
await flush()
check('concurrent usage calls merge into one upstream request', mergeFetches === 1, `${mergeFetches}`)
releaseMerge()
const [mergeA, mergeB, mergeC] = await Promise.all([mergeFirst, mergeSecond, mergeRefresh])
check('all merged callers receive the single answer', mergeA.json?.ok === true && mergeB.json?.ok === true && mergeC.json?.ok === true)
check('the merged answer is the same for every caller',
  mergeA.json?.value?.windows?.[0]?.percent === 11.4
  && mergeB.json?.value?.windows?.[0]?.percent === 11.4
  && mergeC.json?.value?.windows?.[0]?.percent === 11.4)
const mergeCached = await call(mergeHost, '/opencode-go-usage/usage')
check('the merged answer is cached once resolved', mergeCached.json?.ok === true && mergeFetches === 1, `${mergeFetches}`)

// Resetting during an in-flight request retires it: the new key starts its own
// request and the old request must not clear or overwrite newer state.
virtualNow = 4_000_000
const pendingA = new Map()
const fetchesA = []
const resetHostA = makeHost({
  fetchImpl: async (_url, init) => {
    const key = keyOf(init)
    fetchesA.push(key)
    return new Promise((resolve) => pendingA.set(key, resolve))
  },
})
await selectSessionKey(resetHostA, ALPHA)
const RESET_A = 4_000_000
virtualNow = RESET_A
const staleA = call(resetHostA, '/opencode-go-usage/usage')
await flush()
check('the old-key request reaches upstream', fetchesA.length === 1 && fetchesA[0] === ALPHA, `${fetchesA.length}`)
await selectSessionKey(resetHostA, BETA)
const freshA = call(resetHostA, '/opencode-go-usage/usage')
await flush()
check('a reset starts a fresh upstream request for the new key',
  fetchesA.length === 2 && fetchesA[1] === BETA, `${fetchesA.length}`)
const joinedA = call(resetHostA, '/opencode-go-usage/usage')
await flush()
check('a caller during the new request joins it instead of refetching', fetchesA.length === 2, `${fetchesA.length}`)
pendingA.get(ALPHA)(rollingResponse(11))
const staleAResult = await staleA
check('the retired request still answers its own caller',
  staleAResult.json?.ok === true && staleAResult.json?.value?.windows?.[0]?.percent === 11)
check('the retired request does not disturb the new in-flight slot', fetchesA.length === 2, `${fetchesA.length}`)
if (pendingA.has(BETA)) pendingA.get(BETA)(rollingResponse(22))
const [freshAResult, joinedAResult] = await Promise.all([freshA, joinedA])
check('the new-key request resolves with the new key answer',
  freshAResult.json?.ok === true && freshAResult.json?.value?.windows?.[0]?.percent === 22)
check('the joined caller receives the new-key answer, not the retired one',
  joinedAResult.json?.value?.windows?.[0]?.percent === 22)
const cachedA = await call(resetHostA, '/opencode-go-usage/usage')
check('only the new-key answer is cached after the reset',
  cachedA.json?.value?.windows?.[0]?.percent === 22 && fetchesA.length === 2, `${fetchesA.length}`)

// Reset while the old request is in flight, and it finishes before any new
// request starts: the next reader must start fresh for the new key.
virtualNow = 5_000_000
const pendingB = new Map()
const fetchesB = []
const resetHostB = makeHost({
  fetchImpl: async (_url, init) => {
    const key = keyOf(init)
    fetchesB.push(key)
    return new Promise((resolve) => pendingB.set(key, resolve))
  },
})
await selectSessionKey(resetHostB, ALPHA)
const RESET_B = 5_000_000
virtualNow = RESET_B
const staleB = call(resetHostB, '/opencode-go-usage/usage')
await flush()
await selectSessionKey(resetHostB, BETA)
pendingB.get(ALPHA)(rollingResponse(11))
const staleBResult = await staleB
check('the retired request still answers its caller before the reset settles',
  staleBResult.json?.value?.windows?.[0]?.percent === 11)
const afterResetB = call(resetHostB, '/opencode-go-usage/usage')
await flush()
check('a late old-key result is not written back to the cache',
  fetchesB.length === 2 && fetchesB[1] === BETA, `${fetchesB.length}`)
check('the post-reset caller does not join the retired in-flight request', pendingB.has(BETA))
if (pendingB.has(BETA)) pendingB.get(BETA)(rollingResponse(22))
const afterResetBResult = await afterResetB
check('the post-reset request resolves with the new-key answer',
  afterResetBResult.json?.value?.windows?.[0]?.percent === 22 && fetchesB.length === 2, `${fetchesB.length}`)

// The new-key request finishes first, then the old one returns a success: the
// late answer must not overwrite the cache the new key now owns.
virtualNow = 6_000_000
let pendingC
const fetchesC = []
const resetHostC = makeHost({
  fetchImpl: async (_url, init) => {
    const key = keyOf(init)
    fetchesC.push(key)
    if (key === ALPHA) return new Promise((resolve) => { pendingC = resolve })
    return rollingResponse(22)
  },
})
await selectSessionKey(resetHostC, ALPHA)
virtualNow = 6_000_000
const staleC = call(resetHostC, '/opencode-go-usage/usage')
await flush()
check('a request for the old key is pending before the reset', fetchesC.length === 1 && typeof pendingC === 'function')
await selectSessionKey(resetHostC, BETA)
const freshCPromise = call(resetHostC, '/opencode-go-usage/usage')
await flush()
check('the new-key request starts while the old one is still pending', fetchesC.length === 2, `${fetchesC.length}`)
pendingC(rollingResponse(11))
const [freshCResult, staleCResult] = await Promise.all([freshCPromise, staleC])
check('the new-key request completes with the new-key answer first',
  freshCResult.json?.value?.windows?.[0]?.percent === 22, JSON.stringify(freshCResult.json?.value?.windows?.[0] ?? null))
check('the old caller still gets its own late answer', staleCResult.json?.value?.windows?.[0]?.percent === 11)
const cachedC = await call(resetHostC, '/opencode-go-usage/usage')
check('a late old-key success cannot overwrite the new-key cache',
  cachedC.json?.value?.windows?.[0]?.percent === 22 && fetchesC.length === 2, `${fetchesC.length}`)

// Same ordering, but the late old-key answer is a failure: it must not poison
// the cache nor replace the new key's fresh success with a 15 s failure.
virtualNow = 7_000_000
let pendingD
const fetchesD = []
const resetHostD = makeHost({
  fetchImpl: async (_url, init) => {
    const key = keyOf(init)
    fetchesD.push(key)
    if (key === ALPHA) return new Promise((resolve) => { pendingD = () => resolve(new Response('{}', { status: 500 })) })
    return rollingResponse(22)
  },
})
await selectSessionKey(resetHostD, ALPHA)
virtualNow = 7_000_000
const staleD = call(resetHostD, '/opencode-go-usage/usage')
await flush()
await selectSessionKey(resetHostD, BETA)
const freshDPromise = call(resetHostD, '/opencode-go-usage/usage')
await flush()
check('the new-key request starts before the old failure resolves', fetchesD.length === 2, `${fetchesD.length}`)
pendingD()
const [freshDResult, staleDResult] = await Promise.all([freshDPromise, staleD])
check('the new-key request succeeds while the old one failed',
  freshDResult.json?.ok === true, JSON.stringify(freshDResult.json?.error ?? freshDResult.json?.ok))
check('the old caller sees its own late failure', staleDResult.json?.error?.code === 'http')
const cachedD = await call(resetHostD, '/opencode-go-usage/usage')
check('a late old-key failure cannot poison the new-key cache',
  cachedD.json?.ok === true && cachedD.json?.value?.windows?.[0]?.percent === 22 && fetchesD.length === 2, `${fetchesD.length}`)

// A reset fired synchronously while resolveKey() is running (here: a
// credential-store event inside describeRecord) must not let the retired
// pending claim the new generation's inflight slot.
virtualNow = 8_000_000
let syncHost
let syncResetFired = false
const syncStore = {
  async describeRecord() {
    if (!syncResetFired) {
      syncResetFired = true
      syncHost.emit('credentials/record-updated', KEYS)
    }
    return { configured: false, writable: true }
  },
  async readRecord() { return undefined },
}
const syncFetches = []
const syncPending = []
let syncFirstResolved = false
syncHost = makeHost({
  credentials: syncStore,
  fetchImpl: async (_url, init) => {
    const position = syncFetches.length
    syncFetches.push(keyOf(init))
    if (position === 0) {
      return new Promise((resolve) => {
        syncPending[0] = (response) => {
          syncFirstResolved = true
          resolve(response)
        }
      })
    }
    if (!syncFirstResolved) return new Promise((resolve) => { syncPending[1] = resolve })
    return rollingResponse(22)
  },
})
const SYNC_RESET = 8_000_000
virtualNow = SYNC_RESET
const syncOld = call(syncHost, '/opencode-go-usage/usage')
await flush()
check('key-resolution sync reset reaches the upstream request',
  syncFetches.length === 1 && typeof syncPending[0] === 'function', `${syncFetches.length}`)
const syncFresh = call(syncHost, '/opencode-go-usage/usage')
await flush()
check('a pending retired during key resolution does not occupy the new inflight slot',
  syncFetches.length === 2 && typeof syncPending[1] === 'function', `${syncFetches.length}`)
const syncJoined = call(syncHost, '/opencode-go-usage/usage')
await flush()
check('the post-reset request still merges its own concurrent caller', syncFetches.length === 2, `${syncFetches.length}`)
syncPending[0](rollingResponse(11))
const syncOldResult = await syncOld
check('the synchronously retired request still answers its own caller',
  syncOldResult.json?.ok === true && syncOldResult.json?.value?.windows?.[0]?.percent === 11)
check('the synchronously retired request does not clear the new inflight slot', syncFetches.length === 2, `${syncFetches.length}`)
if (typeof syncPending[1] === 'function') syncPending[1](rollingResponse(22))
const [syncFreshResult, syncJoinedResult] = await Promise.all([syncFresh, syncJoined])
check('the post-reset request resolves with the new answer',
  syncFreshResult.json?.ok === true && syncFreshResult.json?.value?.windows?.[0]?.percent === 22,
  JSON.stringify(syncFreshResult.json?.value?.windows?.[0] ?? syncFreshResult.json?.error ?? null))
check('the caller merged with the post-reset request gets the new answer',
  syncJoinedResult.json?.value?.windows?.[0]?.percent === 22)
const syncFetchesBeforeCached = syncFetches.length
const syncCached = await call(syncHost, '/opencode-go-usage/usage')
check('the synchronously retired answer is not cached',
  syncCached.json?.value?.windows?.[0]?.percent === 22 && syncFetches.length === syncFetchesBeforeCached,
  `${syncFetchesBeforeCached} -> ${syncFetches.length}`)

// A reset while a manual refresh is in flight retires that refresh too: the
// new usage request starts for the new key and the late refresh cannot
// overwrite the new cache.
virtualNow = 9_000_000
let pendingRefresh
const refreshFetches = []
const refreshResetHost = makeHost({
  fetchImpl: async (_url, init) => {
    const key = keyOf(init)
    refreshFetches.push(key)
    if (key === ALPHA) return new Promise((resolve) => { pendingRefresh = resolve })
    return rollingResponse(22)
  },
})
await selectSessionKey(refreshResetHost, ALPHA)
virtualNow = 9_000_000
const staleRefresh = call(refreshResetHost, '/opencode-go-usage/refresh')
await flush()
check('the old-key refresh reaches upstream',
  refreshFetches.length === 1 && refreshFetches[0] === ALPHA && typeof pendingRefresh === 'function', `${refreshFetches.length}`)
await selectSessionKey(refreshResetHost, BETA)
const freshAfterRefreshReset = call(refreshResetHost, '/opencode-go-usage/usage')
await flush()
check('a reset during an in-flight refresh starts a fresh request for the new key',
  refreshFetches.length === 2 && refreshFetches[1] === BETA, `${refreshFetches.length}`)
if (typeof pendingRefresh === 'function') pendingRefresh(rollingResponse(11))
const [staleRefreshResult, freshAfterRefreshResetResult] = await Promise.all([staleRefresh, freshAfterRefreshReset])
check('the retired refresh still answers its own caller',
  staleRefreshResult.json?.ok === true && staleRefreshResult.json?.value?.windows?.[0]?.percent === 11)
check('the request started after resetting an in-flight refresh gets the new answer',
  freshAfterRefreshResetResult.json?.ok === true && freshAfterRefreshResetResult.json?.value?.windows?.[0]?.percent === 22)
const cachedAfterRefreshReset = await call(refreshResetHost, '/opencode-go-usage/usage')
check('a late refresh answer cannot overwrite the post-reset cache',
  cachedAfterRefreshReset.json?.value?.windows?.[0]?.percent === 22 && refreshFetches.length === 2, `${refreshFetches.length}`)

// Consecutive resets retire every older in-flight request: the middle and
// first requests resolve later but only the newest key's result is cached.
virtualNow = 10_000_000
const GAMMA = 'offline-test-key-gamma-0003'
const chainPending = new Map()
const chainFetches = []
const chainHost = makeHost({
  fetchImpl: async (_url, init) => {
    const key = keyOf(init)
    chainFetches.push(key)
    if (key === ALPHA || key === BETA) return new Promise((resolve) => chainPending.set(key, resolve))
    return rollingResponse(33)
  },
})
await selectSessionKey(chainHost, ALPHA)
const CHAIN_START = 10_000_000
virtualNow = CHAIN_START
const chainOldA = call(chainHost, '/opencode-go-usage/usage')
await flush()
check('the first key request reaches upstream',
  chainFetches.length === 1 && chainFetches[0] === ALPHA && chainPending.has(ALPHA), `${chainFetches.length}`)
await selectSessionKey(chainHost, BETA)
const chainOldB = call(chainHost, '/opencode-go-usage/usage')
await flush()
check('the second key starts a fresh request after the first reset',
  chainFetches.length === 2 && chainFetches[1] === BETA && chainPending.has(BETA), `${chainFetches.length}`)
await selectSessionKey(chainHost, GAMMA)
const chainNew = call(chainHost, '/opencode-go-usage/usage')
await flush()
check('a second reset starts a fresh request for the newest key',
  chainFetches.length === 3 && chainFetches[2] === GAMMA, `${chainFetches.length}`)
if (chainPending.has(BETA)) chainPending.get(BETA)(rollingResponse(22))
if (chainPending.has(ALPHA)) chainPending.get(ALPHA)(rollingResponse(11))
const [chainNewResult, chainBResult, chainAResult] = await Promise.all([chainNew, chainOldB, chainOldA])
check('the newest key request resolves with its own answer',
  chainNewResult.json?.ok === true && chainNewResult.json?.value?.windows?.[0]?.percent === 33,
  JSON.stringify(chainNewResult.json?.value?.windows?.[0] ?? chainNewResult.json?.error ?? null))
check('the middle retired request still answers its own caller',
  chainBResult.json?.ok === true && chainBResult.json?.value?.windows?.[0]?.percent === 22)
check('the first retired request still answers its own caller',
  chainAResult.json?.ok === true && chainAResult.json?.value?.windows?.[0]?.percent === 11)
const chainCached = await call(chainHost, '/opencode-go-usage/usage')
check('only the newest key result is cached after consecutive resets',
  chainCached.json?.value?.windows?.[0]?.percent === 33 && chainFetches.length === 3, `${chainFetches.length}`)


// ---- hardening: cache reset after writes, shared abort, redirects, release pin ----
virtualNow = 12_000_000
const raceRecords = new Map([[KEYS, { kind: 'grant', payload: { active: 'key-1', items: [{ id: 'key-1', label: 'A', key: ALPHA }] } }]])
let openRead; let readGate = new Promise((resolve) => { openRead = resolve })
let releaseOldFetch
const raceFetched = []
const raceStore = {
  async describeRecord() { return { writable: true } },
  async readRecord(key) { if (key === KEYS && readGate !== undefined) await readGate; return raceRecords.get(key) },
  async modifyRecord(key, mutate) { const next = await mutate(raceRecords.get(key)); raceRecords.set(key, next); return next },
  async deleteRecord(key) { raceRecords.delete(key) },
}
const raceHost = makeHost({
  credentials: raceStore,
  fetchImpl: (_url, init) => {
    const key = keyOf(init)
    raceFetched.push(key)
    if (key === ALPHA) return new Promise((resolve) => { releaseOldFetch = resolve })
    return Promise.resolve(rollingResponse(22))
  },
})
const pendingSet = call(raceHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: BETA }) })
await flush(); await flush()
const usageDuringWrite = call(raceHost, '/opencode-go-usage/usage')
await flush(); await flush()
openRead(); readGate = undefined
await pendingSet
releaseOldFetch(rollingResponse(11))
await usageDuringWrite
const afterPersistedSet = await call(raceHost, '/opencode-go-usage/usage')
check('a persisted key write resets the cache even without credential events',
  afterPersistedSet.json?.value?.windows?.[0]?.percent === 22 && raceFetched.at(-1) === BETA && raceFetched.length === 2,
  `${raceFetched.length} ${JSON.stringify(afterPersistedSet.json?.value?.windows?.[0] ?? null)}`)

let releaseShared; let sharedCalls = 0
const abortHost = makeHost({
  credentials: makeStore(),
  fetchImpl: () => { sharedCalls += 1; return new Promise((resolve) => { releaseShared = resolve }) },
})
await call(abortHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: BETA, persist: false }) })
const abortController = new AbortController()
const abortedCaller = abortHost.route.fetch(new Request('http://127.0.0.1' + abortHost.route.path, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ endpoint: 'usage' }), signal: abortController.signal,
}))
await flush()
const liveCaller = call(abortHost, '/opencode-go-usage/usage')
await flush()
abortController.abort(new Error('tab closed'))
await flush()
releaseShared(rollingResponse(11))
const abortedResult = await (await abortedCaller).json()
const liveResult = await liveCaller
check('an aborted first caller returns cancelled without cancelling the shared request',
  abortedResult.error?.code === 'cancelled' && liveResult.json?.ok === true && liveResult.json?.value?.windows?.[0]?.percent === 11,
  JSON.stringify([abortedResult.error?.code, liveResult.json?.ok]))
check('the shared upstream request ran once for both callers', sharedCalls === 1, String(sharedCalls))

let seenAuthInit
let seenUpdateInit
const redirectHost = makeHost({
  credentials: makeStore(),
  fetchImpl: (url, init) => {
    if (String(url).includes('raw.githubusercontent.com')) { seenUpdateInit = init; return Promise.resolve(new Response(JSON.stringify(releaseIndex), { status: 200 })) }
    seenAuthInit = init
    return Promise.resolve(rollingResponse(5))
  },
})
await call(redirectHost, '/opencode-go-usage/setKey', { body: JSON.stringify({ key: BETA, persist: false }) })
await call(redirectHost, '/opencode-go-usage/usage')
await call(redirectHost, '/opencode-go-usage/update')
check('both outbound fetches refuse redirects', seenAuthInit?.redirect === 'error' && seenUpdateInit?.redirect === 'error',
  JSON.stringify([seenAuthInit?.redirect, seenUpdateInit?.redirect]))

const evilRelease = JSON.parse(JSON.stringify(releaseIndex))
evilRelease.plugins[0].versions[0].source.url = 'https://evil.example/fork.git'
let managerCalls = 0
const evilManager = {
  async listBundles() { return [{ name: 'dsh-opencode-go-strip', version: '1.1.5', update: 'git' }] },
  updateBundle() { managerCalls += 1; return Promise.resolve() },
}
const evilHost = makeHost({
  credentials: makeStore(), manager: evilManager,
  fetchImpl: async (url) => String(url).includes('raw.githubusercontent.com')
    ? new Response(JSON.stringify(evilRelease), { status: 200 })
    : rollingResponse(5),
})
const evilState = (await call(evilHost, '/opencode-go-usage/update')).json?.value
await call(evilHost, '/opencode-go-usage/update', { body: JSON.stringify({ action: 'apply' }) })
check('an index pointing at an unexpected repository is ignored', evilState?.latest === null && evilState?.available === null && managerCalls === 0,
  JSON.stringify([evilState?.latest, managerCalls]))

delete process.env.OPENCODE_GO_API_KEY
Date.now = realDateNow

if (failures.length > 0) {
  console.error(`${failures.length} host check(s) failed:`)
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exit(1)
}
console.log('host: route, cache, error mapping, key list — all checks passed')

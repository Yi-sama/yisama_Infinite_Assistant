import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

// These inspected shapes exercise the production interception entry, not a marker.
const fixture = 'var account=atom(store,({get:g})=>{return g(auth).authenticatedAccountId}),' +
  'logged=atom(store,({get:g})=>g(account)!=null),sections=atom(store,({get:g})=>g(logged)),' +
  'serverSections=atom(store,({get:g})=>g(gates,"68267662"));' +
  'function storage(e,t){return typeof window>"u"?t:(load(),cache.has(e)?cache.get(e):t)}' +
  'function placement(e,t){let n=e.readSetting("sidebarCustomSectionsEnabled"),r=e.readSetting("useAppServerCustomSections");' +
  'if(n==null||r==null)return {status:"not-ready"};' +
  'return {status:"ready",placement:{prependToManualProject:e.storage.readValue("sort")==="manual",' +
  'customSection:n?{accountId:e.accountId(),useAppServerSections:r,sourceThreadId:t}:null}}}' +
  'async function fork(scope,host,params){let title=params.sourceTitle;return manager.forkConversationFromTurn({' +
  '...params,readResumeInputs:params.readResumeInputs??resume(scope,host),sourceTitle:title,afterConversationCreated:null})}'

export async function verifyForkRuntime(runtime) {
  const adapted = runtime.adaptNativeGateSource(fixture)
  assert.notEqual(adapted, fixture, 'The packaged UI interception must apply the fork repair.')
  const received = []
  const values = new Map()
  const stored = new Map()
  let reads = 0
  const scope = { get(key) { reads++; return values.get(key) } }
  const fork = runInNewContext(adapted.slice(adapted.indexOf('async function fork(')) + ';fork', {
    manager: { async forkConversationFromTurn(params) {
      assert.ok(params.placement || params.ephemeral || params.sideConversation,
        'The packaged UI must pass placement before the desktop experiment read.')
      received.push(params)
      return { status: 'created' }
    } },
    account: 'account', sections: 'sections', serverSections: 'server-sections',
    storage: (key) => stored.get(key), resume: () => ({}),
    placement: runInNewContext(fixture.slice(fixture.indexOf('function placement('),
      fixture.indexOf('async function fork(')) + ';placement'),
    window: {},
  })
  const params = { sourceConversationId: 'source-fixture', sourceTitle: 'Fixture' }
  assert.equal((await fork(scope, 'local', params)).status, 'created')
  assert.equal(received.at(-1).placement.customSection, null)
  assert.equal(received.at(-1).placement.prependToManualProject, false)
  stored.set('sort', 'manual')
  await fork(scope, 'local', params)
  assert.equal(received.at(-1).placement.prependToManualProject, true)
  values.set('account', 'fixture-account')
  values.set('sections', true)
  values.set('server-sections', true)
  await fork(scope, 'local', params)
  assert.equal(received.at(-1).placement.customSection.accountId, 'fixture-account')
  assert.equal(received.at(-1).placement.customSection.useAppServerSections, true)
  const explicit = { prependToManualProject: false, customSection: null }
  reads = 0
  await fork(scope, 'local', { ...params, placement: explicit })
  assert.equal(received.at(-1).placement, explicit)
  await fork(scope, 'local', { ...params, ephemeral: true })
  await fork(scope, 'local', { ...params, sideConversation: true })
  assert.equal(reads, 0, 'Explicit placements and temporary chats retain native behavior.')

  let now = 1000
  let assignments = null
  const publications = []
  const timers = new Map()
  const evaluations = new Proxy({
    ping: new Proxy(function (value) {
      assert.equal(this, evaluations)
      return value
    }, { get() { throw new Error('RPC functions do not expose Function.bind.') } }),
    async readExecutionAssignments() { return assignments },
    async hasReadyExecutionAssignments() { return assignments !== null },
    publish(value) {
      publications.push(value)
      assignments = value?.payload === null ? { identity: value } : value?.payload ?? null
    },
  }, { get: (target, key) => key in target ? target[key] : () => {
    throw new Error(`Unexpected remote method: ${String(key)}`)
  } })
  const install = runInNewContext(runtime.adaptNativeHostSource(
    'var host;function configure(e){host=e}function read(){return host?.performanceTelemetry}') +
    ';value=>{configure(value);return host}', {
    window: {}, Date: class extends Date { static now() { return now } }, console,
    setTimeout(fn, ms) { const token = {}; timers.set(token, { fn, at: now + ms }); return token },
    clearTimeout: (token) => timers.delete(token),
  })
  const host = install({ statsigEvaluations: evaluations })
  assert.equal(host.statsigEvaluations.ping('fixture'), 'fixture')
  const identity = { userId: null, accountId: null, authMethod: 'apikey', stableId: 'isolated-device' }
  host.statsigEvaluations.publish({ ...identity, payload: undefined })
  assert.equal(await host.statsigEvaluations.readExecutionAssignments(), null)
  now += 10001
  for (const [token, timer] of timers) {
    if (timer.at <= now) { timers.delete(token); await timer.fn() }
  }
  assert.equal(publications.at(-1).payload, null, 'The packaged host must unblock the desktop process too.')
  assert.equal(assignments.identity.stableId, identity.stableId)
  assert.equal(await host.statsigEvaluations.hasReadyExecutionAssignments(), true)
  const real = { native: true }
  host.statsigEvaluations.publish({ ...identity, payload: real })
  assert.equal(await host.statsigEvaluations.readExecutionAssignments(), real, 'Native results retain priority.')
  host.statsigEvaluations.publish({ ...identity, payload: undefined })
  host.statsigEvaluations.publish(null)
  assert.equal(timers.size, 0, 'Logout must cancel pending defaults.')
}

export async function verifyForkPayload(moduleFile) {
  const file = path.resolve(moduleFile)
  const manifest = JSON.parse(await fs.readFile(path.join(path.dirname(file), '..', 'release-manifest.json'), 'utf8'))
  const sha256 = createHash('sha256').update(await fs.readFile(file)).digest('hex')
  assert.equal(sha256, manifest.entries[path.basename(file)], 'Verify the exact shipped runtime.')
  await verifyForkRuntime(await import(pathToFileURL(file).href))
  return sha256
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    assert.ok(process.argv[2], 'Usage: node scripts/verify-fork-runtime.mjs <packaged assistant module>')
    console.log(`Packaged fork behavior verified: ${await verifyForkPayload(process.argv[2])}`)
  } catch (error) {
    console.error(`Packaged fork verification failed: ${error.message}`)
    process.exitCode = 1
  }
}

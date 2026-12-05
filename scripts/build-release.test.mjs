import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { webcrypto } from 'node:crypto'
import { runInNewContext } from 'node:vm'

const repository = fileURLToPath(new URL('..', import.meta.url))
const exec = promisify(execFile)

test('release builder emits only bundled runtime entries', async (t) => {
  const output = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-release-test-'))
  t.after(() => fs.rm(output, { recursive: true, force: true, maxRetries: 3 }))

  const result = await exec(process.execPath, [
    path.join(repository, 'scripts', 'build-release.mjs'), '--out', output,
  ], { cwd: repository })
  assert.equal(result.stderr, '')

  assert.deepEqual((await fs.readdir(path.join(output, 'scripts'))).sort(), [
    'codex-assistant.mjs', 'launch-codex.ps1', 'yisama.mjs',
  ])
  const manifest = JSON.parse(await fs.readFile(path.join(output, 'release-manifest.json'), 'utf8'))
  const sourcePackage = JSON.parse(await fs.readFile(path.join(repository, 'package.json'), 'utf8'))
  const releasePackage = JSON.parse(await fs.readFile(path.join(output, 'package.json'), 'utf8'))
  assert.equal(releasePackage.version, sourcePackage.version)
  assert.equal(manifest.version, sourcePackage.version)
  assert.equal(manifest.sourceIncluded, false)
  assert.equal(manifest.sourceMapsIncluded, false)
  assert.equal(manifest.testFilesIncluded, false)
  assert.equal(manifest.deviceScopedCredentials, true)
  assert.equal(manifest.managedSystemImagegen, true)

  const assistant = await fs.readFile(path.join(output, 'scripts', 'codex-assistant.mjs'), 'utf8')
  const yisama = await fs.readFile(path.join(output, 'scripts', 'yisama.mjs'), 'utf8')
  assert.doesNotMatch(assistant, /sourceMappingURL|from\s+["']\.\/(?:codex|desktop|yisama)/)
  assert.doesNotMatch(yisama, /sourceMappingURL|from\s+["']\.\/(?:codex|desktop|yisama)/)
  // The bundled assistant must not read stdin as the desktop bridge would, or it never exits.
  await fs.symlink(path.join(repository, 'node_modules'), path.join(output, 'node_modules'), 'junction')
  const imageHome = path.join(output, 'test-codex')
  const imageData = path.join(output, 'test-data')
  const imageEnv = { ...process.env, CODEX_HOME: imageHome, PLUGIN_DATA: imageData }
  const bundledEntry = path.join(output, 'scripts', 'yisama.mjs')
  const startup = await exec(process.execPath,
    ['--disable-warning=ExperimentalWarning', bundledEntry, 'startup', 'local'], { env: imageEnv })
  assert.equal(startup.stderr, '')
  assert.deepEqual(JSON.parse(startup.stdout), {
    local: true, paidCalls: 0, configured: false, threads: { status: 'unchanged', changed: 0, skipped: 0 },
  })
  await exec(process.execPath, [bundledEntry, 'image', 'install'], { env: imageEnv })
  const skill = await fs.readFile(path.join(imageHome, 'skills', '.system', 'imagegen', 'SKILL.md'), 'utf8')
  assert.ok(skill.includes(bundledEntry), 'the installed skill must use the distributed entry, not the source checkout')
  const imagePreview = await exec(process.execPath,
    [bundledEntry, 'image', 'generate', '--prompt', 'cube', '--dry-run'], { env: imageEnv })
  assert.equal(JSON.parse(imagePreview.stdout).payload.model, 'gpt-image-2')
  await exec(process.execPath, [bundledEntry, 'image', 'uninstall'], { env: imageEnv })
  await assert.rejects(fs.access(path.join(imageHome, 'skills', '.system', 'imagegen', 'SKILL.md')))
  const child = spawn(process.execPath, [path.join(output, 'scripts', 'codex-assistant.mjs'), '--help'], { stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => child.kill())
  let help = ''
  child.stdout.on('data', (chunk) => { help += chunk })
  const code = await Promise.race([once(child, 'exit').then(([exitCode]) => exitCode), delay(10000).then(() => 'running')])
  assert.equal(code, 0, 'bundled assistant kept running while stdin stayed open')
  assert.match(help, /in-Codex assistant/)
  // Online licensing is opt-in (YISAMA_REQUIRE_LICENSE=1); default releases skip it.
  assert.equal(manifest.licenseRequired, false)

  const bundled = await import(pathToFileURL(path.join(output, 'scripts', 'codex-assistant.mjs')).href)
  let injectedSource
  const target = new bundled.AssistantTarget({}, null, { connectionFactory: () => ({
    async connect() {},
    async call(method, params) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'test', url: 'app://-/index.html' } } }
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        injectedSource = params.source
        return { identifier: 'test' }
      }
      return {}
    },
    close() {},
  }) })
  await target.install()
  const panelStart = injectedSource.indexOf('(() => {\n    const installThreadScrollFix = ')
  const panelEnd = injectedSource.indexOf('\n;(', panelStart)
  assert.ok(panelStart >= 0 && panelEnd > panelStart)
  const scrollWindow = {
    location: { href: 'app://-/index.html' },
    __yisamaInfiniteAssistant: { receive() {} },
    addEventListener() {}, removeEventListener() {},
    clearTimeout() {}, cancelAnimationFrame() {},
  }
  scrollWindow.top = scrollWindow
  const scrollContext = {
    window: scrollWindow,
    document: {
      body: {}, getElementById: () => ({}), querySelector: () => null,
      addEventListener() {}, removeEventListener() {},
    },
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
  }
  runInNewContext(injectedSource.slice(panelStart, panelEnd), scrollContext)
  assert.equal(scrollWindow.__yisamaThreadScrollFix?.active, true,
    'minified panel must invoke its self-contained scroll installer even when the panel already exists')
  scrollWindow.__yisamaThreadScrollFix.dispose()
  assert.equal(scrollWindow.__yisamaThreadScrollFix, undefined)
  assert.match(assistant, /process_attached|process_exit/)
  const diagnosticDirectory = path.join(output, 'test-diagnostics')
  // The production observer is bundled, so installation needs no extra module.
  const diagnostic = await bundled.createCodexDiagnostics({ directory: diagnosticDirectory, desktopPid: process.pid,
    monitor: null })
  await diagnostic.record({ event: 'app_server_error', reason: 'unavailable', message: 'sk-private' })
  await diagnostic.close()
  const diagnosticLog = await fs.readFile(path.join(diagnosticDirectory, 'app-server.jsonl'), 'utf8')
  assert.match(diagnosticLog, /"reason":"unavailable"/)
  assert.doesNotMatch(diagnosticLog, /sk-private|message/)
  const listeners = new Set()
  const methods = []
  const window = {
    __yisamaInfiniteAssistant: { snapshot: () => ({ loggedIn: true }) },
    addEventListener(_type, listener) { listeners.add(listener) },
    removeEventListener(_type, listener) { listeners.delete(listener) },
    electronBridge: { async sendMessageFromView({ hostId, request }) {
      methods.push(request.method)
      for (const listener of listeners) listener({ data: { type: 'mcp-response', hostId,
        message: { id: request.id, result: { data: [], nextCursor: null } } } })
    } },
  }
  window.top = window
  assert.equal(await runInNewContext(`(${bundled.codexRestartBlocker.toString()})()`, {
    window, location: { href: 'app://-/index.html' }, crypto: webcrypto,
    setTimeout, clearTimeout, document: { querySelectorAll: () => [] },
  }), null, 'the minified restart check must execute independently inside the renderer')
  assert.deepEqual(methods, ['thread/loaded/list'])

  const nativeListeners = new Set()
  const nativeStatuses = []
  const nativeSettings = { version: 'bundle-test', apiKey: 'sk-bundled-test-only' }
  const nativeWindow = {
    __yisamaInfiniteAssistant: { nativeStatus: (status) => nativeStatuses.push(status) },
    __codexRoot: { _internalRoot: { current: {} } },
    __yisamaNativeModelSync: { version: nativeSettings.version, status: 'synced' },
    __yisamaNativeAdapterUnsupported: true,
    __yisamaNativeFast: { authorize() {}, isBusy: () => false, needsReload: () => false },
    addEventListener(_type, listener) { nativeListeners.add(listener) },
    removeEventListener(_type, listener) { nativeListeners.delete(listener) },
    electronBridge: { async sendMessageFromView({ hostId, request }) {
      assert.equal(request.method, 'getAuthStatus')
      for (const listener of nativeListeners) listener({ data: { type: 'mcp-response', hostId,
        message: { id: request.id, result: { authMethod: 'apikey', authToken: nativeSettings.apiKey } } } })
    } },
  }
  nativeWindow.top = nativeWindow
  const nativeResult = await runInNewContext(`(${bundled.syncNativeModels.toString()})(settings)`, {
    window: nativeWindow, location: { href: 'app://-/index.html' }, settings: nativeSettings,
    crypto: webcrypto, setTimeout, clearTimeout,
  })
  assert.equal(nativeResult.status, 'unsupported',
    'the minified runtime must not acknowledge incompatible controls as synchronized')
  assert.equal(nativeStatuses.at(-1), 'unsupported')
  assert.ok(!nativeStatuses.includes('synced'))
})

test('silent assistant-only updates retain detection, first-install consent and running-task protection', async () => {
  const installer = await fs.readFile(path.join(repository, 'installer/yisama.iss'), 'utf8')
  const policy = installer.slice(installer.indexOf('function IsAssistantOnlyUpdate:'),
    installer.indexOf('function Quote('))
  assert.match(policy, /YISAMAUPDATE/)
  for (const file of ['codex-location.json', 'release-manifest.json', 'launch-codex.ps1']) {
    assert.ok(policy.includes(file))
  }
  assert.match(policy, /CODEXPATH/)
  assert.match(installer, /WizardSilent and not SelectionTested and not IsAssistantOnlyUpdate/)
  assert.match(installer, /if SelectionRunning or CodexDesktopRunning then/)
  assert.match(installer, /if not WizardSilent or \(ExpandConstant\('\{param:INSTALLCODEX\|0\}'\) <> '1'\) then/)
})

test('release building rejects a runtime that drops the fork repair', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-fork-build-test-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const source = path.join(root, 'source')
  await fs.mkdir(path.join(source, 'scripts'), { recursive: true })
  for (const file of ['package.json', 'LICENSE.txt', 'scripts/launch-codex.ps1']) {
    await fs.copyFile(path.join(repository, file), path.join(source, file))
  }
  await fs.writeFile(path.join(source, 'scripts', 'codex-assistant.mjs'),
    'export const adaptNativeGateSource=source=>source; export const adaptNativeHostSource=source=>source;\n')
  await fs.writeFile(path.join(source, 'scripts', 'yisama.mjs'), 'export const fixture=true;\n')
  await assert.rejects(exec(process.execPath, [
    path.join(repository, 'scripts', 'build-release.mjs'),
    '--source-root', source, '--out', path.join(root, 'payload'),
  ]), /The packaged UI interception must apply the fork repair/)
})

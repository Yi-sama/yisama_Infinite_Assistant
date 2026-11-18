import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import {
  createCodexDiagnostics, diagnosticRecord, installNativeDiagnostics, processWatchScript, watchCodexProcesses,
} from './codex-diagnostics.mjs'
import { AssistantTarget } from './codex-assistant.mjs'

test('diagnostics retain only safe metadata and never error bodies or credentials', () => {
  const input = {
    event: 'process_exit', role: 'app-server', pid: 53, exitCode: -1073741819, privateBytes: 1024,
    message: 'private conversation sk-secret', apiKey: 'sk-secret', code: 'sk-secret',
    status: 'sk-secret', stage: 'sk-secret', reason: 'sk-secret', observedAt: 'sk-secret',
  }
  const result = diagnosticRecord(input, 7, new Date('2026-11-12T15:00:00Z'))
  assert.deepEqual(result, {
    at: '2026-11-12T15:00:00.000Z', desktopPid: 7, event: 'process_exit',
    role: 'app-server', pid: 53, exitCode: -1073741819, exitHex: '0xc0000005', privateBytes: 1024,
  })
  assert.equal(diagnosticRecord({ event: 'sk-secret', payload: input }), null)
  assert.throws(() => processWatchScript(0, 1))
  assert.throws(() => processWatchScript(1, 2, "'; exit"))
  assert.doesNotMatch(processWatchScript(1, 2), /CimInstance|WmiObject|Win32_Process|Stop-Process|TerminateProcess/)
})

test('diagnostics rotate bounded JSONL files and record failures without copying raw data', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-diagnostics-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  const warnings = []
  const log = await createCodexDiagnostics({
    directory, desktopPid: 7, maxBytes: 750, backups: 2, monitor: null, report: (line) => warnings.push(line),
  })
  for (let index = 0; index < 30; index++) {
    await log.record({ event: 'process_sample', role: 'app-server', pid: 53, privateBytes: index,
      payload: 'private conversation sk-secret' })
  }
  await log.record({ event: 'process_watch_error', stage: 'watcher-stderr', message: 'sk-secret' })
  await log.record({ event: 'process_exit', role: 'app-server', pid: 53, exitCode: 23 })
  await log.close()
  assert.equal(warnings.length, 1)
  const names = await fs.readdir(directory)
  assert.deepEqual(names.sort(), ['app-server.jsonl', 'app-server.jsonl.1', 'app-server.jsonl.2'])
  let combined = ''
  for (const name of names) {
    const text = await fs.readFile(path.join(directory, name), 'utf8')
    assert.ok(Buffer.byteLength(text) <= 750)
    combined += text
    for (const line of text.trim().split('\n')) assert.doesNotThrow(() => JSON.parse(line))
  }
  assert.doesNotMatch(combined, /private conversation|sk-secret|payload|message/)
  assert.match(combined, /"exitCode":23/)
  assert.match(combined, /"event":"diagnostics_stopped"/)
})

test('the passive renderer observer filters, deduplicates and disposes without native requests', () => {
  const listeners = new Set()
  const records = []
  let now = 1000
  const window = {
    addEventListener: (_type, fn) => listeners.add(fn),
    removeEventListener: (_type, fn) => listeners.delete(fn),
    yisamaAssistantDiagnostic: (payload) => records.push(JSON.parse(payload)),
    electronBridge: { sendMessageFromView: () => assert.fail('diagnostics must not send native RPCs') },
    __yisamaNativeFastSourceReady: true,
    __yisamaNativeReasoningSourceReady: true,
  }
  const install = () => runInNewContext(`(${installNativeDiagnostics.toString()})()`, {
    window, Date: { now: () => now },
  })
  const send = (hostId, error) => {
    for (const receive of listeners) receive({ data: {
      type: 'mcp-response', hostId, message: { error, result: { authToken: 'sk-secret' } },
    } })
  }
  install()
  send('remote', { code: -32000, message: 'Codex app-server process is not available sk-secret' })
  send('local', null)
  assert.equal(records.length, 1)
  for (let index = 0; index < 20; index++) {
    send('local', { code: -32000, message: 'Codex app-server process is not available sk-secret' })
  }
  assert.equal(records.length, 2)
  assert.equal(records[1].reason, 'unavailable')
  assert.equal(records[1].rpcCode, -32000)
  now += 5001
  send('local', { code: -32000, message: 'Codex app-server process is not available' })
  assert.equal(records.length, 3)
  assert.doesNotMatch(JSON.stringify(records), /sk-secret|authToken|message/)
  install()
  assert.equal(listeners.size, 1, 'reinstall must not duplicate observers')
  window.__yisamaNativeDiagnostics.dispose()
  assert.equal(listeners.size, 0)
})

test('diagnostic bindings accept only safe events from the active top frame', () => {
  const records = []
  const target = new AssistantTarget({}, () => assert.fail('diagnostics are not account commands'), {
    diagnostic: (row) => records.push(row), connectionFactory: () => ({}),
  })
  target.allowed = true
  target.mainFrameId = 'main'
  target.contexts.set(1, { auxData: { isDefault: true, frameId: 'main' } })
  const event = (id, row) => ({ method: 'Runtime.bindingCalled', params: {
    name: 'yisamaAssistantDiagnostic', executionContextId: id, payload: JSON.stringify(row),
  } })
  const row = { event: 'app_server_error', reason: 'unavailable', rpcCode: -32000, message: 'sk-secret' }
  target.onEvent(event(2, row))
  assert.equal(records.length, 0)
  target.onEvent(event(1, { event: 'process_exit', exitCode: 23 }))
  assert.equal(records.length, 0, 'the renderer must not invent process exits')
  target.onEvent(event(1, row))
  assert.equal(records.length, 1)
  assert.equal(records[0].reason, 'unavailable')
  assert.doesNotMatch(JSON.stringify(records), /sk-secret|message/)
  target.disposed = true
  target.onEvent(event(1, row))
  assert.equal(records.length, 1)
})

test('Windows watcher captures the actual backend exit code and never stops the desktop', {
  skip: process.platform !== 'win32', timeout: 30000,
}, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-process-watch-'))
  const binary = path.join(directory, 'backend.exe')
  await fs.copyFile(process.execPath, binary)
  const desktop = spawn(process.execPath, ['-e', `
    const {spawn}=require('node:child_process');
    const backend=spawn(${JSON.stringify(binary)},['-e',
      "process.stdin.once('data',()=>process.exit(23)); process.stdin.resume();"
    ],{windowsHide:true,stdio:['pipe','ignore','ignore']});
    process.stdin.once('data',()=>backend.stdin.end('exit\\n'));
    process.stdin.resume();
  `], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  let watcher
  t.after(async () => {
    await watcher?.close()
    if (desktop.exitCode === null) {
      const ended = once(desktop, 'exit')
      desktop.kill()
      await ended
    }
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 })
  })
  const records = []
  watcher = watchCodexProcesses({
    desktopPid: desktop.pid, backendName: 'backend.exe', record: (row) => records.push(row),
  })
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 15000
    while (!records.some(predicate) && Date.now() < deadline) await delay(100)
    assert.ok(records.some(predicate), JSON.stringify(records))
  }
  await waitFor((row) => row.event === 'process_attached' && row.role === 'app-server')
  await waitFor((row) => row.event === 'process_sample' && row.role === 'app-server')
  desktop.stdin.write('exit\n')
  await waitFor((row) => row.event === 'process_exit' && row.role === 'app-server')
  assert.equal(records.find((row) => row.event === 'process_exit' && row.role === 'app-server').exitCode, 23)
  assert.equal(records.some((row) => row.event === 'process_watch_error'), false, JSON.stringify(records))
  await watcher.close()
  watcher = null
  assert.equal(desktop.exitCode, null, 'stopping the observer must leave the desktop running')
  assert.doesNotThrow(() => process.kill(desktop.pid, 0))
})

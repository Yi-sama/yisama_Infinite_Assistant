import assert from 'node:assert/strict'
import test from 'node:test'
import * as runtime from './codex-assistant.mjs'
import { verifyForkRuntime } from './verify-fork-runtime.mjs'

test('the release gate exercises placement and the RPC host instead of trusting feature flags', async () => {
  await verifyForkRuntime(runtime)
  await assert.rejects(verifyForkRuntime({ ...runtime, adaptNativeGateSource: (source) => source }))
  await assert.rejects(verifyForkRuntime({ ...runtime, adaptNativeHostSource: (source) => source }),
    /desktop process too/)
})

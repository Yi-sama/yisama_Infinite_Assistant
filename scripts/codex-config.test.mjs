import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parse } from 'smol-toml'
import { DEFAULT_ORIGIN, patchCodexConfig, providerConfig } from './codex-config.mjs'

test('provider reads and writes preserve only the opted-in official SSH route', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-ssh-route-'))
  const previous = process.env.CODEX_HOME
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    await fs.rm(home, { recursive: true, force: true })
  })
  process.env.CODEX_HOME = home
  const normal = providerConfig()
  assert.equal(normal.base_url, `${DEFAULT_ORIGIN}/v1`)

  const marker = path.join(home, 'ops', 'us-api-tunnel', 'enabled')
  await fs.mkdir(path.dirname(marker), { recursive: true })
  await fs.writeFile(marker, 'enabled\n', 'utf8')
  const local = providerConfig()
  assert.deepEqual(local, { ...normal, base_url: 'http://127.0.0.1:19187/v1' })
  for (const origin of ['https://relay.example', `${DEFAULT_ORIGIN}.example`]) {
    assert.equal(providerConfig(origin).base_url, `${origin}/v1`)
  }

  const original = 'model = "gpt-6.1-sol"\nmodel_reasoning_effort = "ultra"\ncustom = "keep"\n'
  const config = parse(patchCodexConfig(original, DEFAULT_ORIGIN, undefined, undefined, false))
  assert.deepEqual({ ...config.model_providers.yisama }, local)
  assert.equal(config.model, 'gpt-6.1-sol')
  assert.equal(config.model_reasoning_effort, 'ultra')
  assert.equal(config.custom, 'keep')
  assert.equal(config.service_tier, undefined)
  assert.equal(config.cli_auth_credentials_store, 'file')

  await fs.unlink(marker)
  assert.deepEqual(providerConfig(), normal)
})

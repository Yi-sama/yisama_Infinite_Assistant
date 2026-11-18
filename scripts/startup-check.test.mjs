import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import * as zlib from 'node:zlib'
import { checkLocalStartup, prepareAutomaticUpdate, threadMigrationWarning } from './startup-check.mjs'
import { synchronizeThreadProviders } from './thread-provider.mjs'
import { replaceFile } from './codex-config.mjs'

const ids = ['019a7b18-3000-7000-8000-000000000001', '019a7b18-3000-7000-8000-000000000002']
const compressedTests = { skip: typeof zlib.createZstdDecompress !== 'function' ||
  typeof zlib.createZstdCompress !== 'function' }

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'yisama-startup-check-'))
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const codexHome = path.join(root, 'codex')
  const pluginData = path.join(root, 'data')
  await fs.mkdir(codexHome)
  await fs.mkdir(pluginData)
  const files = { pluginData, state: path.join(pluginData, 'state.json'),
    codexConfig: path.join(codexHome, 'config.toml') }
  await fs.writeFile(files.state, '{"configured":true}', 'utf8')
  await fs.writeFile(files.codexConfig, 'model_provider = "yisama"\n', 'utf8')
  const databaseFile = path.join(codexHome, 'state_5.sqlite')
  const database = new DatabaseSync(databaseFile)
  database.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, model_provider TEXT, title TEXT)')
  const rollouts = []
  for (const [index, provider] of ['custom', 'openai'].entries()) {
    const file = path.join(codexHome, index ? 'archived_sessions' : 'sessions/2026/11/11',
      `rollout-2026-11-11-${ids[index]}.jsonl`)
    await fs.mkdir(path.dirname(file), { recursive: true })
    const header = { timestamp: '2026-11-11T00:00:00Z', type: 'session_meta',
      payload: { id: ids[index], model_provider: provider, cwd: root, git: { branch: 'kept' } } }
    const body = '\r\n{"type":"response_item","payload":{"role":"user","content":"keep custom and openai verbatim"}}\n'
    const bytes = JSON.stringify(header) + body
    await fs.writeFile(file, bytes, 'utf8')
    database.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)')
      .run(ids[index], file, provider, `Title ${index}`)
    rollouts.push({ file, bytes, provider })
  }
  database.close()
  const rows = () => {
    const db = new DatabaseSync(databaseFile)
    try { return db.prepare('SELECT * FROM threads ORDER BY id').all() } finally { db.close() }
  }
  return { root, codexHome, pluginData, files, rollouts, rows, databaseFile }
}

async function compressRollout(f, index, bytes = Buffer.from(f.rollouts[index].bytes), options) {
  const file = `${f.rollouts[index].file}.zst`
  await fs.writeFile(file, zlib.zstdCompressSync(bytes, options))
  await fs.rm(f.rollouts[index].file)
  return file
}

test('startup migrates active and archived providers without changing IDs, titles or conversation bodies', async (t) => {
  const f = await fixture(t)
  const before = f.rows()
  assert.deepEqual(await checkLocalStartup(f.files), {
    local: true, paidCalls: 0, configured: true, threads: { status: 'complete', changed: 2, skipped: 0 },
  })
  const after = f.rows()
  assert.deepEqual(after.map((row) => ({ ...row, model_provider: 'original' })),
    before.map((row) => ({ ...row, model_provider: 'original' })))
  assert.ok(after.every((row) => row.model_provider === 'yisama'))
  for (const { file, bytes } of f.rollouts) {
    const changed = await fs.readFile(file, 'utf8')
    assert.equal(changed.slice(changed.indexOf('\n')), bytes.slice(bytes.indexOf('\n')))
    assert.equal(JSON.parse(changed.split('\n')[0]).payload.model_provider, 'yisama')
  }
  assert.equal((await checkLocalStartup(f.files)).threads.changed, 0)
  const backups = await fs.readdir(path.join(f.pluginData, 'backups'))
  assert.equal(backups.length, 1)
  const backup = JSON.parse(await fs.readFile(path.join(f.pluginData, 'backups', backups[0]), 'utf8'))
  assert.deepEqual(ids.map((id) => backup.entries[id].provider), ['custom', 'openai'])
})

test('indexed conversations migrate and restore while duplicate history copies remain unchanged', async (t) => {
  const f = await fixture(t)
  const copies = []
  for (const [index, original] of f.rollouts.entries()) {
    const file = path.join(f.codexHome, index ? 'sessions' : 'archived_sessions',
      path.basename(original.file))
    await fs.mkdir(path.dirname(file), { recursive: true })
    await fs.copyFile(original.file, file)
    copies.push({ file, bytes: original.bytes })
  }
  assert.deepEqual((await checkLocalStartup(f.files)).threads, {
    status: 'complete', changed: 2, skipped: 0,
  })
  assert.ok(f.rows().every((row) => row.model_provider === 'yisama'))
  for (const { file, bytes } of copies) assert.equal(await fs.readFile(file, 'utf8'), bytes)
  assert.deepEqual((await checkLocalStartup(f.files, { restore: true })).threads, {
    status: 'complete', changed: 2, skipped: 0,
  })
  assert.deepEqual(f.rows().map((row) => row.model_provider), ['custom', 'openai'])
  for (const { file, bytes } of [...f.rollouts, ...copies]) {
    assert.equal(await fs.readFile(file, 'utf8'), bytes)
  }
})

test('compressed conversations stream migrate and restore body bytes, metadata and newer message frames',
  compressedTests, async (t) => {
    const f = await fixture(t)
    const rows = f.rows()
    const header = JSON.parse(f.rollouts[0].bytes.split('\n')[0])
    header.payload.notes = 'split header across decoded chunks '.repeat(1500)
    const first = Buffer.concat([Buffer.from('\uFEFF' + JSON.stringify(header) + '\r\n'),
      Buffer.from([0, 255, 128, 13, 10]), randomBytes(2 * 1024 * 1024)])
    const secondHeader = JSON.parse(f.rollouts[1].bytes.split('\n')[0])
    delete secondHeader.payload.model_provider
    const second = Buffer.from(JSON.stringify(secondHeader) + '\n' + '{"type":"message","content":"kept"}')
    const originals = [first, second]
    const compressed = [
      await compressRollout(f, 0, first, { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } }),
      await compressRollout(f, 1, second),
    ]
    assert.deepEqual((await checkLocalStartup(f.files)).threads, {
      status: 'complete', changed: 2, skipped: 0,
    })
    assert.deepEqual(f.rows().map((row) => ({ ...row })), rows.map((row) => ({ ...row, model_provider: 'yisama' })))
    for (const [index, file] of compressed.entries()) {
      await assert.rejects(fs.access(f.rollouts[index].file), { code: 'ENOENT' })
      const decoded = zlib.zstdDecompressSync(await fs.readFile(file))
      assert.deepEqual(decoded.subarray(decoded.indexOf(10)), originals[index].subarray(originals[index].indexOf(10)))
      const text = decoded.subarray(0, decoded.indexOf(10)).toString('utf8').replace(/^\uFEFF/, '')
      assert.equal(JSON.parse(text).payload.model_provider, 'yisama')
    }
    const backups = await fs.readdir(path.join(f.pluginData, 'backups'))
    const backupFile = path.join(f.pluginData, 'backups', backups[0])
    const saved = await fs.readFile(backupFile)
    assert.deepEqual(JSON.parse(saved), { format: 1, codexHome: f.codexHome, entries: {
      [ids[0]]: { file: path.relative(f.codexHome, compressed[0]), provider: 'custom', databaseProvider: 'custom' },
      [ids[1]]: { file: path.relative(f.codexHome, compressed[1]), provider: null, databaseProvider: 'openai' },
    } })
    const appended = Buffer.from('\n{"type":"response_item","payload":{"content":"a newer message"}}\r\n')
    for (const file of compressed) await fs.appendFile(file, zlib.zstdCompressSync(appended))
    assert.equal((await checkLocalStartup(f.files)).threads.changed, 0)
    assert.deepEqual(await fs.readFile(backupFile), saved)
    assert.deepEqual((await checkLocalStartup(f.files, { restore: true })).threads, {
      status: 'complete', changed: 2, skipped: 0,
    })
    assert.deepEqual(f.rows(), rows)
    for (const [index, file] of compressed.entries()) {
      assert.deepEqual(zlib.zstdDecompressSync(await fs.readFile(file)), Buffer.concat([originals[index], appended]))
      await assert.rejects(fs.access(f.rollouts[index].file), { code: 'ENOENT' })
    }
    assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 0)
  })

test('exact indexed originals win over compressed counterparts and all historical copies', compressedTests, async (t) => {
  const f = await fixture(t)
  const rows = f.rows()
  const ignored = []
  const counterpart = `${f.rollouts[0].file}.zst`
  const corrupt = Buffer.from('not zstd; the exact original must win')
  await fs.writeFile(counterpart, corrupt)
  ignored.push({ file: counterpart, bytes: corrupt })
  for (const [index, original] of f.rollouts.entries()) {
    const copy = path.join(f.codexHome, index ? 'sessions' : 'archived_sessions', path.basename(original.file))
    const bytes = Buffer.from(original.bytes + '{"type":"message","content":"historical copy"}\n')
    await fs.writeFile(copy, bytes)
    const zipped = zlib.zstdCompressSync(bytes)
    await fs.writeFile(`${copy}.zst`, zipped)
    ignored.push({ file: copy, bytes }, { file: `${copy}.zst`, bytes: zipped })
  }
  const compressed = await compressRollout(f, 1)
  assert.deepEqual((await checkLocalStartup(f.files)).threads, { status: 'complete', changed: 2, skipped: 0 })
  assert.deepEqual(f.rows().map((row) => ({ ...row })), rows.map((row) => ({ ...row, model_provider: 'yisama' })))
  for (const { file, bytes } of ignored) assert.deepEqual(await fs.readFile(file), bytes)
  assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 2)
  assert.deepEqual(f.rows(), rows)
  assert.equal(await fs.readFile(f.rollouts[0].file, 'utf8'), f.rollouts[0].bytes)
  assert.equal(zlib.zstdDecompressSync(await fs.readFile(compressed)).toString('utf8'), f.rollouts[1].bytes)
  for (const { file, bytes } of ignored) assert.deepEqual(await fs.readFile(file), bytes)
})

test('compressed indexed paths are used exactly, even outside the rollout scanner naming pattern',
  compressedTests, async (t) => {
    const f = await fixture(t)
    const original = f.rollouts[0]
    const indexed = path.join(f.codexHome, 'history-storage', 'conversation.jsonl')
    await fs.mkdir(path.dirname(indexed))
    await fs.rename(original.file, indexed)
    const db = new DatabaseSync(f.databaseFile)
    db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(indexed, ids[0])
    db.close()
    await fs.writeFile(`${indexed}.zst`, zlib.zstdCompressSync(Buffer.from(original.bytes)))
    await fs.rm(indexed)
    const rows = f.rows()
    assert.equal((await checkLocalStartup(f.files)).threads.changed, 2)
    assert.deepEqual(f.rows().map((row) => ({ ...row })), rows.map((row) => ({ ...row, model_provider: 'yisama' })))
    assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 2)
    assert.deepEqual(f.rows(), rows)
    assert.equal(zlib.zstdDecompressSync(await fs.readFile(`${indexed}.zst`)).toString('utf8'), original.bytes)
    await assert.rejects(fs.access(indexed), { code: 'ENOENT' })
  })

test('a historical compressed copy cannot replace a missing exact indexed source', compressedTests, async (t) => {
  const f = await fixture(t)
  const original = f.rollouts[0]
  const copy = path.join(f.codexHome, 'archived_sessions', `${path.basename(original.file)}.zst`)
  const bytes = zlib.zstdCompressSync(Buffer.from(original.bytes))
  await fs.writeFile(copy, bytes)
  await fs.rm(original.file)
  const before = f.rows()[0]
  assert.deepEqual((await checkLocalStartup(f.files)).threads, { status: 'partial', changed: 1, skipped: 1,
    issues: { missingFiles: 1, unsupportedFiles: 0, unmatchedFiles: 0 } })
  assert.deepEqual(f.rows()[0], before)
  assert.deepEqual(await fs.readFile(copy), bytes)
})

for (const kind of ['truncated block', 'truncated checksum', 'corrupt checksum', 'truncated later frame']) {
  test(`${kind} after a valid compressed header aborts migration without changing files or index`,
    compressedTests, async (t) => {
      const f = await fixture(t)
      const before = f.rows()
      const file = await compressRollout(f, 1, Buffer.concat([Buffer.from(f.rollouts[1].bytes), randomBytes(300000)]),
        { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } })
      const valid = await fs.readFile(file)
      let broken
      if (kind === 'truncated block') broken = valid.subarray(0, valid.length - 64)
      else if (kind === 'truncated checksum') broken = valid.subarray(0, valid.length - 1)
      else if (kind === 'truncated later frame') {
        const later = zlib.zstdCompressSync(randomBytes(150000))
        broken = Buffer.concat([valid, later.subarray(0, later.length - 1)])
      } else {
        broken = Buffer.from(valid)
        broken[broken.length - 1] ^= 255
      }
      await fs.writeFile(file, broken)
      await assert.rejects(checkLocalStartup(f.files), /compressed|zstd|checksum/i)
      assert.deepEqual(f.rows(), before)
      assert.equal(await fs.readFile(f.rollouts[0].file, 'utf8'), f.rollouts[0].bytes)
      assert.deepEqual(await fs.readFile(file), broken)
      await assert.rejects(fs.access(path.join(f.pluginData, 'backups')), { code: 'ENOENT' })
    })
}

test('corruption between planning and writing rolls back an already rewritten compressed conversation',
  compressedTests, async (t) => {
    const f = await fixture(t)
    const rows = f.rows()
    const first = await compressRollout(f, 0)
    const second = await compressRollout(f, 1)
    const valid = await fs.readFile(second)
    const broken = valid.subarray(0, valid.length - 1)
    await assert.rejects(synchronizeThreadProviders({ ...f, migrate: true,
      writeBackup: async (file, text) => {
        await replaceFile(file, text)
        await fs.writeFile(second, broken)
      },
    }), /compressed|zstd|checksum/i)
    assert.deepEqual(f.rows(), rows)
    assert.equal(zlib.zstdDecompressSync(await fs.readFile(first)).toString('utf8'), f.rollouts[0].bytes)
    assert.deepEqual(await fs.readFile(second), broken)
    for (const file of [first, second]) {
      assert.ok((await fs.readdir(path.dirname(file))).every((name) => !name.endsWith('.partial')))
    }
    await fs.writeFile(second, valid)
    assert.equal((await checkLocalStartup(f.files)).threads.changed, 2)
    assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 2)
    assert.deepEqual(f.rows(), rows)
  })

for (const [name, content, issue] of [
  ['malformed metadata', 'not json\nkeep these bytes\n', 'unsupportedFiles'],
  ['null metadata', 'null\nkeep these bytes\n', 'unsupportedFiles'],
  ['mismatched identity', null, 'unmatchedFiles'],
]) {
  test(`compressed ${name} is preserved and counted once without blocking an intact indexed conversation`,
    compressedTests, async (t) => {
      const f = await fixture(t)
      const bytes = Buffer.from(content ?? f.rollouts[0].bytes.replace(ids[0], ids[1]))
      const file = await compressRollout(f, 0, bytes)
      const compressed = await fs.readFile(file)
      const before = f.rows()[0]
      const result = await checkLocalStartup(f.files)
      assert.deepEqual(result.threads, { status: 'partial', changed: 1, skipped: 1,
        issues: { missingFiles: 0, unsupportedFiles: 0, unmatchedFiles: 0, [issue]: 1 } })
      assert.deepEqual(f.rows()[0], before)
      assert.deepEqual(await fs.readFile(file), compressed)
      assert.equal((await checkLocalStartup(f.files)).threads.skipped, 1)
    })
}

test('runtimes without native zstd still migrate plain files and fail clearly before compressed mutations',
  compressedTests, async (t) => {
    const plain = await fixture(t)
    const compressed = await fixture(t)
    const file = await compressRollout(compressed, 1)
    const bytes = await fs.readFile(file)
    const rows = compressed.rows()
    const methods = ['createZstdCompress', 'createZstdDecompress']
    const originals = methods.map((name) => Object.getOwnPropertyDescriptor(zlib.default, name))
    try {
      for (const name of methods) Object.defineProperty(zlib.default, name, { value: undefined })
      syncBuiltinESMExports()
      assert.equal((await checkLocalStartup(plain.files)).threads.changed, 2)
      await assert.rejects(checkLocalStartup(compressed.files), /Compressed local threads require native zstd support/)
      assert.deepEqual(compressed.rows(), rows)
      assert.deepEqual(await fs.readFile(file), bytes)
      assert.equal(await fs.readFile(compressed.rollouts[0].file, 'utf8'), compressed.rollouts[0].bytes)
      await assert.rejects(fs.access(path.join(compressed.pluginData, 'backups')), { code: 'ENOENT' })
    } finally {
      for (const [index, name] of methods.entries()) Object.defineProperty(zlib.default, name, originals[index])
      syncBuiltinESMExports()
    }
  })

test('a duplicate copy cannot replace a missing indexed conversation', async (t) => {
  const f = await fixture(t)
  const original = f.rollouts[0]
  const copy = path.join(f.codexHome, 'archived_sessions', path.basename(original.file))
  await fs.copyFile(original.file, copy)
  await fs.rm(original.file)
  const result = await checkLocalStartup(f.files)
  assert.equal(result.threads.status, 'partial')
  assert.equal(result.threads.changed, 1)
  assert.ok(result.threads.skipped > 0)
  assert.equal(f.rows()[0].model_provider, 'custom')
  assert.equal(await fs.readFile(copy, 'utf8'), original.bytes)
  assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 1)
  assert.equal(await fs.readFile(copy, 'utf8'), original.bytes)
})

test('restoring cannot use a duplicate copy in place of an unavailable indexed conversation', async (t) => {
  const f = await fixture(t)
  await checkLocalStartup(f.files)
  const original = f.rollouts[0]
  const copy = path.join(f.codexHome, 'archived_sessions', path.basename(original.file))
  await fs.copyFile(original.file, copy)
  const bytes = await fs.readFile(copy, 'utf8')
  await fs.rm(original.file)
  await assert.rejects(checkLocalStartup(f.files, { restore: true }), /could not be restored/)
  assert.equal(f.rows()[0].model_provider, 'yisama')
  assert.equal(await fs.readFile(copy, 'utf8'), bytes)
})

test('duplicate identities without an index remain ambiguous and are not modified', async (t) => {
  const f = await fixture(t)
  await fs.rm(f.databaseFile)
  const original = f.rollouts[0]
  const copy = path.join(f.codexHome, 'archived_sessions', path.basename(original.file))
  await fs.copyFile(original.file, copy)
  await assert.rejects(checkLocalStartup(f.files), /Duplicate local thread identity/)
  for (const { file, bytes } of [...f.rollouts, { file: copy, bytes: original.bytes }]) {
    assert.equal(await fs.readFile(file, 'utf8'), bytes)
  }
  await assert.rejects(fs.access(path.join(f.pluginData, 'backups')))
})

test('restoring providers preserves newer messages and follows a conversation moved into the archive', async (t) => {
  const f = await fixture(t)
  await checkLocalStartup(f.files)
  const original = f.rollouts[0]
  const moved = path.join(f.codexHome, 'archived_sessions', path.basename(original.file))
  await fs.rename(original.file, moved)
  const db = new DatabaseSync(f.databaseFile)
  db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(moved, ids[0])
  db.close()
  const appended = '{"type":"response_item","payload":{"content":"a newer message"}}\n'
  await fs.appendFile(moved, appended, 'utf8')
  await fs.writeFile(f.files.codexConfig, 'model_provider = "custom"\n', 'utf8')
  await fs.writeFile(f.files.state, '{}', 'utf8')
  assert.equal((await checkLocalStartup(f.files)).threads.changed, 2)
  assert.deepEqual(f.rows().map((row) => row.model_provider), ['custom', 'openai'])
  assert.equal(await fs.readFile(moved, 'utf8'), original.bytes + appended)
  assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 0)
})

test('first installation without login inspects locally but does not migrate or contact a service', async (t) => {
  const f = await fixture(t)
  t.mock.method(globalThis, 'fetch', () => assert.fail('local startup checks must not call a service'))
  await fs.rm(f.files.state)
  const result = await checkLocalStartup(f.files)
  assert.equal(result.configured, false)
  assert.equal(result.paidCalls, 0)
  assert.equal(result.threads.changed, 0)
  assert.deepEqual(f.rows().map((row) => row.model_provider), ['custom', 'openai'])
  await assert.rejects(fs.access(path.join(f.pluginData, 'backups')))
  await fs.writeFile(f.files.state, '{"configured":true}', 'utf8')
  await fs.writeFile(f.files.codexConfig,
    'model_provider="yisama"\nprofile="personal"\n[profiles.personal]\nmodel_provider="custom"\n', 'utf8')
  assert.equal((await checkLocalStartup(f.files)).configured, false)
})

test('a failed backup makes no changes, and a failed later write rolls back files and database', async (t) => {
  const f = await fixture(t)
  const before = f.rows()
  await assert.rejects(synchronizeThreadProviders({ ...f, migrate: true,
    writeBackup: async () => { throw new Error('fixture backup failure') } }), /fixture backup failure/)
  let writes = 0
  await assert.rejects(synchronizeThreadProviders({ ...f, migrate: true,
    writeHeader: async (file, header, bytes) => {
      if (++writes === 2) throw new Error('fixture write failure')
      const original = await fs.readFile(file)
      await fs.writeFile(file, Buffer.concat([bytes, original.subarray(header.original.length)]))
    },
  }), /fixture write failure/)
  assert.deepEqual(f.rows(), before)
  for (const { file, bytes } of f.rollouts) assert.equal(await fs.readFile(file, 'utf8'), bytes)
  assert.equal((await checkLocalStartup(f.files)).threads.changed, 2)
})

test('unsupported or unavailable history is reported without changing that record', async (t) => {
  const f = await fixture(t)
  await fs.writeFile(f.rollouts[0].file, 'not json\nkeep this file\n', 'utf8')
  const result = await checkLocalStartup(f.files)
  assert.equal(result.threads.status, 'partial')
  assert.equal(result.threads.changed, 1)
  assert.equal(result.threads.skipped, 1, 'a malformed indexed file is counted only once')
  assert.deepEqual(result.threads.issues, { missingFiles: 0, unsupportedFiles: 1, unmatchedFiles: 0 })
  assert.match(result.warning, /文件格式无法识别/)
  assert.equal(f.rows()[0].model_provider, 'custom')
  assert.equal(await fs.readFile(f.rollouts[0].file, 'utf8'), 'not json\nkeep this file\n')
  const db = new DatabaseSync(f.databaseFile)
  db.exec('DROP TABLE threads; CREATE TABLE threads (id TEXT)')
  db.close()
  const before = await fs.readFile(f.rollouts[1].file)
  await assert.rejects(checkLocalStartup(f.files), /Unsupported local thread database/)
  assert.deepEqual(await fs.readFile(f.rollouts[1].file), before)
})

test('null metadata is preserved without blocking other indexed conversations', async (t) => {
  const f = await fixture(t)
  const bytes = 'null\nkeep these bytes\n'
  await fs.writeFile(f.rollouts[0].file, bytes, 'utf8')
  const before = f.rows()[0]
  const result = await checkLocalStartup(f.files)
  assert.deepEqual(result.threads, { status: 'partial', changed: 1, skipped: 1,
    issues: { missingFiles: 0, unsupportedFiles: 1, unmatchedFiles: 0 } })
  assert.deepEqual(f.rows()[0], before)
  assert.equal(await fs.readFile(f.rollouts[0].file, 'utf8'), bytes)
  assert.equal(f.rows()[1].model_provider, 'yisama')
})

test('missing indexed files are not format errors and do not prevent migrating intact conversations', async (t) => {
  const f = await fixture(t)
  await fs.rm(f.rollouts[0].file)
  const before = f.rows()[0]
  const result = await checkLocalStartup(f.files)
  assert.deepEqual(result.threads, { status: 'partial', changed: 1, skipped: 1,
    issues: { missingFiles: 1, unsupportedFiles: 0, unmatchedFiles: 0 } })
  assert.deepEqual(f.rows()[0], before)
  assert.equal(f.rows()[1].model_provider, 'yisama')
  assert.match(result.warning, /找不到原始记录文件/)
  assert.doesNotMatch(result.warning, /格式|更新无限助手后重试/)
  assert.equal((await checkLocalStartup(f.files)).threads.skipped, 1)
  assert.equal((await checkLocalStartup(f.files, { restore: true })).threads.changed, 1)
  assert.deepEqual(f.rows().map((row) => row.model_provider), ['custom', 'openai'])
  assert.equal(threadMigrationWarning({ skipped: 0 }), '')
})

test('mismatched indexed identities are preserved instead of migrating an unrelated file', async (t) => {
  const f = await fixture(t)
  const file = f.rollouts[0].file
  const bytes = await fs.readFile(file, 'utf8')
  const mismatch = bytes.replace(ids[0], '019a7b18-3000-7000-8000-000000000099')
  await fs.writeFile(file, mismatch, 'utf8')
  const result = await checkLocalStartup(f.files)
  assert.deepEqual(result.threads.issues, { missingFiles: 0, unsupportedFiles: 0, unmatchedFiles: 1 })
  assert.equal(result.threads.skipped, 1)
  assert.equal(f.rows()[0].model_provider, 'custom')
  assert.equal(await fs.readFile(file, 'utf8'), mismatch)
  assert.match(result.warning, /索引与记录文件不匹配/)
})

test('an interrupted migration is completed using the already saved original provider', async (t) => {
  const f = await fixture(t)
  await synchronizeThreadProviders({ ...f, migrate: true })
  const db = new DatabaseSync(f.databaseFile)
  db.prepare('UPDATE threads SET model_provider = ? WHERE id = ?').run('custom', ids[0])
  db.close()
  await checkLocalStartup(f.files)
  assert.equal(f.rows()[0].model_provider, 'yisama')
  await checkLocalStartup(f.files, { restore: true })
  assert.equal(f.rows()[0].model_provider, 'custom')
})

test('migrating after an interrupted restore retains the original database provider backup', async (t) => {
  const f = await fixture(t)
  await checkLocalStartup(f.files)
  await fs.writeFile(f.rollouts[0].file, f.rollouts[0].bytes, 'utf8')
  await checkLocalStartup(f.files)
  await checkLocalStartup(f.files, { restore: true })
  assert.deepEqual(f.rows().map((row) => row.model_provider), ['custom', 'openai'])
})

test('Windows extended-length rollout paths identify the same local conversation', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const f = await fixture(t)
  const db = new DatabaseSync(f.databaseFile)
  for (const row of db.prepare('SELECT id, rollout_path FROM threads').all()) {
    db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?')
      .run(path.toNamespacedPath(row.rollout_path), row.id)
  }
  db.close()
  assert.equal((await checkLocalStartup(f.files)).threads.changed, 2)
  assert.ok(f.rows().every((row) => row.model_provider === 'yisama'))
})

test('provider-only restore does not overwrite a later manually selected provider', async (t) => {
  const f = await fixture(t)
  await checkLocalStartup(f.files)
  const file = f.rollouts[0].file
  const bytes = await fs.readFile(file, 'utf8')
  const split = bytes.indexOf('\n')
  const header = JSON.parse(bytes.slice(0, split))
  header.payload.model_provider = 'personal'
  await replaceFile(file, JSON.stringify(header) + bytes.slice(split))
  const db = new DatabaseSync(f.databaseFile)
  db.prepare('UPDATE threads SET model_provider = ? WHERE id = ?').run('personal', ids[0])
  db.close()
  await checkLocalStartup(f.files, { restore: true })
  assert.equal(f.rows()[0].model_provider, 'personal')
  assert.equal(JSON.parse((await fs.readFile(file, 'utf8')).split('\n')[0]).payload.model_provider, 'personal')
})

test('automatic updating prepares a verified newer release once and never schedules an in-use restart', async () => {
  const calls = []
  const updateInstaller = { path: 'C:/fixture/cache/update.exe', sha256: 'a'.repeat(64) }
  const updater = {
    async check() { calls.push('check'); return { available: true, updateId: 'checked', latestVersion: '1.2.5' } },
    async prepare(id) { calls.push(id); return { updateInstaller } },
  }
  assert.deepEqual(await prepareAutomaticUpdate({ updater }), {
    status: 'prepared', version: '1.2.5', updateInstaller,
  })
  assert.deepEqual(calls, ['check', 'checked'])
  updater.check = async () => ({ available: false })
  assert.deepEqual(await prepareAutomaticUpdate({ updater }), { status: 'current' })
  updater.check = async () => { throw new Error('fixture offline') }
  assert.deepEqual(await prepareAutomaticUpdate({ updater }), { status: 'unavailable' })
  assert.deepEqual(calls, ['check', 'checked'])
})

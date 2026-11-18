import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { Duplex, Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as zlib from 'node:zlib'
import { readOptional, replaceFile } from './codex-config.mjs'

const TARGET = 'yisama'
const MAX_HEADER = 1024 * 1024
class UnsupportedThreadError extends Error {}

function inside(root, relative) {
  const file = path.resolve(root, relative)
  const relation = path.relative(root, file)
  if (!relation || relation.startsWith('..') || path.isAbsolute(relation)) {
    throw new Error('Unsafe local thread path.')
  }
  return file
}

async function regularFile(root, relative) {
  const file = inside(root, relative)
  let current = root
  for (const part of path.relative(root, file).split(path.sep)) {
    current = path.join(current, part)
    const stat = await fs.lstat(current)
    if (stat.isSymbolicLink()) throw new Error('Linked thread paths are not migrated.')
  }
  if (!(await fs.lstat(file)).isFile()) throw new Error('Invalid local thread file.')
  return file
}

async function rolloutFiles(home) {
  const files = []
  const walk = async (directory) => {
    let entries
    try { entries = await fs.readdir(directory, { withFileTypes: true }) } catch (error) {
      if (error.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) await walk(file)
      else if (entry.isFile() && /^rollout-.+\.jsonl$/.test(entry.name)) files.push(file)
    }
  }
  for (const name of ['sessions', 'archived_sessions']) {
    const directory = path.join(home, name)
    try {
      if ((await fs.lstat(directory)).isSymbolicLink()) continue
    } catch (error) {
      if (error.code === 'ENOENT') continue
      throw error
    }
    await walk(directory)
  }
  return files
}

function requireZstd() {
  if (typeof zlib.createZstdDecompress !== 'function' || typeof zlib.createZstdCompress !== 'function') {
    throw new Error('Compressed local threads require native zstd support. Update the Node.js runtime.')
  }
}

// Node 24.14 accepts truncated input and stops at the first frame. Track boundaries
// with four bytes of state; native zlib decodes each frame and checks its contents.
function decodeZstd() {
  const decoder = zlib.createZstdDecompress()
  const field = Buffer.alloc(4)
  let state = 'magic', needed = 4, used = 0, skip = 0, frames = 0, completed = 0, checksum = false, reset = false
  const write = async (bytes) => {
    if (!bytes.length) return
    if (reset) {
      decoder.reset()
      reset = false
    }
    await new Promise((resolve, reject) => decoder.write(bytes, (error) => error ? reject(error) : resolve()))
  }
  const input = new Writable({
    write(chunk, encoding, callback) {
      const consume = async () => {
        let offset = 0, start = 0
        while (offset < chunk.length) {
          if (skip) {
            const count = Math.min(skip, chunk.length - offset)
            skip -= count
            offset += count
          } else {
            const count = Math.min(needed - used, chunk.length - offset)
            chunk.copy(field, used, offset, offset + count)
            used += count
            offset += count
            if (used !== needed) continue
            used = 0
            if (state === 'magic') {
              const magic = field.readUInt32LE()
              if (magic === 0xfd2fb528) {
                state = 'descriptor'
                needed = 1
              } else if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
                state = 'skippable'
                needed = 4
              } else {
                throw new Error('Corrupt compressed local thread frame.')
              }
            } else if (state === 'descriptor') {
              const descriptor = field[0]
              const single = Boolean(descriptor & 32)
              checksum = Boolean(descriptor & 4)
              skip = (single ? 0 : 1) + [0, 1, 2, 4][descriptor & 3] +
                [single ? 1 : 0, 2, 4, 8][descriptor >> 6]
              state = 'block'
              needed = 3
            } else if (state === 'skippable') {
              skip = field.readUInt32LE()
              state = 'magic'
              needed = 4
              frames++
            } else {
              const block = field.readUIntLE(0, 3)
              const type = (block >> 1) & 3
              if (type === 3) throw new Error('Corrupt compressed local thread block.')
              skip = type === 1 ? 1 : block >>> 3
              if (block & 1) {
                skip += checksum ? 4 : 0
                state = 'magic'
                needed = 4
                frames++
              }
            }
          }
          if (state === 'magic' && !skip && frames > completed) {
            await write(chunk.subarray(start, offset))
            start = offset
            completed = frames
            reset = true
          }
        }
        await write(chunk.subarray(start))
      }
      consume().then(() => callback(), callback)
    },
    final(callback) {
      if (!frames || skip || used || state !== 'magic') callback(new Error('Truncated compressed local thread.'))
      else decoder.end(callback)
    },
  })
  return Duplex.from({ writable: input, readable: decoder })
}

async function readHeader(file) {
  const handle = await fs.open(file, 'r')
  try {
    const stat = await handle.stat()
    let original
    if (file.endsWith('.zst')) {
      requireZstd()
      original = Buffer.alloc(0)
      let complete = false, oversized = false
      await pipeline(handle.createReadStream({ autoClose: false }), decodeZstd(),
        async (source) => {
          for await (const chunk of source) {
            if (complete) continue
            const newline = chunk.indexOf(10)
            const end = newline < 0 ? chunk.length : newline + 1
            if (original.length + end > MAX_HEADER) {
              oversized = true
              complete = true
              continue
            }
            original = Buffer.concat([original, chunk.subarray(0, end)])
            complete = newline >= 0
          }
        })
      if (oversized) throw new UnsupportedThreadError('Unsupported local thread header.')
    } else {
      const bytes = Buffer.alloc(Math.min(stat.size, MAX_HEADER))
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0)
      const newline = bytes.subarray(0, bytesRead).indexOf(10)
      if (newline < 0 && stat.size > bytesRead) throw new UnsupportedThreadError('Unsupported local thread header.')
      original = bytes.subarray(0, newline < 0 ? bytesRead : newline + 1)
    }
    const newline = original.indexOf(10)
    const text = original.toString('utf8')
    const value = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (value?.type !== 'session_meta' || !value.payload ||
        typeof value.payload.id !== 'string' || value.payload.id === '__proto__' ||
        (value.payload.model_provider !== undefined && typeof value.payload.model_provider !== 'string')) {
      throw new UnsupportedThreadError('Unsupported local thread metadata.')
    }
    return { value, original, stat, newline: text.endsWith('\r\n') ? '\r\n' : newline < 0 ? '' : '\n',
      bom: text.startsWith('\uFEFF') ? '\uFEFF' : '' }
  } finally { await handle.close() }
}

async function replaceHeader(file, previous, bytes) {
  const temporary = `${file}.${randomUUID()}.partial`
  try {
    if (file.endsWith('.zst')) {
      requireZstd()
      await pipeline(createReadStream(file), decodeZstd(),
        async function* (source) {
          let remaining = previous.original.length
          yield bytes
          for await (const chunk of source) {
            const count = Math.min(remaining, chunk.length)
            if (!chunk.subarray(0, count).equals(
              previous.original.subarray(previous.original.length - remaining,
                previous.original.length - remaining + count))) {
              throw new Error('The local thread changed during migration.')
            }
            remaining -= count
            if (count < chunk.length) yield chunk.subarray(count)
          }
          if (remaining) throw new Error('The local thread changed during migration.')
        }, zlib.createZstdCompress(), createWriteStream(temporary, { flags: 'wx', mode: previous.stat.mode }))
    } else {
      await fs.writeFile(temporary, bytes, { flag: 'wx', mode: previous.stat.mode })
      if (previous.stat.size > previous.original.length) {
        await pipeline(createReadStream(file, { start: previous.original.length }),
          createWriteStream(temporary, { flags: 'a' }))
      }
    }
    const current = await fs.stat(file)
    if (current.size !== previous.stat.size || current.mtimeMs !== previous.stat.mtimeMs) {
      throw new Error('The local thread changed during migration.')
    }
    await fs.utimes(temporary, previous.stat.atime, previous.stat.mtime)
    await fs.rename(temporary, file)
  } finally { await fs.rm(temporary, { force: true }) }
}

// Only provider metadata is backed up. Conversation bodies are copied byte for byte.
export async function synchronizeThreadProviders({
  codexHome, pluginData, migrate = false, writeBackup = replaceFile, writeHeader = replaceHeader,
}) {
  const home = path.resolve(codexHome)
  const tag = createHash('sha256').update(home).digest('hex').slice(0, 16)
  const backupFile = path.join(pluginData, 'backups', `thread-providers-${tag}.json`)
  const saved = await readOptional(backupFile)
  const backup = saved === null ? { format: 1, codexHome: home, entries: {} } : JSON.parse(saved)
  if (backup.format !== 1 || backup.codexHome !== home || !backup.entries ||
      typeof backup.entries !== 'object' || Array.isArray(backup.entries)) {
    throw new Error('Invalid thread provider backup.')
  }
  if (!migrate && !Object.keys(backup.entries).length) return { status: 'unchanged', changed: 0, skipped: 0 }
  let names
  try { names = await fs.readdir(home) } catch (error) {
    if (error.code === 'ENOENT') return { status: 'unchanged', changed: 0, skipped: 0 }
    throw error
  }
  if ((await fs.lstat(home)).isSymbolicLink()) throw new Error('Linked Codex homes are not migrated.')
  const databases = names.filter((name) => /^state_\d+\.sqlite$/.test(name))
    .sort((a, b) => Number(b.match(/\d+/)[0]) - Number(a.match(/\d+/)[0]))
  let database
  let committed = false
  const written = []
  try {
    let rows = new Map()
    if (databases.length) {
      const { DatabaseSync } = await import('node:sqlite')
      database = new DatabaseSync(await regularFile(home, databases[0]))
      database.exec('PRAGMA busy_timeout = 1000; BEGIN IMMEDIATE')
      const columns = database.prepare('PRAGMA table_info(threads)').all().map((row) => row.name)
      if (!['id', 'rollout_path', 'model_provider'].every((name) => columns.includes(name))) {
        throw new Error('Unsupported local thread database.')
      }
      rows = new Map(database.prepare('SELECT id, rollout_path, model_provider FROM threads').all()
        .map((row) => [row.id, row]))
    }
    const plans = []
    const issues = { missingFiles: 0, unsupportedFiles: 0, unmatchedFiles: 0 }
    const files = database ? [] : (await rolloutFiles(home)).map((file) => ({ file }))
    for (const row of rows.values()) {
      const needsIndex = migrate ? row.model_provider !== TARGET
        : Object.hasOwn(backup.entries, row.id) && row.model_provider === TARGET
      if (typeof row.rollout_path !== 'string') {
        if (needsIndex) issues.unmatchedFiles++
        continue
      }
      let file = row.rollout_path
      try { await fs.lstat(file) } catch (error) {
        if (error.code !== 'ENOENT') throw error
        file += '.zst'
        try { await fs.lstat(file) } catch (error) {
          if (error.code !== 'ENOENT') throw error
          if (needsIndex) issues.missingFiles++
          continue
        }
      }
      files.push({ file, row })
    }
    const seen = new Set()
    for (const { file, row } of files) {
      const relative = path.relative(path.toNamespacedPath(home), path.toNamespacedPath(file))
      await regularFile(home, relative)
      let header
      try { header = await readHeader(file) } catch (error) {
        if (!(error instanceof SyntaxError || error instanceof UnsupportedThreadError)) throw error
        issues.unsupportedFiles++
        continue
      }
      const id = header.value.payload.id
      if (row && row.id !== id) {
        issues.unmatchedFiles++
        continue
      }
      if (seen.has(id)) throw new Error('Duplicate local thread identity.')
      seen.add(id)
      const provider = header.value.payload.model_provider
      const original = Object.hasOwn(backup.entries, id) ? backup.entries[id] : null
      if (!migrate && !original) continue
      const nextProvider = migrate ? TARGET : original.provider
      const nextDatabaseProvider = migrate ? TARGET : original.databaseProvider
      const changeHeader = migrate ? provider !== TARGET : provider === TARGET && nextProvider !== TARGET
      const changeDatabase = row && (migrate ? row.model_provider !== TARGET
        : row.model_provider === TARGET && typeof nextDatabaseProvider === 'string' && nextDatabaseProvider !== TARGET)
      if (!changeHeader && !changeDatabase) continue
      if (migrate && (!original || provider !== TARGET)) {
        backup.entries[id] = { file: relative, provider: provider ?? null,
          databaseProvider: original && row?.model_provider === TARGET
            ? original.databaseProvider : row?.model_provider ?? provider ?? 'openai' }
      }
      if (!migrate && nextProvider !== null && typeof nextProvider !== 'string') {
        throw new Error('Invalid original thread provider.')
      }
      const value = structuredClone(header.value)
      if (nextProvider === null) delete value.payload.model_provider
      else value.payload.model_provider = nextProvider
      plans.push({ file, id, header, changeHeader, changeDatabase, nextDatabaseProvider,
        bytes: Buffer.from(header.bom + JSON.stringify(value) + header.newline) })
    }
    const skipped = Object.values(issues).reduce((sum, count) => sum + count, 0)
    const result = (changed, complete) => ({
      status: skipped ? 'partial' : complete, changed, skipped, ...(skipped ? { issues } : {}),
    })
    if (!plans.length) {
      database?.exec('ROLLBACK')
      return result(0, 'unchanged')
    }
    // Save originals before the first mutation; rerunning also completes an interrupted migration.
    if (migrate) await writeBackup(backupFile, JSON.stringify(backup, null, 2) + '\n')
    for (const plan of plans) {
      if (plan.changeHeader) {
        await writeHeader(plan.file, plan.header, plan.bytes)
        written.push(plan)
      }
      if (plan.changeDatabase) {
        database.prepare('UPDATE threads SET model_provider = ? WHERE id = ?')
          .run(plan.nextDatabaseProvider, plan.id)
      }
    }
    database?.exec('COMMIT')
    committed = true
    return result(plans.length, 'complete')
  } catch (error) {
    if (!committed) {
      const failures = []
      if (database) {
        try { database.exec('ROLLBACK') } catch (failure) { failures.push(failure) }
      }
      for (const plan of written.reverse()) {
        try { await replaceHeader(plan.file, await readHeader(plan.file), plan.header.original) } catch (failure) {
          failures.push(failure)
        }
      }
      if (failures.length) throw new AggregateError([error, ...failures], 'Thread migration rollback incomplete.')
    }
    throw error
  } finally { database?.close() }
}

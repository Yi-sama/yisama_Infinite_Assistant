import path from 'node:path'
import { parse } from 'smol-toml'
import { readOptional } from './codex-config.mjs'
import { synchronizeThreadProviders } from './thread-provider.mjs'

export function threadMigrationWarning(threads) {
  if (!threads?.skipped) return ''
  const issues = threads.issues || {}
  const messages = []
  if (issues.missingFiles) {
    messages.push(`${issues.missingFiles} 条旧对话找不到原始记录文件，仅保留索引；需要从原电脑或备份恢复，更新助手无法补回内容。`)
  }
  if (issues.unsupportedFiles) {
    messages.push(`${issues.unsupportedFiles} 个旧对话文件格式无法识别，原文件未修改，请联系管理员检查。`)
  }
  if (issues.unmatchedFiles) {
    messages.push(`${issues.unmatchedFiles} 条旧对话的索引与记录文件不匹配，未替换或删除，请检查原文件位置。`)
  }
  return messages.length ? messages.join('\n')
    : '部分旧对话未完成迁移，原记录已保留，请联系管理员检查对话索引和文件。'
}

export async function checkLocalStartup(files, { restore = false, synchronize = synchronizeThreadProviders } = {}) {
  const [configText, stateText] = await Promise.all([
    readOptional(files.codexConfig), readOptional(files.state),
  ])
  const config = parse(configText || '')
  const state = JSON.parse(stateText || '{}')
  const active = config.profile && config.profiles?.[config.profile] || config
  const provider = active.model_provider ?? config.model_provider ?? 'openai'
  const migrate = !restore && state.configured === true && provider === 'yisama'
  const threads = await synchronize({ codexHome: path.dirname(files.codexConfig),
    pluginData: files.pluginData, migrate })
  if (restore && threads.skipped) throw new Error('Some original thread providers could not be restored.')
  const warning = threadMigrationWarning(threads)
  return { local: true, paidCalls: 0, configured: migrate, threads, ...(warning ? { warning } : {}) }
}

export async function prepareAutomaticUpdate({ updater } = {}) {
  if (!updater) {
    const { createUpdater } = await import('./online-update.mjs')
    updater = createUpdater({ manifestTimeoutMs: 5000 })
  }
  try {
    const checked = await updater.check()
    if (!checked.available) return { status: 'current' }
    const prepared = await updater.prepare(checked.updateId)
    return { status: 'prepared', version: checked.latestVersion, updateInstaller: prepared.updateInstaller }
  } catch {
    // An offline or untrusted update must not prevent starting the installed version.
    return { status: 'unavailable' }
  }
}

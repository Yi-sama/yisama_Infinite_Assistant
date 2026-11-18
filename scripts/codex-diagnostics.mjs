import fs from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

const EVENTS = new Set([
  'diagnostics_started', 'diagnostics_stopped', 'process_attached', 'process_sample', 'process_exit',
  'process_watch_error', 'watcher_exit', 'renderer_attached', 'renderer_context_cleared',
  'app_server_error', 'native_sync', 'ui_connection_error',
])
const STATUSES = new Set([
  'synced', 'pending', 'error', 'unsupported', 'unavailable', 'account-change',
  'reload-required', 'reload-blocked', 'repairing',
])
const STAGES = new Set([
  'authentication', 'query-cache', 'catalog', 'query-refresh', 'thread-settings', 'native-fast-readiness',
  'attach', 'enumeration', 'sample', 'watch', 'watcher-stderr', 'watcher-start', 'watcher-stop',
])
const REASONS = new Set(['unavailable', 'pipe-closed', 'timeout', 'rpc-error'])

// Persist an allowlist, not a redacted copy of requests, errors, or configuration.
export function diagnosticRecord(input, desktopPid, now = new Date()) {
  if (!input || !EVENTS.has(input.event)) return null
  const row = { at: now.toISOString(), desktopPid, event: input.event }
  for (const key of ['pid', 'parentPid', 'workingSetBytes', 'privateBytes', 'handles']) {
    if (Number.isSafeInteger(input[key]) && input[key] >= 0) row[key] = input[key]
  }
  for (const key of ['exitCode', 'errorCode', 'rpcCode']) {
    if (Number.isInteger(input[key]) && input[key] >= -2147483648 && input[key] <= 4294967295) {
      row[key] = input[key]
    }
  }
  if (row.exitCode !== undefined) row.exitHex = `0x${(row.exitCode >>> 0).toString(16).padStart(8, '0')}`
  if (['desktop', 'app-server'].includes(input.role)) row.role = input.role
  if (STATUSES.has(input.status)) row.status = input.status
  if (STAGES.has(input.stage)) row.stage = input.stage
  if (REASONS.has(input.reason)) row.reason = input.reason
  if (typeof input.fastReady === 'boolean') row.fastReady = input.fastReady
  if (typeof input.reasoningReady === 'boolean') row.reasoningReady = input.reasoningReady
  if (typeof input.observedAt === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(input.observedAt) &&
    Number.isFinite(Date.parse(input.observedAt))) row.observedAt = input.observedAt
  return row
}

export function processWatchScript(desktopPid, ownerPid, backendName = 'codex.exe') {
  if (![desktopPid, ownerPid].every((id) => Number.isSafeInteger(id) && id > 0) ||
    !/^[a-z0-9_.-]{1,40}$/i.test(backendName)) throw new Error('Invalid process watch target.')
  return String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = "$PSHOME\Modules;$env:PSModulePath"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
function Emit([hashtable]$Row) {
    $Row.observedAt = [DateTime]::UtcNow.ToString('o')
    [Console]::Out.WriteLine(($Row | ConvertTo-Json -Compress))
}
$tracked = @{}
try {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class YisamaProcessTree {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Entry {
        public uint size, usage, id;
        public IntPtr heap;
        public uint module, threads, parent;
        public int priority;
        public uint flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string name;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32FirstW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool Process32NextW(IntPtr snapshot, ref Entry entry);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    public static int[] Children(int parent, string name) {
        var snapshot = CreateToolhelp32Snapshot(2, 0);
        if (snapshot == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error());
        try {
            var entry = new Entry { size = (uint)Marshal.SizeOf(typeof(Entry)) };
            var ids = new List<int>();
            if (!Process32FirstW(snapshot, ref entry)) throw new Win32Exception(Marshal.GetLastWin32Error());
            do {
                if (entry.parent == parent && string.Equals(entry.name, name, StringComparison.OrdinalIgnoreCase))
                    ids.Add((int)entry.id);
            } while (Process32NextW(snapshot, ref entry));
            return ids.ToArray();
        } finally { CloseHandle(snapshot); }
    }
}
'@
    $owner = [Diagnostics.Process]::GetProcessById(${ownerPid})
    $null = $owner.Handle
    function Attach([int]$Id, [string]$Role) {
        if ($tracked.ContainsKey($Id)) { return }
        try {
            $p = [Diagnostics.Process]::GetProcessById($Id)
            # Retain the handle before exit, including across PID reuse.
            $null = $p.Handle
            $tracked[$Id] = @{ process = $p; role = $Role }
            $row = @{ event = 'process_attached'; pid = $Id; role = $Role }
            if ($Role -eq 'app-server') { $row.parentPid = ${desktopPid} }
            Emit $row
        } catch {
            Emit @{ event = 'process_watch_error'; stage = 'attach'; pid = $Id; role = $Role; errorCode = $_.Exception.HResult }
        }
    }
    Attach ${desktopPid} 'desktop'
    $nextDiscovery = [DateTime]::MinValue
    $nextSample = [DateTime]::MinValue
    do {
        $now = [DateTime]::UtcNow
        if ($now -ge $nextDiscovery -and $tracked.ContainsKey(${desktopPid})) {
            foreach ($id in [YisamaProcessTree]::Children(${desktopPid}, '${backendName}')) { Attach $id 'app-server' }
            $nextDiscovery = $now.AddSeconds(2)
        }
        foreach ($id in @($tracked.Keys)) {
            $entry = $tracked[$id]
            $p = $entry.process
            if ($p.HasExited) {
                Emit @{ event = 'process_exit'; pid = $id; role = $entry.role; exitCode = $p.ExitCode }
                $p.Dispose()
                $tracked.Remove($id)
            } elseif ($now -ge $nextSample) {
                try {
                    $p.Refresh()
                    Emit @{ event = 'process_sample'; pid = $id; role = $entry.role;
                        workingSetBytes = $p.WorkingSet64; privateBytes = $p.PrivateMemorySize64; handles = $p.HandleCount }
                } catch {
                    Emit @{ event = 'process_watch_error'; stage = 'sample'; pid = $id; errorCode = $_.Exception.HResult }
                }
            }
        }
        if ($now -ge $nextSample) { $nextSample = $now.AddSeconds(5) }
        if ($owner.HasExited -or -not $tracked.ContainsKey(${desktopPid})) { break }
        Start-Sleep -Milliseconds 250
    } while ($true)
} catch {
    Emit @{ event = 'process_watch_error'; stage = 'watch'; errorCode = $_.Exception.HResult }
} finally {
    foreach ($entry in $tracked.Values) { $entry.process.Dispose() }
    if ($owner) { $owner.Dispose() }
}
`
}

export function watchCodexProcesses({ desktopPid, record, backendName = 'codex.exe', spawnChild = spawn }) {
  const script = processWatchScript(desktopPid, process.pid, backendName)
  const child = spawnChild('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand',
    Buffer.from(script, 'utf16le').toString('base64'),
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  let stopping = false
  const lines = createInterface({ input: child.stdout })
  lines.on('line', (line) => {
    try { record(JSON.parse(line)) } catch { record({ event: 'process_watch_error', stage: 'watch' }) }
  })
  child.stderr.on('data', () => record({ event: 'process_watch_error', stage: 'watcher-stderr' }))
  const ended = new Promise((resolve) => {
    child.once('error', () => record({ event: 'process_watch_error', stage: 'watcher-start' }))
    child.once('close', (exitCode) => {
      record({ event: 'watcher_exit', exitCode })
      if (!stopping) record({ event: 'process_watch_error', stage: 'watch' })
      resolve()
    })
  })
  return {
    async close() {
      stopping = true
      // Let a just-exited desktop/backend report before stopping its observer.
      let timeout
      await Promise.race([ended, new Promise((resolve) => { timeout = setTimeout(resolve, 500) })])
      clearTimeout(timeout)
      // Stop only this observer, never the monitored desktop or its backend.
      if (child.exitCode === null) child.kill()
      await ended
      lines.close()
    },
  }
}

export async function createCodexDiagnostics({ directory, desktopPid, report = console.error,
  maxBytes = 2 * 1024 * 1024, backups = 3,
  monitor = process.platform === 'win32' ? watchCodexProcesses : null } = {}) {
  const file = path.join(directory, 'app-server.jsonl')
  let pending = Promise.resolve()
  let failed = false
  let closed = false
  let lastProcessError = ''
  const record = (input) => {
    const row = diagnosticRecord(input, desktopPid)
    if (!row || closed || failed) return pending
    if (row.event === 'process_watch_error') {
      const key = `${row.stage}:${row.errorCode}`
      if (key !== lastProcessError) {
        lastProcessError = key
        report('Local Codex process monitoring failed; connection diagnostics remain enabled.')
      }
    }
    pending = pending.then(async () => {
      await fs.mkdir(directory, { recursive: true })
      const size = await fs.stat(file).then((stat) => stat.size, (error) => {
        if (error.code !== 'ENOENT') throw error
        return 0
      })
      const line = JSON.stringify(row) + '\n'
      if (size + Buffer.byteLength(line) > maxBytes) {
        for (let index = backups; index >= 1; index--) {
          const from = index === 1 ? file : `${file}.${index - 1}`
          const to = `${file}.${index}`
          await fs.rm(to, { force: true })
          try { await fs.rename(from, to) } catch (error) { if (error.code !== 'ENOENT') throw error }
        }
      }
      await fs.appendFile(file, line, { encoding: 'utf8', mode: 0o600 })
    }).catch(() => {
      failed = true
      report('Local Codex diagnostic logging failed; no request data was saved.')
    })
    return pending
  }
  await record({ event: 'diagnostics_started' })
  let watcher
  if (!failed && monitor) {
    try { watcher = monitor({ desktopPid, record }) } catch {
      await record({ event: 'process_watch_error', stage: 'watcher-start' })
    }
  }
  return {
    file, record,
    async close() {
      await watcher?.close()
      await record({ event: 'diagnostics_stopped' })
      closed = true
      await pending
    },
  }
}

// Serialized into the renderer: observe failures without making any native RPCs.
export function installNativeDiagnostics() {
  window.__yisamaNativeDiagnostics?.dispose()
  const last = new Map()
  const receive = (event) => {
    const data = event.data
    if (data?.type !== 'mcp-response' || data.hostId !== 'local' || !data.message?.error) return
    const error = data.message.error
    const message = typeof error.message === 'string' ? error.message : ''
    const reason = message.includes('Codex app-server process is not available') ? 'unavailable'
      : /\bEPIPE\b|pipe.*closed/i.test(message) ? 'pipe-closed'
        : /timed out|timeout/i.test(message) ? 'timeout' : 'rpc-error'
    if (last.has(reason) && Date.now() - last.get(reason) < 5000) return
    last.set(reason, Date.now())
    window.yisamaAssistantDiagnostic?.(JSON.stringify({
      event: 'app_server_error', reason,
      ...(Number.isInteger(error.code) ? { rpcCode: error.code } : {}),
      fastReady: window.__yisamaNativeFastSourceReady === true,
      reasoningReady: window.__yisamaNativeReasoningSourceReady === true,
    }))
  }
  window.addEventListener('message', receive)
  window.__yisamaNativeDiagnostics = {
    dispose() {
      window.removeEventListener('message', receive)
      delete window.__yisamaNativeDiagnostics
    },
  }
  window.yisamaAssistantDiagnostic?.(JSON.stringify({ event: 'renderer_attached' }))
}

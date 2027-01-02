/** How an ended daemon says it ended, from the lines it left in the daemon log. Telemetry only. */
import { open } from 'node:fs/promises'
import type { DaemonStopReason } from '#shared/telemetry/daemon-lifecycle-telemetry'
import { parseJsonOrNull } from '#shared/json/parse-json-or-null'
import { isRecord } from '#shared/validation/record'
import { getDaemonLogFilePath } from '../../observability/logs-directory'

// The end is recent, so a log that other daemons filled since then just gives no answer.
const TAIL_BYTES = 256 * 1024

const REASON_BY_SHUTDOWN: Record<string, DaemonStopReason> = {
  SIGTERM: 'sigterm',
  SIGINT: 'sigint',
  rpc: 'request',
  'rpc-if-idle': 'request',
  handover: 'request',
  idle: 'idle',
  'profile-folder-gone': 'own_exit'
}

const REASON_BY_EVENT: Record<string, DaemonStopReason> = {
  'login-session-dead-retire': 'login_session_gone',
  'uncaught-exception-fatal': 'uncaught_error',
  // Every exit it can still act on ends with this line.
  'daemon-log-closed': 'own_exit'
}

export async function readDaemonStopReason({
  pid,
  startedAtMs
}: {
  pid: number | null
  startedAtMs: number | null
}): Promise<DaemonStopReason> {
  const text = pid === null || startedAtMs === null ? null : await readTail().catch(() => null)
  if (text === null || startedAtMs === null) {
    return 'unknown'
  }
  let wasSeen = false
  for (const line of text.split('\n')) {
    const entry: unknown = parseJsonOrNull(line)
    if (!isRecord(entry) || entry.pid !== pid || Date.parse(String(entry.ts)) < startedAtMs) {
      continue
    }
    wasSeen = true
    const reason =
      entry.event === 'shutdown'
        ? (REASON_BY_SHUTDOWN[String(entry.reason)] ?? 'unknown')
        : REASON_BY_EVENT[String(entry.event)]
    // The first one is why; later ones only follow from it.
    if (reason) {
      return reason
    }
  }
  return wasSeen ? 'none' : 'unknown'
}

async function readTail(): Promise<string> {
  const path = getDaemonLogFilePath()
  const active = await readEnd(path, TAIL_BYTES)
  const missing = TAIL_BYTES - active.length
  // A rotation during the stop moves the reason into the older file.
  const older = missing > 0 ? await readEnd(`${path}.1`, missing).catch(() => null) : null
  return (older ? Buffer.concat([older, active]) : active).toString('utf8')
}

async function readEnd(path: string, maxBytes: number): Promise<Buffer> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    const length = Math.min(size, maxBytes)
    const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, size - length)
    return buffer.subarray(0, bytesRead)
  } finally {
    await file.close()
  }
}

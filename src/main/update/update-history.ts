// The update history (#177): every firmware update this computer ran, one entry per attempt, in
// <userData>/firmware-history.json. The host (update-host.ts) hands it each attempt as it ends; it
// keeps the newest ones, pushes `update:history` and answers the pull. Only a log: nothing reads it
// back to resume or retry an update.
//
// A problem with the file is a row in the event log and never touches the update: the entries stay
// in memory, and the next one writes them all.
import type { Emit } from '@shared/app'
import type {
  UpdateFailure,
  UpdateHistory,
  UpdateHistoryEntry,
  UpdateHistoryResult,
  UpdatePushChannels,
  UpdateSource,
  UpdateState,
  UpdateTargetRef
} from '@shared/update'

/** Entries kept in the file; the oldest go first. */
export const HISTORY_MAX = 500
/** A board's entries its views show. */
export const HISTORY_SHOWN = 3

/** The event-log name of its rows: its file. */
const TAG = 'firmware-history.json'

/** Port: the history file under the JSON store's rules (app wires it). */
export interface HistoryFileIO {
  read():
    | { kind: 'read'; data: unknown }
    | { kind: 'missing' }
    | { kind: 'fallback'; data: unknown; note: string }
    /** `left`: it couldn't be read, and is still in place. */
    | { kind: 'failed'; note: string; aside: { kind: 'moved' | 'stuck' | 'left' } }
  write(value: unknown): { note: string } | undefined
}

export interface UpdateHistoryDeps {
  file: HistoryFileIO
  events: { warn(tag: string, message: string): void; forget(tag: string): void }
  now: () => number
}

export class UpdateHistoryLog {
  /** Newest first. */
  private entries: UpdateHistoryEntry[] = []
  /** The file's entries are in; until then nothing may overwrite it. */
  private loaded = false

  constructor(
    private readonly emit: Emit<keyof UpdatePushChannels>,
    private readonly deps: UpdateHistoryDeps
  ) {}

  /** `update:history` (and `update:history-get`'s answer). */
  view(): UpdateHistory {
    this.load()
    const boards: UpdateHistory['boards'] = {}
    for (const e of this.entries) {
      const keys = [e.target.kind === 'node' ? e.target.nodeId : e.target.kind]
      if (e.newNodeId !== undefined && e.newNodeId !== keys[0]) keys.push(e.newNodeId)
      for (const key of keys) {
        const list = (boards[key] ??= [])
        if (list.length < HISTORY_SHOWN) list.push(e)
      }
    }
    const last = this.entries[0]
    return { count: this.entries.length, ...(last && { last }), boards }
  }

  /** An attempt ended. */
  record(entry: Omit<UpdateHistoryEntry, 't'>): void {
    this.load()
    this.entries = [{ ...entry, t: this.deps.now() }, ...this.entries].slice(0, HISTORY_MAX)
    if (this.loaded) {
      const failed = this.deps.file.write({ version: 1, entries: this.entries })
      if (failed) this.deps.events.warn(TAG, failed.note)
      else this.deps.events.forget(TAG)
    }
    this.emit('update:history', this.view())
  }

  /** Read the file once. One that can't be read now is left as it is and tried again next time. */
  private load(): void {
    if (this.loaded) return
    const r = this.deps.file.read()
    if (r.kind === 'fallback' || r.kind === 'failed') this.deps.events.warn(TAG, r.note)
    if (r.kind === 'failed' && r.aside.kind === 'left') return
    this.loaded = true
    if (r.kind === 'read' || r.kind === 'fallback') {
      // Anything recorded while the file couldn't be read is newer than what it holds.
      this.entries = [...this.entries, ...readEntries(r.data)].slice(0, HISTORY_MAX)
    }
  }
}

// ── reading the file back ────────────────────────────────────────────────────

type Raw = Record<string, unknown>

const isRaw = (v: unknown): v is Raw => typeof v === 'object' && v !== null
const isText = (v: unknown): v is string => typeof v === 'string'

/** The entries this client can show; any other (damaged, or a newer client's) is left out. */
function readEntries(data: unknown): UpdateHistoryEntry[] {
  const list = isRaw(data) && Array.isArray(data.entries) ? (data.entries as unknown[]) : []
  return list.map(readEntry).filter((e): e is UpdateHistoryEntry => !!e)
}

function readEntry(e: unknown): UpdateHistoryEntry | undefined {
  if (!isRaw(e) || typeof e.t !== 'number' || !isText(e.name) || !isText(e.to)) return undefined
  if (!isTarget(e.target) || !isSource(e.source) || !isResult(e.result)) return undefined
  return {
    t: e.t,
    target: e.target,
    name: e.name,
    ...(isText(e.from) && { from: e.from }),
    ...(isText(e.fromState) &&
      Object.hasOwn(FROM_STATES, e.fromState) && {
        fromState: e.fromState as keyof typeof FROM_STATES
      }),
    ...(e.inDrive === true && { inDrive: true as const }),
    to: e.to,
    source: e.source,
    result: e.result,
    ...(typeof e.newNodeId === 'number' && { newNodeId: e.newNodeId })
  }
}

const isTarget = (v: unknown): v is UpdateTargetRef =>
  isRaw(v) &&
  (v.kind === 'usb' || v.kind === 'cockpit' || (v.kind === 'node' && typeof v.nodeId === 'number'))

const isSource = (v: unknown): v is UpdateSource =>
  isRaw(v) && ((v.kind === 'release' && isText(v.version)) || (v.kind === 'file' && isText(v.name)))

function isResult(v: unknown): v is UpdateHistoryResult {
  if (!isRaw(v)) return false
  if (v.kind === 'ok' || v.kind === 'not-seen') return true
  if (v.kind !== 'failed' || !isRaw(v.failure) || !isText(v.failure.kind)) return false
  return Object.hasOwn(FAILURES, v.failure.kind)
    ? FAILURES[v.failure.kind as UpdateFailure['kind']](v.failure)
    : false
}

const FROM_STATES: Record<NonNullable<UpdateState['fromState']>, true> = {
  'not-responding': true,
  'needs-firmware': true,
  'wont-start': true
}

const plain = () => true

/** Every failure the dialog words, and what its words need. */
const FAILURES: Record<UpdateFailure['kind'], (f: Raw) => boolean> = {
  image: (f) => isText(f.message),
  'no-drive': plain,
  'copy-failed': plain,
  'many-drives': plain,
  'left-drive': plain,
  'no-reconnect': plain,
  'wrong-version': (f) => isText(f.reported),
  'no-response': plain,
  'no-bootloader': plain,
  refused: (f) => f.why === 'wrong-kind' || f.why === 'wrong-id' || f.why === 'too-big',
  'write-failed': plain,
  'no-confirmation': plain,
  'not-responding': plain,
  'needs-firmware': plain,
  'wont-start': plain,
  interrupted: plain,
  busy: plain,
  'no-uploader': plain,
  'no-answer': plain,
  'unknown-result': plain
}

// The update history (#177): every firmware update this computer ran, one entry per attempt, in
// <userData>/firmware-history.json. The host (update-host.ts) hands it each attempt as it ends; it
// keeps the newest ones, pushes `update:history` and answers the pull. Only a log: nothing reads it
// back to resume or retry an update.
//
// A problem with the file is a row in the event log and never touches the update: entries that
// didn't reach the file stay in memory until a write takes them. As node-mapping.json
// (nodes/mapping-file.ts), a file this client can't safely replace — unreadable, stuck in place, or
// from a newer client — is never overwritten, and an entry it can't show is written back as it was.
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

/** The file's format; a higher one is a newer client's. */
export const HISTORY_VERSION = 1
/** Entries kept in the file; the oldest go first. */
export const HISTORY_MAX = 500
/** A board's entries its views show. */
export const HISTORY_SHOWN = 3

/** The event-log name of its rows: its file. */
const TAG = 'firmware-history.json'
const NEWER = `${TAG} was written by a newer client. Updates run now are not saved in it.`

type Aside = { kind: 'moved' | 'stuck' | 'left' }

/** Port: the history file under the JSON store's rules (app wires it). */
export interface HistoryFileIO {
  read():
    | { kind: 'read'; data: unknown }
    | { kind: 'missing' }
    /** `aside`: only a bad file that was `moved` is out of the next write's way. */
    | { kind: 'fallback'; data: unknown; note: string; aside: Aside }
    | { kind: 'failed'; note: string; aside: Aside }
  write(value: unknown): { note: string } | undefined
}

export interface UpdateHistoryDeps {
  file: HistoryFileIO
  events: { warn(tag: string, message: string): void; forget(tag: string): void }
  now: () => number
}

/** An entry as the file holds it, and as this client shows it; undefined: it can't. */
interface Kept {
  raw: unknown
  shown?: UpdateHistoryEntry
}

export class UpdateHistoryLog {
  /** What the file holds, newest first. */
  private saved: Kept[] = []
  /** Entries not in the file yet, newest first: all newer than what it holds. */
  private pending: Kept[] = []
  /** `unread`: tried again at each use. `read-only`: a newer client's. */
  private file: 'unread' | 'open' | 'read-only' = 'unread'

  constructor(
    private readonly emit: Emit<keyof UpdatePushChannels>,
    private readonly deps: UpdateHistoryDeps
  ) {}

  /** `update:history` (and `update:history-get`'s answer). */
  view(): UpdateHistory {
    this.load()
    const boards: UpdateHistory['boards'] = {}
    const entries = this.all().flatMap((k) => k.shown ?? [])
    for (const e of entries) {
      const keys = [e.target.kind === 'node' ? e.target.nodeId : e.target.kind]
      if (e.newNodeId !== undefined && e.newNodeId !== keys[0]) keys.push(e.newNodeId)
      for (const key of keys) {
        const list = (boards[key] ??= [])
        if (list.length < HISTORY_SHOWN) list.push(e)
      }
    }
    const last = entries[0]
    return { count: entries.length, ...(last && { last }), boards }
  }

  /** An attempt ended. */
  record(entry: Omit<UpdateHistoryEntry, 't'>): void {
    this.load()
    const e = { ...entry, t: this.deps.now() }
    this.pending = [{ raw: e, shown: e }, ...this.pending]
    if (this.file === 'open') this.save()
    this.emit('update:history', this.view())
  }

  private all(): Kept[] {
    return [...this.pending, ...this.saved].slice(0, HISTORY_MAX)
  }

  private save(): void {
    const all = this.all()
    const failed = this.deps.file.write({
      version: HISTORY_VERSION,
      entries: all.map((k) => k.raw)
    })
    if (failed) {
      this.deps.events.warn(TAG, failed.note)
      return
    }
    this.saved = all
    this.pending = []
    this.deps.events.forget(TAG)
  }

  /** Read the file, until it could be: then what was recorded meanwhile is saved with it. */
  private load(): void {
    if (this.file !== 'unread') return
    const r = this.deps.file.read()
    const bad = r.kind === 'fallback' || r.kind === 'failed'
    if (bad) this.deps.events.warn(TAG, r.note)
    const data = r.kind === 'read' || r.kind === 'fallback' ? r.data : undefined
    this.saved = readEntries(data)
    if (bad && r.aside.kind !== 'moved') return
    if (isRaw(data) && typeof data.version === 'number' && data.version > HISTORY_VERSION) {
      this.file = 'read-only'
      this.deps.events.warn(TAG, NEWER)
      return
    }
    this.file = 'open'
    if (this.pending.length) this.save()
  }
}

// ── reading the file back ────────────────────────────────────────────────────

type Raw = Record<string, unknown>

const isRaw = (v: unknown): v is Raw => typeof v === 'object' && v !== null
const isText = (v: unknown): v is string => typeof v === 'string'

/** Every entry in the file, with those this client can show read. */
function readEntries(data: unknown): Kept[] {
  const list = isRaw(data) && Array.isArray(data.entries) ? (data.entries as unknown[]) : []
  return list.map((raw) => {
    const shown = readEntry(raw)
    return { raw, ...(shown && { shown }) }
  })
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

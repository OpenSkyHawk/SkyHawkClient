// One flash through the Gateway's uploader (#366), as every target's update runs it: the Gateway's
// cockpit side (#187) and the boards on the bus (#175). The flows (cockpit-side-update.ts, and the
// boards') keep what is their own — which image, whether one is staged at all, what a lost result
// means for that board — and share this.
//
// It owns the uploader's phases as the dialog's steps, for every target (#177 adds `setid`):
// ENTERING_BOOT / CONNECTED → boot, ERASING / WRITING → write, VERIFYING → verify, REBOOTING →
// restart, CONFIRMING → ver. A retry (`attempt` ≥ 1) never moves a step back: it is a note, then
// "recovered" once its write is through. It owns what a result says was left behind — nothing
// written, or the board in its bootloader — which picks the footer.
//
// The client may lose contact mid-flash (the port closed, the PC slept): the Gateway finishes on its
// own. The run waits for the link, then reads UPL_INFO: still flashing → follow it; a result → that
// result; no result at all (the USB side lost power, RAM only) → the flow's board row decides.
import type { LogEventInput } from '@shared/events'
import { UPL_PROTO, type UplPhaseName } from '@shared/firmware'
import type { UpdateFailure, UpdateLeft, UpdateRefusal, UpdateStepKey } from '@shared/update'
import { checkImageFor, type ImageIdentity, type ImageWant } from './firmware-image'
import { InstallProof } from './install-proof'
import type { LeftMemory } from './left-behind'
import type { RunResult, StepReport } from './update-flow'
import type { UplInfo, UplOutcome, UplStatus } from './uploader/upl-codec'
import {
  outcomeOf,
  UplNoAnswer,
  UplRefused,
  type FlashEnd,
  type UploaderClient
} from './uploader/uploader-client'

/** Each uploader phase as the dialog's step (SETTING_ID is #177's, `setid`). */
const PHASE_STEP: Partial<Record<UplPhaseName, UpdateStepKey>> = {
  ENTERING_BOOT: 'boot',
  CONNECTED: 'boot',
  ERASING: 'write',
  WRITING: 'write',
  VERIFYING: 'verify',
  REBOOTING: 'restart',
  CONFIRMING: 'ver'
}

/** From the erase on, the board's app is gone: it waits in its bootloader until an image lands. */
const ERASED: ReadonlySet<UplPhaseName> = new Set([
  'ERASING',
  'WRITING',
  'VERIFYING',
  'REBOOTING',
  'CONFIRMING'
])

/**
 * The erase went through: the uploader reports ERASING as it asks for it, and WRITING only once the
 * board said it erased. From here on the app that ran before is gone for certain.
 */
const OLD_APP_GONE: ReadonlySet<UplPhaseName> = new Set([
  'WRITING',
  'VERIFYING',
  'REBOOTING',
  'CONFIRMING'
])

/** The phases a retry's write is through at: the note becomes "recovered". */
const PAST_WRITE: ReadonlySet<UplPhaseName> = new Set(['VERIFYING', 'REBOOTING', 'CONFIRMING'])

const REFUSAL: Partial<Record<string, UpdateRefusal>> = {
  KIND_MISMATCH: 'wrong-kind',
  ID_MISMATCH: 'wrong-id',
  TOO_BIG_FOR_BOARD: 'too-big'
}

/** A failed run's result. Retry always reads UPL_INFO first, and starts from there. */
export function failed(
  failure: UpdateFailure,
  at: number,
  after?: 'refused' | 'erased'
): RunResult {
  return { ok: false, failure, at, retryFrom: 0, ...(after && { after }) }
}

/** The attempt itself may have written into the board, as its flow reports it. */
const mayHaveWritten = (r: RunResult): boolean =>
  r.ok ||
  r.after === 'erased' ||
  r.failure.kind === 'wrong-version' ||
  r.failure.kind === 'no-confirmation' ||
  r.failure.kind === 'unknown-result'

/** A saved image, read once: its bytes and identity, or why not (#192's words, or none: damaged). */
export type ReadImage =
  | { ok: true; bytes: Uint8Array; id: ImageIdentity }
  | { ok: false; message: string }

/** What a run needs besides the uploader (the flow hands its own ports in). */
export interface UploaderRunPorts {
  /** The link is up. */
  linkUp(): boolean
  events: (rows: LogEventInput[]) => void
  now: () => number
}

/** The client's own waits. Not firmware values. */
export interface UploaderRunTiming {
  /** How often the link is looked for while the client is cut off. */
  pollMs: number
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** How a flash ended once contact is back: its result, a USB side that lost it, or Close left it. */
export type Settled = { outcome: UplOutcome } | { powerCycled: true } | { left: true }

/**
 * A target's runs through the uploader: the flash and its statuses, staging a checked image, and
 * waiting out a loss of contact. One per flow; Close may leave a run that waits for the Gateway.
 */
export class UploaderRun {
  /** The run lost the Gateway and waits for it: Close may leave it (`detach`). */
  private leave?: () => void
  /**
   * What the target holds, as far as this dialog knows: its old app (`refused` leaves it), nothing
   * but its bootloader, or either. The flow says what it found; each run's result moves it on.
   */
  left: UpdateLeft = 'refused'
  /** What says this update installed the version found on the target. */
  readonly proof = new InstallProof()
  /** An attempt in this dialog may have written: a Retry can't say "nothing was written". */
  private wrote = false
  /** The run sent its own UPL_FLASH: what it leaves running is that, not a flash it waited for. */
  private sent = false
  /** Close left the run to the Gateway: nobody will know how it ends. */
  private detached = false

  constructor(
    readonly uploader: UploaderClient,
    private readonly ports: UploaderRunPorts,
    private readonly timing: UploaderRunTiming,
    /** The version the run installs. */
    private readonly to: string,
    /** What the last attempt left on the target, from an earlier dialog, and where this one's goes. */
    private readonly memory?: LeftMemory
  ) {
    const known = memory?.known
    if (!known) return
    this.left = known.left
    this.wrote = known.left !== 'refused'
  }

  /**
   * A run ended: its result with what it leaves on the board, which the next dialog starts from.
   */
  leaves(r: RunResult): RunResult {
    const result = this.withLeft(r)
    const { written } = this.proof
    if (this.detached || mayHaveWritten(r)) this.memory?.ended(result, this.left, this.to, written)
    this.sent = false
    return result
  }

  /**
   * A run's result with what it leaves on the board: a flash that wrote nothing leaves what was
   * there before it, which after a failed write is no app at all.
   */
  private withLeft(r: RunResult): RunResult {
    if (r.ok) {
      this.left = 'refused'
      return r
    }
    if (r.after === 'refused') return { ...r, after: this.left }
    if (r.after) {
      this.left = r.after
      this.wrote = true
      return r
    }
    switch (r.failure.kind) {
      case 'wrong-version': // it runs an app: the one it reports
        this.left = 'refused'
        return r
      case 'no-confirmation':
      case 'unknown-result':
        this.left = 'unknown'
        this.wrote = true
        return r
      default: // the board was never asked
        return this.wrote && this.left !== 'refused' ? { ...r, after: this.left } : r
    }
  }

  /**
   * UPL_INFO went unanswered as a run began: the Gateway isn't there, or answers nothing — unless
   * this connect found a USB side with no uploader.
   */
  silent(noUploader: boolean): RunResult {
    return failed({ kind: noUploader && this.ports.linkUp() ? 'no-uploader' : 'no-answer' }, 0)
  }

  /** The run waits for a Gateway it lost: Close may leave it to finish on its own. */
  detachable(): boolean {
    return !!this.leave
  }

  /**
   * Close while cut off: stop waiting; the Gateway finishes on its own, whatever it leaves. True
   * when that is this run's own flash.
   */
  detach(): boolean {
    if (!this.leave) return false
    this.left = 'unknown'
    this.wrote = true
    this.detached = true
    this.leave()
    return this.sent
  }

  /**
   * UPL_FLASH `target`. `before`: the uploader as read just before it, whose kept result is not this
   * flash's (`settle`). With no answer to it nor to the UPL_INFO after it (the link went as it was
   * sent), whether it started is unknown: the run waits for the Gateway and reads UPL_INFO, as after
   * any loss of contact — it may be flashing.
   * @throws UplRefused: nothing started.
   */
  async flash(
    target: number,
    newNodeId: number,
    before: UplInfo,
    watch: FlashWatch
  ): Promise<FlashEnd> {
    this.sent = true
    watch.keptBefore = outcomeOf(before)
    try {
      const end = await this.uploader.flash(target, newNodeId, watch.status)
      watch.started = true
      return end
    } catch (e) {
      if (e instanceof UplNoAnswer) return { lost: true }
      throw e
    }
  }

  /**
   * Stage `image` once it checks out against `want`: built for the board, the version expected,
   * intact. A failure as the run's result (the flow's `damaged` words when the check fails), or
   * undefined once it is staged.
   */
  async stage(
    image: ReadImage,
    want: ImageWant,
    damaged: UpdateFailure,
    report: StepReport
  ): Promise<RunResult | undefined> {
    if (!image.ok)
      return failed(image.message ? { kind: 'image', message: image.message } : damaged, 0)
    if (!checkImageFor(image.bytes, want).ok) return failed(damaged, 0)
    try {
      await this.uploader.stage(image.bytes, image.id, (n) => report.pct(n))
    } catch (e) {
      if (e instanceof UplRefused && e.reason === 'BUSY') return failed({ kind: 'busy' }, 0)
      if (e instanceof UplRefused || e instanceof UplNoAnswer)
        return failed({ kind: 'no-answer' }, 0)
      throw e
    }
    return undefined
  }

  /** Until the flash's result: through any loss of contact. */
  async settle(end: FlashEnd, watch: FlashWatch, report: StepReport): Promise<Settled> {
    for (;;) {
      if (!end.lost) {
        // Read from UPL_INFO with no result kept: the USB side restarted before the probe missed.
        return end.outcome.result === 'NONE' ? { powerCycled: true } : { outcome: end.outcome }
      }
      watch.partial = true // statuses sent meanwhile never reached the client
      const back = this.reconnect() // Close may leave it from the push below on
      report.note?.({ kind: 'cut-off' })
      const info = await back
      // Closed meanwhile: the Gateway finishes on its own; nobody reads this result.
      if (!info) return { left: true }
      report.note?.({ kind: 'back' })
      if (info.state === 'FLASHING') {
        watch.started = true
        end = await this.uploader.follow(watch.status)
        continue
      }
      // The USB side restarted: its uploader lost the session and the result (RAM only).
      if (info.lastResult === 'NONE') return { powerCycled: true }
      const outcome = outcomeOf(info)
      watch.kept(outcome)
      return { outcome }
    }
  }

  /**
   * A flash already running when the run starts can't be aborted (BUSY). `target`'s own, from before
   * the client lost it: how it ended, its earlier statuses never seen. Another target's: waited out,
   * then undefined, and the run starts its own.
   */
  async join(target: number, watch: FlashWatch, report: StepReport): Promise<Settled | undefined> {
    watch.partial = true
    watch.started = true
    const r = await this.settle(await this.uploader.follow(watch.status), watch, report)
    if (!('outcome' in r) || r.outcome.target === target) return r
    watch.partial = false
    watch.started = false
    return undefined
  }

  /**
   * A flash already runs as the run starts; none can be aborted (BUSY). This target's, left when the
   * client was cut off, is joined: its end is this run's. Another target's is waited out, and so is
   * this target's when it installs another version (#177): then undefined, and the run starts its
   * own. `running`: the version the flash left on this target installs; absent: not known.
   */
  async joinRunning(
    target: number,
    running: string | undefined,
    flow: { steps(): readonly UpdateStepKey[] },
    report: StepReport
  ): Promise<{ end: Settled; watch: FlashWatch } | undefined> {
    const other = running !== undefined && running !== this.to
    // Another version's progress isn't this run's: only its notes show.
    const watch = new FlashWatch(flow, other ? { ...report, step() {}, pct() {} } : report, target)
    const end = await this.join(target, watch, report)
    if (!end) return undefined
    const o = 'outcome' in end ? end.outcome : undefined
    const ok = o?.result === 'OK'
    if ('left' in end || (ok && o?.fw === this.to) || (running === this.to && !ok)) {
      return { end, watch }
    }
    // Another version's, or one nothing here knows (started before the client was) that didn't end
    // on this one: its result isn't this run's.
    this.waitedOut(end)
    this.proof.noApp = this.left === 'erased' && (this.proof.noApp || watch.oldAppGone)
    if (ok) this.proof.ranOther = true
    report.note?.(undefined)
    return undefined
  }

  /**
   * A flash of another version on this run's own target was waited out (#177): what it left there,
   * which this run starts from.
   */
  private waitedOut(s: Settled): void {
    const result = 'outcome' in s ? s.outcome.result : undefined
    if (result === 'NO_RESPONSE' || result === 'NO_BOOTLOADER') return // it never reached the board
    this.left =
      result === 'OK'
        ? 'refused'
        : result === 'WRITE_FAILED' || result === 'VERIFY_FAILED'
          ? 'erased'
          : 'unknown'
    this.wrote = this.left !== 'refused'
  }

  /**
   * Wait for the link and an uploader that answers: no limit of its own, the link keeps looking —
   * until Close leaves it (undefined).
   */
  private async reconnect(): Promise<UplInfo | undefined> {
    const left = new Promise<'left'>((resolve) => (this.leave = () => resolve('left')))
    try {
      for (;;) {
        if ((await Promise.race([sleep(this.timing.pollMs), left])) === 'left') return undefined
        if (!this.ports.linkUp()) continue
        const info = await Promise.race([this.uploader.info(), left])
        if (info === 'left') return undefined
        if (info) return info
      }
    } finally {
      this.leave = undefined
    }
  }

  /**
   * A result, as every target reads it. `name` and `to` word the error event a refusal logs. The
   * flow handles OK's version, TIMEOUT and VERSION_MISMATCH itself when its board needs more (a
   * board re-judged from its row, #175); these are the defaults.
   */
  outcome(o: UplOutcome, watch: FlashWatch, board: { name: string; to: string }): RunResult {
    const at = watch.furthest
    const after = watch.mayBeErased ? ('erased' as const) : ('refused' as const)
    switch (o.result) {
      case 'OK':
        // Another version's OK is another flash's result, never this run's.
        if (o.fw === board.to) return { ok: true, reports: o.fw }
        return o.fw
          ? failed({ kind: 'wrong-version', reported: o.fw }, at)
          : failed({ kind: 'no-confirmation' }, at)
      case 'NO_RESPONSE':
        return failed({ kind: 'no-response' }, at, 'refused')
      case 'NO_BOOTLOADER':
        return failed({ kind: 'no-bootloader' }, at, 'refused')
      case 'KIND_MISMATCH':
      case 'ID_MISMATCH':
      case 'TOO_BIG_FOR_BOARD': {
        // Never expected: the image was checked against the board before it was sent.
        const why = REFUSAL[o.result]!
        this.ports.events([
          {
            t: this.ports.now(),
            source: 'client',
            name: board.name,
            severity: 'error',
            event: 'update refused',
            detail: `firmware ${board.to} · ${o.result}`,
            raw: `update: UPL_RESULT ${o.result} · target ${o.target}`
          }
        ])
        return failed({ kind: 'refused', why }, at, after)
      }
      case 'WRITE_FAILED':
      case 'VERIFY_FAILED':
        // Only ever after the erase began (Uploader.cpp): it waits in its bootloader.
        return failed({ kind: 'write-failed' }, at, 'erased')
      case 'TIMEOUT':
        return failed({ kind: 'no-confirmation' }, at)
      case 'VERSION_MISMATCH':
        return failed({ kind: 'wrong-version', reported: o.fw ?? '' }, at)
      default:
        return failed({ kind: 'unknown-result' }, at)
    }
  }
}

/**
 * One flash's statuses as the dialog's steps: the furthest step reached (never back), writing's
 * high-water mark, whether the erase happened, and the retry note.
 */
export class FlashWatch {
  furthest = 0
  erased = false
  /** The app that ran before is gone: seen, not guessed (`mayBeErased`). */
  oldAppGone = false
  /** Statuses may have been missed: the client was cut off, or joined a flash mid-way. */
  partial = false
  /**
   * The Gateway took this flash (its ACK, or it was seen flashing). Without it, the result UPL_INFO
   * keeps may be an earlier flash's, of the same target too.
   */
  started = false
  /** The result the uploader kept before this flash was sent; undefined: none was sent, or read. */
  keptBefore?: UplOutcome
  private pct = 0
  /** The retry the note names (0: none yet), and whether its write is through. */
  private attempt = 0
  private retrying = false

  constructor(
    private readonly flow: { steps(): readonly UpdateStepKey[] },
    private readonly report: StepReport,
    /** The run's target: another target's statuses (a flash waited out) aren't its own. */
    private readonly target: number
  ) {}

  /** The erase may have happened: seen, or not seen but statuses were missed. */
  get mayBeErased(): boolean {
    return this.erased || this.partial
  }

  /**
   * The result the uploader keeps once contact is back. It changes only as a flash ends
   * (Uploader.cpp finish), so one for this target that it didn't keep before is this flash's: it was
   * taken. The same one again says nothing.
   */
  kept(now: UplOutcome): void {
    const was = this.keptBefore
    if (!was || now.target !== this.target) return
    const same = was.result === now.result && was.target === now.target && was.fw === now.fw
    if (!same) this.started = true
  }

  readonly status = (s: UplStatus): void => {
    if (!s.phase || s.target !== this.target) return
    if (ERASED.has(s.phase)) this.erased = true
    if (OLD_APP_GONE.has(s.phase)) this.oldAppGone = true
    const key = PHASE_STEP[s.phase]
    const idx = key ? this.flow.steps().indexOf(key) : -1
    if (idx > this.furthest) {
      this.furthest = idx
      this.pct = 0
      this.report.step(idx)
    }
    if (key === 'write' && idx === this.furthest && s.blocks) {
      const n = Math.round((Math.min(s.block, s.blocks) / s.blocks) * 100)
      if (n > this.pct) {
        this.pct = n
        this.report.pct(n)
      }
    }
    if (s.attempt > this.attempt) {
      this.attempt = s.attempt
      this.retrying = true
      this.report.note?.({ kind: 'retrying', n: s.attempt, of: UPL_PROTO.retries })
    } else if (this.retrying && PAST_WRITE.has(s.phase)) {
      this.retrying = false
      this.report.note?.({ kind: 'recovered' })
    }
  }
}

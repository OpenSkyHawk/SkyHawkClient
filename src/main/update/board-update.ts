// Updating a board on the bus (#175, NODE_ID 1-63) from a saved release, through the Gateway's
// uploader (#366). The release's image is always sent: read from the saved copy, checked against
// the board by its identity block, staged on the Gateway, then flashed to the board.
//
// The flash itself, its phases as steps, the retry note, a loss of contact and what each result
// leaves behind are every target's (uploader-run.ts). This owns what is a board's own: its confirm
// checks (the Gateway's cockpit side current, the image built for this NODE_ID and kind), the majors
// warning, and the results that can be false. The Gateway confirms a board from its restart alone,
// so a slow start reads TIMEOUT and a late row VERSION_MISMATCH while the new firmware runs; and a
// USB side that lost power lost the result. Each of those is judged from the board's own row in the
// first whole roster asked for after it — with a limit, so a run always ends. Where the row named
// this version before the run, naming it afterwards proves nothing (#177, `installed`).
//
// A version picked by hand (#177) is the same update, to that saved release: only the Gateway's
// checks differ (`picked`).
import type { LogEventInput } from '@shared/events'
import { BOOT_STATE, NODE_BOOT_STATE, NODE_KINDS, UPL_PROTO, UPL_TARGET } from '@shared/firmware'
import type { FirmwareStatus } from '@shared/nodes'
import type { ReleaseTarget } from '@shared/releases'
import type { UpdateCheck, UpdateMajors, UpdateState, UpdateStepKey } from '@shared/update'
import { parseIdentity } from './firmware-image'
import type { LeftMemory } from './left-behind'
import type { FlowView, RunResult, StepReport, UpdateFlow } from './update-flow'
import { failed, FlashWatch, UploaderRun, type ReadImage, type Settled } from './uploader-run'
import { UplRefused, type FlashEnd, type UploaderClient } from './uploader/uploader-client'

/** A board's rough time (the design's "33 KB · about 5 s"). */
export const BOARD_ESTIMATE_SEC = 5

const STEPS: readonly UpdateStepKey[] = ['stage', 'boot', 'write', 'verify', 'restart', 'ver']

/** A board the Firmware sheet offers an update for, as it stands when the dialog opens. */
export interface UpdatableBoard {
  name: string
  /** What it is: its own report first, else what is stored for it. Undefined: neither fits. */
  kind?: 'pdu' | 'panel'
  /** The version its row reports. */
  version?: string
  /** Its bootloader holds it: the update is a retry. */
  boot?: 'needs-firmware' | 'wont-start'
  /** Its Firmware sheet status; absent when its row is from before the last attempt. */
  status?: FirmwareStatus
}

/** A board's row on the bus now. */
export interface BoardRowNow {
  present: boolean
  version?: string
  /** The row's BOOT_STATE byte, the UPDATING bit included. */
  bootState: number
}

/** What a board's update asks of the nodes and the releases (app hands each in). */
export interface BoardPorts {
  /** The board's image of a saved `version` (#192 getFile, its NODE_ID's `bin`, SHA-256 checked). */
  image(
    version: string,
    nodeId: number
  ): Promise<{ ok: true; bytes: Uint8Array; name: string } | { ok: false; message: string }>
  /**
   * The board, while its Firmware sheet row offers an update, or its *Install version…* the version
   * `picked` (#177); else undefined.
   */
  board(nodeId: number, picked?: string): UpdatableBoard | undefined
  /** Its row now; undefined with none since the port opened. */
  row(nodeId: number): BoardRowNow | undefined
  /** A whole roster has come in answer to a request sent at `t` or later. */
  wholeRosterSince(t: number): boolean
  /** Ask for the roster now, ahead of its poll. */
  askRoster(): void
  /**
   * What the Gateway must update before a board: its cockpit side (`manual`: it has no bootloader,
   * so only a programmer can), or the USB side carrying it. `picked`: for a version picked by hand,
   * which doesn't need the Gateway on the latest release (#177).
   */
  gatewayFirst(picked: boolean): 'cockpit' | 'usb' | 'manual' | undefined
  /** The Gateway's major, from its cockpit side's row. */
  gatewayMajor(): number | undefined
  /** The other boards on the bus on another major than the Gateway. */
  offMajor(exceptNodeId: number): { name: string; version: string }[]
}

/** The rest of what the run needs, the same as the cockpit side's. */
export interface BoardRunPorts {
  linkUp(): boolean
  calibrationOpen(): boolean
  events: (rows: LogEventInput[]) => void
  now: () => number
}

/** The client's own waits. Not firmware values. */
export interface BoardTiming {
  /** How often the link is looked for while the client is cut off. */
  pollMs: number
  /**
   * How long a result is judged from the roster: two of its 5 s polls and a margin, so one lost
   * reply, or a board still starting, doesn't decide it.
   */
  rosterMs: number
}

const TIMING: BoardTiming = { pollMs: 1000, rosterMs: 12_000 }

/** What the dialog was opened with. */
export interface BoardOpen {
  nodeId: number
  board: UpdatableBoard
  release: ReleaseTarget
  /** The version was picked by hand (#177). */
  picked: boolean
  /** The version a run closed while cut off was installing on it, its flash still running (#177). */
  leftFlash: () => string | undefined
  /** What the last attempt left on it (CockpitSide owns it); `board` already says so. */
  memory: LeftMemory
  /** The USB side answered UPL_INFO this connect. */
  uploader: () => boolean
  /** It was asked this connect, and answered nothing: no uploader. */
  noUploader: () => boolean
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const major = (v: string) => Number(v.split('.')[0])

export class BoardUpdate implements UpdateFlow {
  readonly target: { kind: 'node'; nodeId: number }
  readonly name: string
  readonly to: string
  readonly estimateSec = BOARD_ESTIMATE_SEC
  private readonly nodeId: number
  private readonly timing: BoardTiming
  /** The image the Gateway holds staged is this update's: Retry flashes it again. */
  private ours = false
  /** The saved image, read and checked once: its bytes and identity, or why not. */
  private image?: ReadImage
  private readonly session: UploaderRun
  /** It ran another version than `to` before this dialog wrote anything. */
  private ranOther: boolean
  /** It held no app as this attempt began (*needs firmware*). */
  private noApp = false
  /** This attempt's image is known to have gone in: past the erase, or as its result says. */
  private written = false

  constructor(
    private readonly open: BoardOpen,
    private readonly uploader: UploaderClient,
    private readonly ports: BoardRunPorts,
    private readonly boards: BoardPorts,
    /** The run started or ended: what nodes shows meanwhile (CockpitSide owns it). */
    private readonly running: (on: boolean) => void,
    timing?: Partial<BoardTiming>
  ) {
    this.nodeId = open.nodeId
    this.target = { kind: 'node', nodeId: open.nodeId }
    this.name = open.board.name
    this.to = open.release.version
    this.timing = { ...TIMING, ...timing }
    this.session = new UploaderRun(uploader, ports, this.timing, this.to, open.memory)
    if (open.board.boot) this.session.left = 'erased'
    const runs = open.memory.known?.runs
    const row = boards.row(open.nodeId)
    const before = runs ?? row?.version
    // One that won't start holds an app, and its row can't say of which version.
    const wontStart =
      open.board.boot === 'wont-start' ||
      (!runs && ((row?.bootState ?? 0) & ~NODE_BOOT_STATE.UPDATING) === BOOT_STATE.APP_UNSTABLE)
    this.ranOther = !wontStart && before !== undefined && before !== this.to
  }

  steps(): readonly UpdateStepKey[] {
    return STEPS
  }

  first(): number {
    return 0
  }

  /** Read the image for the confirm step: whom it is built for, and its size. */
  async prepare(): Promise<void> {
    await this.readImage()
  }

  checks(): UpdateCheck[] {
    const { release } = this.open
    const img = this.image?.ok ? this.image.id : undefined
    const first = this.boards.gatewayFirst(this.open.picked)
    return [
      { kind: 'link', ok: this.ports.linkUp() },
      { kind: 'uploader', ok: this.open.uploader() },
      { kind: 'cockpit-side', ok: !first, ...(first && { first }) },
      { kind: 'calibration', ok: !this.ports.calibrationOpen() },
      {
        kind: 'image',
        ok: release.hasImage({ nodeId: this.nodeId }),
        version: this.to,
        ...(!this.image && { checking: true as const })
      },
      ...(img
        ? [
            {
              kind: 'built-for' as const,
              ok: img.nodeId === this.nodeId && img.nodeKind === this.nodeKind(),
              nodeId: this.nodeId
            },
            {
              kind: 'fits' as const,
              ok: img.imageLength <= UPL_PROTO.maxImageBytes,
              maxKb: UPL_PROTO.maxImageBytes / 1024
            }
          ]
        : [])
    ]
  }

  view(): FlowView {
    const { board } = this.open
    const img = this.image?.ok ? this.image.id : undefined
    const majors = this.majors()
    const from: Pick<UpdateState, 'from' | 'fromState'> = board.boot
      ? { fromState: board.boot }
      : { ...(board.version && { from: board.version }) }
    return {
      ...(board.kind && { boardKind: board.kind }),
      ...from,
      ...(board.status && { status: board.status }),
      ...(this.open.picked && { manual: true as const }),
      ...(img && { sizeKb: Math.ceil(img.imageLength / 1024) }),
      ...(majors && { majors })
    }
  }

  detachable(): boolean {
    return this.session.detachable()
  }

  detach(): boolean {
    return this.session.detach()
  }

  /** The dialog closed after a result or a failure: drop what is staged (`BUSY` while flashing). */
  close(phase: 'confirm' | 'fail' | 'done'): void {
    if (phase === 'confirm') return
    this.ours = false
    void this.uploader.abort()
  }

  async run(_from: number, report: StepReport): Promise<RunResult> {
    this.running(true)
    // Its bootloader holds it by now, whatever it ran when the dialog opened.
    const state = (this.boards.row(this.nodeId)?.bootState ?? 0) & ~NODE_BOOT_STATE.UPDATING
    if (state === BOOT_STATE.APP_INVALID || state === BOOT_STATE.APP_UNSTABLE) {
      this.session.left = 'erased'
    }
    this.noApp = state === BOOT_STATE.APP_INVALID && !this.open.memory.known?.runs
    this.written = false
    try {
      const r = await this.attempt(report).catch(() => failed({ kind: 'no-answer' }, 0))
      return this.session.leaves(r, this.written)
    } finally {
      this.running(false)
    }
  }

  // ── the confirm step ───────────────────────────────────────────────────────

  /** The kind the image must be built for; undefined: this client can't say, so no image fits. */
  private nodeKind(): number | undefined {
    const { kind } = this.open.board
    return kind && (kind === 'pdu' ? NODE_KINDS.PDU : NODE_KINDS.PANEL_GROUP)
  }

  /** Boards on another major than the Gateway once this one runs `to` (#171's rule). */
  private majors(): UpdateMajors | undefined {
    const gateway = this.boards.gatewayMajor()
    if (gateway === undefined) return undefined
    const change = major(this.to) === gateway ? undefined : major(this.to)
    const stays = this.boards.offMajor(this.nodeId)
    if (change === undefined && !stays.length) return undefined
    return { gateway, ...(change !== undefined && { change }), ...(stays.length && { stays }) }
  }

  private async readImage(): Promise<void> {
    if (this.image?.ok) return
    const img = await this.boards.image(this.to, this.nodeId)
    if (!img.ok) {
      this.image = { ok: false, message: img.message }
      return
    }
    const id = parseIdentity(img.bytes)
    this.image = id.ok ? { ok: true, bytes: img.bytes, id: id.id } : { ok: false, message: '' }
  }

  // ── the run ────────────────────────────────────────────────────────────────

  private async attempt(report: StepReport): Promise<RunResult> {
    let info = await this.uploader.info()
    if (!info) return this.session.silent(this.open.noUploader())
    let watch = new FlashWatch(this, report, this.nodeId)
    // A flash already runs: this board's, left when the client was cut off, is joined; another
    // target's is waited out, and so is this board's when it installs another version (#177).
    // None can be aborted (BUSY).
    if (info.state === 'FLASHING') {
      const running = this.open.leftFlash()
      const other = running !== undefined && running !== this.to
      // Another version's progress isn't this run's: only its notes show.
      if (other) watch = new FlashWatch(this, { ...report, step() {}, pct() {} }, this.nodeId)
      const joined = await this.session.join(this.nodeId, watch, report)
      if (joined) {
        const ok = 'outcome' in joined && joined.outcome.result === 'OK'
        if ('left' in joined || this.isOk(joined) || (running === this.to && !ok)) {
          return this.conclude(joined, watch)
        }
        // Another version's, or one nothing here knows (started before the client was) that didn't
        // end on this one: its result isn't this run's.
        this.session.waitedOut(joined)
        this.ours = false
        this.noApp = this.session.left === 'erased' && (this.noApp || watch.oldAppGone)
        if (ok) this.ranOther = true
        report.note?.(undefined)
        watch = new FlashWatch(this, report, this.nodeId)
      }
      info = await this.uploader.info()
      if (!info) return failed({ kind: 'no-answer' }, 0)
    }
    if (info.state !== 'STAGED' || !this.ours) {
      if (info.state !== 'IDLE') await this.uploader.abort() // someone else's image
      const r = await this.stage(report)
      if (r) return r
    }
    report.step(STEPS.indexOf('boot'))
    let end: FlashEnd
    try {
      end = await this.session.flash(this.nodeId, UPL_TARGET.nodeIdKeep, watch)
    } catch (e) {
      if (!(e instanceof UplRefused)) throw e
      return e.reason === 'BUSY'
        ? failed({ kind: 'busy' }, 0)
        : failed({ kind: 'no-answer' }, STEPS.indexOf('boot'))
    }
    return this.conclude(await this.session.settle(end, watch, report), watch)
  }

  /** The flash joined ended well, on this run's version. */
  private isOk(s: Settled): boolean {
    return 'outcome' in s && s.outcome.result === 'OK' && s.outcome.fw === this.to
  }

  /** Stage the board's image; a failure as the run's result, or undefined once it is staged. */
  private async stage(report: StepReport): Promise<RunResult | undefined> {
    this.ours = false
    report.step(STEPS.indexOf('stage'))
    await this.readImage()
    const nodeKind = this.nodeKind()
    const damaged = {
      kind: 'image' as const,
      message: `The saved image of firmware ${this.to} is damaged.`
    }
    if (nodeKind === undefined) return failed({ kind: 'refused', why: 'wrong-kind' }, 0)
    const r = await this.session.stage(
      this.image!,
      { nodeId: this.nodeId, nodeKind, version: this.to },
      damaged,
      report
    )
    if (!r) this.ours = true
    return r
  }

  /** What the flash's end means for this board. */
  private async conclude(r: Settled, watch: FlashWatch): Promise<RunResult> {
    this.written = watch.oldAppGone
    // Closed meanwhile: the Gateway finishes on its own; nobody reads this result.
    if ('left' in r) return failed({ kind: 'no-answer' }, watch.furthest)
    if ('powerCycled' in r) {
      this.ours = false // the staged image was in RAM too
      return this.judge('lost', watch)
    }
    // This flash was never seen to start: the result kept may be an earlier one, this board's too.
    if (!watch.started) return this.judge('unseen', watch)
    if (r.outcome.target !== this.nodeId) return this.judge('lost', watch)
    // Each of these comes only once the board has taken the whole image.
    const { result } = r.outcome
    if (result === 'OK' || result === 'TIMEOUT' || result === 'VERSION_MISMATCH') {
      this.written = true
    }
    if (result === 'TIMEOUT') return this.judge('timeout', watch)
    if (result === 'VERSION_MISMATCH') return this.judge('mismatch', watch)
    return this.session.outcome(r.outcome, watch, this)
  }

  /**
   * Its fresh row says an app of this version runs: this update put it there. The version alone
   * doesn't say so where the row named it before too (a board that needs firmware, or won't start,
   * keeps the version it last reported; the same version can be installed over itself). What does:
   *   - it ran another version before this dialog;
   *   - it held no app as this attempt began, and one runs now. Not so for one that won't start:
   *     it holds one, which may be what runs now;
   *   - this attempt's image went in (`written`).
   */
  private installed(): boolean {
    return this.ranOther || this.noApp || this.written
  }

  /**
   * Judge the board from its own row, in the first whole roster asked for from now on: a row from
   * before may still be the old one. A board that isn't back yet, or whose row still reads
   * *updating*, is waited for. Ends by itself: no such roster in `rosterMs`, or the link gone that
   * long, is *No confirmation*.
   */
  private async judge(
    why: 'timeout' | 'mismatch' | 'lost' | 'unseen',
    watch: FlashWatch
  ): Promise<RunResult> {
    const since = this.ports.now()
    const at = watch.furthest
    this.boards.askRoster()
    while (this.ports.now() < since + this.timing.rosterMs) {
      await sleep(this.timing.pollMs / 4)
      const row = this.boards.wholeRosterSince(since) ? this.boards.row(this.nodeId) : undefined
      if (!row?.present) continue
      const state = row.bootState & ~NODE_BOOT_STATE.UPDATING
      const app = state === NODE_BOOT_STATE.APP
      if (app && row.version === this.to) {
        if (this.installed()) return { ok: true, reports: this.to }
        break
      }
      if (row.bootState & NODE_BOOT_STATE.UPDATING) continue
      if (state === BOOT_STATE.APP_UNSTABLE) {
        // Something it holds won't start: this run's image only where that is known to have gone in.
        if (this.noApp) this.written = true
        if (this.written) return failed({ kind: 'wont-start' }, at, 'erased')
        break
      }
      if (state === BOOT_STATE.APP_INVALID) {
        const lost = why === 'lost' && { lost: true as const }
        return failed({ kind: 'needs-firmware', ...lost }, at, 'erased')
      }
      if (app && (why === 'lost' || why === 'unseen')) this.session.left = 'refused' // it runs one
      // UPL_FLASH never reached the Gateway, as far as the board shows.
      if (why === 'unseen') return failed({ kind: 'no-answer' }, at, 'refused')
      // Still its old app, or waiting in its bootloader to go back to it: nothing was written.
      if (why === 'lost') return failed({ kind: 'interrupted' }, at, 'refused')
      if (why === 'mismatch' && app && row.version) {
        return failed({ kind: 'wrong-version', reported: row.version }, at)
      }
      break
    }
    return failed({ kind: 'no-confirmation' }, at)
  }
}

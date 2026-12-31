// Updating the Gateway's cockpit side, node 0 (#187), through the Gateway's uploader (#366, #367).
// Usually nothing is sent: the USB side's firmware carries the cockpit side's image (the bundle),
// and UPL_FLASH 0 with nothing staged flashes it. A USB side built without it (`bridgeFw` 0.0.0)
// gets the release's image staged first, checked against its identity block before a byte goes.
//
// The flash itself, its phases as steps, the retry note, a loss of contact and what each result
// leaves behind are every target's (uploader-run.ts). This owns what is node 0's: the bundle, a
// NOT_STAGED answer, the press-reset note after no answer, the cockpit's pause, and when its
// silence isn't "not responding" (it returns to its app by itself, Boot::IDLE_TIMEOUT_MS). A result
// lost with the USB side's power is judged from a node-0 row asked for after it, and the version it
// names counts only with proof that this update put it there (#177, install-proof.ts).
//
// A version picked by hand (#177) is the same update: from the bundle when the USB side carries that
// version, else its saved image is staged.
import type { LogEventInput } from '@shared/events'
import { GATEWAY_NODE_ID, NODE_KINDS, UPL_PROTO, UPL_TARGET } from '@shared/firmware'
import type { FirmwareStatus } from '@shared/nodes'
import type { ReleaseTarget } from '@shared/releases'
import type { UpdateCheck, UpdateStepKey } from '@shared/update'
import { parseIdentity } from './firmware-image'
import type { LeftMemory } from './left-behind'
import type { FlowView, RunResult, StepReport, UpdateFlow } from './update-flow'
import { failed, FlashWatch, UploaderRun, type ReadImage, type Settled } from './uploader-run'
import type { UplInfo } from './uploader/upl-codec'
import { UplRefused, type FlashEnd, type UploaderClient } from './uploader/uploader-client'

/** The cockpit side's rough time (FP07:459-462: 4.1 s from the bundle on the bench). */
export const COCKPIT_ESTIMATE_SEC = 5

const BUNDLE_STEPS: readonly UpdateStepKey[] = ['boot', 'write', 'verify', 'restart', 'ver']
const STAGE_STEPS: readonly UpdateStepKey[] = ['stage', ...BUNDLE_STEPS]

/** What the flow needs from the rest of the app (app hands each in, through CockpitSide). */
export interface CockpitSidePorts {
  /** The cockpit side's image of a saved `version` (#192 getFile, node 0's `bin`, SHA-256 checked). */
  image(
    version: string
  ): Promise<{ ok: true; bytes: Uint8Array; name: string } | { ok: false; message: string }>
  /** The cockpit side's own row now: its version, or nothing (no row since the port opened). */
  bridgeVersion(): string | undefined
  /** The same, from a row that answers a request sent at `t` or later; undefined: none came yet. */
  bridgeVersionSince(t: number): string | undefined
  /** Ask for the roster now, ahead of its poll. */
  askRoster(): void
  /** The boards on the bus on another major than `major`, the cockpit side's after the update. */
  boardsOffMajor(major: number): { name: string; version: string }[]
  /** The link is up. */
  linkUp(): boolean
  /** A calibration session is open on the Gateway. */
  calibrationOpen(): boolean
  events: (rows: LogEventInput[]) => void
  now: () => number
}

/** The client's own waits. Not firmware values. */
export interface CockpitSideTiming {
  /** How often the link is looked for while the client is cut off. */
  pollMs: number
  /**
   * After a reconnect that lost the result (the USB side lost power): how long to wait for the
   * cockpit side's row, which the run asks for at once and the 5 s poll again.
   */
  rowMs: number
}

const TIMING: CockpitSideTiming = { pollMs: 1000, rowMs: 6000 }

/** What the dialog was opened with: the uploader as the connect read it, and where it stands. */
export interface CockpitSideOpen {
  /** The version to install: the bundle's, else the saved release's. */
  to: string
  /** The USB side carries it: nothing is sent. */
  bundle: boolean
  /** The release, for a staged image (no bundle). */
  release?: ReleaseTarget
  /** The USB side's release from HELLO this connect. */
  usb?: string
  /** The cockpit side doesn't respond: the update is a retry. */
  notResponding: boolean
  /** Picked by hand (#177): its Firmware sheet status, for the confirm step. */
  picked?: { status: FirmwareStatus }
  /** The version a run closed while cut off was installing on it, its flash still running (#177). */
  leftFlash: () => string | undefined
  /** What the last attempt left on it, in place of its row (CockpitSide owns it). */
  memory: LeftMemory
  /** The USB side answered UPL_INFO this connect. */
  uploader: () => boolean
  /** It was asked this connect, and answered nothing: no uploader. */
  noUploader: () => boolean
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const major = (v: string) => Number(v.split('.')[0])

/** Told by the flow about its run, for what nodes show (CockpitSide owns it). */
export interface CockpitRunHooks {
  /** The run started or ended: the cockpit pauses meanwhile. */
  running(on: boolean): void
  /**
   * The run ended with nothing written while the cockpit side may sit in its bootloader: it
   * returns to its app by itself (Boot::IDLE_TIMEOUT_MS), so its silence meanwhile isn't news.
   */
  settling(): void
}

export class CockpitSideUpdate implements UpdateFlow {
  readonly target = { kind: 'cockpit' } as const
  readonly name = 'Gateway · cockpit side'
  readonly estimateSec = COCKPIT_ESTIMATE_SEC
  readonly to: string
  private readonly timing: CockpitSideTiming
  /** The run stages the release's image: no bundle, or the Gateway said NOT_STAGED. */
  private staging: boolean
  /** The image the Gateway holds staged is this run's (the bundle copy after a flash included). */
  private ours = false
  /** The saved image, read and checked once: its bytes and identity, or why not. */
  private image?: ReadImage
  /** The last run ended with no answer from the board: a Retry says to press its reset button. */
  private pressReset = false
  /** An attempt in this dialog erased it for certain: it holds no app until a flash goes in. */
  private erased = false
  /** The flash through the uploader, shared with every target. */
  private readonly session: UploaderRun

  constructor(
    private readonly open: CockpitSideOpen,
    private readonly uploader: UploaderClient,
    private readonly ports: CockpitSidePorts,
    private readonly hooks: CockpitRunHooks,
    timing?: Partial<CockpitSideTiming>
  ) {
    this.to = open.to
    this.staging = !open.bundle
    this.timing = { ...TIMING, ...timing }
    this.session = new UploaderRun(uploader, ports, this.timing, open.to, open.memory)
    // One that doesn't respond may hold any version, whatever it last named.
    const before = this.runsNow()
    this.session.proof.ranOther = !open.notResponding && before !== undefined && before !== open.to
  }

  steps(): readonly UpdateStepKey[] {
    return this.staging ? STAGE_STEPS : BUNDLE_STEPS
  }

  first(): number {
    return 0
  }

  /**
   * Read the release's image for the confirm step (no bundle): its identity block says whom it is
   * built for and its size. Resolves once read; a failure shows at the run.
   */
  async prepare(): Promise<void> {
    if (this.staging) await this.readImage()
  }

  checks(): UpdateCheck[] {
    const o = this.open
    const img = this.image?.ok ? this.image.id : undefined
    return [
      { kind: 'link', ok: this.ports.linkUp() },
      { kind: 'uploader', ok: o.uploader() },
      { kind: 'calibration', ok: !this.ports.calibrationOpen() },
      o.bundle
        ? { kind: 'image', ok: true, version: this.to, bundle: true }
        : {
            kind: 'image',
            ok: !!o.release && o.release.version === this.to && o.release.hasImage({ nodeId: 0 }),
            version: this.to,
            ...(!this.image && { checking: true as const })
          },
      ...(img && !o.bundle
        ? [
            {
              kind: 'built-for' as const,
              ok: img.nodeId === GATEWAY_NODE_ID && img.nodeKind === NODE_KINDS.BRIDGE,
              nodeId: GATEWAY_NODE_ID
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
    const o = this.open
    const img = this.image?.ok ? this.image.id : undefined
    const cockpit = major(this.to)
    // The two sides on different majors: only a staged image can do that.
    const halves = o.usb && cockpit !== major(o.usb) ? { usb: major(o.usb), cockpit } : undefined
    const stays = this.ports.boardsOffMajor(cockpit)
    const from = this.runsNow()
    return {
      ...(o.picked && { manual: true as const, status: o.picked.status }),
      ...(o.bundle && { bundle: true as const }),
      ...(o.notResponding ? { fromState: 'not-responding' as const } : from && { from }),
      ...(img && !o.bundle && { sizeKb: Math.ceil(img.imageLength / 1024) }),
      ...(halves && { halves }),
      ...(stays.length && { majors: { gateway: cockpit, stays } })
    }
  }

  /** The version it runs, as far as is known: what the last attempt left, else its row. */
  private runsNow(): string | undefined {
    const { known } = this.open.memory
    return known ? known.runs : this.ports.bridgeVersion()
  }

  /** The run waits for a Gateway it lost: Close may leave it to finish on its own. */
  detachable(): boolean {
    return this.session.detachable()
  }

  /** Close while cut off: stop waiting; the cockpit's pause and the roster hold end with the run. */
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
    this.hooks.running(true)
    this.session.proof.begin(this.erased)
    this.startNote(report)
    const result = this.session.leaves(
      await this.attempt(report).catch((): RunResult => failed({ kind: 'no-answer' }, 0))
    )
    // A Retry that wrote nothing leaves it as erased as it was.
    const { written, noApp } = this.session.proof
    this.erased = !result.ok && result.after === 'erased' && (written || noApp)
    this.hooks.running(false)
    this.pressReset = !result.ok && result.failure.kind === 'no-response'
    // A flash that wrote nothing may leave it in its bootloader, which it leaves by itself.
    if (!result.ok && result.after === 'refused') this.hooks.settling()
    return result
  }

  // ── the run ────────────────────────────────────────────────────────────────

  private at(key: UpdateStepKey): number {
    return Math.max(0, this.steps().indexOf(key))
  }

  private startNote(report: StepReport): void {
    report.note?.(this.pressReset ? { kind: 'press-reset' } : { kind: 'paused' })
  }

  private async attempt(report: StepReport): Promise<RunResult> {
    const up = this.uploader
    let info = await up.info()
    if (!info) return this.session.silent(this.open.noUploader())
    if (info.state === 'FLASHING') {
      const joined = await this.session.joinRunning(
        UPL_TARGET.bridge,
        this.open.leftFlash(),
        this,
        report
      )
      if (joined) return this.conclude(joined.end, joined.watch)
      this.ours = false // whatever is staged now is that flash's
      this.startNote(report)
      info = await up.info()
      if (!info) return failed({ kind: 'no-answer' }, 0)
    }
    // Something staged that isn't this run's (a board's image, #175) would be flashed in place of
    // the bundle, and refused before the erase: drop it first.
    if ((info.state === 'STAGING' || info.state === 'STAGED') && !this.ours) {
      await up.abort()
    }
    const watch = new FlashWatch(this, report, UPL_TARGET.bridge)
    let staged = info.state === 'STAGED' && this.ours
    if (!staged && this.staging) {
      const r = await this.stage(report)
      if (r) return r
      staged = true
    }
    report.step(this.at('boot'))
    let end: FlashEnd
    try {
      end = await this.flash(info, watch)
    } catch (e) {
      // The bundle is gone (a dev USB side) or was never there: stage the release's image instead.
      if (e instanceof UplRefused && e.reason === 'NOT_STAGED' && !staged) {
        this.staging = true
        const r = await this.stage(report)
        if (r) return r
        report.step(this.at('boot'))
        try {
          end = await this.flash(info, watch)
        } catch (again) {
          return this.refusedAtFlash(again)
        }
      } else {
        return this.refusedAtFlash(e)
      }
    }
    this.ours = true // after any result the image stays staged (Uploader.cpp finish)
    return this.conclude(await this.session.settle(end, watch, report), watch)
  }

  /** UPL_FLASH 0 (the bundle, or what this run staged). */
  private flash(before: UplInfo, watch: FlashWatch): Promise<FlashEnd> {
    return this.session.flash(UPL_TARGET.bridge, UPL_TARGET.nodeIdKeep, before, watch)
  }

  /** UPL_FLASH refused: nothing started. */
  private refusedAtFlash(e: unknown): RunResult {
    if (e instanceof UplRefused && e.reason === 'BUSY') return failed({ kind: 'busy' }, 0)
    if (e instanceof UplRefused) return failed({ kind: 'no-answer' }, this.at('boot'))
    throw e
  }

  /** Read and check the saved image once: built for node 0, the target version, intact. */
  private async readImage(): Promise<void> {
    if (this.image?.ok) return
    const img = await this.ports.image(this.to)
    if (!img.ok) {
      this.image = { ok: false, message: img.message }
      return
    }
    const id = parseIdentity(img.bytes)
    this.image = id.ok ? { ok: true, bytes: img.bytes, id: id.id } : { ok: false, message: '' }
  }

  /** Stage the release's image; a failure as the run's result, or undefined once it is staged. */
  private async stage(report: StepReport): Promise<RunResult | undefined> {
    report.step(this.at('stage'))
    await this.readImage()
    const r = await this.session.stage(
      this.image!,
      { nodeId: GATEWAY_NODE_ID, nodeKind: NODE_KINDS.BRIDGE, version: this.to },
      { kind: 'image', message: `The saved image of firmware ${this.to} is damaged.` },
      report
    )
    if (!r) this.ours = true
    return r
  }

  /** What the flash's end means for node 0. */
  private async conclude(r: Settled, watch: FlashWatch): Promise<RunResult> {
    const { proof } = this.session
    proof.ended(watch)
    // Closed meanwhile: the Gateway finishes on its own; nobody reads this result.
    if ('left' in r) return failed({ kind: 'no-answer' }, watch.furthest)
    if ('powerCycled' in r) return this.judgeFromRow(watch)
    // The result kept may be another flash's: a board's, or an earlier one of this side's.
    if (!watch.started || r.outcome.target !== UPL_TARGET.bridge) return this.judgeFromRow(watch)
    proof.ended(watch, r.outcome)
    // The image went in, but no row came in the Gateway's time: a slow start reads so too. (A
    // VERSION_MISMATCH stands: the cockpit side sends its own row, and its old app is erased.)
    if (r.outcome.result === 'TIMEOUT') return this.judgeFromRow(watch, true)
    return this.session.outcome(r.outcome, watch, this)
  }

  /**
   * The result was lost (the USB side's power, or this flash was never seen to start): the cockpit
   * side's own row says what it runs — one asked for from now on, since a row from before may still
   * be the old one. It counts as installed only with proof (InstallProof). `timedOut`: the Gateway's
   * own result was that it didn't report in time; anything but the version installed leaves it so.
   */
  private async judgeFromRow(watch: FlashWatch, timedOut = false): Promise<RunResult> {
    const { proof } = this.session
    const since = this.ports.now()
    let version: string | undefined
    this.ports.askRoster()
    while (!version && this.ports.now() < since + this.timing.rowMs) {
      await sleep(this.timing.pollMs / 4)
      version = this.ports.bridgeVersionSince(since)
    }
    if (version === this.to) {
      return proof.installed
        ? { ok: true, reports: version }
        : failed({ kind: 'no-confirmation' }, watch.furthest)
    }
    if (timedOut) return failed({ kind: 'no-confirmation' }, watch.furthest)
    if (version) {
      this.session.left = 'refused' // it runs one
      proof.ranOther = true
      const kind = watch.started ? 'interrupted' : 'no-answer'
      return failed({ kind }, watch.furthest, 'refused')
    }
    // No row: written into — or maybe, with statuses missed — it waits in its bootloader; else it
    // returns to its app by itself.
    return watch.mayBeErased
      ? failed({ kind: 'not-responding' }, watch.furthest, 'erased')
      : failed({ kind: 'interrupted' }, watch.furthest, 'refused')
  }
}

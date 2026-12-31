// The Gateway's cockpit side, as the update topic knows it (#187): what its USB side's uploader
// said on this connect (whether it has one, the bundled cockpit-side version), whether an update of
// it or of a board through it runs (#175), and whether its silence is expected (the Gateway answers
// no roster request while it flashes anything, and it returns to its app by itself after a refused
// update). Main pushes this to nodes, which shows the Firmware row, pauses the cockpit and holds the
// roster; the "not responding" rule itself is the Gateway's health (gateway-health), which asks
// `probe()` whether the USB side still answers.
import { BOOT, NODE_BOOT_STATE, UPL_TARGET } from '@shared/firmware'
import type { FirmwareStatus } from '@shared/nodes'
import type { ReleaseTarget } from '@shared/releases'
import { BoardUpdate, type BoardPorts, type BoardTiming } from './board-update'
import {
  CockpitSideUpdate,
  type CockpitSidePorts,
  type CockpitSideTiming
} from './cockpit-side-update'
import { LeftBehinds } from './left-behind'
import {
  UploaderClient,
  type UplLog,
  type UploaderLink,
  type UploaderTiming
} from './uploader/uploader-client'
import type { UplInfo } from './uploader/upl-codec'

/** What nodes shows about the cockpit side, pushed on every change. */
export interface CockpitSideState {
  /** The USB side answered UPL_INFO this connect: it has the uploader (0.3.0 and newer). */
  uploader: boolean
  /** The cockpit-side version its firmware carries (#367); absent: none (a dev build). */
  bundled?: string
  /** An update of the cockpit side runs: the cockpit pauses, the roster holds. */
  updating?: { from?: string; to: string }
  /** A board's update runs (#175): that board reads *updating*, the others stay as they are. */
  board?: { nodeId: number; from?: string; to: string }
  /** The Gateway flashes something no run here follows (#175): its USB side must not restart. */
  flashing?: true
  /**
   * The last attempt left the cockpit side with no app: silent until its row is back, whatever its
   * last row names (#177). Known at once, before its silence is noticed.
   */
  erased?: true
  /** The version each board won't start, where this client installed it last (#177). */
  crashed?: Record<number, string>
  /** Its silence is expected now (a flash runs, or it returns to its app): not news. */
  quiet: boolean
}

export interface CockpitSideDeps extends CockpitSidePorts {
  link: UploaderLink
  /** The cockpit side doesn't respond now (the Gateway's health says so). */
  notResponding(): boolean
  /** The same, judged by requests sent at `t` or later: not a verdict from before that. */
  notRespondingSince(t: number): boolean
  publish(state: CockpitSideState): void
  /** Everything a board's update needs besides (#175); none: no board updates. */
  boards?: BoardPorts
  boardTiming?: Partial<BoardTiming>
  timing?: Partial<CockpitSideTiming>
  uploaderTiming?: Partial<UploaderTiming>
  /** The debug log: the uploader's requests, statuses and result. */
  log?: UplLog
}

/** How often a flash no run here follows is looked at. Not a firmware value. */
const ELSEWHERE_MS = 2_000
/** Looks in a row with no answer before it is taken to have ended (one lost answer isn't that). */
const ELSEWHERE_MISSES = 3

export class CockpitSide {
  readonly uploader: UploaderClient
  /** UPL_INFO on this connect: undefined until read, null when nothing answered. */
  private info?: UplInfo | null
  private usb?: string
  private updating?: { from?: string; to: string }
  private board?: { nodeId: number; from?: string; to: string }
  private settleTimer?: ReturnType<typeof setTimeout>
  /** The Gateway flashes something no run here follows: looked at again until it ends. */
  private elsewhere?: ReturnType<typeof setTimeout>
  /**
   * A run was closed with a flash running, until a read says it ended: `flash` is what it installs
   * and where; absent for one nothing here started, which that run only waited for.
   */
  private left?: { flash?: { target: number; to: string } }
  private last = ''
  /** What the last attempt left on each target, until its row says it. */
  private readonly leftBehind: LeftBehinds
  /** Rises with each connect: a read that lands after the link went is dropped. */
  private connect = 0

  constructor(private readonly deps: CockpitSideDeps) {
    this.uploader = new UploaderClient(deps.link, deps.uploaderTiming, deps.log)
    this.leftBehind = new LeftBehinds(deps.now)
  }

  /**
   * A roster reply ended (nodes): rows newer than the last attempt take over from what it left. True
   * when one did: an open dialog may say something else now.
   */
  rosterCame(): boolean {
    const boards = this.deps.boards
    const changed = this.leftBehind.rowsCame(
      (target, t) => {
        if (!boards?.wholeRosterSince(t)) return false
        if (target === UPL_TARGET.bridge) return true // it answered, so it runs
        const row = boards.row(target)
        return !!row?.present && !(row.bootState & NODE_BOOT_STATE.UPDATING)
      },
      (target) =>
        target === UPL_TARGET.bridge || boards?.row(target)?.bootState === NODE_BOOT_STATE.APP
    )
    if (changed) this.publish()
    return changed
  }

  /** HELLO answered on a connect (the USB side's release), or didn't: read UPL_INFO after it. */
  connected(usb: string | undefined): void {
    const n = ++this.connect
    this.usb = usb
    this.info = undefined
    if (!usb) {
      this.info = null
      this.publish()
      return
    }
    void this.uploader.info().then(
      (info) => {
        if (n !== this.connect) return
        this.info = info ?? null
        this.lookElsewhere(info)
        this.publish()
      },
      () => {
        if (n === this.connect) this.info = null
      }
    )
  }

  /** The link went: nothing is known about this Gateway's uploader until the next connect. */
  linkDown(): void {
    this.connect++
    this.notElsewhere()
    if (this.info === undefined && this.usb === undefined) return
    this.info = undefined
    this.usb = undefined
    this.publish()
  }

  /** The USB side answers UPL_INFO now (gateway-health asks, when the roster went silent). */
  async probe(): Promise<boolean> {
    if (!this.info) return false
    const info = await this.uploader.info().catch(() => undefined)
    if (info) this.lookElsewhere(info)
    this.publish()
    return info !== undefined
  }

  /**
   * The Gateway flashes while no run here follows it (Close left it to finish on its own, #187): it
   * answers no roster request until that ends, so its cockpit side's silence is expected.
   */
  private lookElsewhere(info: UplInfo | undefined, misses = 0): void {
    this.notElsewhere()
    const over = info ? info.state !== 'FLASHING' : !misses || misses >= ELSEWHERE_MISSES
    if (over) this.left = undefined
    if (over || this.updating || this.board) return
    const n = this.connect
    this.elsewhere = setTimeout(() => {
      void this.uploader
        .info()
        .catch(() => undefined)
        .then((now) => {
          if (n !== this.connect) return
          this.lookElsewhere(now, now ? 0 : misses + 1)
          this.publish()
        })
    }, ELSEWHERE_MS)
  }

  /**
   * A run closed while cut off, its flash left to the Gateway. With the link still up no connect
   * will read the uploader again, so it is looked at from here. `own`: the run had sent its own
   * flash. One that only waited for an earlier flash leaves that one running: what it installs
   * stays as it was known, or not known.
   */
  leftRunning(own: boolean): void {
    if (own) {
      const flash = this.board
        ? { target: this.board.nodeId, to: this.board.to }
        : this.updating && { target: UPL_TARGET.bridge, to: this.updating.to }
      this.left = { ...(flash && { flash }) }
    }
    this.left ??= {}
    this.updating = undefined
    this.board = undefined
    if (this.deps.linkUp()) this.lookElsewhere(undefined, 1)
    this.publish()
  }

  /**
   * The USB side must not restart: the Gateway flashes something no run here follows, or a run
   * here was left and this connect hasn't read yet whether its flash has ended.
   */
  flashing(): 'yes' | 'unread' | 'no' {
    if (this.elsewhere) return 'yes'
    return this.left && this.info === undefined && this.deps.linkUp() ? 'unread' : 'no'
  }

  private notElsewhere(): void {
    if (this.elsewhere) clearTimeout(this.elsewhere)
    this.elsewhere = undefined
  }

  /**
   * The cockpit side's update for the dialog, at the bundle's version or else the saved release's;
   * undefined with neither, or before the connect read answered. `picked`: `release` was picked by
   * hand (#177) and is the target; the bundle serves it when the USB side carries that version.
   */
  flow(
    release: ReleaseTarget | undefined,
    picked?: { status: FirmwareStatus }
  ): CockpitSideUpdate | undefined {
    const bundled = this.info?.bridgeFw
    const to = picked ? release?.version : (bundled ?? release?.version)
    if (!to) return undefined
    return new CockpitSideUpdate(
      {
        to,
        bundle: bundled === to,
        ...(picked && { picked }),
        leftFlash: () => this.leftFlash(UPL_TARGET.bridge),
        ...(release && { release }),
        ...(this.usb && { usb: this.usb }),
        notResponding: this.notResponding(),
        memory: this.leftBehind.memory(UPL_TARGET.bridge),
        uploader: () => !!this.info,
        noUploader: () => this.info === null
      },
      this.uploader,
      this.deps,
      {
        running: (on) => {
          this.updating = on ? { ...(this.from() && { from: this.from() }), to } : undefined
          if (on) this.quietOver()
          this.publish()
        },
        settling: () => this.settling()
      },
      this.deps.timing
    )
  }

  /**
   * A board's update for the dialog (#175), to the saved release: undefined unless its Firmware
   * sheet row offers one. `picked`: `release` was picked by hand (#177), and its *Install version…*
   * must offer it.
   */
  boardFlow(
    nodeId: number,
    release: ReleaseTarget | undefined,
    picked = false
  ): BoardUpdate | undefined {
    const boards = this.deps.boards
    const row = boards?.board(nodeId, picked ? release?.version : undefined)
    if (!boards || !row || !release?.hasImage({ nodeId })) return undefined
    const memory = this.leftBehind.memory(nodeId)
    const { known } = memory
    // Its row is from before the last attempt: what that left goes in place of what the row says.
    const board = known
      ? {
          name: row.name,
          ...(row.kind && { kind: row.kind }),
          ...(known.runs && { version: known.runs }),
          ...(known.boot && { boot: known.boot })
        }
      : row
    const from = board.boot ? undefined : board.version
    return new BoardUpdate(
      {
        nodeId,
        board,
        release,
        picked,
        memory,
        leftFlash: () => this.leftFlash(nodeId),
        uploader: () => !!this.info,
        noUploader: () => this.info === null
      },
      this.uploader,
      this.deps,
      boards,
      (on) => {
        this.board = on ? { nodeId, ...(from && { from }), to: release.version } : undefined
        if (on) this.quietOver()
        this.publish()
        // What it runs now shows at once: its Settings tab may be opened next (#177).
        if (!on) boards.askRoster()
      },
      this.deps.boardTiming
    )
  }

  /** The version a flash left running installs on `target`, while it is known to run. */
  private leftFlash(target: number): string | undefined {
    const flash = this.left?.flash
    return flash?.target === target ? flash.to : undefined
  }

  /** The cockpit-side version the USB side carries, as this connect read it. */
  carries(): string | undefined {
    return this.info?.bridgeFw
  }

  private from(): string | undefined {
    if (this.notResponding()) return undefined
    const known = this.leftBehind.of(UPL_TARGET.bridge)
    return known ? known.runs : this.deps.bridgeVersion()
  }

  /**
   * The Gateway's health says so, or will: the last attempt left it in its bootloader. After one that
   * ended with it running, only a verdict from since then counts: an older one may still stand.
   */
  private notResponding(): boolean {
    const known = this.leftBehind.of(UPL_TARGET.bridge)
    if (known?.runs) return this.deps.notRespondingSince(known.t)
    return known?.left === 'erased' || this.deps.notResponding()
  }

  /**
   * Nothing was written, but the cockpit side may wait in its bootloader: it goes back to its app
   * within Boot::IDLE_TIMEOUT_MS, so its silence until then is expected.
   */
  private settling(): void {
    this.settled()
    this.settleTimer = setTimeout(() => {
      this.settleTimer = undefined
      this.publish()
    }, BOOT.idleTimeoutMs)
    this.publish()
  }

  /** A run starts: it says itself why the cockpit side is silent. */
  private quietOver(): void {
    this.settled()
    this.notElsewhere()
  }

  private settled(): void {
    if (this.settleTimer) clearTimeout(this.settleTimer)
    this.settleTimer = undefined
  }

  /** App quit. */
  dispose(): void {
    this.quietOver()
  }

  state(): CockpitSideState {
    const bundled = this.info?.bridgeFw
    const crashed = this.leftBehind.crashed()
    return {
      uploader: !!this.info,
      ...(bundled && { bundled }),
      ...(this.updating && { updating: this.updating }),
      ...(this.board && { board: this.board }),
      ...(this.elsewhere && { flashing: true as const }),
      ...(this.leftBehind.of(UPL_TARGET.bridge)?.left === 'erased' && { erased: true as const }),
      ...(Object.keys(crashed).length && { crashed }),
      quiet: !!this.updating || !!this.board || !!this.settleTimer || !!this.elsewhere
    }
  }

  private publish(): void {
    const s = this.state()
    const key = JSON.stringify(s)
    if (key === this.last) return
    this.last = key
    this.deps.publish(s)
  }
}

// Node data layer in main: the node roster and its 5 s poll (and the re-ask GatewayWatch times),
// the node lines the Gateway's line tap hands it (`_NODE_STATUS`, `_NODE_TELEM`), the Gateway's
// own health (it drives GatewayWatch, UD-C), the node mapping (through MappingStore), and the
// combined node picture it pushes. It rides on the Gateway connection (its `rider`, a gateway
// LinkRider) and writes its requests (roster, forget) through the connection's write (R2.2b). It
// also hosts the Cockpit snapshot (R3.2): built from each node push and the link, and pushed with
// them on `cockpit:snapshot`.
import type {
  AdoptRequest,
  AdoptSpec,
  BootTrouble,
  FirmwareStatus,
  MappedNode,
  MappingPatch,
  NodeDefaults,
  NodeIdentity,
  NodeKind,
  NodeBatchResult,
  NodeMappingFile,
  NodeMappingResult,
  NodeModel,
  NodeRegistryInfo,
  NodeSnapshot,
  NodeStatus,
  ResetOptions,
  ResetPreview,
  ManualInstall
} from '@shared/nodes'
import type { Emit } from '@shared/app'
import type { LogEventInput } from '@shared/events'
import type { DeviceStatus, FirmwareVersion, GatewayStatus } from '@shared/gateway'
import type { ReleaseTarget, SavedReleases } from '@shared/releases'
import {
  GatewayWatch,
  isLinkUp,
  reportedVersion,
  type GatewayRecovery,
  type LinkRider,
  type NodeLineSink
} from '../gateway'
import {
  adoptNode,
  clearReportedHidden,
  effectiveMapping,
  forgetNode,
  MappingError,
  markSeen,
  recordKinds,
  resetMapping,
  resetNode,
  resetPreview,
  setHidden,
  setNodeMapping
} from './mapping-rules'
import {
  NODE_FAULT_CODES,
  NODE_NAMES,
  NODE_REGISTRY_SOURCE,
  type NodeFaultName
} from '@shared/firmware'
import { availabilityOf, buildNodeModel, type AvailabilitySignals } from './node-model'
import { NodeEventTracker } from './node-events'
import { boardIdentity, identityOf, isAdoptableKind } from './node-kind'
import {
  canForget,
  canHide,
  offlineRefusal,
  type OfflineGate,
  type OfflineSignals
} from './offline-actions'
import {
  BRIDGE_NODE_ID,
  canRequestRoster,
  cleanNodeLine,
  NODE_END_MSG,
  NODE_MSG,
  nodeForgetRequest,
  nodeRosterRequest,
  parseNodeStatus,
  SUPPORTED_NODE_PROTO,
  type NodeRoster
} from './node-status-wire'
import { NODE_TELEM_MSG, NodeTelemStore, parseNodeTelem } from './node-telem'
import { registryDefaults } from './registry'
import {
  MappingSaveError,
  MappingStore,
  type MappingFileEvents,
  type MappingFileIO
} from './mapping-store'
import { CockpitSnapshotHost } from './cockpit-host'
import { boardFirmware } from './cockpit-snapshot/views'
import type { GatewayFirst } from './cockpit-snapshot'
import { MappingSequences } from './mapping-sequence'

/** Port: the debug log, handed in by app (debug.log lives in app). */
export type Log = (tag: string, data?: unknown) => void

/**
 * What NodeHub needs of the Gateway link (gateway GatewayConnection): whether a port is held and
 * the link is up, the write the roster request goes out through, whether a calibration exchange
 * holds the link, and where the Gateway's health is pushed.
 */
export interface NodeHubLink {
  readonly attached: boolean
  deviceStatus(): DeviceStatus
  write(data: Buffer): void
  readonly exportGated: boolean
  pushGatewayHealth(gateway: GatewayStatus | undefined): void
}

/** No link (a hub on its own, as the unit tests build one): nothing is requested. */
const NO_LINK: NodeHubLink = {
  attached: false,
  deviceStatus: () => ({ state: 'disconnected' }),
  write: () => {},
  exportGated: false,
  pushGatewayHealth: () => {}
}

/**
 * What NodeHub needs from app: the node-mapping.json port and where its load problems are
 * reported, the log, and the Gateway link.
 */
export interface NodeHubDeps {
  mappingFile?: MappingFileIO
  mappingEvents?: MappingFileEvents
  log?: Log
  link?: NodeHubLink
  /**
   * The Gateway's USB side answers its uploader now (#187; update's CockpitSide): asked when the
   * roster goes silent, to tell the cockpit side's silence from the whole Gateway's.
   */
  probeUsbSide?: () => Promise<boolean>
}

/**
 * The Gateway's cockpit side as the update topic knows it (#187): whether its USB side has the
 * uploader, the bundled cockpit-side version, an update of it or of a board (#175) running, and
 * whether its silence is expected now.
 */
export interface CockpitSideInput {
  uploader: boolean
  bundled?: string
  updating?: { from?: string; to: string }
  board?: { nodeId: number; from?: string; to: string }
  /** The Gateway flashes something no run follows: its USB side isn't offered an update. */
  flashing?: true
  /** Its last update left it with no app: silent, before the silence is noticed (#177). */
  erased?: true
  /** The version each board won't start, where this client installed it last (#177). */
  crashed?: Readonly<Record<number, string>>
  quiet: boolean
}

/**
 * A board as its update needs it (#175): only while its Firmware sheet row offers one, or its
 * *Install version…* the version picked (#177).
 */
export interface BoardToUpdate {
  name: string
  kind?: NodeKind
  version?: string
  boot?: BootTrouble
  /** Its Firmware sheet status. */
  status: FirmwareStatus
}

/** Shortest gap between takes of the PDU pages. ~3 PDUs send ~3 frames/s between them. */
const NODE_TELEM_PUSH_MS = 1000
/**
 * The roster poll. Also the health channel: PanelBridge answers from its cache and does not forward
 * HEALTH, so an unanswered request is asked again sooner (GatewayWatch.reaskDue, G1).
 */
const NODES_POLL_MS = 5000

type Unsubscribe = () => void

/** Fault-dictionary enrichment: the abbr, label and description for the node's faultId. */
/**
 * Client wording where the generated text reads like firmware notes (the label comes from the enum
 * name, the description from the header comment). Keyed by NODE_FAULT_CODES name.
 */
const FAULT_TEXT: Partial<Record<NodeFaultName, { label: string; description: string }>> = {
  DUPLICATE_NODE_ID: {
    label: 'Duplicate NODE_ID',
    description:
      'another board uses this NODE_ID, so the two are reported as one and this row mixes both'
  }
}

export function withFaultInfo(n: NodeStatus): NodeStatus {
  const fc = n.faultId ? NODE_FAULT_CODES[n.faultId] : undefined
  const text = fc ? FAULT_TEXT[fc.name] : undefined
  return {
    ...n,
    faultAbbr: fc?.abbr,
    faultLabel: text?.label ?? fc?.label,
    faultDesc: text?.description ?? fc?.description
  }
}

/** *Install version…* can install `version` now. */
function offers(manual: ManualInstall | undefined, version: string): boolean {
  const choice = manual?.versions.find((c) => c.version === version)
  return !!choice && !choice.tooNew && !manual?.blocked
}

export class NodeHub implements NodeLineSink {
  private readonly telem = new NodeTelemStore()
  /** The Gateway's own health (#94): its node-0 row, and whether it still answers. */
  private readonly gateway = new GatewayWatch()
  /** A v2 (pre-#344) PanelBridge was reported this link: say it once, not on every row. */
  private legacyNodesWarned = false
  private readonly link: NodeHubLink
  private readonly log: Log
  private readonly probeUsbSide?: () => Promise<boolean>
  /** An update of the cockpit side runs (#187): the roster holds. */
  private cockpitUpdating = false
  private readonly rosterCbs = new Set<() => void>()
  /** A roster reply ended since the last tick. */
  private rosterEnded = false
  private readonly errorCbs = new Set<(tag: string, message: string) => void>()
  private readonly defaults = registryDefaults(NODE_NAMES)
  private telemPushedAt = 0
  private modelDirty = true
  /** Rises with every `nodes:model` push; every model main hands out carries it (C5). */
  private modelRev = 0
  /** On the bus at the last change (onBusIds), to tell "came back" from "still listed". */
  private wasPresent = new Set<number>()
  /**
   * Node changes for the event log (#64), named by the mapping. Whether a board is new is the
   * model's answer (node-model.ts newState), read from the model as it stands with the line just
   * applied — built at most once per line, and only when a row needs it (eventModel).
   */
  private readonly events = new NodeEventTracker({
    name: (id) => this.mapped().get(id)?.name ?? `Node ${id}`,
    outside: (id) => !this.mapped().get(id)?.known,
    entry: (id) => this.eventModel().nodes.find((e) => e.nodeId === id)
  })
  /** The model for the line being turned into events: when it arrived, and the model once built. */
  private eventLine?: { at: number; model?: NodeModel }
  private mappedFor?: NodeMappingFile
  private mappedCache = new Map<number, MappedNode>()
  /** The node mapping and its file. */
  private readonly store: MappingStore
  /** Add all / Un-hide all, each one at a time (R6): a call while it runs is ignored. */
  private readonly sequences = new MappingSequences()
  /** The Cockpit tab's picture (R3.2), pushed on `cockpit:snapshot` with each node push. */
  private readonly cockpit: CockpitSnapshotHost

  constructor(
    private readonly emit: Emit,
    private readonly roster: NodeRoster,
    private readonly onEvents: (events: LogEventInput[]) => void = () => {},
    deps: NodeHubDeps = {}
  ) {
    this.link = deps.link ?? NO_LINK
    this.log = deps.log ?? (() => {})
    this.probeUsbSide = deps.probeUsbSide
    this.store = new MappingStore({
      file: deps.mappingFile,
      defaults: this.defaults,
      log: deps.log,
      events: deps.mappingEvents,
      onCommit: () => {
        this.modelDirty = true
      }
    })
    this.cockpit = new CockpitSnapshotHost((snapshot) => this.emit('cockpit:snapshot', snapshot), {
      device: () => this.link.deviceStatus(),
      registry: () => this.registry()
    })
  }

  private mapping(): NodeMappingFile {
    return this.store.mapping()
  }

  /** Faults worth showing the user: a v2 Gateway (the same path as the link's own). */
  onError(cb: (tag: string, message: string) => void): Unsubscribe {
    this.errorCbs.add(cb)
    return () => this.errorCbs.delete(cb)
  }

  /** A roster reply ended, and what it said is out: the pushes that follow from it went first. */
  onRoster(cb: () => void): Unsubscribe {
    this.rosterCbs.add(cb)
    return () => this.rosterCbs.delete(cb)
  }

  // ── the link's moments (gateway LinkRider) ────────────────────────────────

  /** NodeHub's part of the Gateway connection's moments. AppServices rides it after HID. */
  readonly rider: LinkRider = {
    // Poll the node roster so silent deaths get reconciled — relaying or not.
    timers: (every) => every(NODES_POLL_MS, () => this.requestNodes()),
    // Shutdown, Disconnect, unplug: the boards on the bus were last seen now (#93).
    closing: () => this.linkClosed(),
    released: () => {
      this.gateway.reset()
      this.cockpit.firmwareChanged({ usb: undefined }, false)
    },
    // A port open: the roster, the node data and the Gateway's health start over, together.
    opening: () => {
      this.roster.reset()
      this.reset()
      this.gateway.reset()
      this.cockpit.firmwareChanged({ usb: undefined }, false)
      this.legacyNodesWarned = false
    },
    connected: () => {
      this.gateway.takeChanged() // just sent, on the connected status
      this.requestNodes() // seed the roster as soon as the device is up
    },
    // The link's push tick, while it is up: node pushes, then the Gateway's health, then a re-ask
    // of a roster request gone unanswered (G1: one lost reply never reads as "not responding").
    tick: () => {
      const now = Date.now()
      this.flush(this.roster.takeDirty())
      this.onEvents(this.gateway.tick(now, this.link.exportGated))
      if (this.gateway.takeProbe()) this.probe()
      if (this.gateway.reaskDue(now)) this.requestNodes()
      if (this.gateway.takeChanged()) {
        // The cockpit side's silence decides whether the boards are known (#187).
        this.modelDirty = true
        this.link.pushGatewayHealth(this.gateway.status())
        this.cockpit.linkChanged()
      }
      if (this.rosterEnded) {
        this.rosterEnded = false
        for (const cb of this.rosterCbs) cb()
      }
    }
  }

  /**
   * The roster went silent: ask the Gateway's uploader whether its USB side still answers (#187).
   * With no one to ask, the answer is no.
   */
  private probe(): void {
    const ask = this.probeUsbSide?.() ?? Promise.resolve(false)
    void ask
      .catch(() => false)
      .then((answers) => this.onEvents(this.gateway.probed(answers, Date.now())))
  }

  /**
   * The Gateway's cockpit side as the update topic knows it (#187): its uploader and bundle for the
   * Firmware sheet; while its update runs, the roster holds (no board is judged absent by the
   * restarted bridge's short roster) and the Gateway's silence is not news; then the next whole
   * roster after a poll period judges the boards. The poll goes on: the Gateway drops it while
   * flashing, and its rows tell a run that lost its result what the cockpit side runs now.
   * A board's update (#175) holds nothing: no roster reply comes while the Gateway flashes, so none
   * can call a board absent.
   */
  cockpitSide(s: CockpitSideInput): void {
    this.gateway.cockpitSide({ uploader: s.uploader, quiet: s.quiet })
    const updating = !!s.updating
    if (updating !== this.cockpitUpdating) {
      this.cockpitUpdating = updating
      if (updating) this.roster.hold()
      else this.roster.release(Date.now() + NODES_POLL_MS)
    }
    this.cockpit.firmwareChanged({
      bridge: { uploader: s.uploader, ...(s.bundled && { bundled: s.bundled }) },
      cockpitUpdating: s.updating,
      boardUpdating: s.board,
      flashing: s.flashing,
      cockpitErased: s.erased,
      crashed: s.crashed
    })
  }

  // ── a board's update (#175; update's BoardPorts, wired by app) ────────────

  /**
   * The board, while its Firmware sheet row offers *Update* or *Retry* — the sheet's own rule, so
   * the dialog opens for nothing the sheet doesn't offer. `picked`: while its *Install version…*
   * offers that version (#177), by the list's own rule. Its kind is what it reports, else what is
   * stored for it (kindOf).
   */
  boardToUpdate(nodeId: number, picked?: string): BoardToUpdate | undefined {
    const snap = this.cockpit.state()
    const row = snap.firmware.rows.find((r) => r.nodeId === nodeId)
    if (!row) return undefined
    if (picked === undefined) {
      if (!row.action) return undefined
    } else {
      if (!offers(snap.panels[nodeId]?.firmware.manual, picked)) return undefined
    }
    const kind = this.kindOf(nodeId)
    const boot = snap.views.find((v) => v.entry.nodeId === nodeId)?.firmware.boot
    return {
      name: row.name,
      ...(isAdoptableKind(kind) && { kind }),
      ...(row.version && { version: row.version }),
      ...(boot && { boot }),
      status: row.status
    }
  }

  /**
   * A Gateway side's Firmware sheet status, while its *Install version…* offers `picked` (#177), by
   * the list's own rule; else undefined.
   */
  sideToInstall(side: 'usb' | 'cockpit', picked: string): FirmwareStatus | undefined {
    const snap = this.cockpit.state()
    if (!offers(snap.gatewayInstall[side], picked)) return undefined
    return snap.firmware.rows.find((r) => r.side === side)?.status
  }

  /** What the cockpit side runs, by a row that answers a request sent at `t` or later (#177). */
  bridgeVersionSince(t: number): string | undefined {
    const row = this.roster.bridgeSince(t)
    const v = row && reportedVersion(row)
    return v ? `${v.major}.${v.minor}.${v.patch}` : undefined
  }

  /** A board's row as the bus last gave it: what an update's result is judged from. */
  boardRow(nodeId: number): { present: boolean; version?: string; bootState: number } | undefined {
    const n = this.rosterRows().find((r) => r.nodeId === nodeId)
    if (!n) return undefined
    const v = reportedVersion(n)
    return {
      present: n.present,
      ...(v && { version: `${v.major}.${v.minor}.${v.patch}` }),
      bootState: n.bootState
    }
  }

  /** A whole roster has come to a request sent at `t` or later. */
  wholeRosterSince(t: number): boolean {
    return !this.cockpitSilent && this.roster.wholeSince(t)
  }

  /** The Gateway's cockpit side is not responding, judged by requests sent at `t` or later. */
  cockpitSilentSince(t: number): boolean {
    return this.gateway.cockpitSilentSince(t)
  }

  /**
   * What the Gateway updates before any board: the Firmware sheet's rule (firmware-sheet's
   * gatewayFirst). `picked`: before a version picked by hand (#177).
   */
  gatewayFirst(picked = false): GatewayFirst | undefined {
    return this.cockpit.gatewayFirst(picked)
  }

  /**
   * The boards in your cockpit, on the bus now, on another major than `major`: what the Gateway's
   * cockpit side runs, or will after its update (#171, #177). One its bootloader holds runs none.
   * While the cockpit side is silent no board is known: then as each last reported on this link.
   */
  offMajor(major: number, exceptNodeId?: number): { name: string; version: string }[] {
    const last = this.cockpitSilent
      ? new Map(this.roster.snapshot().map((n) => [n.nodeId, n]))
      : undefined
    return this.cockpit.state().views.flatMap(({ entry: e, firmware }) => {
      if (e.nodeId === exceptNodeId || e.source === 'new') return []
      const status = last?.get(e.nodeId)
      if (last ? !status?.present : e.availability !== 'online') return []
      const { boot, version: v } = last ? boardFirmware({ ...e, status }) : firmware
      if (boot || !v || v.major === major) return []
      return [{ name: e.name, version: `${v.major}.${v.minor}.${v.patch}` }]
    })
  }

  /** The cockpit side sends no status while its USB side answers (#187): no board is known. */
  private get cockpitSilent(): boolean {
    return !!this.gateway.status()?.cockpitSide
  }

  /** `device:status` went out with a new link state (the connection's onStatus). */
  linkStatus(): void {
    this.cockpit.linkChanged()
  }

  /**
   * A renderer (re)loaded (`relay:status`, its first pull): the Cockpit snapshot starts over from
   * what main holds now, as the renderer's store did from its `nodes:get`.
   */
  rendererLoaded(now = Date.now()): void {
    const { model, telemetry } = this.snapshot(now)
    this.cockpit.rendererLoaded(model, telemetry)
  }

  /** App quit: the Cockpit's stray timer stops. */
  dispose(): void {
    this.cockpit.dispose()
  }

  /** The Gateway's health as it stands, for the connected status. */
  gatewayHealth(): GatewayStatus | undefined {
    return this.gateway.status()
  }

  /**
   * The connect read found the Gateway recovered itself this boot (#169; hid/calibration reads
   * DIAG). It joins the Gateway's health, pushed on the next tick. A read that lands after the
   * link went is dropped: it may describe another board.
   */
  gatewayRecovered(recovery: GatewayRecovery): void {
    if (!isLinkUp(this.link.deviceStatus().state)) return
    this.onEvents(this.gateway.recovered(recovery, Date.now()))
  }

  /**
   * The release the Gateway's USB side reports in HELLO_ACK (#173; hid/calibration reads it once per
   * connect), for the Firmware sheet. A read that lands after the link went is dropped.
   */
  gatewayUsbFirmware(fw: FirmwareVersion | undefined): void {
    if (!isLinkUp(this.link.deviceStatus().state)) return
    this.cockpit.firmwareChanged({ usb: fw })
  }

  /** Update drives mounted while the link is down changed (#173; update's drive watch). */
  gatewayUsbDrives(count: number): void {
    this.cockpit.firmwareChanged({ usbDrives: count })
  }

  /**
   * The saved releases changed: the one the Firmware sheet compares with (#173; releases'
   * `target()`), and those a board can be set to by hand (#177; `installable()`).
   */
  releaseChanged(release: ReleaseTarget | undefined, saved: SavedReleases): void {
    this.cockpit.firmwareChanged({ release, saved })
  }

  /**
   * Ask PanelBridge for the full node roster (inject the request export to the serial): the poll,
   * its re-ask and the seed on connect. A reply still arriving is kept (NodeRoster.beginBurst, M2).
   */
  requestNodes(): void {
    if (!canRequestRoster(this.link.attached, this.link.deviceStatus().state)) return
    const now = Date.now()
    this.roster.beginBurst(now)
    this.gateway.asked(now)
    this.link.write(Buffer.from(nodeRosterRequest()))
  }

  // ── node lines (gateway NodeLineSink) ─────────────────────────────────────

  cleanLine(raw: string): string {
    return cleanNodeLine(raw)
  }

  /** One line from the Gateway's line tap. True for a node line: tapped here, not a command. */
  nodeLine(identifier: string, arg: string, line: string, t: number): boolean {
    // Node-status messages are tapped to the roster, not logged as panel commands.
    if (identifier === NODE_MSG || identifier === NODE_END_MSG) {
      this.log('node', `${identifier} ${arg}`.trim())
      this.roster.applyMessage(identifier, arg, t)
      const short = this.roster.takeIncompleteReply()
      if (short) {
        // A line of the reply was lost: its absences were not reconciled (#132). Debug only.
        this.log(
          'node',
          `roster reply incomplete: ${short.received} of ${short.expected} rows; absences not reconciled`
        )
      }
      const legacy = this.roster.legacyBridge()
      if (!this.legacyNodesWarned && legacy !== undefined) {
        // Every older row is dropped (and its END ignored, M3): say why the Cockpit is empty, once.
        this.legacyNodesWarned = true
        this.raise(
          'NODES',
          `Gateway firmware too old: it sends node status v${legacy}; this client needs v${SUPPORTED_NODE_PROTO} — update the Gateway firmware`
        )
      }
      this.statusLine(identifier, line, t)
      this.gatewayLine(identifier, arg, line, t)
      if (identifier === NODE_END_MSG) this.rosterEnded = true
      return true
    }
    if (identifier === NODE_TELEM_MSG) {
      // Node telemetry (~1/s per PDU) likewise: tapped, never logged as a panel command.
      this.telemetry(arg, t, line)
      return true
    }
    return false
  }

  /**
   * Any node-status line answers the roster request; the Gateway's own row (node 0) is its health.
   * That row stays out of the cockpit model (node-model); this is where it is shown instead (#94).
   */
  private gatewayLine(identifier: string, arg: string, raw: string, t: number): void {
    this.onEvents(this.gateway.answered(raw, t))
    if (identifier !== NODE_MSG) return
    const n = parseNodeStatus(arg.trim())
    if (n?.nodeId === BRIDGE_NODE_ID) this.onEvents(this.gateway.report(withFaultInfo(n), raw, t))
  }

  private raise(tag: string, message: string): void {
    for (const cb of this.errorCbs) cb(tag, message)
  }

  /** New session: telemetry and first-seen times start over; the mapping persists. */
  reset(): void {
    this.telem.reset()
    this.events.reset()
    this.wasPresent.clear()
    this.telemPushedAt = 0
    this.modelDirty = true
  }

  /** One `_NODE_TELEM` argument. Malformed lines are dropped, like `_NODE_STATUS`. */
  telemetry(arg: string, now = Date.now(), line = ''): void {
    const t = parseNodeTelem(arg.trim())
    if (!t) return
    this.telem.apply(t, now)
    this.eventLine = { at: now }
    this.report(this.events.telemetry(t, line, now))
    this.eventLine = undefined
  }

  /** After a `_NODE_STATUS` / `_NODE_STATUS_END` line reached the roster: what it changed. */
  statusLine(identifier: string, line: string, now = Date.now()): void {
    const roster = this.roster.snapshot().map(withFaultInfo)
    this.eventLine = { at: now }
    this.report(this.events.status(roster, identifier, line, now))
    this.eventLine = undefined
  }

  /** The model with the current line applied, for the event log's "new" (built once per line). */
  private eventModel(): NodeModel {
    const line = this.eventLine
    if (!line) return this.model(Date.now())
    return (line.model ??= this.model(line.at))
  }

  private report(events: LogEventInput[]): void {
    if (events.length) this.onEvents(events)
  }

  /** The effective mapping, rebuilt only when the mapping file changes — names for every event. */
  private mapped(): Map<number, MappedNode> {
    const f = this.mapping()
    if (this.mappedFor !== f) {
      this.mappedCache = effectiveMapping(this.defaults, f)
      this.mappedFor = f
    }
    return this.mappedCache
  }

  /**
   * The link's tick. Takes the PDU pages at most once per NODE_TELEM_PUSH_MS (the Cockpit snapshot
   * and the model follow them), and pushes the model on change.
   */
  flush(rosterChanged: boolean, now = Date.now()): void {
    let changed = rosterChanged || this.modelDirty
    let pages = false
    if (now - this.telemPushedAt >= NODE_TELEM_PUSH_MS && this.telem.takeChanged(now)) {
      this.telemPushedAt = now
      // The Cockpit's snapshot follows the pages; the renderer reads them only through it (R3.4d:
      // the `nodes:telemetry` push it no longer listened to is gone).
      this.cockpit.telemetryPushed(this.telem.snapshot(now))
      changed = pages = true
    }
    // Pages are a report too (X2): a board online by them alone comes and goes like one the
    // roster lists — its last seen, and its online / offline rows (D8 / S5).
    if (rosterChanged || pages) this.busTransitions(now)
    if (changed) {
      this.recordReportedKinds(now)
      const model = this.pushModel(now)
      if (rosterChanged || pages) this.report(this.events.pagesOnline(model.nodes, now))
    }
  }

  /**
   * What each board said it is (its NODE_KIND, or PDU pages) is stored on its entry when it is in
   * your cockpit, so it still reads as that while offline (S1 bug 3). Writes only on a change.
   */
  private recordReportedKinds(now: number): void {
    const rows = new Map(this.roster.snapshot().map((n) => [n.nodeId, n.nodeKind]))
    const pages = this.telem.snapshot(now).filter((t) => t.isPdu)
    const ids = new Set([...rows.keys(), ...pages.map((t) => t.nodeId)])
    const reported: [number, NodeKind][] = []
    for (const id of ids) {
      const pduTelemetry = pages.some((t) => t.nodeId === id)
      const k = identityOf({ reported: rows.get(id), pduTelemetry })
      if (isAdoptableKind(k)) reported.push([id, k])
    }
    if (reported.length) this.store.persist(recordKinds(this.mapping(), this.defaults, reported))
  }

  /**
   * The link is closing (unplug, Disconnect, app quit): every board still on the bus was last seen
   * now (#93). Called before the roster and this hub are reset.
   */
  linkClosed(now = Date.now()): void {
    if (!this.wasPresent.size) return
    this.store.persist(
      markSeen(this.mapping(), this.defaults, this.wasPresent, new Date(now).toISOString())
    )
    this.wasPresent.clear()
  }

  /** Everything the renderer needs to rehydrate after a reload. */
  snapshot(now = Date.now()): NodeSnapshot {
    return { model: this.model(now), telemetry: this.telem.snapshot(now) }
  }

  setMapping(nodeId: number, patch: MappingPatch): NodeMappingResult {
    return this.update((f) => setNodeMapping(f, this.defaults, nodeId, patch, this.kindOf))
  }

  adopt(nodeId: number, spec: AdoptSpec): NodeMappingResult {
    return this.update((f) => adoptNode(f, this.defaults, nodeId, spec, this.kindOf))
  }

  /**
   * "Add all" (R3.2b, the Adopt dialog's loop until then): adopt each board in turn, as one adopt
   * each — every one pushes the model as it lands — stopping at the first refusal. A second call
   * while one runs is ignored (R6).
   */
  addAll(bulk: AdoptRequest[]): Promise<NodeBatchResult> {
    return this.sequences.addAll(bulk, (nodeId, spec) => this.adopt(nodeId, spec))
  }

  /**
   * "Un-hide" / "Un-hide all" (R3.2b, Settings' loop until then): one un-hide each, every board
   * tried, the ones refused listed (N4). A second call while one runs is ignored (R6).
   */
  unhide(ids: number[]): Promise<NodeBatchResult> {
    return this.sequences.unhide(ids, (nodeId, on) => this.hide(nodeId, on))
  }

  /** One registry board back to its NODE_IDS.md defaults. */
  resetBoard(nodeId: number): NodeMappingResult {
    return this.update((f) => resetNode(f, this.defaults, nodeId))
  }

  /**
   * Remove a board from your cockpit (#93). Offline only (offline-actions.ts canForget): refused
   * while it is online, sends fresh PDU pages, or before the roster says whether it is on the bus.
   * Then the Gateway is asked to forget it too (#188), so a dead board stops holding its warning.
   */
  forget(nodeId: number, now = Date.now()): NodeMappingResult {
    const refused = this.refusal(canForget(this.offlineSignals(nodeId, now)), 'forgotten')
    if (refused) return refused
    const result = this.update((f) => forgetNode(f, this.defaults, nodeId, this.kindOf))
    if (result.ok) this.requestForget(nodeId)
    return result
  }

  /**
   * Ask PanelBridge to forget a board. Best effort: it sends no ack, so with the link down, or while
   * the Gateway flashes (it drops the bytes), the forget stays local, with no queue and no retry.
   * The roster it sends unasked is taken like its boot one, so this is no roster request.
   */
  private requestForget(nodeId: number): void {
    if (!canRequestRoster(this.link.attached, this.link.deviceStatus().state)) return
    this.link.write(Buffer.from(nodeForgetRequest(nodeId)))
  }

  /**
   * What the offline-only rule reads for a board, as the footer reads it from the snapshot: its
   * availability by the model's one rule, and whether fresh PDU pages say it is live.
   */
  private offlineSignals(nodeId: number, now: number): OfflineSignals {
    const { availability } = availabilityOf(this.signals(now)(nodeId))
    return { availability }
  }

  /** What the one availability rule reads for each board, as it stands now. */
  private signals(now: number): (nodeId: number) => AvailabilitySignals {
    const rows = new Map(this.rosterRows().map((n) => [n.nodeId, n]))
    const pages = new Map(this.telem.snapshot(now).map((t) => [t.nodeId, t]))
    const seen = this.roster.seenInfo()
    const rosterComplete = this.rosterCompleteAt() !== undefined
    return (nodeId) => ({
      status: rows.get(nodeId),
      seen: seen.get(nodeId),
      rosterComplete,
      telemetry: pages.get(nodeId),
      now
    })
  }

  /**
   * The boards on the bus now by the one availability rule (X2): listed present by the roster, or
   * online by their PDU pages. The bridge's own row is the link, not a board.
   */
  private onBusIds(now: number): Set<number> {
    const of = this.signals(now)
    const ids = new Set([
      ...this.roster.snapshot().map((n) => n.nodeId),
      ...this.telem.snapshot(now).map((t) => t.nodeId)
    ])
    ids.delete(BRIDGE_NODE_ID)
    return new Set([...ids].filter((id) => availabilityOf(of(id)).availability === 'online'))
  }

  private refusal(gate: OfflineGate, what: 'hidden' | 'forgotten'): NodeMappingResult | undefined {
    return gate.ok ? undefined : { ok: false, error: offlineRefusal(gate.why, what) }
  }

  /** The stored mapping and the registry defaults it applies to — for config export / import. */
  mappingFile(): NodeMappingFile {
    return this.mapping()
  }

  registryDefaults(): Map<number, NodeDefaults> {
    return this.defaults
  }

  /**
   * Config import (C2/M10): save this whole mapping — the import's staged result, which
   * ConfigTransfer builds with importMapping over mappingFile() and onlineIds(), or, when a later
   * section of the import fails, the mapping from before it (the rollback). Same save path and
   * read-only guard as any edit: nothing is adopted in memory unless it reached the disk. A save
   * that fails answers with its reason alone (`permission denied in <folder>`): the import names
   * the section itself ("Node mapping could not be saved (…)").
   */
  replaceMapping(file: NodeMappingFile): NodeMappingResult {
    return this.update(
      () => file,
      (err) => (err instanceof MappingSaveError ? err.reason : err.message)
    )
  }

  /** NODE_IDs present in the roster now (the bridge's own row excluded). */
  onlineIds(): number[] {
    return this.roster
      .snapshot()
      .filter((n) => n.present && n.nodeId !== BRIDGE_NODE_ID)
      .map((n) => n.nodeId)
  }

  resetAll(opts?: ResetOptions): NodeMappingResult {
    return this.update((f) => resetMapping(f, this.defaults, opts))
  }

  /** What `resetAll` would change, for the review shown before it runs. */
  previewReset(): ResetPreview {
    return resetPreview(this.defaults, this.mapping())
  }

  /**
   * What a node is, by the one resolver the model uses (node-kind.ts boardIdentity): its own
   * announcement, then PDU telemetry, then what is stored for a board in your cockpit (the kind it
   * reported before, else the registry's). undefined = nothing solid yet — the model's 'panel' for
   * a new node is a display default, never knowledge.
   */
  private readonly kindOf = (nodeId: number, now = Date.now()): NodeIdentity | undefined =>
    boardIdentity(this.mapped(), nodeId, {
      reported: this.roster.snapshot().find((n) => n.nodeId === nodeId)?.nodeKind,
      pduTelemetry: this.telem.snapshot(now).some((t) => t.nodeId === nodeId && t.isPdu)
    })

  /** The bundled NODE_IDS registry, PanelBridge included, and where it came from. */
  registry(): NodeRegistryInfo {
    const nodes = Object.entries(NODE_NAMES)
      .map(([k, v]): NodeRegistryInfo['nodes'][number] => {
        const nodeId = Number(k)
        const kind = this.defaults.get(nodeId)?.kind ?? 'bridge'
        return { nodeId, name: v.name, console: v.console, kind }
      })
      .sort((a, b) => a.nodeId - b.nodeId)
    return { ...NODE_REGISTRY_SOURCE, nodes }
  }

  /** Hide until it reports again: offline only, like Forget (canHide). Un-hiding always works. */
  hide(nodeId: number, on: boolean, now = Date.now()): NodeMappingResult {
    if (on === true) {
      const refused = this.refusal(canHide(this.offlineSignals(nodeId, now)), 'hidden')
      if (refused) return refused
    }
    return this.update((f) => setHidden(f, this.defaults, nodeId, on))
  }

  /**
   * The roster as the boards are judged by: none while the cockpit side doesn't respond (#187) —
   * the Gateway can't see the bus, so every board is unknown, never offline.
   */
  private rosterRows(): NodeStatus[] {
    return this.cockpitSilent ? [] : this.roster.snapshot()
  }

  private rosterCompleteAt(): number | undefined {
    return this.cockpitSilent ? undefined : this.roster.rosterCompleteAt()
  }

  /** The model as it stands, stamped with the rev of the last push (a newer push has a higher one). */
  private model(now: number): NodeModel {
    const model = buildNodeModel({
      roster: this.rosterRows().map(withFaultInfo),
      seen: this.roster.seenInfo(),
      rosterCompleteAt: this.rosterCompleteAt(),
      telemetry: this.telem.snapshot(now),
      defaults: this.defaults,
      file: this.mapping(),
      now
    })
    return { ...model, rev: this.modelRev }
  }

  private pushModel(now = Date.now()): NodeModel {
    this.modelRev++
    const model = this.model(now)
    this.modelDirty = false
    this.cockpit.modelPushed(model) // just ahead of the push it mirrors
    this.emit('nodes:model', model)
    return model
  }

  /**
   * What a change on the bus means for the saved mapping — the roster's, or a board's PDU pages
   * (one availability rule, onBusIds):
   * - a board that came (back) online is no longer hidden, and it was seen now — that is how a
   *   registry board joins your cockpit the first time it reports;
   * - a board that dropped off was last seen now.
   * Only transitions count: a board the bridge still lists (within its 3 s heartbeat timeout, or
   * about to be removed) stays hidden through later polls, and steady polls write nothing.
   */
  private busTransitions(now: number): void {
    const present = this.onBusIds(now)
    const came = [...present].filter((id) => !this.wasPresent.has(id))
    const went = [...this.wasPresent].filter((id) => !present.has(id))
    this.wasPresent = present
    if (!came.length && !went.length) return
    const at = new Date(now).toISOString()
    this.store.persist(
      markSeen(clearReportedHidden(this.mapping(), came), this.defaults, [...came, ...went], at)
    )
  }

  /**
   * Apply one mapping change, persist it, and push the new model straight away. A refused change
   * answers with `why` of its error: the message, ready to show, unless the caller words it.
   */
  private update(
    fn: (f: NodeMappingFile) => NodeMappingFile,
    why: (err: MappingError | MappingSaveError) => string = (err) => err.message
  ): NodeMappingResult {
    const before = this.mapping()
    let next: NodeMappingFile
    try {
      next = fn(before)
      this.store.save(next)
    } catch (err) {
      if (err instanceof MappingError || err instanceof MappingSaveError) {
        return { ok: false, error: why(err) }
      }
      throw err
    }
    // A board now in your cockpit has no "seen new" record: forgotten later, it is new again (C4).
    if (next !== before) this.events.cockpitChanged()
    // A no-op change (forget an unmapped id, hide a hidden node) writes and pushes nothing.
    return { ok: true, model: next === before ? this.model(Date.now()) : this.pushModel() }
  }
}

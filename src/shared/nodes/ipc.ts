// Nodes topic contract (arch-phase0-v2 §2.3): the CAN node roster, PDU telemetry, the node mapping
// and the PSU limits the Cockpit draws against. Imported by main, preload and the renderer.
import type { TELEM_PAGES } from '../firmware'
import type { FirmwareVersion } from '../gateway/ipc'
import type { InstallChoice } from '../releases/ipc'
import { DASH } from '../format'

export interface NodeStatus {
  nodeId: number // 0 = the bridge's own row (v3), 1..MAX_NODE_ID CAN nodes
  present: boolean
  boff: boolean // CAN bus-off
  epvf: boolean // CAN error-passive
  uptimeSec: number // wraps ~18 h
  rxCount: number // node-accepted CAN RX count
  tec: number // transmit error counter (esr low byte)
  rec: number // receive error counter (esr high byte)
  // HEALTH_n telemetry (proto v2). Uncalibrated internal MCU sensor — die temp, not ambient.
  dieTempC: number | null // whole °C; null = not yet seen (DIE_TEMP_UNAVAILABLE, 0x80 on the wire)
  overheat: boolean // hFlags bit0 (opt-in firmware trip; usually false)
  degraded: boolean // hFlags bit1 — a registered FaultSource reports non-NONE (rendered by #40, parsed here)
  faultId: number // fault code, 0 = none; label via NODE_FAULT_CODES (node-status.generated.ts), render #40
  /** NODE_KIND as the board reports it (v3); 0 = not reported yet (or pre-#344 firmware). Kept raw: an
   * unknown future value passes through and is never adoptable. */
  nodeKind: number
  /** Firmware release the board reported in READY_n (v4); 0.0.0 = not reported (no READY since the
   * bridge booted, or an empty READY from older firmware). A board with no row is no data, not "not
   * reported". The node-0 row carries the bridge's own build. Shown by #171. */
  fwMajor: number
  fwMinor: number
  fwPatch: number
  /** Bootloader protocol version (v4, #365); 0 = no bootloader / not reported. Kept raw. */
  bootloader: number
  /** NODE_BOOT_STATE_APP (0) = the app is running; else the bootloader's BootState, with
   * NODE_BOOT_STATE_UPDATING (0x80) while update traffic flows (v4, #365). Kept raw. */
  bootState: number
  // Fault-dictionary enrichment — filled in main from NODE_FAULT_CODES; undefined when healthy or an
  // unknown/reserved id (the decoder passes any faultId through). main falls back to
  // `Unknown fault (0xNN)` (#183, #190).
  faultAbbr?: string
  faultLabel?: string
  faultDesc?: string
}

/** When a node was first seen and, while it is offline, when and how it went offline. */
export interface NodeSeen {
  firstSeenAt: number
  /**
   * Set while its roster row says present: when it last came online — its first present row, or
   * the first one after an absent one (S6: a new board's identify grace counts from here).
   */
  onlineSince?: number
  /** When its latest status row arrived while it was present — what "updated N s ago" counts from. */
  reportedAt?: number
  /** Set while offline: when the client learned of it. */
  offlineAt?: number
  /**
   * 'delta' = a live `_NODE_STATUS` pushed on the transition (arrives ~3 s after the node goes
   * silent, the bridge's heartbeat timeout). 'roster' = found by a roster reply, so the real
   * transition happened up to one poll earlier.
   */
  offlineVia?: 'delta' | 'roster'
}

/**
 * A node's type once something solid says so. 'bridge' = a SimGateway/PanelBridge board; 'other' =
 * a kind this client doesn't know (a newer firmware's). Neither is ever adoptable.
 */
export type NodeIdentity = 'pdu' | 'panel' | 'bridge' | 'other'

export type NodeKind = 'pdu' | 'panel'

/**
 * What node-mapping.json holds for one NODE_ID (v4, sparse): whether it is in your cockpit, the kind
 * the board reported, and only the fields you changed. Absent = the registry's value, so a later
 * NODE_IDS.md (a better default name or console) still reaches a board that left that field alone.
 */
export interface NodeOverride {
  /** Only what you changed: for a registry board, a value equal to NODE_IDS.md is stored as absent. */
  name?: string
  console?: string
  /** Power zone: the PDU NODE_ID feeding this node. null = explicitly none. */
  pduId?: number | null
  /**
   * The kind the board itself reported (its NODE_KIND, or PDU pages), stored when it is added and
   * whenever it reports. Absent = it has not reported since this was stored: a registry board then
   * reads as its registry kind.
   */
  kind?: NodeKind
  /** Replaced / removed board: skip it until it reports again. */
  hidden?: boolean
  /**
   * In your cockpit: the one marker, for a registry board you added and a board you adopted alike.
   * Reset keeps it; only Forget removes it.
   */
  added?: boolean
  /**
   * When it was last on the bus, ISO 8601: written for a board in your cockpit when it comes
   * online, when it drops and when the link closes.
   */
  lastSeen?: string
}

export interface NodeMappingFile {
  version: 4
  nodes: Record<number, NodeOverride>
}

/** Effective defaults for one registry node. */
export interface NodeDefaults {
  name: string
  console: string
  pduId: number | null
  kind: NodeKind
}

/** A node as the client should present it: registry defaults with overrides applied. */
export interface MappedNode {
  nodeId: number
  name: string
  console: string
  pduId: number | null
  kind: NodeKind
  source: 'registry' | 'adopted'
  /** Registry node with a field that differs from NODE_IDS.md (what reset would undo). */
  differs: boolean
  hidden: boolean
  /**
   * In your cockpit: adopted, or a registry board you added. A registry board that was never added
   * is only a dictionary entry — when it reports it waits in New on the bus, pre-filled.
   */
  known: boolean
  lastSeen?: string
}

export type MappingPatch = Partial<Pick<NodeOverride, 'name' | 'console' | 'pduId'>>
export interface AdoptSpec {
  name: string
  console: string
  pduId: number | null
  kind: NodeKind
}

export interface ResetOptions {
  /** Also drop every adopted node: each is "new" again the next time it reports. */
  forgetAdopted?: boolean
}

/** One field a reset would change, ready to show as `node · field  from → to`. */
export interface ResetRow {
  nodeId: number
  /** The node's registry name (what it is called after the reset). */
  node: string
  field: 'name' | 'console' | 'power zone'
  from: string
  to: string
}

/** An adopted node "Also forget adopted nodes" would drop. */
export interface AdoptedRow {
  nodeId: number
  name: string
  console: string
  /** Power zone as shown: the PDU's effective name, or '—'. */
  zone: string
}

export interface ResetPreview {
  rows: ResetRow[]
  /** Registry nodes the reset changes; equals `differingCount`. */
  nodeCount: number
  adopted: AdoptedRow[]
}

/**
 * PDU_RAIL_12V / PDU_RAIL_5V. Averages and the minimum cover the window since this page's
 * previous PERIODIC send (3 s). A flag-change send goes out at once without restarting that
 * window, so the next periodic page still covers the full 3 s.
 */
export interface PduRailPage {
  kind: 'rail'
  page: typeof TELEM_PAGES.PDU_RAIL_12V | typeof TELEM_PAGES.PDU_RAIL_5V
  flags: number // RAIL_FLAG bits
  vAvgMv: number
  vMinMv: number // window minimum
  /** Signed: a small negative value is residual sensor offset. Use displayCurrentMa() to show it. */
  iAvgMa: number
}

/** PDU_STATUS. */
export interface PduStatusPage {
  kind: 'status'
  page: typeof TELEM_PAGES.PDU_STATUS
  flags: number // PDU_FLAG bits
  /** Board NTC temperature, °C at 0.1 resolution; null = the board reports it unavailable. */
  ntcTempC: number | null
  /** 12 V peak current over the same window as the rail averages, after the board's ~100 µs RC filter. */
  i12PeakMa: number
  /** 5 V peak current, same window and filter. */
  i5PeakMa: number
}

/** A page id this build does not know (a newer node type). Kept raw; never decoded. */
export interface UnknownTelemPage {
  kind: 'unknown'
  page: number
  /** Frame bytes 1–7 as 14 hex chars, wire order. */
  body: string
}

export type TelemPageData = PduRailPage | PduStatusPage | UnknownTelemPage
export type NodeTelem = { nodeId: number } & TelemPageData

/** A page as last received, with its age. A stale page keeps its last values for "last known". */
export type TelemPageView<T extends TelemPageData> = T & { ageMs: number; stale: boolean }

export interface NodeTelemSnapshot {
  nodeId: number
  /** Has sent at least one PDU page since the store was reset. */
  isPdu: boolean
  rail12V?: TelemPageView<PduRailPage>
  rail5V?: TelemPageView<PduRailPage>
  status?: TelemPageView<PduStatusPage>
  /** Pages with ids this build does not know, by page id. */
  other: TelemPageView<UnknownTelemPage>[]
  /** At least one page is fresh (≤ TELEM_STALE_MS). */
  live: boolean
}

/** 'unknown' = no complete roster yet and the node has not reported — no data, not a state. */
export type NodeAvailability = 'online' | 'offline' | 'unknown'

export interface NodeModelEntry {
  nodeId: number
  /** Effective name; for a new node its NODE_IDS.md name, else `Node <id>`. */
  name: string
  /** null for a new node. */
  console: string | null
  /**
   * The PDU feeding it: always a PDU in your cockpit (hidden ones included), else null — a link to
   * anything else reads as No power zone (D7). null for a PDU: a PDU is never fed by another one.
   */
  pduId: number | null
  /** For drawing: 'pdu' once identified as one, else 'panel'. Never stored, never a gate. */
  kind: NodeKind
  /**
   * What the node is, from the strongest signal (node-kind.ts identityOf); undefined = not known
   * yet. Adopt, the new-device counts and the event log key on this, never on `kind`.
   */
  identified?: NodeIdentity
  /**
   * 'new' = on the bus but not in your cockpit: a NODE_ID the registry does not know, or a registry
   * board not added yet (#93: it waits in New on the bus, pre-filled from `registry`).
   */
  source: 'registry' | 'adopted' | 'new'
  /**
   * New registry boards: their NODE_IDS.md defaults, to pre-fill the Adopt form once the board has
   * identified itself. Never used to identify it. `pduId` is its default PDU only while that PDU is
   * in your cockpit, else null (D7).
   */
  registry?: { name: string; console: string; pduId: number | null }
  availability: NodeAvailability
  /** While offline this session: when the client learned of it. Absent for `notSeen`. */
  offlineAt?: number
  offlineVia?: 'delta' | 'roster'
  /**
   * A board remembered from an earlier session (#93) that the bridge has not listed since the link
   * opened: offline, but not since any time this session knows — `lastSeenAt` says when it was.
   */
  notSeen?: boolean
  /** When it was last on the bus, from node-mapping.json (any session); absent if never recorded. */
  lastSeenAt?: number
  /** Last roster entry, when the node has ever reported. */
  status?: NodeStatus
  /** When `status` last arrived while the node was present (this session). */
  reportedAt?: number
  /** New nodes: when this session first saw it. Not persisted. */
  firstSeenAt?: number
  /**
   * New nodes on the roster: when they last came online this session (offline → online resets it).
   * The identify grace counts from here (node-model.ts newState, S6). Not persisted.
   */
  onlineSince?: number
  /** Online PDUs: 'none' = status but no fresh telemetry (never, or > TELEM_STALE_MS). */
  readings?: 'live' | 'none'
  /** PDUs: telemetry has arrived at least once since the session started. */
  everHadReadings?: boolean
  /** Registry node with overrides. */
  differs: boolean
}

/** A PDU and most of the nodes it feeds went offline together — one event, not N. */
export interface PduOutage {
  pduId: number
  /** The fed nodes that dropped with it. */
  nodeIds: number[]
  /**
   * Fed nodes in total, for "N of M": the boards it feeds (power-zone.ts fedBy) less the hidden ones
   * and the ones not seen this session — neither could have dropped with it.
   */
  fedCount: number
  at: number
}

/**
 * One hidden node, as Settings › Hidden nodes lists it: what the Cockpit called it. A hidden board
 * is still in your cockpit (X1), so it carries what membership needs: its kind and where it came
 * from — a hidden PDU is still a PDU you can be powered by, a hidden adopted board still one
 * Reset… can forget.
 */
export interface HiddenNode {
  nodeId: number
  /** Effective name: the user's own (renamed or adopted), else the registry's. */
  name: string
  /** Effective console; '' for an adopted node placed nowhere. */
  console: string
  /** Its stored kind: the one it reported, else its registry kind. */
  kind: NodeKind
  source: 'registry' | 'adopted'
  /**
   * The PDU feeding it, when it has a power zone (a PDU in your cockpit): a PDU's Feeds count and
   * Forget unlink hidden boards too (X7).
   */
  pduId?: number
}

export interface NodeModel {
  nodes: NodeModelEntry[]
  outages: PduOutage[]
  /** Registry nodes that differ from their defaults (what "Reset all" changes). */
  differingCount: number
  /** Hidden until they report again — left out of `nodes`, still in your cockpit. */
  hidden: number[]
  /**
   * The same ids with the name and console the Cockpit showed (the hidden nodes are not in `nodes`)
   * and their kind and source. Every board in your cockpit is in `nodes` (source not 'new') or here.
   */
  hiddenNodes: HiddenNode[]
  /**
   * The first complete roster since the session started has arrived. Stays false when PanelBridge
   * never ends a roster reply (node status not built into its firmware): registry nodes then stay
   * 'unknown', since there is no roster to be missing from.
   */
  rosterComplete: boolean
  /**
   * Rises with every `nodes:model` push (C5). A `nodes:get` answer carries the rev of the last push
   * it is at least as new as, so the renderer never lets an older model replace a newer one. Absent
   * only in a model not from main (a test's fixture).
   */
  rev?: number
}

/** Rail limits as printed on a PSU label. Absent = unknown: the Cockpit shows plain totals. */
export interface PsuLimits {
  /** Combined current of all 12 V outputs, A. */
  a12?: number
  /** Combined current of all 5 V outputs, A. */
  a5?: number
  /** Rated output, W. */
  w?: number
}

export type PsuPresetId = 'nx650'

export interface PsuPreset {
  /** Short label for the segmented control. */
  label: string
  /** Full name, shown under the limits. */
  name: string
  limits: PsuLimits
}

export interface PsuSetting {
  mode: 'preset' | 'custom'
  preset: PsuPresetId
  /** Kept while a preset is picked, so switching back to Custom restores what was entered. */
  custom: PsuLimits
}

export const DEFAULT_PSU: PsuSetting = { mode: 'preset', preset: 'nx650', custom: {} }

// Which values a PSU limit accepts (R3.4a). Part of the
// contract because both sides need the same answer: main sanitizes a saved or imported limit with
// it (psu-limits.ts), and the renderer marks a limit field invalid on every keystroke, from the text
// typed since the form mounted, before anything is saved.

/** Largest value accepted for any limit; anything above is a typo, not a desktop PSU. */
export const PSU_LIMIT_MAX = 10000

export const isLimit = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= PSU_LIMIT_MAX

/**
 * Parse one limit as typed. Empty means "unknown" (undefined); anything that is not a positive
 * number up to PSU_LIMIT_MAX is refused (null), so the field can show it and nothing is saved.
 */
export function parsePsuLimit(text: string): number | undefined | null {
  const t = text.trim()
  if (!t) return undefined
  if (!/^\d+(\.\d+)?$/.test(t)) return null
  const n = Number(t)
  return isLimit(n) ? n : null
}

export interface NodeRegistryInfo {
  /** Path in the firmware repo, e.g. Firmware/NODE_IDS.md. */
  file: string
  commit: string
  /** The commit's date, YYYY-MM-DD. */
  date: string
  nodes: { nodeId: number; name: string; console: string; kind: NodeKind | 'bridge' }[]
}

export interface NodeSnapshot {
  model: NodeModel
  telemetry: NodeTelemSnapshot[]
}

/** A mapping change: the new model, or why the input was refused (nothing was written). */
export type NodeMappingResult = { ok: true; model: NodeModel } | { ok: false; error: string }

/** One board for "Add all" (R3.2): the NODE_ID and what to adopt it as. */
export interface AdoptRequest {
  nodeId: number
  spec: AdoptSpec
}

/**
 * Mapping changes run one board at a time ("Add all", "Un-hide all"; R3.2): the NODE_IDs done in
 * order, and — when any was refused — the first one and why, and every refusal in `failed`. Add all
 * stops at its first refusal (the boards after it were not tried); Un-hide all tries every board
 * (N4).
 */
export type NodeBatchResult =
  | { ok: true; done: number[] }
  | {
      ok: false
      done: number[]
      nodeId: number
      error: string
      failed: { nodeId: number; error: string }[]
    }

// ── consoles ────────────────────────────────────────────────────────────────

/** NODE_IDS.md console names, as the mapping stores them. */
export const CONSOLE_OPTIONS = [
  { value: 'Left', label: 'Left console' },
  { value: 'Center', label: 'Instrument panel' },
  { value: 'Right', label: 'Right console' }
] as const

export function consoleLabel(console: string | null): string {
  return CONSOLE_OPTIONS.find((c) => c.value === console)?.label ?? console ?? DASH
}

// ── the Cockpit snapshot (R3.2): built in main, pushed on `cockpit:snapshot` ──
//
// Everything the Cockpit tab decides, decided once in main (nodes/cockpit-snapshot) from the node
// model, the telemetry, the link and the time, and pushed with a revision. The tab keeps only
// presentation: the plan's geometry, wording, the search box and its own view state.

/** How a node reads on the plan. 'unknown' = no complete roster yet and it has not reported. */
export type NodeState = 'on' | 'warn' | 'off' | 'new' | 'unknown'

/** A PDU's pages that are fresh right now. A stale page is not a reading. */
export interface PduReadings {
  rail12V?: PduRailPage
  rail5V?: PduRailPage
  status?: PduStatusPage
}

export interface NodeHealth {
  state: NodeState
  /** Short reason shown on Attention and tile tooltips, e.g. `OFFLINE`, `I2C`, `5V UNDER-V`. */
  flag?: string
}

/** Everything the tab needs about one node, computed once per push. */
export interface NodeView {
  entry: NodeModelEntry
  health: NodeHealth
  /** PDUs: fresh pages only. */
  readings: PduReadings
  /** PDUs: online but no fresh telemetry. */
  noReadings: boolean
  /** Its firmware release (#171): a version, not reported (its row reads 0.0.0), or no row. */
  firmware: BoardFirmware
}

/** A board's firmware as main judges it (#171). */
export interface BoardFirmware {
  /** null: not reported (0.0.0) or no row; `notReported` tells them apart. */
  version: FirmwareVersion | null
  /** Its row reads 0.0.0. Unset for a reported version and for a board with no row. */
  notReported?: true
  /**
   * It runs another major than the Gateway (neither side 0.0.0): reflash it. Never while its
   * bootloader holds it (`boot`): the row still carries the old app's version.
   */
  mismatch?: { board: number; gateway: number }
  /** Its bootloader holds it (#175, the row's BOOT_STATE): the app is invalid, or kept restarting. */
  boot?: BootTrouble
  /** It runs with no bootloader (#175's rule), so only a programmer updates it. */
  noBootloader?: true
}

/** Why a board's bootloader holds it (#175): its app is invalid, or it kept restarting. */
export type BootTrouble = 'needs-firmware' | 'wont-start'

/** A board only a programmer updates: the Firmware sheet's line, and what blocks a board's update. */
export const NO_BOOTLOADER = 'no bootloader — update it with a programmer'

export interface AttentionItem {
  key: string
  nodeId: number
  name: string
  state: NodeState
  flag: string
  /** A PDU outage: one item for the PDU and every node that dropped with it. */
  outage?: PduOutage
  /** A new board on the bus that can't be adopted (#93): its cog opens the Adopt dialog. */
  stray?: boolean
  /**
   * Its bootloader holds it (#175): *Needs firmware* / *Won't start*. Its cog opens the Firmware
   * sheet on *Needs attention*.
   */
  firmware?: true
}

/** A new board that can't be adopted, and what Attention says about it (strayNew). */
export interface StrayItem {
  nodeId: number
  flag: string
}

export interface HealthBand {
  online: number
  /**
   * Your cockpit's boards (registry + adopted, PDUs included), plus new boards on the bus that
   * can't be adopted — those are active and a warning (#93). New boards waiting for Adopt are not
   * counted.
   */
  total: number
  warn: number
  off: number
  /** No complete roster yet and not reported: no data, so neither online nor offline. */
  unknown: number
  /** Summed over PDUs with fresh readings. null = no PDU has any. */
  amps12: number | null
  amps5: number | null
  watts12: number | null
  watts: number | null
  /** PDUs on the plan that have no fresh readings (offline or none). */
  pdusWithout: number
  pdusWith: number
  /** Lowest 5 V rail average and the PDU it is on. */
  low5?: { volts: number; nodeId: number; name: string }
  /** Highest TEC / REC among online nodes. */
  worstCan?: { tec: number; rec: number; nodeId: number; name: string }
  busOff: number
  /** The first board that is bus-off (lowest NODE_ID): the CAN card names it before any count. */
  busOffBoard?: { nodeId: number; name: string }
  hottest?: { tempC: number; nodeId: number; name: string; level: 'ok' | 'warn' | 'crit' }
}

/** The health band: the counts and totals, and what the CAN errors card says. */
export interface CockpitBand {
  band: HealthBand
  /** The CAN card's value: the worse of TEC and REC (REC only when it is higher). */
  canValue?: { counter: 'TEC' | 'REC'; value: number }
  /** The CAN card's sub-line. */
  canSub: string
  /** Who the CAN card's "worst" is, for its tooltip; undefined when it names no board. */
  canWorst?: string
  /** Highest total W the client computed this session. */
  peakW: number
}

/** Cockpit › Attention. Items only while the link is up. */
export interface CockpitAttention {
  /** The Gateway's own problem (#94): first, taking one of the shown slots. */
  gateway?: { flag: string; state: 'off' | 'warn' }
  /**
   * The Gateway's cockpit side doesn't respond (#187): its Firmware item, in place of the Gateway's
   * own, taking a shown slot; its cog opens the Firmware sheet on *Needs attention*.
   */
  cockpitSide?: { flag: string }
  /** Every item, most severe first (without the Gateway's). */
  items: AttentionItem[]
  /** The items that fit before "+N more". */
  shown: AttentionItem[]
  /** Items in all, the Gateway's included. */
  count: number
  /** How many did not fit. */
  more: number
  /** "New on the bus · N": new boards that identified as something adoptable. */
  newCount: number
}

/** Plan console: `Left` / `Center` / `Right` in NODE_IDS.md; anything else lands on the panel. */
export type ConsoleKey = 'L' | 'C' | 'R'

/** A PDU group's header on the plan. */
export interface PlanGroupHead {
  /** The PDU is offline: OFFLINE is its only flag. */
  off: boolean
  /** Its flags, most important first (the header shows the first, the tooltip all). */
  flags: string[]
  /** Online without fresh telemetry. */
  noReadings: boolean
  /** A rail's average, while it has one to show; `alert` when the PDU flags that rail. */
  rail12V?: { mv: number; alert: boolean }
  rail5V?: { mv: number; alert: boolean }
}

/** One power zone on a console: a PDU and the panels it feeds, or the panels with no zone. */
export interface PlanZone {
  key: string
  /** The PDU heading this group; null = nodes with no power zone on this console. */
  pdu: NodeView | null
  head?: PlanGroupHead
  members: NodeView[]
  outage?: PduOutage
}

export interface PlanConsole {
  key: ConsoleKey
  zones: PlanZone[]
  /** The console's PDUs in plan order: one feed line each, `true` while it raises a rail flag. */
  feeds: boolean[]
}

/** A footer button: shown, and when it can't be used, why (its tooltip). */
export interface BoardAction {
  disabled: boolean
  tip: string
}

/** The footer every board panel shares (#93), besides Save. */
export interface BoardActions {
  /** Registry boards only: back to the NODE_IDS.md name, console and power zone. */
  reset?: BoardAction
  forget: BoardAction
  hide: BoardAction
  /** The line under the footer: what Forget and Hide do here, or why they can't. */
  note: string
}

export interface FaultBox {
  tone: 'warn' | 'err' | 'new'
  title: string
  text: string
}

export interface Row {
  k: string
  v: string
}

export interface RailRow {
  rail: '12 V' | '5 V'
  avg: string
  min: string
  amps: string
  peak: string
  /** Client-computed V × A; '' when there is nothing to compute. */
  watts: string
  flagged: boolean
}

/**
 * A panel group's power zone, resolved once in main (D7, cockpit-snapshot/members.ts resolveZone)
 * and read by every surface: the plan, Powered by, Adopt, Connected nodes and the zone pickers. A
 * zone is only ever a PDU in your cockpit: `active` on the plan, `hidden` until it reports again
 * (the board then sits in its console's No power zone on the plan, but keeps the link), else
 * `none`. `label` is how every surface names it: `PDU_Right`, or `PDU_Right (hidden)`.
 */
export type PowerZone =
  | { status: 'none' }
  | { status: 'active' | 'hidden'; pduId: number; name: string; label: string }

/** One board a PDU feeds, as its Feeds tab lists it. */
export interface FedBoard {
  nodeId: number
  name: string
  /** Its flag, else online / no status yet; `hidden until it reports again` for a hidden one. */
  detail: string
  /** Hidden until it reports again: listed, but it has no panel to open. */
  hidden: boolean
}

/** One board's side panel: what it says and offers. Only a board in your cockpit has one (D6). */
export interface BoardPanel {
  /** The boxes at the top of the Status tab, stacked. */
  faults: FaultBox[]
  actions: BoardActions
  /**
   * The Status tab's Firmware section (#171): the release it reports, or why there is none, and
   * its Firmware sheet row (#175: the chip and the note), and *No bootloader* (its box: offline
   * with a version it last reported, too).
   */
  firmware: {
    installed: string
    hint?: string
    row?: FirmwareRow
    noBootloader?: true
    /** The Settings tab's manual install (#177); absent for a board with no bootloader. */
    manual?: ManualInstall
  }
  /** Panel groups: "Reported by the node". */
  status?: Row[]
  /** Panel groups: its power zone, as resolved (D7). */
  zone?: PowerZone
  /** PDUs: "Rails · live". */
  rails?: RailRow[]
  /** PDUs: "Board status". */
  board?: Row[]
  /** PDUs: the boards in your cockpit it feeds, hidden ones included (X7), each with its state. */
  feeds?: FedBoard[]
  /** PDUs: the other PDUs in your cockpit on its console. */
  sharedWith?: string[]
}

/**
 * What *Install version…* offers a board or a Gateway side (#177), and why nothing can be installed
 * now.
 */
export interface ManualInstall {
  /** The saved releases with an image for it, newest first, and those too new for this client. */
  versions: InstallChoice[]
  blocked?: InstallBlock
  /**
   * The Gateway's USB side: saved versions up to this one aren't listed, since this client couldn't
   * find the Gateway after installing them. Absent when none was left out.
   */
  lostUpTo?: string
}

/** Why *Install version…* is disabled (#177). */
export type InstallBlock =
  /** The Gateway isn't connected. */
  | 'link'
  /** The Gateway answers, its cockpit side doesn't: neither it nor a board can be reached. */
  | 'cockpit-silent'
  | 'offline'
  /** It hasn't reported its firmware version. */
  | 'not-reported'
  /** An update runs, or the Gateway still finishes one. */
  | 'updating'
  /** No saved release has an image for it. */
  | 'no-image'
  /** Every other saved version was left out for `lostUpTo`, which says so. */
  | 'none-findable'
  /** No other version is saved for it than the one left out, or only ones too new for this client. */
  | 'only-installed'

/**
 * The power zones a panel can be given: only PDUs in your cockpit (D7), a hidden one labelled
 * `(hidden)`. `options[console][current]` is the Power zone list for a panel on `console` whose
 * zone is `current` ('' = none). Changing the console clears the zone (N9): the user picks one.
 */
export interface ZoneChoices {
  options: Record<string, Record<string, { value: number; label: string }[]>>
}

/**
 * Where clicking a board goes (D6), decided in main from the one membership: its side panel while
 * it is in your cockpit (hidden ones included), else the Adopt dialog on that NODE_ID — a board
 * outside your cockpit never gets a board panel.
 */
export type BoardOpens = 'panel' | 'adopt'

/** What the Adopt dialog can say about a new NODE_ID: only what it has reported. */
export interface Evidence {
  /** What it identified as, and from which signal; or that it hasn't yet. */
  detected: string
  reporting: string
  registry: string
}

export interface AdoptForm {
  name: string
  console: string
  /** Panels only. '' = not chosen yet; null = None (no PDU feeds it). */
  pduId: number | null | ''
}

export type AdoptBadge = 'PDU' | 'PANEL GROUP' | 'IDENTIFYING' | 'BRIDGE' | 'UNKNOWN TYPE'

/** One row of the Adopt dialog's queue. */
export interface AdoptRow {
  view: NodeView
  /** Set only when it can be adopted: what it identified as. */
  kind?: NodeKind
  badge: AdoptBadge
  /** Why it can't be adopted (yet), shown in place of the form. */
  note?: string
  evidence: Evidence
  /** The same, once it has dropped off the bus (the dialog keeps it listed, offline). */
  goneEvidence: Evidence
  /** Where the form starts: the NODE_IDS.md pre-fill, or blank. */
  prefill: AdoptForm
  /**
   * "Add all" (registry panel groups only): the power zone an untouched form is added with — its
   * default PDU only when that PDU is in your cockpit, else None.
   */
  addAllPduId?: number | null
}

// ── Overview, Connection and Settings (R3.2b): each surface's own reading of the same picture ──

/** The Overview's Cockpit tile. */
export interface CockpitTile {
  value: string
  sub: string
  /** Worst state among known nodes, drawn as its symbol before the value. Healthy = none. */
  symbol?: 'off' | 'warn'
  /** ok = all up and healthy; issue = something offline or warning; none = no live status. */
  tone: 'ok' | 'issue' | 'none'
}

/** The Overview's Attention banner. */
export interface AttentionSummary {
  /** `8 nodes need attention` */
  head: string
  /** `3 offline (Left_Oxygen, Right_TACAN, Center_Clock) · 5 warnings` */
  detail: string
}

/** The Overview's new-devices notice: what waits to be adopted, by kind. */
export interface NewDevices {
  count: number
  panels: number
  pdus: number
  /** Of them, boards in NODE_IDS.md waiting to be added (#93: pre-filled in New on the bus). */
  registry: number
}

/** What the Overview shows about your cockpit. */
export interface OverviewSummary {
  tile: CockpitTile
  /** While the link is up and a board reports a problem; the Settings toggle is the renderer's. */
  banner: AttentionSummary | null
  /** null = nothing to show, including while the link is down. */
  newDevices: NewDevices | null
  /** The firmware banner (#173): null while nothing is behind the release, or the link is down. */
  firmware: FirmwareBanner | null
}

// ── firmware (#173) ──────────────────────────────────────────────────────────

/**
 * A Firmware sheet row against the release (#173), first match in this order (`fwInfo`):
 * - `off`: offline; `version` is what it last reported, if anything;
 * - `needs-firmware` / `wont-start` (#175): its bootloader holds it — the app is invalid (an update
 *   didn't finish), or it kept restarting (`APP_UNSTABLE`); never while update traffic flows;
 * - `not-reported`: link down, no row yet, or its row reads 0.0.0 (`notReported`);
 * - `manual`: no bootloader (#175's rule: `bootloader` 00 on a row that reports a version);
 * - `mismatch`: another major than the Gateway (#171);
 * - `no-release`: nothing saved on this computer to compare with;
 * - `custom`: the release has no image for it;
 * - `update` / `newer` / `ok`: older than, newer than or the same as the release.
 * The Gateway's USB side also reads `in-drive`: no port, but an update drive is mounted (an
 * interrupted copy, or BOOTSEL held): *Update* finishes it (#173).
 * Its cockpit side (#187), before all of these: `updating` while its update runs, and
 * `not-responding` when the Gateway answers but its cockpit side sends nothing (*Retry the
 * update*). Every board reads `paused` while the cockpit side updates.
 */
export type FirmwareStatus =
  | 'updating'
  | 'paused'
  | 'not-responding'
  | 'in-drive'
  | 'off'
  | 'needs-firmware'
  | 'wont-start'
  | 'not-reported'
  | 'manual'
  | 'mismatch'
  | 'no-release'
  | 'custom'
  | 'update'
  | 'newer'
  | 'ok'

/**
 * Each status's chip, wherever it shows: the Firmware sheet, a board's panel, the update dialog
 * (#177) and Attention. `no-release` has none.
 */
export const FIRMWARE_CHIP: Record<
  Exclude<FirmwareStatus, 'no-release'>,
  { text: string; tone: 'upd' | 'mute' | 'err' | 'warn' | 'ok' }
> = {
  updating: { text: 'UPDATING', tone: 'upd' },
  paused: { text: 'PAUSED', tone: 'mute' },
  'not-responding': { text: 'NOT RESPONDING', tone: 'err' },
  'in-drive': { text: 'IN UPDATE DRIVE', tone: 'warn' },
  off: { text: 'OFFLINE', tone: 'mute' },
  'needs-firmware': { text: 'NEEDS FIRMWARE', tone: 'err' },
  'wont-start': { text: 'WON’T START', tone: 'err' },
  'not-reported': { text: 'NOT REPORTED', tone: 'mute' },
  manual: { text: 'MANUAL UPDATE ONLY', tone: 'warn' },
  mismatch: { text: 'MAJOR MISMATCH', tone: 'warn' },
  custom: { text: 'CUSTOM FIRMWARE', tone: 'mute' },
  update: { text: 'UPDATE AVAILABLE', tone: 'upd' },
  newer: { text: 'NEWER THAN RELEASE', tone: 'mute' },
  ok: { text: 'UP TO DATE', tone: 'ok' }
}

/** One Firmware sheet row: a Gateway side or a board in your cockpit. */
export interface FirmwareRow {
  /** `usb`, `cockpit` (the Gateway's two sides) or the board's NODE_ID as text. */
  key: string
  /** A Gateway side; absent for a board. */
  side?: 'usb' | 'cockpit'
  /** A board's NODE_ID; absent for a Gateway side. */
  nodeId?: number
  name: string
  /** A board's kind, for its wording (a panel group installs its own build). */
  kind?: NodeKind
  status: FirmwareStatus
  /** The release it reports, `x.y.z`; absent when there is none. */
  version?: string
  /** Its row reads 0.0.0. */
  notReported?: true
  /** `mismatch`: the Gateway's major. */
  gatewayMajor?: number
  /**
   * The cockpit side (#187): the version it is compared with or updated to — the one the USB side
   * carries (`bundled`), else the saved release. A board: the version its running update installs
   * (#175).
   */
  to?: string
  /** The cockpit side's target is the one its USB side carries (#187). */
  bundled?: true
  /** `needs-firmware` / `wont-start` (#175): the saved release has an image for it. */
  image?: true
  /**
   * Counted in *Needs attention*: update available, major mismatch, manual update only, a board its
   * bootloader holds (#175), and the Gateway waiting in its update drive or not responding.
   */
  attention: boolean
  /**
   * The row's button (#173: the Gateway's USB side, while it is behind the saved release or waits
   * in its update drive; #187: the cockpit side; #175: a board the release has an image for):
   * *Update*, *Retry* (`retry`: the cockpit side doesn't respond, or a bootloader holds the board),
   * or *Update the USB side first* (`usb-first`: the USB side is behind the release, and its
   * firmware carries the cockpit side's). None on any row while an update through the Gateway runs.
   */
  action?: 'update' | 'retry' | 'usb-first'
}

/** The Cockpit's Firmware button and sheet (#173): every board against the release. */
export interface FirmwareSheet {
  /** The release the rows compare with: the newest saved on this computer (#192); absent = none. */
  target?: string
  /** Gateway USB side, Gateway cockpit side, then the boards: attention first, then by NODE_ID. */
  rows: FirmwareRow[]
  /** *Needs attention · n*, and the button's count. */
  attention: number
  /** Every row runs the release itself: "Every board runs T". A newer row isn't. */
  allCurrent: boolean
}

/** The Overview's firmware banner (#173): what can update to `version`, by kind. */
export interface FirmwareBanner {
  version: string
  /** Either Gateway side can update. */
  gateway: boolean
  pdus: number
  /** Other boards with a release image that can update. */
  boards: number
  /** Boards with no bootloader that are behind the release. */
  manual: number
}

export interface SummaryRow {
  nodeId: number
  name: string
  state: NodeState
  /** Chip text: `OFFLINE`, `BUS-OFF`, or the flags the board raised. */
  chip: string
  tone: 'err' | 'warn'
  /**
   * `#13 · PDU_Left · offline since 21:11:18`, or for a board remembered from an earlier session
   * that hasn't reported since the link opened, `… · not seen this session · last seen 14 Oct,
   * 21:13` — "offline since" would be the roster's time, not when it went (#93).
   */
  meta: string
}

/** Connection › Connected nodes. */
export interface NodesSummary {
  /**
   * Known nodes (registry + adopted, PDUs included) plus the strays on the bus (X3: the Cockpit's
   * band total); other new nodes are not counted.
   */
  known: number
  healthy: number
  warn: number
  off: number
  /** No complete roster yet and not reported. */
  unknown: number
  /** Known nodes that are PDUs, by their kind (never by NODE_ID). */
  pdus: number
  /** Client-computed total over PDUs with fresh readings; null = none has any. */
  watts: number | null
  /** The most severe nodes, in Cockpit Attention order. */
  rows: SummaryRow[]
  /** Attention items not shown. */
  more: number
  /** `+5 more · healthy nodes hidden`; empty when there is nothing to say. */
  footer: string
  /**
   * New boards on the bus that can be added: the Overview's new-devices count (the Cockpit's "New
   * on the bus · N"), not part of `known`.
   */
  newCount: number
  /**
   * The card's line when `known` is 0: where to add the new boards on the bus (#160), else that
   * the bus reports nothing.
   */
  empty: string
}

/** A registry row's "On the bus" column. */
export type OnBus = { text: string; dot: 'on' | 'off' | '' }

/** One row of Settings › About › Node registry. */
export interface RegistryRow {
  nodeId: number
  /** As the client shows it: the bridge row is the Gateway (#94). */
  name: string
  console: string
  /** From the link and the last model. */
  onBus: OnBus
  /** The same before the dialog's own pull of the node data has landed (no model yet). */
  unloaded: OnBus
}

/** What Settings shows about the node mapping. */
export interface SettingsNodes {
  /** Registry nodes that differ from NODE_IDS.md. */
  differing: number
  /** Reset… is offered: something differs, or an adopted board is on the plan. */
  canReset: boolean
  /** Settings › Hidden boards. */
  hidden: HiddenNode[]
  /** Settings › About › Node registry: the summary line and the dialog's rows. */
  registry: { summary: string; rows: RegistryRow[] }
}

export interface CockpitSnapshot {
  /** Increases with every snapshot main builds. */
  rev: number
  /** The Gateway link was up when this was built. */
  live: boolean
  views: NodeView[]
  outages: PduOutage[]
  plan: PlanConsole[]
  band: CockpitBand
  attention: CockpitAttention
  /**
   * The side panel of each board in your cockpit on the plan, by NODE_ID. A board outside your
   * cockpit has none: it opens the Adopt dialog instead (D6, `opens`).
   */
  panels: Record<number, BoardPanel>
  /**
   * Where each board opens, by NODE_ID (D6): every board in your cockpit → its panel, every other
   * NODE_ID in the model → Adopt on it. Every way into a board (the plan, Attention, Powered by,
   * Feeds, Connection's "›") follows this; an id not listed opens nothing.
   */
  opens: Record<number, BoardOpens>
  zones: ZoneChoices
  /** The Adopt dialog's queue: new NODE_IDs, oldest first seen first. */
  adopt: AdoptRow[]
  /** The Overview's tile, banner and new-devices notice (R3.2b). */
  overview: OverviewSummary
  /** Connection › Connected nodes (R3.2b). */
  nodesCard: NodesSummary
  /** Settings › Cockpit and About (R3.2b). */
  settings: SettingsNodes
  /** The Firmware button and sheet (#173). */
  firmware: FirmwareSheet
  /**
   * The Gateway sheet's *Install version…* for each side (#177); its versions and buttons are the
   * Firmware sheet's rows. No `cockpit` where that side has no bootloader.
   */
  gatewayInstall: { usb: ManualInstall; cockpit?: ManualInstall }
  /**
   * The Gateway's cockpit side updates (#187): every board is paused, not offline — the tiles show
   * ↻ and the plan its hint.
   */
  cockpitUpdating: boolean
  /** The board this client updates now, by NODE_ID (#175): its tile or PDU header shows ↻, no other. */
  boardUpdating?: number
}

/** Connected nodes' line while the bus reports nothing at all (NodesSummary `empty`). */
export const NO_NODES = 'No nodes reported. Power on a PanelGroup.'

/** What the Cockpit shows before main's first snapshot: no model, link down. */
export const COCKPIT_IDLE: CockpitSnapshot = {
  rev: 0,
  live: false,
  views: [],
  outages: [],
  plan: [
    { key: 'L', zones: [], feeds: [] },
    { key: 'C', zones: [], feeds: [] },
    { key: 'R', zones: [], feeds: [] }
  ],
  band: {
    band: {
      online: 0,
      total: 0,
      warn: 0,
      off: 0,
      unknown: 0,
      amps12: null,
      amps5: null,
      watts12: null,
      watts: null,
      pdusWithout: 0,
      pdusWith: 0,
      busOff: 0
    },
    canSub: '0 bus-off',
    peakW: 0
  },
  attention: { items: [], shown: [], count: 0, more: 0, newCount: 0 },
  panels: {},
  opens: {},
  zones: {
    options: { '': { '': [] }, Left: { '': [] }, Center: { '': [] }, Right: { '': [] } }
  },
  adopt: [],
  gatewayInstall: {
    usb: { versions: [], blocked: 'link' },
    cockpit: { versions: [], blocked: 'link' }
  },
  overview: {
    tile: { value: '—', sub: 'no live node status', tone: 'none' },
    banner: null,
    newDevices: null,
    firmware: null
  },
  nodesCard: {
    known: 0,
    healthy: 0,
    warn: 0,
    off: 0,
    unknown: 0,
    pdus: 0,
    watts: null,
    rows: [],
    more: 0,
    footer: '',
    newCount: 0,
    empty: NO_NODES
  },
  settings: { differing: 0, canReset: false, hidden: [], registry: { summary: '', rows: [] } },
  firmware: {
    rows: [
      {
        key: 'usb',
        side: 'usb',
        name: 'Gateway · USB side',
        status: 'not-reported',
        attention: false
      },
      {
        key: 'cockpit',
        side: 'cockpit',
        name: 'Gateway · cockpit side',
        status: 'not-reported',
        attention: false
      }
    ],
    attention: 0,
    allCurrent: false
  },
  cockpitUpdating: false
}

/** This topic's main -> renderer pushes; shared/app assembles them into `PushChannels`. */
export interface NodesPushChannels {
  /** Roster + telemetry + node mapping combined: what the Cockpit tab shows (#61, UI in #63). */
  'nodes:model': NodeModel
  /** Everything the Cockpit tab decides, built in main (R3.2). */
  'cockpit:snapshot': CockpitSnapshot
}

/** Push channel names (main -> renderer). */
export const NODES_PUSH = {
  nodesModel: 'nodes:model',
  cockpitSnapshot: 'cockpit:snapshot'
} as const

/** Intent channel names (renderer -> main, invoke/response). */
export const NODES_CTRL = {
  nodesGet: 'nodes:get',
  nodeMappingSet: 'node-mapping:set',
  nodeMappingAdopt: 'node-mapping:adopt',
  nodeMappingForget: 'node-mapping:forget',
  nodeMappingResetNode: 'node-mapping:reset-node',
  nodeMappingReset: 'node-mapping:reset',
  nodeMappingResetPreview: 'node-mapping:reset-preview',
  nodeRegistry: 'nodes:registry',
  nodeMappingHide: 'node-mapping:hide',
  nodeMappingAddAll: 'node-mapping:add-all',
  nodeMappingUnhide: 'node-mapping:unhide'
} as const

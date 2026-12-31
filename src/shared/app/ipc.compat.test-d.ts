// Compile-time guard on the renderer ↔ main API surface (arch-phase0-v2 §2.3, R1.3).
//
// A frozen copy of `SkyhawkApi`, `PushChannels`, `IPC` and `CTRL` as they stood before the IPC
// contract was split per topic. `npm run typecheck` fails if the live types drift from it: a
// method added, removed, renamed or re-typed, a push channel re-typed, a channel string changed.
// A later PR that changes the API on purpose updates the copy in the same diff.
//
// R3.1 (calibration workflow to main): the ten protocol intents (cal:hello … cal:cache-drop) left
// the API, the ten workflow intents (cal:open … cal:set-restore-open) and the lifecycle intent
// cal:attach joined it, `cal:raw` became
// main-internal, `cal:workflow` was added, and `relay:status`'s `cal` became the CalibrationState.
//
// R3.2a (cockpit snapshot to main): the push `cockpit:snapshot` → `CockpitSnapshot` was added.
// No intent and no method changed.
//
// R3.2b (cockpit snapshot for the Overview, Connection and Settings): the intents
// `node-mapping:add-all` (addAllNodes) and `node-mapping:unhide` (unhideNodes) → `NodeBatchResult`
// were added — the Adopt dialog's "Add all" and Settings' "Un-hide all" loops, now run in main.
// `CockpitSnapshot` gained its Overview, Connection and Settings sections (a type change only).
//
// R3.3 (link, relay, HID and settings rules pushed from main): `device:status` and the rehydrate
// bundle's `device` became `DeviceStatusPush` — the status plus what main concludes from it
// (linkUp, boardPresent, busy, linkDownAt, serialMonitor; additive fields). `hid:report` became
// `HidReport` — the report plus its band, present axis count and live axis slots (additive). The
// push `config:changed` → `ConfigChanged` was added (the settings after each change, and what the
// power supply resolves to), `config:get` answers `ConfigView` (the settings with the resolved
// power supply) instead of `AppConfig`, and the intent `config:edit` (editConfig) was added: a
// form's change, as typed, built into the save in main. The push `relay:facts` → `RelayFacts` was
// added (what the relay's surfaces show, decided in main) and the rehydrate bundle carries it
// (`relayFacts`); the intent `relay:toggle` (toggleRelay) was added: the pill's and the Start
// button's Stop-or-save-then-Start, run in main. `TelemetryReadout` gained `tone` (a type change
// only: the channel's name and payload type are the same).
//
// R3.4a (the last renderer decisions move to main): type changes only — no channel, intent or
// method was added, removed or renamed, so the frozen copy above still matches. `DeviceStatusPush`
// gained `action` (LinkAction: the device card's and popover's button) and `canRefresh`;
// `GatewayStatus` gained `aboutLink` (not responding is a link title); `RelayFacts` gained
// `recordShown`; `ConfigEdit` gained `psuMode`; `ConfigExportResult` became a union on `outcome`
// (`saved` with its path, `canceled`, `failed` with its error).
//
// R3.4c (one consistent frame per main update): the wire changed, the API did not. Main sends
// every push of one turn as one message on the new channel `push:batch` (PUSH_BATCH), carrying a
// `PushBatch` — an ordered list of `{ channel, payload }` over the push channels above — and the
// preload hands each push to the subscribers `on` registered, in order. So `SkyhawkApi`,
// `PushChannels`, `IPC` and `CTRL` still match the frozen copy; the wire channel and the batch's
// shape are pinned below. `RelayFacts` gained `mode` and `transport` (a type change only).
//
// R3.4d (final cleanup): the push `cal:data` (IPC.calData) was removed — the renderer stopped
// listening in R3.1, when the calibration workflow moved to main; main still reads GET_CAL and
// hands the report to the workflow, which pushes `cal:workflow`. The push `nodes:telemetry`
// (IPC.nodesTelemetry) was removed too: no renderer view read it since the Cockpit snapshot
// (R3.2); NodeHub still takes the PDU pages into that snapshot, and `nodes:get` still answers them. Two contract types were renamed
// with their shapes unchanged — `LogRow` → `StreamRow` (`log:batch`) and the DCS `CaptureState` →
// `RecordState` (`capture:toggle`); the frozen copies below pin both shapes under the old names.
//
// Fix track #136 (C1/S4, import safety): a type change only — no channel, intent or method was
// added, removed or renamed. `ImportPreview` (`config:import-open`'s answer) gained `rejected`:
// the known sections main left out as malformed or incomplete, each with its title and reason.
//
// Fix track #136 (automatic backups list): the push `config:backups` → `BackupList` (IPC
// .configBackups) was added — the newest five backups in <userData>/backups, what each was saved
// before and holds, and which file manager Show in … opens. Three intents were added:
// `config:backups-get` (getConfigBackups → BackupList, the renderer's pull on load),
// `config:backup-restore` (openConfigBackup(file) → ConfigImportOpen, the import review reading a
// backup) and `config:backups-reveal` (revealConfigBackups, the folder in the file manager).
// `ImportPreview` gained `backup` (set when the review is a restore) and `ConfigFile` gained the
// optional `backup.before` record (type changes only).
//
// Fix track #131 (X1, cockpit membership): a type change only — no channel, intent or method was
// added, removed or renamed. `HiddenNode` (`nodes:model`'s `hiddenNodes`) gained `kind` and
// `source`: a hidden board is still in your cockpit, so the snapshot counts a hidden PDU as one a
// board can be powered by and a hidden adopted board as one Reset… can forget.
//
// Fix track #131 (D7/R1/X4, X7, N9, power zones): a type change only — no channel, intent or
// method was added, removed or renamed. A zone only ever names a PDU in your cockpit, resolved once
// in main: `BoardPanel.poweredBy` became `zone` (`PowerZone`: active / hidden / none, with its
// label), and `BoardPanel.feeds` rows became `FedBoard` (name, detail, hidden) since Feeds lists
// hidden boards too. `HiddenNode` gained an optional `pduId`. Removed: `AdoptRow.pending` (the
// "(not added)" choice), `NodeModelEntry.registry.pduName` (its only reader), and
// `ZoneChoices.first` (a console change clears the zone, N9).
//
// Fix track #131 (D6/R3, adopt routing): a type change only — no channel, intent or method was
// added, removed or renamed. `CockpitSnapshot` gained `opens` (NODE_ID → `BoardOpens`, 'panel' |
// 'adopt'): where clicking a board goes, decided in main from the one membership, so a board
// outside your cockpit always opens the Adopt dialog on its NODE_ID and never a board panel. So
// `CockpitSnapshot.panels` holds only boards in your cockpit, and `BoardPanel.placed` (always true
// for those) was removed.
//
// Fix track #132 (remove Refresh, user 2026-10-17): Connection › Connected nodes lost its Refresh
// button — the 5 s roster poll, its re-ask and every reconnect already ask for the roster. The
// intent `nodes:refresh` (CTRL.nodesRefresh, `refreshNodes`) was removed from the frozen copy
// below, and `DeviceStatusPush` lost `canRefresh` (its only reader was that button; a type change
// only, no channel renamed).
//
// Fix track #132 (N6, N1: the calibrate badge, a reload): no channel, intent or method was added,
// removed or renamed. The rehydrate bundle (`relay:status`) gained `aircraft` (`AircraftStatus`)
// and `telemetry` (`TelemetryReadout[]`), as last pushed, so a reload keeps them; its `relayFacts`
// and `device` now carry the recording, the capture, the last-known time and the serial monitor's
// flag as main holds them (no type change there). `CalibrationTabState` (`cal:workflow`) gained
// `badgeOpens`: the badges follow the Calibrate button's link rule (a type change only).
//
// Fix track #133 (N4, Un-hide all): a type change only — no channel, intent or method was added,
// removed or renamed. `NodeBatchResult`'s refused case (`addAllNodes`, `unhideNodes`) gained
// `failed`: every board refused, in order. Un-hide all now tries every board and lists each one
// it couldn't un-hide; Add all still stops at its first refusal (one entry).
//
// Fix track #133 (D1/X3, S6: strays on every tab, grace from coming online): a type change only —
// no channel, intent or method was added, removed or renamed. `NodeModelEntry` (`nodes:model`) and
// `NodeSeen` gained the optional `onlineSince`: when a board last came online, which a new board's
// identify grace counts from. `NodesSummary.known` now counts the strays too (no shape change).
//
// Fix track #134 (X9, X12, N2: the relay's endpoint, Record, the waiting wording): a type change
// only — no channel, intent or method was added, removed or renamed. `RelayFacts.endpoint` became
// one string (relay-rules relayEndpoint), the same label for the pill, the Overview and the event
// log; `EndpointLabel` was removed. `RelaySurfaces.canRecord` became one boolean, the same rule for
// the Connection card and Settings › Connection. `OverviewLink` gained `running`: a relay that runs
// without needing the board (Monitor, an undriven Replay) is never "waiting" for it.
//
// Fix track #134 (N5: the command port saved on commit, validated): no channel, intent or method
// was added, removed or renamed. `config:edit` (editConfig) answers `ConfigEditResult` instead of
// `AppConfig`: the settings now held, or the change refused (nothing saved) with why — a command
// port that is not one shows main's error under the field.
//
// Fix track #159 (Start with no Gateway waits for it): a type change only — no channel, intent or
// method was added, removed or renamed. `RelaySurfaces.startBlocked` was removed: Start is never
// refused for want of the board; the relay runs and waits for it (`waiting: 'device'`).
//
// #172 (the aircraft from _ACFT_NAME only): a type change only — no channel, intent or method was
// added, removed or renamed. `AircraftStatus` (`aircraft:changed`, the rehydrate bundle) lost
// `inferred`: the client no longer guesses the aircraft from export addresses.
//
// #169 (the Gateway's link health): #181 added a refresh intent (refreshGatewayDiag, GET_DIAG
// again while the link is up) and `linkHealth` on `DeviceStatus` (`device:status`); both are gone
// again — DIAG is read once per connect, and no surface shows the counters. `GatewayStatus` gained
// `recovered` (it re-plugged or restarted itself this boot) and `GatewayKind` gained `unreported`
// (a type change only).
//
// #192 (the firmware release check and the saved releases): the new topic `releases` added the
// push `releases:state` (IPC.releasesState) → `ReleasesState` — the check's state, the last check,
// the saved releases and whether *Clear* can run, pushed after every change — and three intents:
// `releases:get` (getReleases → ReleasesState, the renderer's pull on load), `releases:check`
// (checkReleases, *Check now*, joining a check already running) and `releases:clear`
// (clearReleases, *Clear*). No other channel, intent or method changed.
//
// #173 PR 1 (the Firmware button, sheet and Overview banner): type changes only. `CockpitSnapshot`
// gained `firmware` (FirmwareSheet: every board against the newest saved release) and
// `OverviewSummary` gained `firmware` (FirmwareBanner | null). No channel, intent or method changed.
//
// #173 PR 2 (the Gateway USB side's update and the shared update dialog): the new topic `update`
// added the push `update:state` (IPC.updateState) → `UpdateState | null` — the dialog as main runs
// it, pushed after every change — and six intents: `update:get` (getUpdate, the renderer's pull on
// load), `update:open` (updateOpen), `update:ack` (updateAck, *I understand*), `update:start`
// (updateStart), `update:retry` (updateRetry) and `update:close` (updateClose). `FirmwareRow` gained
// `action` and `GatewayFirmware` `noBootloader` (type changes only). No other channel, intent or
// method changed.
//
// #175 PR 2 (a board's update from a release): type changes only — no channel, intent or method was
// added, removed or renamed. `UpdateTargetRef` gained `node`; `UpdateState` gained `majors`,
// `boardKind`, `mismatch` and the `needs-firmware` / `wont-start` retries (`fromState`);
// `UpdateCheck` gained `cockpit-side` and `flashing`, `after` gained `unknown`; `UpdateFailure` gained `needs-firmware` and `wont-start`. Board rows of
// `FirmwareSheet` now carry `action`, and `CockpitSnapshot` gained the optional `boardUpdating`.
//
// #177 PR 1 (the update history): the push `update:history` (IPC.updateHistory) → `UpdateHistory`
// was added — the count, the newest entry and each board's newest ones, pushed after each new entry
// — with one intent, `update:history-get` (getUpdateHistory, the renderer's pull on load). No other
// channel, intent or method changed.
//
// #177 PR 2 (*Install version…* on a board): `update:open` (updateOpen) takes an optional second
// argument, a saved version picked by hand. Type changes besides: `BoardPanel.firmware` gained
// `manual` (ManualInstall); `UpdateState` gained `manual` and `status`, which replaces `mismatch`.
// No channel, intent or method was added, removed or renamed.
//
// Type-only: never imported, never run, not matched by vitest (`*.test.ts`) or the build.
import type { Mutate, StoreApi } from 'zustand/vanilla'
import type {} from 'zustand/middleware' // registers the subscribeWithSelector store mutator
import type {
  AppConfig,
  BackupList,
  ConfigChanged,
  ConfigEdit,
  ConfigEditResult,
  ConfigExportResult,
  ConfigImportApplyResult,
  ConfigImportOpen,
  ConfigView,
  SectionId,
  SettingsStore
} from '../config/ipc'
import type { CalibrationState } from '../hid/calibration/ipc'
import type {
  AircraftStatus,
  ExportResult,
  RecordState,
  RelayFacts,
  RelayResult,
  RelayState,
  ReplayLoad,
  StatsSnapshot,
  StreamRow,
  TelemetryReadout
} from '../dcs/ipc'
import type {
  CTRL,
  DebugDumpResult,
  IPC,
  PUSH_BATCH,
  PushBatch,
  PushChannels,
  RelayStatus,
  SkyhawkApi
} from './ipc'
import type { DeviceStatusPush, SerialFrame } from '../gateway/ipc'
import type { HidAvailability, HidReport } from '../hid/ipc'
import type {
  AdoptRequest,
  AdoptSpec,
  CockpitSnapshot,
  MappingPatch,
  NodeBatchResult,
  NodeMappingResult,
  NodeModel,
  NodeRegistryInfo,
  NodeSnapshot,
  ResetOptions,
  ResetPreview
} from '../nodes/ipc'
import type { LogEvent } from '../events/ipc'
import type { ReleasesState } from '../releases/ipc'
import type { UpdateHistory, UpdateState, UpdateTargetRef } from '../update/ipc'

/** Exact type equality (mutual assignability is not enough: it misses optional/readonly drift). */
type Equal<X, Y> =
  (<T>() => T extends X ? 1 : 2) extends <T>() => T extends Y ? 1 : 2 ? true : false
type Expect<T extends true> = T

/** R3.4d: `StreamRow` as it stood when it was still called `LogRow`. */
interface OldLogRow {
  t: number
  dir: 'in' | 'out'
  address: number
  name?: string
  value: number | string
  raw?: string
}

/** R3.4d: `RecordState` as it stood when it was still called `CaptureState`. */
interface OldCaptureState {
  recording: boolean
  path?: string
  events?: number
}

interface OldRelayStatus {
  running: boolean
  relay: RelayState
  relayFacts: RelayFacts
  aircraft: AircraftStatus
  telemetry: TelemetryReadout[]
  device: DeviceStatusPush
  cal?: CalibrationState
}

interface OldPushChannels {
  'device:status': DeviceStatusPush
  'relay:state': RelayState
  'aircraft:changed': AircraftStatus
  'stats:tick': StatsSnapshot
  'log:batch': OldLogRow[]
  'events:batch': LogEvent[]
  'hid:report': HidReport
  'telemetry:tick': TelemetryReadout[]
  'nodes:model': NodeModel
  'serial:traffic': SerialFrame[]
  'cal:workflow': CalibrationState
  'cockpit:snapshot': CockpitSnapshot
  'config:changed': ConfigChanged
  'relay:facts': RelayFacts
  'config:backups': BackupList
  'releases:state': ReleasesState
  'update:state': UpdateState | null
  'update:history': UpdateHistory
}

type OldPushChannel = keyof OldPushChannels

interface OldIPC {
  readonly deviceStatus: 'device:status'
  readonly relayState: 'relay:state'
  readonly aircraftChanged: 'aircraft:changed'
  readonly statsTick: 'stats:tick'
  readonly logBatch: 'log:batch'
  readonly eventsBatch: 'events:batch'
  readonly hidReport: 'hid:report'
  readonly telemetryTick: 'telemetry:tick'
  readonly nodesModel: 'nodes:model'
  readonly serialTraffic: 'serial:traffic'
  readonly calWorkflow: 'cal:workflow'
  readonly cockpitSnapshot: 'cockpit:snapshot'
  readonly configChanged: 'config:changed'
  readonly relayFacts: 'relay:facts'
  readonly configBackups: 'config:backups'
  readonly releasesState: 'releases:state'
  readonly updateState: 'update:state'
  readonly updateHistory: 'update:history'
}

interface OldCTRL {
  readonly configGet: 'config:get'
  readonly configSet: 'config:set'
  readonly configExport: 'config:export'
  readonly configImportOpen: 'config:import-open'
  readonly configImportApply: 'config:import-apply'
  readonly relayStart: 'relay:start'
  readonly relayStop: 'relay:stop'
  readonly relayStatus: 'relay:status'
  readonly deviceConnect: 'device:connect'
  readonly deviceDisconnect: 'device:disconnect'
  readonly logExport: 'log:export'
  readonly eventsGet: 'events:get'
  readonly eventsClear: 'events:clear'
  readonly eventsExport: 'events:export'
  readonly captureToggle: 'capture:toggle'
  readonly replayOpen: 'replay:open'
  readonly hidAvailability: 'hid:availability'
  readonly nodesGet: 'nodes:get'
  readonly nodeMappingSet: 'node-mapping:set'
  readonly nodeMappingAdopt: 'node-mapping:adopt'
  readonly nodeMappingForget: 'node-mapping:forget'
  readonly nodeMappingResetNode: 'node-mapping:reset-node'
  readonly nodeMappingReset: 'node-mapping:reset'
  readonly nodeMappingResetPreview: 'node-mapping:reset-preview'
  readonly nodeRegistry: 'nodes:registry'
  readonly nodeMappingHide: 'node-mapping:hide'
  readonly serialMonitor: 'serial:monitor'
  readonly debugDumpPorts: 'debug:dump-ports'
  readonly debugReveal: 'debug:reveal'
  readonly calOpen: 'cal:open'
  readonly calClose: 'cal:close'
  readonly calSelectAxis: 'cal:select-axis'
  readonly calStartCapture: 'cal:start-capture'
  readonly calRetry: 'cal:retry'
  readonly calSetSelfCentring: 'cal:set-self-centring'
  readonly calSave: 'cal:save'
  readonly calRestore: 'cal:restore'
  readonly calDeleteAxis: 'cal:delete-axis'
  readonly calSetRestoreOpen: 'cal:set-restore-open'
  readonly calAttach: 'cal:attach'
  readonly nodeMappingAddAll: 'node-mapping:add-all'
  readonly nodeMappingUnhide: 'node-mapping:unhide'
  readonly configEdit: 'config:edit'
  readonly relayToggle: 'relay:toggle'
  readonly configBackupsGet: 'config:backups-get'
  readonly configBackupRestore: 'config:backup-restore'
  readonly configBackupsReveal: 'config:backups-reveal'
  readonly releasesGet: 'releases:get'
  readonly releasesCheck: 'releases:check'
  readonly releasesClear: 'releases:clear'
  readonly updateGet: 'update:get'
  readonly updateOpen: 'update:open'
  readonly updateAck: 'update:ack'
  readonly updateStart: 'update:start'
  readonly updateRetry: 'update:retry'
  readonly updateClose: 'update:close'
  readonly updateHistoryGet: 'update:history-get'
}

interface OldSkyhawkApi {
  on<C extends OldPushChannel>(channel: C, cb: (data: OldPushChannels[C]) => void): () => void
  getConfig(): Promise<ConfigView>
  setConfig(patch: Partial<AppConfig>): Promise<AppConfig>
  editConfig(edit: ConfigEdit): Promise<ConfigEditResult>
  exportConfig(): Promise<ConfigExportResult>
  openConfigImport(): Promise<ConfigImportOpen>
  applyConfigImport(
    token: string,
    sections: SectionId[],
    backup: boolean
  ): Promise<ConfigImportApplyResult>
  getConfigBackups(): Promise<BackupList>
  openConfigBackup(file: string): Promise<ConfigImportOpen>
  revealConfigBackups(): Promise<void>
  startRelay(): Promise<RelayResult>
  stopRelay(): Promise<RelayResult>
  toggleRelay(relaying: boolean): Promise<RelayResult>
  getStatus(): Promise<OldRelayStatus>
  connectDevice(): Promise<void>
  disconnectDevice(): Promise<void>
  exportLog(text: string): Promise<ExportResult>
  getEvents(): Promise<LogEvent[]>
  clearEvents(): Promise<void>
  exportEvents(): Promise<ExportResult>
  toggleCapture(): Promise<OldCaptureState>
  openReplay(): Promise<ReplayLoad>
  getHidAvailability(): Promise<HidAvailability>
  getNodes(): Promise<NodeSnapshot>
  setNodeMapping(nodeId: number, patch: MappingPatch): Promise<NodeMappingResult>
  adoptNode(nodeId: number, spec: AdoptSpec): Promise<NodeMappingResult>
  forgetNode(nodeId: number): Promise<NodeMappingResult>
  resetNode(nodeId: number): Promise<NodeMappingResult>
  resetNodeMapping(opts?: ResetOptions): Promise<NodeMappingResult>
  previewNodeReset(): Promise<ResetPreview>
  getNodeRegistry(): Promise<NodeRegistryInfo>
  hideNode(nodeId: number, on: boolean): Promise<NodeMappingResult>
  addAllNodes(bulk: AdoptRequest[]): Promise<NodeBatchResult>
  unhideNodes(nodeIds: number[]): Promise<NodeBatchResult>
  setSerialMonitor(on: boolean): Promise<void>
  dumpSerialPorts(): Promise<DebugDumpResult>
  revealDebugLog(): Promise<void>
  calOpen(axis: number, review?: boolean): Promise<void>
  calClose(): Promise<void>
  calSelectAxis(axis: number): Promise<void>
  calStartCapture(): Promise<void>
  calRetry(): Promise<void>
  calSetSelfCentring(selfCentring: boolean): Promise<void>
  calSave(): Promise<void>
  calRestore(): Promise<void>
  calDeleteAxis(idx: number): Promise<void>
  calSetRestoreOpen(open: boolean): Promise<void>
  calAttach(on: boolean): Promise<void>
  getReleases(): Promise<ReleasesState>
  checkReleases(): Promise<void>
  clearReleases(): Promise<void>
  getUpdate(): Promise<UpdateState | null>
  updateOpen(target: UpdateTargetRef, version?: string): Promise<void>
  updateAck(on: boolean): Promise<void>
  updateStart(): Promise<void>
  updateRetry(): Promise<void>
  updateClose(): Promise<void>
  getUpdateHistory(): Promise<UpdateHistory>
}

/** R3.4c: one `push:batch` message — main's pushes of one turn, in order. */
type OldPushBatch = {
  [C in OldPushChannel]: { channel: C; payload: OldPushChannels[C] }
}[OldPushChannel][]

export type ApiSurfaceUnchanged = [
  Expect<Equal<OldSkyhawkApi, SkyhawkApi>>,
  Expect<Equal<OldPushChannels, PushChannels>>,
  Expect<Equal<OldIPC, typeof IPC>>,
  Expect<Equal<OldCTRL, typeof CTRL>>,
  Expect<Equal<OldRelayStatus, RelayStatus>>,
  Expect<Equal<'push:batch', typeof PUSH_BATCH>>,
  Expect<Equal<OldPushBatch, PushBatch>>
]

/** R3.4d: the renames changed names only. */
export type RenamedShapesUnchanged = [
  Expect<Equal<OldLogRow, StreamRow>>,
  Expect<Equal<OldCaptureState, RecordState>>
]

/**
 * `SettingsStore` is type-only, but a zustand vanilla store under `subscribeWithSelector` must be
 * usable as one (R2.3 hands such a store out).
 */
type ZustandSettingsStore = Mutate<StoreApi<AppConfig>, [['zustand/subscribeWithSelector', never]]>
export type SettingsStoreFitsZustand = Expect<
  ZustandSettingsStore extends SettingsStore ? true : false
>

// The Gateway's own health (#94), pure (no Node/Electron deps). The Gateway is the SimGateway +
// PanelBridge board: the client's own link, never a cockpit node. Since firmware v3
// (OpenSkyhawk#344) it reports itself as the node-0 row of `_NODE_STATUS`; the cockpit model leaves
// that row out (nodes/node-model), and this module carries it instead.
//
// The one owner of the Gateway's health: `gatewayStatus` decides severity, label, note and alert,
// main computes it (GatewayWatch) and sends it on `device:status`, and every surface — pill,
// popover, Overview alert, Cockpit Attention, event log — only reads it. Every alert is a flag the
// Gateway raised itself; the one client-side rule is "not responding": once it has answered since
// the port opened, a roster request unanswered for GATEWAY_NO_ANSWER_MS while the port is open.
// The re-ask that goes with it lives here too (G1): an unanswered request is asked again every
// GATEWAY_REASK_MS, so one lost reply is answered long before the deadline and never trips it.
//
// Since the uploader (#187) the roster's silence has two causes: the whole Gateway, or only its
// cockpit side, which sends every status row (it may wait in its bootloader after an interrupted
// update). With an uploader to ask, the silence is judged by asking it (`probe`): it answers →
// the cockpit side is *not responding* (its own wording: Retry the update, the board's reset
// button, never "unplug", which only restarts the USB side); it doesn't → the Gateway is. This
// silence counts even before a first answer since the port opened. While the cockpit side is
// expected to be silent — its update runs, or it returns to its app after a refused one — the
// clock is paused (`quiet`), as during a calibration exchange.
//
// It also shows that the Gateway recovered itself this boot (#169): gateway-diag decides whether
// and how, from its DIAG record; this module words it, beside what its cockpit side reports.
// Evidence, not a fault: warn at most, never the alert, never "a problem".
import type { LogEventInput } from '@shared/events'
import { NODE_FAULT_CODES, type NodeFaultName } from '@shared/firmware'
import { DASH, title } from '@shared/format'
import type { NodeStatus } from '@shared/nodes'
import type { DeviceStatus, GatewayKind, GatewayRecoveredHow, GatewayStatus } from '@shared/gateway'
import { faultLabel, STATUS_FLAGS, type StatusFlag } from '../events'
import { gatewayFirmware } from './firmware'
import { isNewRecovery, type GatewayRecovery, type RecoveryMark } from './gateway-diag'
import { isLinkUp } from './link-state'

/** How long a roster request may go unanswered, with the port open, before the Gateway is "not responding". */
export const GATEWAY_NO_ANSWER_MS = 5000

/**
 * How long a roster request may go unanswered before it is asked again (G1), and again after each
 * re-ask. PanelBridge answers in milliseconds (the roster reply window is 1 s), so a request still
 * unanswered after this was lost. Inside the not-responding window that is four re-asks after the
 * first request: "not responding" takes five lost replies in a row, never one.
 */
export const GATEWAY_REASK_MS = 1000

const SECS = GATEWAY_NO_ANSWER_MS / 1000

type Flag = (typeof STATUS_FLAGS)[StatusFlag]
const flag = (key: StatusFlag): Flag => STATUS_FLAGS[key]

/**
 * Client wording for the faults a Gateway reports about itself, keyed by NODE_FAULT_CODES name.
 * Others show their label alone: the dictionary's descriptions read like firmware notes.
 */
const FAULT_NOTE: Partial<Record<NodeFaultName, string>> = {
  HOST_LINK_LOST:
    'It reports losing its serial link to this computer. If it keeps happening, check the USB cable.',
  DUPLICATE_NODE_ID:
    'Another board on the bus uses NODE_ID 0, the Gateway’s own. Reflash that board with a different NODE_ID.'
}

/** The client note for a fault code, looked up by the code's firmware name. */
const faultNote = (faultId: number): string | undefined => {
  const name = NODE_FAULT_CODES[faultId]?.name
  return name === undefined ? undefined : FAULT_NOTE[name]
}

const withTemp = (label: string, n: NodeStatus): string =>
  n.dieTempC === null ? label : `${label} · ${n.dieTempC} °C`

/**
 * How each way of recovering itself reads (#169): the popover line, the Events detail and its raw
 * text. Never the transport's name: "its link to this computer".
 */
const RECOVERED: Record<GatewayRecoveredHow, { detail: string; raw: string }> = {
  recovery: {
    detail: 'restarted itself to recover its link to this computer',
    raw: 'device: recovered itself · restarted to recover its link'
  },
  're-plug': {
    detail: 're-plugged itself to recover its link to this computer',
    raw: 'device: recovered itself · re-plugged to recover its link'
  },
  watchdog: {
    detail: 'its watchdog restarted it',
    raw: 'device: recovered itself · restarted by its watchdog'
  }
}

/** The Events row's event, for any way it recovered itself. */
const RECOVERED_EVENT = 'recovered itself'

/** The Cockpit Attention item's flag when the recovery is all there is to show. */
export const RECOVERED_FLAG = 'RECOVERED ITSELF'

/** The popover's line: shown until a power-on, which on the Gateway is a replug. */
const recoveredNote = (how: GatewayRecoveredHow): string =>
  `Recovered itself since it was plugged in — ${RECOVERED[how].detail}.`

/** A recovery with nothing reported by its cockpit side yet: no Health row (`unreported`). */
const UNREPORTED: GatewayStatus = {
  severity: 'ok',
  kind: 'unreported',
  label: DASH,
  noHealth: true
}

const SEVERITY_RANK = { ok: 0, warn: 1, err: 2 } as const

/**
 * The Gateway's health from its own row (node 0), the roster timeout, and whether it recovered
 * itself this boot (#169). undefined = nothing to say yet: nothing is judged before it reports.
 * Bus-off and error-passive come from its CAN controller and are live in every row; overheat, the
 * fault code and the temperature come from its own health frame (HEALTH_0, ~1/s; none with
 * NODE_HEALTH_TELEM=0), which a row has only once its kind is set. Worst first: not responding,
 * bus-off, overheat, error-passive, a fault code. A recovery is a second fact beside the worst
 * problem, never in its place: severity is the worse of the two, and it alone is warn.
 */
export function gatewayStatus(
  row: NodeStatus | undefined,
  notResponding: boolean,
  recovered?: GatewayRecoveredHow,
  cockpitSilent = false
): GatewayStatus | undefined {
  // A recovery is enough for a status before its cockpit side reports.
  // Whether what it reports is a problem is decided here, once (`problem`): the surfaces read it.
  const reported = healthOf(row, notResponding, cockpitSilent)
  const h =
    reported && reported.kind !== 'ok'
      ? { ...reported, problem: true as const }
      : (reported ?? (recovered ? UNREPORTED : undefined))
  if (!h) return undefined
  const s: GatewayStatus = recovered
    ? {
        ...h,
        severity: SEVERITY_RANK[h.severity] >= SEVERITY_RANK.warn ? h.severity : 'warn',
        recovered: { how: recovered, note: recoveredNote(recovered) }
      }
    : h
  // Its own firmware release rides along whenever there is a status to carry it (#171).
  return row ? { ...s, firmware: gatewayFirmware(row) } : s
}

/** The cockpit side doesn't respond while the USB side does (#187): the Firmware row's Retry. */
const COCKPIT_NOT_RESPONDING: GatewayStatus = {
  severity: 'err',
  kind: 'not-responding',
  label: 'Cockpit side not responding',
  note: 'The Gateway answers, but its cockpit side doesn’t report. Retry the update from the Firmware sheet; if it still doesn’t answer, press the reset button on the Gateway board and check the cockpit is powered.',
  alert: {
    head: 'Gateway’s cockpit side not responding',
    text: 'the Gateway answers, but its cockpit side doesn’t, so panel inputs aren’t reaching DCS. Retry the update from the Firmware sheet; if it still doesn’t answer, press the reset button on the Gateway board and check the cockpit is powered.'
  },
  aboutLink: true,
  cockpitSide: true
}

function healthOf(
  row: NodeStatus | undefined,
  notResponding: boolean,
  cockpitSilent = false
): GatewayStatus | undefined {
  if (cockpitSilent) return COCKPIT_NOT_RESPONDING
  if (notResponding) {
    return {
      severity: 'err',
      kind: 'not-responding',
      label: 'Not responding',
      note: `No answer for ${SECS} s while the port is open. Unplug its USB cable and plug it back in.`,
      alert: {
        head: 'Gateway not responding',
        text: `no answer for ${SECS} s while its port is open. Unplug its USB cable and plug it back in.`
      },
      // Not responding is about the link, not something it reports: the popover's title says it.
      aboutLink: true
    }
  }
  if (!row) return undefined
  const health = row.nodeKind !== 0 // its health frame has arrived
  const sev = (f: Flag) => (f.severity === 'error' ? 'err' : 'warn') as 'err' | 'warn'
  if (row.boff) {
    const f = flag('boff')
    return {
      severity: sev(f),
      kind: 'bus-off',
      label: title(f.label),
      note: 'It stopped transmitting after too many CAN errors and recovers by itself in about 40 s.',
      alert: {
        head: 'The Gateway can’t reach your panels',
        text: 'its cockpit (CAN) side went bus-off, so panel inputs aren’t reaching DCS. It recovers by itself in about 40 s; if it keeps happening, check the CAN cabling and termination.'
      }
    }
  }
  if (health && row.overheat) {
    const f = flag('overheat')
    return {
      severity: sev(f),
      kind: 'overheat',
      label: withTemp(title(f.label), row),
      note: 'The Gateway raised its own temperature trip. Check the airflow around it.'
    }
  }
  if (row.epvf) {
    const f = flag('epvf')
    return {
      severity: sev(f),
      kind: 'error-passive',
      label: title(f.label),
      note: 'Its CAN error count is high, so it may lose an occasional panel input on the way to DCS. Usually cabling or termination; it also happens when no other board is on the bus.'
    }
  }
  if (health && (row.degraded || row.faultId !== 0)) {
    return {
      severity: sev(flag('degraded')),
      kind: 'fault',
      label: faultLabel(row),
      note: faultNote(row.faultId)
    }
  }
  if (!health) return undefined
  return { severity: 'ok', kind: 'ok', label: withTemp('OK', row) }
}

/**
 * The Gateway's health as the surfaces may show it (R3.4a: gateway-view.ts's gate before). Nothing
 * while the link is down: the link state says it all, and the last report would describe a board
 * that may be gone.
 */
export function shownHealth(
  gateway: GatewayStatus | undefined,
  linkUp: boolean
): GatewayStatus | undefined {
  return linkUp ? gateway : undefined
}

/** The status as `device:status` carries it: the Gateway's health left out while the link is down. */
export function shownStatus(status: DeviceStatus): DeviceStatus {
  if (status.gateway === undefined || shownHealth(status.gateway, isLinkUp(status.state))) {
    return status
  }
  const { gateway: _down, ...link } = status
  return link
}

// ── event log ───────────────────────────────────────────────────────────────

const RANK: Record<GatewayKind, number> = {
  'not-responding': 5,
  'bus-off': 4,
  overheat: 3,
  'error-passive': 2,
  fault: 1,
  ok: 0,
  unreported: 0
}

/** The problem it shows, if any: `unreported` reads as `ok` here (nothing reported is no news). */
const problemOf = (s: GatewayStatus | undefined): GatewayStatus | undefined =>
  s?.problem ? s : undefined

/** The node rows' wording for each kind: event name and detail. */
function said(s: GatewayStatus, row: NodeStatus | undefined): { event: string; detail?: string } {
  switch (s.kind) {
    case 'not-responding':
      return s.cockpitSide
        ? {
            event: 'cockpit side not responding',
            detail: 'the Gateway answers; its cockpit side doesn’t'
          }
        : { event: 'not responding', detail: `no answer for ${SECS} s` }
    case 'bus-off':
      return { event: flag('boff').label }
    case 'overheat':
      return { event: flag('overheat').label }
    case 'error-passive':
      return { event: flag('epvf').label, detail: row && `TEC ${row.tec} · REC ${row.rec}` }
    default:
      return { event: flag('degraded').label, detail: s.label }
  }
}

/** Same problem, so no row: the kind, and for a fault its code (a new code is news). */
const sameProblem = (a?: GatewayStatus, b?: GatewayStatus): boolean =>
  (a?.kind ?? 'ok') === (b?.kind ?? 'ok') &&
  (a?.kind !== 'fault' || a.label === b?.label) &&
  !a?.cockpitSide === !b?.cockpitSide

/**
 * Rows for a change in what the Gateway shows (worst problem only, as every surface shows it): the
 * new problem raised (error / warn), or the old one cleared (info) — `responding again` after not
 * responding. A milder problem taking over says the worse one cleared, then names itself.
 * `newRecovery`: it recovered itself, and no row has said so for this boot yet (#169,
 * gateway-diag isNewRecovery) — one warn row. There is no "cleared" row for a recovery.
 */
export function gatewayEvents(
  prev: GatewayStatus | undefined,
  next: GatewayStatus | undefined,
  row: NodeStatus | undefined,
  raw: string,
  now: number,
  newRecovery?: GatewayRecoveredHow
): LogEventInput[] {
  const out: LogEventInput[] = []
  const ev = (
    severity: LogEventInput['severity'],
    event: string,
    detail?: string,
    text = raw
  ): void => {
    out.push({ t: now, source: 'client', name: 'Gateway', severity, event, detail, raw: text })
  }
  const was = problemOf(prev)
  const is = problemOf(next)
  if (!sameProblem(was, is)) {
    if (was && (!is || RANK[is.kind] < RANK[was.kind] || was.kind === is.kind)) {
      if (was.kind === 'not-responding') ev('info', 'responding again')
      else if (!is || is.kind !== was.kind) ev('info', `${said(was, row).event} cleared`)
    }
    if (is) {
      const s = said(is, row)
      // A problem is warn or err itself, so a recovery beside it never changes its severity.
      ev(is.severity === 'err' ? 'error' : 'warn', s.event, s.detail)
    }
  }
  if (newRecovery) {
    const r = RECOVERED[newRecovery]
    ev('warn', RECOVERED_EVENT, r.detail, r.raw)
  }
  return out
}

// ── the watch ───────────────────────────────────────────────────────────────

/**
 * Follows the Gateway for one open port: its own row, whether it still answers roster requests,
 * and whether it recovered itself this boot (#169). Driven by the device link (asked / answered /
 * report / recovered / tick); hands back log rows for what changed, says when the status worth
 * pushing changed, and when to ask again (reaskDue).
 */
export class GatewayWatch {
  /** The oldest roster request still unanswered. */
  private askedAt?: number
  /** The latest roster request: a re-ask is timed from it. */
  private lastAskAt?: number
  private row?: NodeStatus
  private noAnswer = false
  /**
   * It has answered since the port opened. Only then can it stop answering: a Gateway that never
   * answers (built without node status, PANELBRIDGE_NODE_STATUS off) is not "not responding".
   */
  private answeredOnce = false
  /** How it recovered itself this boot, from this port's connect read (#169). */
  private recovery?: GatewayRecoveredHow
  /** Its USB side has the uploader to ask when the roster goes silent (#187). */
  private uploader = false
  /** The cockpit side's silence is expected now: its update runs, or it returns to its app. */
  private quiet = false
  /** The roster went silent: the uploader is to be asked who is (takeProbe). */
  private probeDue = false
  private probing = false
  /** The USB side answers, its cockpit side sends nothing: the cockpit side is not responding. */
  private cockpitSilent = false
  /** When the oldest request behind that verdict went out; a standing one is judged again. */
  private silentFrom?: number
  /** The same for the probe now out. */
  private probeFrom?: number
  /**
   * The last recovery each Gateway got an Events row for, by USB serial ('' for one that reports
   * none). Held for this app run only, never on disk, and kept through reset(): a reconnect to the
   * same boot with nothing new writes no second row (gateway-diag isNewRecovery).
   */
  private readonly logged = new Map<string, RecoveryMark>()
  private current?: GatewayStatus
  private changed = true

  /** A port open or close: a different board, or the same one after an outage. */
  reset(): void {
    this.askedAt = undefined
    this.lastAskAt = undefined
    this.row = undefined
    this.noAnswer = false
    this.answeredOnce = false
    this.recovery = undefined
    this.probeDue = false
    this.probing = false
    this.cockpitSilent = false
    this.silentFrom = undefined
    this.probeFrom = undefined
    this.current = undefined
    this.changed = true
  }

  /**
   * What the update topic knows about the cockpit side (#187): whether the USB side has an
   * uploader to ask, and whether the cockpit side's silence is expected now (its update runs, or
   * it returns to its app): then the clock is paused, as during a calibration exchange.
   */
  cockpitSide(s: { uploader: boolean; quiet: boolean }): void {
    // As it ends too: a request sent in the quiet says nothing about after it.
    if (s.quiet || this.quiet) this.askedAt = undefined
    this.uploader = s.uploader
    this.quiet = s.quiet
  }

  /** True once when the roster went silent and the uploader is to be asked who is (`probed`). */
  takeProbe(): boolean {
    if (!this.probeDue) return false
    this.probeDue = false
    this.probing = true
    this.probeFrom = this.askedAt
    return true
  }

  /**
   * The uploader's answer to the silence: it answers → the cockpit side is not responding; it
   * doesn't → the Gateway is, once it has answered since the port opened (else the clock starts
   * over: nothing to judge yet). An answer meanwhile, or a quiet time, wins.
   */
  probed(usbAnswers: boolean, now: number): LogEventInput[] {
    if (!this.probing) return []
    this.probing = false
    if (this.quiet) return []
    if (usbAnswers) {
      this.cockpitSilent = true
      this.silentFrom = this.probeFrom
      return this.update('device: the Gateway answers; its cockpit side sends no status', now)
    }
    if (!this.answeredOnce) {
      this.askedAt = undefined
      return []
    }
    this.noAnswer = true
    return this.update(`device: no roster reply for ${SECS} s`, now)
  }

  /** A roster request went out. A later one doesn't restart the clock. */
  asked(now: number): void {
    this.askedAt ??= now
    this.lastAskAt = now
  }

  /**
   * Ask again now (G1): a request has gone unanswered for GATEWAY_REASK_MS since the latest ask.
   * Only once it has answered since the port opened, as "not responding" is: a Gateway built
   * without node status is left to the regular poll. Nothing is pending through a calibration
   * pause (tick), so there is no re-ask then either.
   */
  reaskDue(now: number): boolean {
    return (
      this.answeredOnce &&
      this.askedAt !== undefined &&
      this.lastAskAt !== undefined &&
      now - this.lastAskAt >= GATEWAY_REASK_MS
    )
  }

  /** Any `_NODE_STATUS` / `_NODE_STATUS_END` line: it answers. */
  answered(raw: string, now: number): LogEventInput[] {
    this.askedAt = undefined
    this.answeredOnce = true
    this.probeDue = false
    this.probing = false
    if (!this.noAnswer && !this.cockpitSilent) return []
    this.noAnswer = false
    this.cockpitSilent = false
    this.silentFrom = undefined
    return this.update(raw, now)
  }

  /** Its own row (node 0) arrived, fault labels filled in. */
  report(n: NodeStatus, raw: string, now: number): LogEventInput[] {
    this.row = n
    return this.update(raw, now)
  }

  /**
   * This port's connect read found it recovered itself this boot (#169). Shown until the link
   * goes (reset); an Events row only when it's new since the last row for this Gateway.
   */
  recovered(r: GatewayRecovery, now: number): LogEventInput[] {
    const key = r.serial ?? ''
    const fresh = isNewRecovery(this.logged.get(key), r)
    if (fresh) this.logged.set(key, { bootAt: r.bootAt, reattaches: r.reattaches })
    this.recovery = r.how
    return this.update(RECOVERED[r.how].raw, now, fresh ? r.how : undefined)
  }

  /**
   * Called on the link's flush tick while the port is open. `paused`: a calibration exchange holds
   * the link, and a roster request going unanswered then is not news, so the clock starts over;
   * so it does while the cockpit side is quiet (#187). Clock only: "not responding" ends with an
   * answer, never with a pause. Without an uploader to ask, armed by its first answer since the
   * port opened.
   */
  tick(now: number, paused = false): LogEventInput[] {
    if (paused || this.quiet) this.askedAt = undefined
    const silent = this.askedAt !== undefined && now - this.askedAt >= GATEWAY_NO_ANSWER_MS
    if (this.cockpitSilent && silent) this.silentFrom = this.askedAt
    if (this.noAnswer || this.cockpitSilent || !silent) return []
    // With an uploader to ask, the silence is judged by asking it (#187): whose is it?
    if (this.uploader) {
      if (!this.probing) this.probeDue = true
      return []
    }
    if (!this.answeredOnce) return []
    this.noAnswer = true
    return this.update(`device: no roster reply for ${SECS} s`, now)
  }

  private update(raw: string, now: number, newRecovery?: GatewayRecoveredHow): LogEventInput[] {
    const prev = this.current
    const next = gatewayStatus(this.row, this.noAnswer, this.recovery, this.cockpitSilent)
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      this.current = next
      this.changed = true
    } else if (!newRecovery) return []
    return gatewayEvents(prev, next, this.row, raw, now, newRecovery)
  }

  /**
   * The cockpit side is not responding, judged by requests sent at `t` or later (#177): a verdict
   * from before an update says nothing about the cockpit side after it.
   */
  cockpitSilentSince(t: number): boolean {
    return this.cockpitSilent && this.silentFrom !== undefined && this.silentFrom >= t
  }

  status(): GatewayStatus | undefined {
    return this.current
  }

  /** True once since the last call if the status changed. */
  takeChanged(): boolean {
    const c = this.changed
    this.changed = false
    return c
  }
}

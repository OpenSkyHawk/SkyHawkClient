import { describe, expect, it } from 'vitest'
import {
  GATEWAY_NO_ANSWER_MS,
  GATEWAY_REASK_MS,
  GatewayWatch,
  gatewayEvents,
  gatewayStatus,
  shownHealth,
  shownStatus
} from './gateway-health'
import { eventText } from '@shared/format'
import type { LogEventInput } from '@shared/events'
import type { NodeStatus } from '@shared/nodes'
import { nodeStatus } from '../../test-fixtures/nodes'
import type { GatewayRecovery } from './gateway-diag'

const node0 = (over: Partial<NodeStatus> = {}): NodeStatus =>
  nodeStatus(0, { rxCount: 5, dieTempC: 42, nodeKind: 3, ...over })

const st = (over: Partial<NodeStatus> = {}, notResponding = false) =>
  gatewayStatus(node0(over), notResponding)! // a row always has a status

const short = (es: LogEventInput[]): string[] =>
  es.map((e) => `${e.name}: ${eventText(e)} [${e.severity}]`)

describe('gatewayStatus — the one place the Gateway’s health is decided', () => {
  it('nothing to say before it reports and while it answers', () => {
    expect(gatewayStatus(undefined, false)).toBeUndefined()
  })

  it('healthy, with its die temperature when it has one', () => {
    // Its firmware rides along (#171); 0.0.0 in the fixture = not reported.
    expect(st()).toEqual({
      severity: 'ok',
      kind: 'ok',
      label: 'OK · 42 °C',
      firmware: { version: null, tooNew: false, supportedMajor: 1 }
    })
    expect(st({ dieTempC: null }).label).toBe('OK')
  })

  it('judges nothing before its health frame (kind 0): no OK, no overheat or fault', () => {
    expect(gatewayStatus(node0({ nodeKind: 0, dieTempC: null }), false)).toBeUndefined()
    expect(
      gatewayStatus(node0({ nodeKind: 0, overheat: true, degraded: true, faultId: 9 }), false)
    ).toBeUndefined()
  })

  it('bus-off and error-passive are live in every row, health frame or not', () => {
    expect(gatewayStatus(node0({ nodeKind: 0, boff: true }), false)?.kind).toBe('bus-off')
    expect(gatewayStatus(node0({ nodeKind: 0, epvf: true }), false)?.kind).toBe('error-passive')
  })

  it('applies no threshold: a hot die or high TEC without the flag is healthy', () => {
    expect(st({ dieTempC: 95, tec: 200 }).severity).toBe('ok')
  })

  it('warnings: overheat, error-passive, a fault code — each with its note', () => {
    expect(st({ overheat: true, dieTempC: 78 })).toMatchObject({
      severity: 'warn',
      kind: 'overheat',
      label: 'Overheat · 78 °C',
      note: 'The Gateway raised its own temperature trip. Check the airflow around it.'
    })
    expect(st({ epvf: true, tec: 131 })).toMatchObject({
      severity: 'warn',
      kind: 'error-passive',
      label: 'Error-passive'
    })
    // Plain words for the user; the counters go in the log row.
    expect(st({ epvf: true, tec: 131 }).note).toBe(
      'Its CAN error count is high, so it may lose an occasional panel input on the way to DCS. Usually cabling or termination; it also happens when no other board is on the bus.'
    )
    const dup = st({ degraded: true, faultId: 9, faultLabel: 'Duplicate NODE_ID' })
    expect(dup).toMatchObject({ severity: 'warn', kind: 'fault', label: 'Duplicate NODE_ID' })
    expect(dup.note).toMatch(/uses NODE_ID 0, the Gateway’s own/)
  })

  it('a fault code it has no words for: the dictionary label, else the code; no note', () => {
    expect(st({ degraded: true, faultId: 1, faultLabel: 'I2C peripheral' })).toEqual({
      severity: 'warn',
      kind: 'fault',
      label: 'I2C peripheral',
      note: undefined,
      problem: true,
      firmware: { version: null, tooNew: false, supportedMajor: 1 }
    })
    expect(st({ faultId: 0x2a }).label).toBe('Unknown fault (0x2A)')
  })

  it('errors carry the Overview alert; warnings never do', () => {
    const b = st({ boff: true })
    expect(b).toMatchObject({ severity: 'err', kind: 'bus-off', label: 'Bus-off' })
    expect(b.alert?.head).toBe('The Gateway can’t reach your panels')
    expect(st({ overheat: true }).alert).toBeUndefined()
    const nr = gatewayStatus(undefined, true)!
    expect(nr).toMatchObject({ severity: 'err', kind: 'not-responding', label: 'Not responding' })
    expect(nr.note).toBe(
      'No answer for 5 s while the port is open. Unplug its USB cable and plug it back in.'
    )
    expect(nr.alert?.head).toBe('Gateway not responding')
  })

  it('worst only: not responding > bus-off > overheat > error-passive > fault code', () => {
    const all = { boff: true, overheat: true, epvf: true, faultId: 9 }
    expect(st(all, true).kind).toBe('not-responding')
    expect(st(all).kind).toBe('bus-off')
    expect(st({ ...all, boff: false }).kind).toBe('overheat')
    expect(st({ epvf: true, faultId: 9 }).kind).toBe('error-passive')
  })
})

describe('gatewayEvents — rows read the status', () => {
  const ev = (prev: Partial<NodeStatus> | null, next: Partial<NodeStatus> | null) =>
    short(
      gatewayEvents(
        prev ? st(prev) : undefined,
        next ? st(next) : undefined,
        next ? node0(next) : undefined,
        'r',
        1
      )
    )

  it('a healthy first report makes no row; a problem already there does', () => {
    expect(ev(null, {})).toEqual([])
    expect(ev(null, { overheat: true })).toEqual(['Gateway: overheat [warn]'])
  })

  it('raised and cleared, in the node rows’ words', () => {
    expect(ev({}, { boff: true })).toEqual(['Gateway: bus-off [error]'])
    expect(ev({ boff: true }, {})).toEqual(['Gateway: bus-off cleared [info]'])
    // Error-passive is TEC or REC at 128 or more: both counters, as reported.
    expect(ev({}, { epvf: true, tec: 3, rec: 140 })).toEqual([
      'Gateway: error-passive · TEC 3 · REC 140 [warn]'
    ])
    expect(ev({}, { faultId: 9, faultLabel: 'Duplicate NODE_ID' })).toEqual([
      'Gateway: degraded · Duplicate NODE_ID [warn]'
    ])
  })

  it('a temperature change is not news; a new fault code is', () => {
    expect(ev({ overheat: true, dieTempC: 78 }, { overheat: true, dieTempC: 80 })).toEqual([])
    expect(ev({ faultId: 5 }, { faultId: 9 })).toEqual([
      'Gateway: degraded · Unknown fault (0x09) [warn]'
    ])
  })

  it('a worse problem takes over silently; a milder one says the worse one cleared', () => {
    expect(ev({ overheat: true }, { overheat: true, boff: true })).toEqual([
      'Gateway: bus-off [error]'
    ])
    expect(ev({ overheat: true, boff: true }, { overheat: true })).toEqual([
      'Gateway: bus-off cleared [info]',
      'Gateway: overheat [warn]'
    ])
  })
})

describe('GatewayWatch — not responding', () => {
  /** A watch whose Gateway has answered once since the port opened. */
  const armed = (): GatewayWatch => {
    const w = new GatewayWatch()
    w.answered('_NODE_STATUS_END', 0)
    return w
  }

  it('never fires for a Gateway that has not answered since the port opened', () => {
    const w = new GatewayWatch() // e.g. built without node status
    w.asked(0)
    expect(w.tick(GATEWAY_NO_ANSWER_MS * 10)).toEqual([])
    expect(w.status()).toBeUndefined()
  })

  it('fires once a request goes unanswered for the full window', () => {
    const w = armed()
    w.takeChanged()
    w.asked(1000)
    expect(w.tick(1000 + GATEWAY_NO_ANSWER_MS - 1)).toEqual([])
    expect(w.status()).toBeUndefined()
    const out = w.tick(1000 + GATEWAY_NO_ANSWER_MS)
    expect(short(out)).toEqual(['Gateway: not responding · no answer for 5 s [error]'])
    expect(w.status()?.kind).toBe('not-responding')
    expect(w.takeChanged()).toBe(true)
    // Said once, not on every tick.
    expect(w.tick(1000 + GATEWAY_NO_ANSWER_MS + 200)).toEqual([])
    expect(w.takeChanged()).toBe(false)
  })

  it('counts from the oldest unanswered request — a later poll does not restart it', () => {
    const w = armed()
    w.asked(0)
    w.asked(GATEWAY_NO_ANSWER_MS - 1)
    expect(w.tick(GATEWAY_NO_ANSWER_MS)).toHaveLength(1)
  })

  it('any answer resets the clock; after not responding it logs "responding again"', () => {
    const w = armed()
    w.asked(0)
    expect(w.answered('_NODE_STATUS_END', 10)).toEqual([])
    expect(w.tick(GATEWAY_NO_ANSWER_MS + 10)).toEqual([])
    w.asked(20_000)
    w.tick(20_000 + GATEWAY_NO_ANSWER_MS)
    expect(short(w.answered('_NODE_STATUS_END', 26_000))).toEqual([
      'Gateway: responding again [info]'
    ])
    expect(w.status()).toBeUndefined()
  })

  it('answering with a problem: responding again, then the problem', () => {
    const w = armed()
    w.asked(0)
    w.tick(GATEWAY_NO_ANSWER_MS)
    const out = [...w.answered('r', 6000), ...w.report(node0({ boff: true }), 'r', 6000)]
    expect(short(out)).toEqual(['Gateway: responding again [info]', 'Gateway: bus-off [error]'])
  })

  it('a calibration exchange pauses the clock but never ends "not responding"', () => {
    const w = armed()
    w.asked(0)
    expect(w.tick(GATEWAY_NO_ANSWER_MS, true)).toEqual([])
    expect(w.tick(GATEWAY_NO_ANSWER_MS * 2)).toEqual([]) // nothing pending after the pause
    w.asked(20_000)
    w.tick(20_000 + GATEWAY_NO_ANSWER_MS)
    w.tick(30_000, true)
    expect(w.status()?.kind).toBe('not-responding')
  })

  it('reset (port open / close) starts over', () => {
    const w = armed()
    w.asked(0)
    w.tick(GATEWAY_NO_ANSWER_MS)
    w.report(node0({ overheat: true }), 'r', 1)
    w.reset()
    expect(w.status()).toBeUndefined()
    w.asked(60_000) // not armed again until it answers on the new port
    expect(w.tick(70_000)).toEqual([])
  })
})

describe('GatewayWatch — the re-ask (G1)', () => {
  const armed = (): GatewayWatch => {
    const w = new GatewayWatch()
    w.answered('_NODE_STATUS_END', 0)
    return w
  }

  it('asks again once a request has gone unanswered for GATEWAY_REASK_MS, and after each re-ask', () => {
    const w = armed()
    w.asked(1000)
    expect(w.reaskDue(1000 + GATEWAY_REASK_MS - 1)).toBe(false)
    expect(w.reaskDue(1000 + GATEWAY_REASK_MS)).toBe(true)
    w.asked(2000) // the re-ask
    expect(w.reaskDue(2500)).toBe(false)
    expect(w.reaskDue(3000)).toBe(true)
    w.answered('_NODE_STATUS 00…', 3100)
    expect(w.reaskDue(10_000), 'answered: nothing to ask again').toBe(false)
  })

  it('leaves room for four re-asks inside the not-responding window', () => {
    // Five asks unanswered in a row before "not responding": one lost reply can never trip it.
    expect(Math.floor((GATEWAY_NO_ANSWER_MS - 1) / GATEWAY_REASK_MS)).toBeGreaterThanOrEqual(4)
  })

  it('never for a Gateway that has not answered since the port opened, nor through a pause', () => {
    const fresh = new GatewayWatch()
    fresh.asked(0)
    expect(fresh.reaskDue(60_000), 'left to the regular poll').toBe(false)
    const w = armed()
    w.asked(0)
    w.tick(500, true) // a calibration exchange holds the link
    expect(w.reaskDue(5000)).toBe(false)
  })

  it('one lost reply, re-asked and answered, never reads as "not responding"', () => {
    const w = armed()
    w.asked(5000) // the poll: its reply is lost
    let t = 5000
    const out: LogEventInput[] = []
    for (; t < 5000 + GATEWAY_NO_ANSWER_MS * 2; t += 200) {
      out.push(...w.tick(t))
      if (w.reaskDue(t)) {
        w.asked(t) // the re-ask: answered at once
        out.push(...w.answered('_NODE_STATUS_END 1', t + 5))
      }
    }
    expect(out).toEqual([])
    expect(w.status()).toBeUndefined()
  })
})

describe('GatewayWatch — its own row', () => {
  it('pushes only when the status changes (not uptime or rxCount)', () => {
    const w = new GatewayWatch()
    w.takeChanged()
    expect(w.report(node0(), 'r', 1)).toEqual([])
    expect(w.takeChanged()).toBe(true)
    expect(w.status()?.label).toBe('OK · 42 °C')
    w.report(node0({ uptimeSec: 999, rxCount: 77 }), 'r', 2)
    expect(w.takeChanged()).toBe(false)
    w.report(node0({ dieTempC: 43 }), 'r', 3)
    expect(w.takeChanged()).toBe(true)
  })

  it('logs problems raised and cleared, with the source line', () => {
    const w = new GatewayWatch()
    w.report(node0(), 'r', 1)
    const [e] = w.report(node0({ boff: true }), '_NODE_STATUS 0001…', 2)
    expect(e).toMatchObject({ t: 2, source: 'client', name: 'Gateway', raw: '_NODE_STATUS 0001…' })
    expect(short(w.report(node0(), 'r', 3))).toEqual(['Gateway: bus-off cleared [info]'])
  })
})

describe('what the surfaces may show (R3.4a: gateway-view.ts before)', () => {
  it('not responding is about the link; nothing else is', () => {
    expect(gatewayStatus(undefined, true)?.aboutLink).toBe(true)
    for (const over of [{}, { boff: true }, { overheat: true }, { epvf: true }, { faultId: 9 }]) {
      expect(st(over).aboutLink, JSON.stringify(over)).toBeUndefined()
    }
  })

  it('the health only while the link is up; device:status leaves it out while down', () => {
    const g = st({ boff: true })
    expect(shownHealth(g, true)).toBe(g)
    expect(shownHealth(g, false)).toBeUndefined()
    const up = { state: 'connected' as const, portPath: '/dev/x', gateway: g }
    expect(shownStatus(up)).toBe(up)
    expect(shownStatus({ ...up, state: 'reconnecting' })).toEqual({
      state: 'reconnecting',
      portPath: '/dev/x'
    })
    const none = { state: 'no-device' as const }
    expect(shownStatus(none)).toBe(none)
  })
})

// ── it recovered itself this boot (#169) ────────────────────────────────────

/** A recovery as the connect read hands it on: one re-plug, booted at 1 000 000 (client clock). */
const rec = (over: Partial<GatewayRecovery> = {}): GatewayRecovery => ({
  how: 're-plug',
  bootAt: 1_000_000,
  reattaches: 1,
  serial: 'GW1',
  ...over
})

describe('gateway-health.recovered-alone', () => {
  it('beside a healthy cockpit side: warn, its line, the row as it is — never err, no alert', () => {
    const g = gatewayStatus(node0(), false, 're-plug')!
    expect(g).toMatchObject({ severity: 'warn', kind: 'ok', label: 'OK · 42 °C' })
    expect(g.alert).toBeUndefined()
    expect(g.problem, 'a recovery is never "a problem"').toBeUndefined()
    expect(g.noHealth).toBeUndefined()
    expect(g.recovered).toEqual({
      how: 're-plug',
      note: 'Recovered itself since it was plugged in — re-plugged itself to recover its link to this computer.'
    })
  })

  it('each way reads as itself, and never names the transport', () => {
    expect(gatewayStatus(node0(), false, 'recovery')!.recovered!.note).toBe(
      'Recovered itself since it was plugged in — restarted itself to recover its link to this computer.'
    )
    expect(gatewayStatus(node0(), false, 'watchdog')!.recovered!.note).toBe(
      'Recovered itself since it was plugged in — its watchdog restarted it.'
    )
    for (const how of ['recovery', 're-plug', 'watchdog'] as const) {
      expect(gatewayStatus(node0(), false, how)!.recovered!.note).not.toMatch(/USB|UART|CAN|CDC/)
    }
  })

  it('enough for a status before its cockpit side reports: unreported, warn', () => {
    expect(gatewayStatus(undefined, false, 'recovery')).toMatchObject({
      severity: 'warn',
      kind: 'unreported',
      noHealth: true
    })
    expect(gatewayStatus(undefined, false, 'recovery')?.problem).toBeUndefined()
    expect(gatewayStatus(node0({ nodeKind: 0 }), false, 'recovery')).toMatchObject({
      severity: 'warn',
      kind: 'unreported',
      firmware: expect.anything()
    })
  })

  it('a milder problem beside it keeps its own severity and label', () => {
    expect(gatewayStatus(node0({ epvf: true }), false, 're-plug')).toMatchObject({
      severity: 'warn',
      kind: 'error-passive',
      recovered: { how: 're-plug' }
    })
  })
})

describe('gateway-health.recovered-with-fault', () => {
  it('bus-off and a recovery: err and the alert from bus-off, the recovery still on the status', () => {
    const g = gatewayStatus(node0({ boff: true }), false, 'recovery')!
    expect(g).toMatchObject({
      severity: 'err',
      kind: 'bus-off',
      problem: true,
      recovered: { how: 'recovery' }
    })
    expect(g.alert).toEqual(st({ boff: true }).alert)
  })

  it('not responding and a recovery: about the link, the recovery still on the status', () => {
    expect(gatewayStatus(undefined, true, 'watchdog')).toMatchObject({
      severity: 'err',
      kind: 'not-responding',
      aboutLink: true,
      recovered: { how: 'watchdog' }
    })
  })
})

describe('events: one Log › Events row per new recovery', () => {
  /** The watch for one open port, its cockpit side healthy. */
  const opened = (w: GatewayWatch): void => {
    w.reset()
    w.report(node0(), 'r', 1)
  }

  it('events.first-recovery: the first connect that reads a recovery writes one warn row', () => {
    const w = new GatewayWatch()
    opened(w)
    const es = w.recovered(rec({ how: 'recovery', reattaches: 0 }), 5)
    expect(short(es)).toEqual([
      'Gateway: recovered itself · restarted itself to recover its link to this computer [warn]'
    ])
    expect(es[0]).toMatchObject({
      t: 5,
      source: 'client',
      raw: 'device: recovered itself · restarted to recover its link'
    })
    expect(w.status()?.recovered?.how).toBe('recovery')
  })

  it('events.no-duplicate-on-reconnect: same Gateway, same boot, same counts → shown again, no row', () => {
    const w = new GatewayWatch()
    opened(w)
    expect(w.recovered(rec(), 5)).toHaveLength(1)
    opened(w) // the port closes and opens again
    expect(w.status()?.recovered).toBeUndefined() // dropped with the link
    expect(w.recovered(rec({ bootAt: 1_000_300 }), 9)).toEqual([])
    expect(w.status()).toMatchObject({ severity: 'warn', recovered: { how: 're-plug' } })
  })

  it('events.new-reattach-same-boot: one more re-plug in the same boot → one new row', () => {
    const w = new GatewayWatch()
    opened(w)
    w.recovered(rec(), 5)
    opened(w)
    expect(short(w.recovered(rec({ reattaches: 2 }), 9))).toEqual([
      'Gateway: recovered itself · re-plugged itself to recover its link to this computer [warn]'
    ])
  })

  it('events.new-boot: a later boot → a new row, even with the same count', () => {
    const w = new GatewayWatch()
    opened(w)
    w.recovered(rec(), 5)
    opened(w)
    expect(w.recovered(rec({ bootAt: 5_000_000 }), 9)).toHaveLength(1)
  })

  it('events.per-gateway: two serials keep separate memory; none reported shares one key', () => {
    const w = new GatewayWatch()
    opened(w)
    expect(w.recovered(rec({ serial: 'GW1' }), 5)).toHaveLength(1)
    opened(w)
    expect(w.recovered(rec({ serial: 'GW2' }), 6)).toHaveLength(1)
    opened(w)
    expect(w.recovered(rec({ serial: 'GW1' }), 7)).toEqual([])
    opened(w)
    expect(w.recovered(rec({ serial: undefined }), 8)).toHaveLength(1)
    opened(w)
    expect(w.recovered(rec({ serial: undefined }), 9)).toEqual([])
  })

  it('no "cleared" row and no status row for it: the cockpit side reporting later is quiet', () => {
    const w = new GatewayWatch()
    w.reset()
    expect(short(w.recovered(rec(), 5))).toEqual([
      'Gateway: recovered itself · re-plugged itself to recover its link to this computer [warn]'
    ])
    expect(w.status()?.kind).toBe('unreported')
    expect(w.report(node0(), 'r', 6)).toEqual([])
    expect(w.status()).toMatchObject({ kind: 'ok', severity: 'warn' })
    w.reset()
    expect(w.status()).toBeUndefined()
  })

  it('a problem beside it is logged as before, at its own severity', () => {
    const w = new GatewayWatch()
    opened(w)
    w.recovered(rec(), 5)
    expect(short(w.report(node0({ epvf: true }), 'r', 6))).toEqual([
      'Gateway: error-passive · TEC 0 · REC 0 [warn]'
    ])
    expect(short(w.report(node0(), 'r', 7))).toEqual(['Gateway: error-passive cleared [info]'])
  })
})

describe('#187 whose silence: the cockpit side’s, or the whole Gateway’s', () => {
  const T = 1_000_000
  /** A watch that has answered once, its uploader known, then a request unanswered for 5 s. */
  function silent(uploader: boolean, answered = true) {
    const w = new GatewayWatch()
    w.cockpitSide({ uploader, quiet: false })
    if (answered) w.answered('_NODE_STATUS_END 1', T)
    w.asked(T)
    return w
  }

  it('with an uploader, the silence is asked about once, never judged on the clock alone', () => {
    const w = silent(true)
    expect(w.tick(T + GATEWAY_NO_ANSWER_MS)).toEqual([])
    expect(w.status()?.kind).not.toBe('not-responding')
    expect(w.takeProbe()).toBe(true)
    expect(w.takeProbe()).toBe(false)
    // While the probe is out, the clock asks nothing more.
    w.tick(T + GATEWAY_NO_ANSWER_MS + 200)
    expect(w.takeProbe()).toBe(false)
  })

  it('the USB side answers: the cockpit side is not responding — red, its own words, never “unplug”', () => {
    const w = silent(true)
    w.tick(T + GATEWAY_NO_ANSWER_MS)
    w.takeProbe()
    const rows = w.probed(true, T + GATEWAY_NO_ANSWER_MS + 10)
    expect(w.status()).toMatchObject({
      severity: 'err',
      kind: 'not-responding',
      label: 'Cockpit side not responding',
      cockpitSide: true,
      problem: true
    })
    expect(`${w.status()!.note} ${w.status()!.alert!.text}`).not.toMatch(/unplug|CAN|USB|serial/i)
    expect(w.status()!.note).toMatch(/reset button on the Gateway board/)
    expect(short(rows)).toEqual([
      'Gateway: cockpit side not responding · the Gateway answers; its cockpit side doesn’t [error]'
    ])
    // Its first row clears it.
    expect(short(w.answered('_NODE_STATUS ...', T + 20_000))).toEqual([
      'Gateway: responding again [info]'
    ])
    expect(w.status()?.cockpitSide).toBeUndefined()
  })

  it('the USB side doesn’t answer either: #94’s Gateway not responding', () => {
    const w = silent(true)
    w.tick(T + GATEWAY_NO_ANSWER_MS)
    w.takeProbe()
    w.probed(false, T + GATEWAY_NO_ANSWER_MS + 10)
    expect(w.status()).toMatchObject({ kind: 'not-responding', label: 'Not responding' })
    expect(w.status()?.cockpitSide).toBeUndefined()
  })

  it('silent since the port opened (a bridge waiting in its bootloader): still judged (C4)', () => {
    const w = silent(true, false)
    w.tick(T + GATEWAY_NO_ANSWER_MS)
    expect(w.takeProbe()).toBe(true)
    w.probed(true, T + GATEWAY_NO_ANSWER_MS + 10)
    expect(w.status()?.cockpitSide).toBe(true)
  })

  it('a probe whose answer outlives a calibration pause still counts', () => {
    const w = silent(true)
    w.tick(T + GATEWAY_NO_ANSWER_MS)
    w.takeProbe()
    w.tick(T + GATEWAY_NO_ANSWER_MS + 100, true) // the probe itself gates the export
    w.probed(true, T + GATEWAY_NO_ANSWER_MS + 150)
    expect(w.status()?.cockpitSide).toBe(true)
  })

  it('quiet (its update runs, or it returns to its app): the clock is paused, nothing is judged', () => {
    const w = silent(true)
    w.cockpitSide({ uploader: true, quiet: true })
    w.tick(T + 60_000)
    expect(w.takeProbe()).toBe(false)
    expect(w.status()?.kind).not.toBe('not-responding')
    // #94's rule doesn't fire meanwhile either.
    const old = silent(false)
    old.cockpitSide({ uploader: false, quiet: true })
    old.tick(T + 60_000)
    expect(old.status()?.kind).not.toBe('not-responding')
  })

  it('a request sent in the quiet time doesn’t count towards a verdict after it (#177)', () => {
    const w = silent(true)
    w.cockpitSide({ uploader: true, quiet: true })
    w.asked(T + 1_000) // the poll goes on
    w.cockpitSide({ uploader: true, quiet: false }) // before the next tick
    w.asked(T + 3_000)
    w.tick(T + 1_000 + GATEWAY_NO_ANSWER_MS)
    expect(w.takeProbe()).toBe(false)
    w.tick(T + 3_000 + GATEWAY_NO_ANSWER_MS)
    expect(w.takeProbe()).toBe(true)
    w.probed(true, T + 3_010 + GATEWAY_NO_ANSWER_MS)
    expect(w.cockpitSilentSince(T + 3_000)).toBe(true)
    expect(w.cockpitSilentSince(T + 3_001)).toBe(false)
  })
})

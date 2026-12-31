// SESSION-seam tests for the Gateway cockpit side's update (#187), through the services harness: the
// release check saves firmware 0.3.0 from a fake GitHub; a simulated Gateway answers HELLO and
// GET_CAL, runs the uploader (test-harness/fake-uploader, after Uploader.cpp) and its cockpit side
// answers the roster with its own row and board 1's — silent while it is flashed, or when the test
// says so. The test reads only pushes, intents and the bytes on the wire.
import { describe, expect, it, vi } from 'vitest'
import { CTRL } from '@shared/app'
import { CAL_DATA_FIELD, CAL_PROTO, UPL_STATE } from '@shared/firmware'
import type { FirmwareRow } from '@shared/nodes'
import type { UpdateState } from '@shared/update'
import { stampedImage } from '../../test-fixtures/firmware-image'
import { makeServices, type Services } from '../test-harness/services'

// After the harness, so main is loaded against its fakes.
const { CAL_TYPE, buildFrame } = await import('../hid/calibration/codec')
const { buildRelease, FakeGitHub } = await import('../../test-fixtures/releases')
const { FakeUploader, flashSteps } = await import('../test-harness/fake-uploader')
const { nodeRosterRequest } = await import('../nodes/node-status-wire')
const { UPL_TYPE } = await import('../update/uploader/upl-codec')

const REQUEST = Buffer.from(nodeRosterRequest()).toString('latin1')
/** Board 1 is in your cockpit. */
const COCKPIT = { 'node-mapping.json': { version: 4, nodes: { 1: { added: true } } } }
const MAGIC = CAL_PROTO.magic
/** The 0.3.0 cockpit side's blocks, as the fake counts them for a 2 KB image. */
const BLOCKS = 32

const hex = (n: number) => n.toString(16).padStart(2, '0')
const bytes = (v: string) => v.split('.').map(Number).map(hex).join('')

/** A v4 row: present (or not), healthy, kind `kind`, firmware `v`, a bootloader (or none). */
const row = (id: number, kind: number, v: string, bootloader = true, present = true) =>
  `_NODE_STATUS ${hex(id)}${hex(+present)}000064000a00001e000000${hex(kind)}${bytes(v)}${bootloader ? '01' : '00'}00\n`

interface Sim {
  /** The USB side's release in HELLO. */
  usb: string
  /** The cockpit side's version; undefined: it sends nothing (in its bootloader, or unpowered). */
  bridge?: string
  bootloader: boolean
  /** Board 1's version. */
  panel: string
}

/**
 * The Gateway on the port: HELLO and GET_CAL answered (GET_DIAG not: older firmware's silence), the
 * uploader, and the cockpit side answering each roster request with its own row and board 1's —
 * never while it is being flashed. A flash's result moves its version (OK, VERSION_MISMATCH) or
 * leaves it silent (written into, or not confirmed).
 */
function gateway(app: Services, sim: Sim, bundle?: string) {
  /** The USB cable is out: nothing reaches the Gateway, nothing comes back; it carries on. */
  let unplugged = false
  const uploader = new FakeUploader(
    (b) => !unplugged && app.serial.receive(b),
    bundle ? stampedImage(bundle) : undefined
  )
  uploader.onFlashEnd = (result, reported) => {
    if (result === 'OK' || result === 'VERSION_MISMATCH') sim.bridge = reported
    if (['WRITE_FAILED', 'VERIFY_FAILED', 'TIMEOUT'].includes(result)) sim.bridge = undefined
  }
  let n = 0
  /** Roster replies on; off: the test drives the bus itself. */
  let roster = true
  /** The next UPL_FLASH is taken, and the cable comes out before its ACK gets back. */
  let cutOnFlash = false
  const answer = () => {
    const out = app.serial.written()
    for (; n < out.length; n++) {
      const w = out[n]!
      if (unplugged) continue
      if (cutOnFlash && MAGIC.every((m, k) => w[k] === m) && w[4] === UPL_TYPE.UPL_FLASH) {
        cutOnFlash = false
        unplugged = true // the ACK and everything after it is lost
        uploader.receive(w)
        app.serial.close()
        continue
      }
      uploader.receive(w)
      if (w.toString('latin1') === REQUEST) {
        if (roster && sim.bridge && uploader.state !== UPL_STATE.FLASHING) {
          app.serial.receive(
            row(0, 3, sim.bridge, sim.bootloader) + row(1, 1, sim.panel) + '_NODE_STATUS_END 2\n'
          )
        }
        continue
      }
      if (!MAGIC.every((m, k) => w[k] === m)) continue
      const type = w[4]!
      const seq = w[5]!
      const reply = (t: number, p?: Uint8Array) => app.serial.receive(buildFrame(t, seq, p))
      if (type === CAL_TYPE.HELLO) {
        reply(CAL_TYPE.HELLO_ACK, Uint8Array.of(1, 1, 8, ...sim.usb.split('.').map(Number)))
      }
      if (type === CAL_TYPE.GET_CAL) {
        reply(
          CAL_TYPE.CAL_DATA,
          new Uint8Array(CAL_DATA_FIELD.RECORDS + 8 * CAL_PROTO.dataRecBytes)
        )
      }
    }
  }
  return {
    uploader,
    /** The client loses the Gateway (cable out, PC asleep); the Gateway stays powered. */
    unplug() {
      unplugged = true
      app.serial.close()
    },
    plug() {
      unplugged = false
      app.serial.open()
    },
    /** Lose the link the moment the Gateway takes the next UPL_FLASH, before its ACK. */
    cutOnFlash() {
      cutOnFlash = true
    },
    /** Stop or resume answering the roster (the test sends its own lines). */
    roster(on: boolean) {
      roster = on
    },
    /** Let main run for `ms`, answering whatever it asks on the way. */
    async run(ms: number, step = 20) {
      for (let t = 0; t < ms; t += step) {
        await vi.advanceTimersByTimeAsync(step)
        answer()
      }
    },
    /** The uploader requests on the wire, by name, in order (the probe's UPL_INFOs left out). */
    asked(): string[] {
      const name = Object.fromEntries(Object.entries(UPL_TYPE).map(([k, v]) => [v, k]))
      return uploader.requests
        .map((t) => name[t]!)
        .filter((t) => t.startsWith('UPL_') && t !== 'UPL_INFO')
    }
  }
}

const update = (app: Services) => app.lastPush('update:state') as UpdateState | null
const snap = (app: Services) => app.lastPush('cockpit:snapshot')!
const fwRow = (app: Services, key: string): FirmwareRow =>
  snap(app).firmware.rows.find((r) => r.key === key)!
const health = (app: Services) => app.lastPush('device:status')?.gateway

/**
 * Launch with 0.3.0 saved (its cockpit-side image a real stamped one) and the Gateway connected:
 * the USB side on `usb`, carrying `bundle` (or none), the cockpit side on `bridge`.
 */
async function launch(o: {
  usb?: string
  bundle?: string | null
  bridge?: string | null
  bootloader?: boolean
  panel?: string
  /** Every version saved, oldest first (#177). */
  saved?: string[]
}) {
  const github = new FakeGitHub()
  const publish = (v: string) =>
    github.publish(buildRelease(v, { images: { [`gateway-bridge-${v}.bin`]: stampedImage(v) } }))
  const [first, ...rest] = o.saved ?? ['0.3.0']
  publish(first!)
  const app = makeServices({ github: github.fetch, paths: { files: COCKPIT } })
  const cached = (n: number) =>
    vi.waitFor(() => expect(app.lastPush('releases:state')?.cached).toHaveLength(n), {
      timeout: 10_000
    })
  await cached(1)
  for (const [n, v] of rest.entries()) {
    publish(v)
    await app.invoke(CTRL.releasesCheck)
    await cached(n + 2)
  }
  const sim: Sim = {
    usb: o.usb ?? '0.3.0',
    ...(o.bridge !== null && { bridge: o.bridge ?? '0.2.9' }),
    bootloader: o.bootloader ?? true,
    panel: o.panel ?? '0.3.0'
  }
  const gw = gateway(app, sim, o.bundle === null ? undefined : (o.bundle ?? '0.3.0'))
  app.serial.open()
  await gw.run(2_600) // HELLO, the DIAG timeout, GET_CAL, then UPL_INFO
  return { app, gw, sim }
}

/** Start the update and run it to its end (or `ms`); the start intent's own answer is awaited. */
async function runUpdate(
  app: Services,
  gw: ReturnType<typeof gateway>,
  ms = 3_000,
  intent: typeof CTRL.updateStart | typeof CTRL.updateRetry = CTRL.updateStart
) {
  const done = app.invoke(intent)
  await gw.run(ms)
  await done
}

/** Real file I/O (the release cache) under fake timers: wait for it, then move the clock. */
const settle = (check: () => void) => vi.waitFor(check, { timeout: 10_000, interval: 5 })

/** The run reads the saved image (real I/O) between uploader exchanges: run both until it stages. */
const untilStaging = (gw: ReturnType<typeof gateway>) =>
  vi.waitFor(
    async () => {
      await gw.run(20)
      expect(gw.uploader.requests).toContain(UPL_TYPE.UPL_BEGIN)
    },
    { timeout: 10_000, interval: 5 }
  )

describe('#187 the Gateway cockpit side, updated through its uploader', { timeout: 20_000 }, () => {
  it('bridge.status-chips: up to date, update available, newer and manual update only', async () => {
    const ok = await launch({ bridge: '0.3.0' })
    expect(fwRow(ok.app, 'cockpit')).toMatchObject({ status: 'ok', version: '0.3.0' })
    ok.app.dispose()

    const behind = await launch({ bridge: '0.2.9' })
    expect(fwRow(behind.app, 'cockpit')).toMatchObject({
      status: 'update',
      version: '0.2.9',
      to: '0.3.0',
      bundled: true,
      action: 'update',
      attention: true
    })
    behind.app.dispose()

    const newer = await launch({ bridge: '0.3.1' })
    expect(fwRow(newer.app, 'cockpit')).toMatchObject({ status: 'newer', to: '0.3.0' })
    expect(fwRow(newer.app, 'cockpit').action).toBeUndefined()
    newer.app.dispose()

    // No bootloader: never offered, and nothing goes on the wire.
    const manual = await launch({ bridge: '0.2.0', bootloader: false })
    expect(fwRow(manual.app, 'cockpit')).toMatchObject({ status: 'manual' })
    expect(fwRow(manual.app, 'cockpit').action).toBeUndefined()
    expect(manual.gw.asked()).toEqual([])
  })

  it('bridge.usb-first: the USB side behind the release points the Update to its own', async () => {
    const { app } = await launch({ usb: '0.2.9', bundle: '0.2.9', bridge: '0.2.9' })
    expect(fwRow(app, 'cockpit')).toMatchObject({
      status: 'update',
      to: '0.3.0',
      action: 'usb-first'
    })
  })

  it('bridge.bundle: nothing staged; UPL_FLASH 0, phases without staging, then it reports 0.3.0', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const confirm = update(app)!
    expect(confirm).toMatchObject({
      target: { kind: 'cockpit' },
      name: 'Gateway · cockpit side',
      from: '0.2.9',
      to: '0.3.0',
      bundle: true,
      canStart: true,
      estimateSec: 5
    })
    expect(confirm.checks).toEqual([
      { kind: 'relay', ok: true },
      { kind: 'link', ok: true },
      { kind: 'uploader', ok: true },
      { kind: 'calibration', ok: true },
      { kind: 'image', ok: true, version: '0.3.0', bundle: true }
    ])
    expect(confirm.steps.map((s) => s.key)).toEqual(['boot', 'write', 'verify', 'restart', 'ver'])

    await runUpdate(app, gw)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked()).toEqual(['UPL_FLASH'])
    const flash = gw.uploader.requests.indexOf(UPL_TYPE.UPL_FLASH)
    expect(flash).toBeGreaterThan(-1)
    // The cockpit was paused, then the run showed its writing.
    const runs = app.pushesOf('update:state').filter((s) => s?.phase === 'run')
    expect(runs.find((s) => s!.note)!.note).toEqual({ kind: 'paused' })
    expect(runs.some((s) => s!.steps.some((st) => st.key === 'write' && st.pct === 100))).toBe(true)
    // The history (#177) keeps it.
    expect(app.lastPush('update:history')).toMatchObject({
      count: 1,
      boards: {
        cockpit: [
          {
            name: 'Gateway · cockpit side',
            from: '0.2.9',
            to: '0.3.0',
            source: { kind: 'release', version: '0.3.0' },
            result: { kind: 'ok' }
          }
        ]
      }
    })
    // The row reads the new version on the next roster.
    await gw.run(6_000, 100)
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'ok', version: '0.3.0' })
  })

  it('bridge.bundle-aborts-leftover: something staged at the start is dropped before UPL_FLASH 0', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.state = UPL_STATE.STAGED // a board's image, left by another update (#175)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    expect(gw.asked()).toEqual(['UPL_ABORT', 'UPL_FLASH'])
    expect(update(app)?.phase).toBe('done')
  })

  it('bridge.no-bundle: the release image is checked, staged, then flashed', async () => {
    const { app, gw } = await launch({ bundle: null, bridge: '0.2.9' })
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'update', to: '0.3.0' })
    expect(fwRow(app, 'cockpit').bundled).toBeUndefined()
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    // The confirm step reads the saved image's identity block: built for node 0, its size.
    await settle(() =>
      expect(update(app)!.checks).toContainEqual({ kind: 'built-for', ok: true, nodeId: 0 })
    )
    expect(update(app)).toMatchObject({ sizeKb: 2, canStart: true })
    expect(update(app)!.bundle).toBeUndefined()
    expect(update(app)!.steps.map((s) => s.key)[0]).toBe('stage')
    const done = app.invoke(CTRL.updateStart)
    await untilStaging(gw)
    await gw.run(3_000)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked().filter((t) => t !== 'UPL_DATA')).toEqual([
      'UPL_BEGIN',
      'UPL_END',
      'UPL_FLASH'
    ])
  })

  it('bridge.not-staged: UPL_FLASH 0 refused NOT_STAGED stages the release image', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.bundleGone = true
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await untilStaging(gw)
    await gw.run(3_000)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked().filter((t) => t !== 'UPL_DATA')).toEqual([
      'UPL_FLASH',
      'UPL_BEGIN',
      'UPL_END',
      'UPL_FLASH'
    ])
  })

  it('bridge.roster-held: the short boot roster offlines no board; the next full one judges', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    expect(snap(app).views.find((v) => v.entry.nodeId === 1)?.entry.availability).toBe('online')
    gw.uploader.stepMs = 400
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await gw.run(1_000)
    // Paused: the plan's ↻ and hint, every board row PAUSED, the cockpit row UPDATING.
    expect(snap(app).cockpitUpdating).toBe(true)
    expect(fwRow(app, '1')).toMatchObject({ status: 'paused' })
    expect(fwRow(app, 'cockpit')).toMatchObject({
      status: 'updating',
      version: '0.2.9',
      to: '0.3.0'
    })
    await gw.run(2_000)
    // While confirming, the restarted bridge seeds the host with its own row only.
    app.serial.receive(row(0, 0, '0.3.0') + '_NODE_STATUS_END 1\n')
    await gw.run(2_000)
    await done
    expect(update(app)?.phase).toBe('done')
    gw.roster(false)
    // Its boot roster again, before a poll period passed: still judges nothing.
    app.serial.receive(row(0, 3, '0.3.0') + '_NODE_STATUS_END 1\n')
    await gw.run(500)
    expect(snap(app).views.find((v) => v.entry.nodeId === 1)?.entry.availability).toBe('online')
    expect(snap(app).cockpitUpdating).toBe(false)
    gw.roster(true)
    await gw.run(6_000, 100)
    expect(snap(app).views.find((v) => v.entry.nodeId === 1)?.entry.availability).toBe('online')
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'ok', version: '0.3.0' })
  })

  it('bridge.not-responding-retry: the Gateway answers, its cockpit side doesn’t → Retry the update', async () => {
    const { app, gw, sim } = await launch({ bridge: null })
    await gw.run(12_000, 100)
    expect(health(app)).toMatchObject({
      severity: 'err',
      kind: 'not-responding',
      cockpitSide: true
    })
    expect(health(app)?.note).not.toMatch(/unplug/i)
    expect(fwRow(app, 'cockpit')).toMatchObject({
      status: 'not-responding',
      action: 'retry',
      attention: true
    })
    // The boards are unknown, not offline: the Gateway can't see the bus.
    expect(fwRow(app, '1')).toMatchObject({ status: 'not-reported' })
    expect(snap(app).attention.cockpitSide).toEqual({ flag: 'NOT RESPONDING' })
    expect(snap(app).attention.gateway).toBeUndefined()

    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)).toMatchObject({ fromState: 'not-responding', to: '0.3.0', bundle: true })
    expect(update(app)!.from).toBeUndefined()
    await runUpdate(app, gw)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(sim.bridge).toBe('0.3.0')
    expect(app.lastPush('update:history')).toMatchObject({
      count: 1,
      boards: {
        cockpit: [
          {
            name: 'Gateway · cockpit side',
            fromState: 'not-responding',
            to: '0.3.0',
            source: { kind: 'release', version: '0.3.0' },
            result: { kind: 'ok' }
          }
        ]
      }
    })
    await gw.run(6_000, 100)
    expect(health(app)?.kind).not.toBe('not-responding')
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'ok' })
  })

  it('bridge.no-response: the instruction, no clock; Retry says press again from its start', async () => {
    const { app, gw, sim } = await launch({ bridge: '0.2.9' })
    gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'no-response' },
      after: 'refused'
    })
    // The cockpit side may sit in its bootloader for 30 s: its silence isn't "not responding".
    sim.bridge = undefined
    await gw.run(25_000, 250)
    expect(health(app)?.kind).not.toBe('not-responding')
    // Retry: the press-again prompt from the start of the attempt, then caught.
    sim.bridge = '0.2.9'
    const retry = app.invoke(CTRL.updateRetry)
    await gw.run(50)
    expect(update(app)).toMatchObject({ phase: 'run', note: { kind: 'press-reset' } })
    await gw.run(3_000)
    await retry
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
  })

  it('bridge.not-responding waits out the 30 s after a refused update, then shows', async () => {
    const { app, gw, sim } = await launch({ bridge: '0.2.9' })
    gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    app.invoke(CTRL.updateClose)
    sim.bridge = undefined // it never came back
    await gw.run(28_000, 250)
    expect(fwRow(app, 'cockpit').status).not.toBe('not-responding')
    await gw.run(14_000, 250)
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'not-responding', action: 'retry' })
  })

  it('bridge.retry-note: attempt 1 is a note, never a step back; then recovered', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.next = {
      steps: [...flashSteps(BLOCKS).slice(0, 5), ...flashSteps(BLOCKS, 1)]
    }
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw, 4_000)
    const runs = app.pushesOf('update:state').filter((s) => s?.phase === 'run') as UpdateState[]
    const notes = runs.map((s) => s.note?.kind).filter((k, i, a) => k && k !== a[i - 1])
    expect(notes).toEqual(['paused', 'retrying', 'recovered'])
    expect(runs.find((s) => s.note?.kind === 'retrying')!.note).toEqual({
      kind: 'retrying',
      n: 1,
      of: 2
    })
    // The step the run is on never goes back, and writing's progress never drops.
    const on = runs.map((s) => s.steps.findIndex((st) => st.state === 'on'))
    expect(on).toEqual([...on].sort((a, b) => a - b))
    const pct = runs.map((s) => s.steps.find((st) => st.key === 'write')?.pct ?? -1)
    const written = pct.filter((p) => p >= 0)
    expect(written).toEqual([...written].sort((a, b) => a - b))
    expect(update(app)?.phase).toBe('done')
  })

  it('history.reopened (#177): after a failed write, a new dialog never claims the old version', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    gw.roster(false) // it sits in its bootloader: nobody answers the roster
    await runUpdate(app, gw)
    expect(update(app)).toMatchObject({ failure: { kind: 'write-failed' }, after: 'erased' })
    // At once, while its old row still stands, and after its silence reads as not responding.
    for (const wait of [0, 8_000, 5_000]) {
      app.invoke(CTRL.updateClose)
      await gw.run(wait, 100)
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      expect(update(app)).toMatchObject({ phase: 'confirm', fromState: 'not-responding' })
      gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
      await runUpdate(app, gw)
      expect(update(app)).toMatchObject({ failure: { kind: 'no-response' }, after: 'erased' })
      const last = app.lastPush('update:history')!.last!
      expect(last).toMatchObject({ fromState: 'not-responding', result: { after: 'erased' } })
      expect(last.from).toBeUndefined()
    }
    // Updated, its row still to come: it runs what it reported.
    app.invoke(CTRL.updateClose)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    expect(update(app)?.phase).toBe('done')
    app.invoke(CTRL.updateClose)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)).toMatchObject({ phase: 'confirm', from: '0.3.0' })
  })

  describe('history.reopened (#177): it ran after the last attempt, then stopped responding', () => {
    const NO_ANSWER = {
      steps: [{ phase: 'ENTERING_BOOT' as const }],
      result: 'NO_RESPONSE' as const
    }
    /** The sheet says so; so must its dialog, and the history of a Retry nobody answers. */
    async function saysNotResponding(app: Services, gw: ReturnType<typeof gateway>) {
      expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'not-responding', action: 'retry' })
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      expect(update(app)).toMatchObject({ phase: 'confirm', fromState: 'not-responding' })
      expect(update(app)!.from).toBeUndefined()
      gw.uploader.next = NO_ANSWER
      await runUpdate(app, gw)
      const last = app.lastPush('update:history')!.last!
      expect(last).toMatchObject({
        fromState: 'not-responding',
        result: { kind: 'failed', failure: { kind: 'no-response' } }
      })
      expect(last.from).toBeUndefined()
    }
    async function updated(wrongVersion: boolean, silent = false) {
      const r = await launch({ bridge: '0.2.9' })
      if (silent) r.gw.roster(false)
      if (wrongVersion) {
        r.gw.uploader.next = { result: 'VERSION_MISMATCH', reports: '0.2.8' }
      }
      r.app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      await runUpdate(r.app, r.gw)
      expect(update(r.app)).toMatchObject(
        wrongVersion
          ? { phase: 'fail', failure: { kind: 'wrong-version', reported: '0.2.8' } }
          : { phase: 'done' }
      )
      return r
    }

    for (const wrongVersion of [false, true]) {
      const after = wrongVersion ? 'a wrong version' : 'an OK'

      it(`after 60 s of normal running, following ${after}`, async () => {
        const { app, gw } = await updated(wrongVersion)
        app.invoke(CTRL.updateClose)
        await gw.run(60_000, 100)
        gw.roster(false)
        await gw.run(30_000, 100)
        await saysNotResponding(app, gw)
      })

      it(`straight after ${after}, before any roster`, async () => {
        const { app, gw } = await updated(wrongVersion, true)
        app.invoke(CTRL.updateClose)
        await gw.run(45_000, 100)
        await saysNotResponding(app, gw)
      })
    }

    it('a verdict from before a successful retry doesn’t count; one judged after it does', async () => {
      const { app, gw } = await launch({ bridge: null })
      await gw.run(12_000, 100)
      gw.roster(false)
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      expect(update(app)).toMatchObject({ fromState: 'not-responding' })
      await runUpdate(app, gw)
      expect(update(app)?.phase).toBe('done')
      app.invoke(CTRL.updateClose)
      expect(health(app)?.kind).toBe('not-responding') // the old verdict still stands
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      expect(update(app)).toMatchObject({ phase: 'confirm', from: '0.3.0' })
      expect(update(app)!.fromState).toBeUndefined()
      app.invoke(CTRL.updateClose)
      await gw.run(30_000, 100) // it never reported after all
      await saysNotResponding(app, gw)
    })
  })

  it('history.reopened (#177): opened before the first roster after a cut-off close, it follows the row', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.stepMs = 500
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await gw.run(1_000)
    gw.unplug()
    await gw.run(10_000, 100) // it finishes meanwhile
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    gw.roster(false)
    gw.plug()
    await gw.run(3_000)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)).toMatchObject({ phase: 'confirm' })
    expect(update(app)!.from).toBeUndefined()
    gw.roster(true)
    await gw.run(8_000)
    expect(fwRow(app, 'cockpit')).toMatchObject({ version: '0.3.0' })
    expect(update(app)).toMatchObject({ phase: 'confirm', from: '0.3.0' })
    await runUpdate(app, gw, 8_000)
    expect(update(app)).toMatchObject({ phase: 'done', from: '0.3.0' })
    expect(app.lastPush('update:history')!.last).toMatchObject({
      from: '0.3.0',
      result: { kind: 'ok' }
    })
  })

  it('history.record (#177): "from" is what it ran before, though its row changes during the run', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    gw.uploader.stepMs = 1_000
    const done = app.invoke(CTRL.updateStart)
    await gw.run(9_500)
    expect(update(app)?.phase).toBe('run')
    app.serial.receive(row(0, 3, '0.3.0') + row(1, 1, '0.3.0') + '_NODE_STATUS_END 2\n')
    await gw.run(500)
    // The row did change under the run.
    expect(app.lastPush('device:status')?.gateway?.firmware?.version).toMatchObject({ minor: 3 })
    await gw.run(3_000)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', from: '0.2.9' })
    expect(app.lastPush('update:history')!.last).toMatchObject({
      from: '0.2.9',
      result: { kind: 'ok' }
    })
  })

  it('bridge.write-failed: Retry re-sends UPL_FLASH 0 with no staging', async () => {
    const { app, gw } = await launch({ bundle: null, bridge: '0.2.9' })
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await untilStaging(gw)
    await gw.run(3_000)
    await done
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'write-failed' },
      after: 'erased'
    })
    const sent = gw.asked().length
    const retry = app.invoke(CTRL.updateRetry)
    await gw.run(3_000)
    await retry
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked().slice(sent)).toEqual(['UPL_FLASH'])
  })

  it('bridge.client-cut-off: the port goes mid-flash; back to a flash still running, then OK', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.stepMs = 2_000
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await gw.run(2_000)
    gw.unplug() // the client is cut off; the Gateway carries on
    await gw.run(6_000, 100)
    expect(update(app)).toMatchObject({ phase: 'run', note: { kind: 'cut-off' } })
    gw.plug()
    await gw.run(3_000, 50)
    expect(update(app)).toMatchObject({ phase: 'run', note: { kind: 'back' } })
    await gw.run(12_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    // Never aborted: a flash can't be stopped.
    expect(gw.asked()).not.toContain('UPL_ABORT')
  })

  it('bridge.client-cut-off: back after the flash ended, its result read from UPL_INFO', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.stepMs = 500
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await gw.run(1_000)
    gw.unplug()
    await gw.run(10_000, 100) // it finishes meanwhile, its result kept
    gw.plug()
    await gw.run(5_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
  })

  it('bridge.cut-off-close: Close while cut off leaves the Gateway to finish; a later update follows it', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.stepMs = 2_000
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await gw.run(2_000)
    gw.unplug()
    await gw.run(6_000, 100)
    expect(update(app)).toMatchObject({ phase: 'run', note: { kind: 'cut-off' }, closable: true })
    // The drive watch runs while cut off: a Gateway back in its update drive shows.
    app.serial.listed(false)
    app.drive.mounted = '/Volumes/RPI-RP2'
    await gw.run(6_000, 250)
    expect(fwRow(app, 'usb').status).toBe('in-drive')
    app.drive.mounted = undefined
    app.serial.listed(true)
    // Close: the run is left; the cockpit's pause and the roster hold end with it.
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    expect(update(app)).toBeNull()
    expect(snap(app).cockpitUpdating).toBe(false)
    // Back, still flashing: a new update reads UPL_INFO and follows it, never aborting it.
    gw.plug()
    await gw.run(3_000, 50)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const again = app.invoke(CTRL.updateStart)
    await gw.run(14_000, 50)
    await again
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked()).toEqual(['UPL_FLASH'])
  })

  it('bridge.flash-ack-lost: the link goes as UPL_FLASH is taken; the run waits and follows', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.stepMs = 1_000
    gw.cutOnFlash()
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    const done = app.invoke(CTRL.updateStart)
    await gw.run(5_000, 100)
    // Not a failure: whether it started is unknown, so the run waits for the Gateway.
    expect(update(app)).toMatchObject({ phase: 'run', note: { kind: 'cut-off' } })
    gw.plug()
    await gw.run(2_000, 50)
    // Back while it flashes: still paused, the roster held, no red Gateway.
    expect(snap(app).cockpitUpdating).toBe(true)
    expect(health(app)?.kind).not.toBe('not-responding')
    await gw.run(10_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked()).toEqual(['UPL_FLASH'])
  })

  it('bridge.write-failed-unseen-erase: WRITE_FAILED is after the erase even when ERASING wasn’t seen', async () => {
    const { app, gw, sim } = await launch({ bridge: '0.2.9' })
    // Statuses missed: only the bootloader's entry reached the client before the result.
    gw.uploader.next = {
      steps: [{ phase: 'ENTERING_BOOT' }, { phase: 'CONNECTED' }],
      result: 'WRITE_FAILED'
    }
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'write-failed' },
      after: 'erased'
    })
    expect(sim.bridge).toBeUndefined() // erased: it waits in its bootloader
    app.invoke(CTRL.updateClose)
    // Its silence isn't muted for 30 s: it is not responding now.
    await gw.run(14_000, 250)
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'not-responding', action: 'retry' })
  })

  describe('bridge.usb-power-cycle: the result is lost; the cockpit side’s row decides', () => {
    async function cut(written: boolean) {
      const r = await launch({ bridge: '0.2.9' })
      r.gw.uploader.stepMs = 500
      r.app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      const done = r.app.invoke(CTRL.updateStart)
      await r.gw.run(written ? 2_000 : 300)
      r.gw.unplug()
      r.gw.uploader.powerCycle()
      return { ...r, done }
    }

    it('no row (cut after the erase): not responding, Retry finishes it', async () => {
      const { app, gw, sim, done } = await cut(true)
      sim.bridge = undefined
      gw.plug()
      await gw.run(12_000, 50)
      await done
      expect(update(app)).toMatchObject({
        phase: 'fail',
        failure: { kind: 'not-responding' },
        after: 'erased'
      })
    })

    it('the old version (cut before the erase): nothing changed', async () => {
      const { app, gw, done } = await cut(false)
      gw.plug()
      await gw.run(12_000, 50)
      await done
      expect(update(app)).toMatchObject({
        phase: 'fail',
        failure: { kind: 'interrupted' },
        after: 'refused'
      })
    })

    it('the new version (cut while confirming): done', async () => {
      const { app, gw, sim, done } = await cut(true)
      sim.bridge = '0.3.0'
      gw.plug()
      await gw.run(12_000, 50)
      await done
      expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    })
  })

  describe('#177 a lost result: what proves this update put the version there', () => {
    /** Open and start; then the USB side loses power, before the erase or once it writes. */
    async function lose(
      { app, gw }: Awaited<ReturnType<typeof launch>>,
      when: 'before' | 'writing',
      cable = true
    ) {
      gw.uploader.stepMs = 500
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      const done = app.invoke(CTRL.updateStart)
      await gw.run(when === 'writing' ? 2_000 : 300)
      if (cable) gw.unplug()
      gw.uploader.powerCycle()
      return { done } // wrapped: awaiting this must not await the run
    }
    async function back(
      { app, gw }: Awaited<ReturnType<typeof launch>>,
      { done }: { done: Promise<unknown> }
    ) {
      gw.plug()
      await gw.run(14_000, 50)
      await done
      return update(app)
    }
    const UNPROVEN = { phase: 'fail', failure: { kind: 'no-confirmation' } }

    it('a flash that never ran, on the version its row already names: no confirmation', async () => {
      const r = await launch({ bridge: '0.3.0' })
      expect(await back(r, await lose(r, 'before'))).toMatchObject(UNPROVEN)
      expect(r.app.lastPush('update:history')!.last).toMatchObject({
        result: { kind: 'failed', failure: { kind: 'no-confirmation' } }
      })
    })

    for (const last of ['0.3.0', '0.2.9']) {
      it(`an old app that comes back after a silence (last seen on ${last}): no confirmation`, async () => {
        const r = await launch({ bridge: last })
        r.gw.roster(false)
        await r.gw.run(30_000, 100)
        expect(fwRow(r.app, 'cockpit').status).toBe('not-responding')
        const lost = await lose(r, 'before')
        r.sim.bridge = '0.3.0' // what it held all along
        r.gw.roster(true)
        expect(await back(r, lost)).toMatchObject(UNPROVEN)
      })
    }

    it('a genuine reinstall, its writing seen: done', async () => {
      const r = await launch({ bridge: '0.3.0' })
      expect(await back(r, await lose(r, 'writing'))).toMatchObject({
        phase: 'done',
        done: { reports: '0.3.0' }
      })
    })

    it('a Retry after a write that failed: an app that runs now is this one', async () => {
      const r = await launch({ bridge: '0.3.0' })
      r.gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
      r.app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      await runUpdate(r.app, r.gw)
      expect(update(r.app)).toMatchObject({ after: 'erased' })
      // One that nobody answers changes nothing about that.
      r.gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
      await runUpdate(r.app, r.gw, 3_000, CTRL.updateRetry)
      expect(update(r.app)).toMatchObject({ failure: { kind: 'no-response' }, after: 'erased' })
      r.gw.uploader.stepMs = 500
      const retry = r.app.invoke(CTRL.updateRetry)
      await r.gw.run(300)
      r.gw.unplug()
      r.gw.uploader.powerCycle()
      r.sim.bridge = '0.3.0'
      expect(await back(r, { done: retry })).toMatchObject({ phase: 'done' })
    })

    it('the row from before the update decides nothing: a fresh one is asked for', async () => {
      const r = await launch({ bridge: '0.2.9' })
      // The link stays up, so its old row still stands.
      const { done } = await lose(r, 'writing', false)
      r.sim.bridge = '0.3.0'
      await r.gw.run(20_000, 50)
      await done
      expect(update(r.app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    })

    it('an ordinary Retry of a silent cockpit side is done, also on the version it last named', async () => {
      const r = await launch({ bridge: '0.3.0' })
      r.gw.roster(false)
      await r.gw.run(30_000, 100)
      expect(fwRow(r.app, 'cockpit')).toMatchObject({ status: 'not-responding', action: 'retry' })
      r.app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      expect(update(r.app)).toMatchObject({ fromState: 'not-responding', to: '0.3.0' })
      await runUpdate(r.app, r.gw)
      expect(update(r.app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    })
  })

  describe('#177 a Retry cut off as the Gateway takes it: the result it keeps', () => {
    type Launched = Awaited<ReturnType<typeof launch>>
    /** The cockpit side goes silent; *Retry*, the link lost as UPL_FLASH is taken; then back. */
    async function retryCutOff({ app, gw }: Launched, powerLost = false) {
      gw.roster(false)
      await gw.run(30_000, 100)
      expect(fwRow(app, 'cockpit').status).toBe('not-responding')
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      expect(update(app)).toMatchObject({ fromState: 'not-responding', to: '0.3.0' })
      gw.cutOnFlash()
      const done = app.invoke(CTRL.updateStart)
      await gw.run(5_000) // it finishes meanwhile
      expect(update(app)!.note).toEqual({ kind: 'cut-off' })
      if (powerLost) gw.uploader.powerCycle()
      gw.roster(true)
      gw.plug()
      await gw.run(14_000, 50)
      await done
      return update(app)
    }
    /** An update to 0.3.0 before it, so that is the result the Gateway keeps already. */
    async function updatedBefore() {
      const r = await launch({ bridge: '0.2.9' })
      r.app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      await runUpdate(r.app, r.gw)
      expect(update(r.app)).toMatchObject({ phase: 'done' })
      r.app.invoke(CTRL.updateClose)
      await r.gw.run(6_000, 100)
      return r
    }
    const UNPROVEN = { phase: 'fail', failure: { kind: 'no-confirmation' } }

    it('one it didn’t hold before is this flash’s: done, in the history too', async () => {
      const r = await launch({ bridge: '0.3.0' })
      expect(await retryCutOff(r)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
      expect(r.app.lastPush('update:history')!.last).toMatchObject({ result: { kind: 'ok' } })
    })

    it('a failed one is this flash’s too', async () => {
      const r = await launch({ bridge: '0.3.0' })
      r.gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
      expect(await retryCutOff(r)).toMatchObject({
        phase: 'fail',
        failure: { kind: 'write-failed' },
        after: 'erased'
      })
    })

    it('the same one as before proves nothing: no confirmation', async () => {
      expect(await retryCutOff(await updatedBefore())).toMatchObject(UNPROVEN)
    })

    it('none, the USB side having lost power, proves nothing: no confirmation', async () => {
      expect(await retryCutOff(await updatedBefore(), true)).toMatchObject(UNPROVEN)
    })
  })

  describe('#177 the image went in, but the cockpit side was slow to report (TIMEOUT)', () => {
    const UNPROVEN = { phase: 'fail', failure: { kind: 'no-confirmation' } }
    /** Update from 0.2.9; the Gateway's result is TIMEOUT, seen or (`cut`) read once back. */
    async function slow(cut: boolean, reports?: string) {
      const { app, gw, sim } = await launch({ bridge: '0.2.9' })
      gw.uploader.next = { result: 'TIMEOUT' }
      app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
      if (cut) gw.cutOnFlash()
      const done = app.invoke(CTRL.updateStart)
      await gw.run(cut ? 5_000 : 2_000)
      sim.bridge = reports
      if (cut) gw.plug()
      await gw.run(14_000, 50)
      await done // it always ends by itself
      return { app, state: update(app) }
    }

    it.each([
      ['its result seen', false],
      ['the link lost as the Gateway took it', true]
    ])('its own row then names the version: done (%s)', async (_n, cut) => {
      const { app, state } = await slow(cut, '0.3.0')
      expect(state).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
      expect(app.lastPush('update:history')!.last).toMatchObject({ result: { kind: 'ok' } })
    })

    it.each([
      ['no row in time', undefined],
      ['a row with another version', '0.2.9']
    ])('%s: no confirmation, seen or not', async (_n, reports) => {
      expect((await slow(false, reports)).state).toMatchObject(UNPROVEN)
      expect((await slow(true, reports)).state).toMatchObject(UNPROVEN)
    })
  })

  it('bridge.busy-calibration: a calibration session on the Gateway refuses UPL_FLASH', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    gw.uploader.calibrationSession = true
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    expect(update(app)).toMatchObject({ phase: 'fail', failure: { kind: 'busy' } })
    expect(update(app)!.after).toBeUndefined()
  })

  it('bridge.abort-on-close: Close after the result drops the staged copy', async () => {
    const { app, gw } = await launch({ bridge: '0.2.9' })
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    await runUpdate(app, gw)
    expect(update(app)?.phase).toBe('done')
    expect(gw.uploader.state).toBe(UPL_STATE.STAGED)
    app.invoke(CTRL.updateClose)
    await gw.run(200)
    expect(gw.asked().at(-1)).toBe('UPL_ABORT')
    expect(gw.uploader.state).toBe(UPL_STATE.IDLE)
    expect(update(app)).toBeNull()
  })

  it('a Gateway without the uploader: the confirm blocks and points to the USB side', async () => {
    const { app, gw } = await launch({ usb: '0.3.0', bridge: '0.2.9' })
    // Older firmware: UPL_INFO goes unanswered (simulated by dropping every uploader reply).
    gw.uploader.receive = () => {}
    gw.unplug()
    gw.plug()
    await gw.run(5_000)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)!.checks).toContainEqual({ kind: 'uploader', ok: false })
    expect(update(app)!.canStart).toBe(false)
  })
})

describe('#177 the Gateway sheet: Install version… on each side', { timeout: 30_000 }, () => {
  const DRIVE = '/Volumes/RPI-RP2'
  /** 0.3.0 has the old USB ID; the Gateway runs the newest of the three, on both sides. */
  const LEVEL = {
    usb: '0.5.0',
    bundle: '0.5.0',
    bridge: '0.5.0',
    panel: '0.5.0',
    saved: ['0.3.0', '0.4.0', '0.5.0']
  }
  const install = (app: Services) => snap(app).gatewayInstall
  const listed = (app: Services, side: 'usb' | 'cockpit') =>
    install(app)[side]!.versions.map((v) => v.version)
  const image = (app: Services) => update(app)!.checks.find((c) => c.kind === 'image')
  type Launched = Awaited<ReturnType<typeof launch>>

  /** Pick a version for the cockpit side; its image read, when one is staged. */
  async function pickCockpit({ app, gw }: Launched, version: string) {
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' }, version)
    await vi.waitFor(
      async () => {
        await gw.run(20)
        expect(image(app)).not.toHaveProperty('checking')
      },
      { timeout: 10_000, interval: 5 }
    )
  }
  async function finish({ app, gw }: Launched) {
    const done = app.invoke(CTRL.updateStart)
    await vi.waitFor(
      async () => {
        await gw.run(100)
        expect(update(app)?.phase).not.toBe('run')
      },
      { timeout: 10_000, interval: 5 }
    )
    await done
  }
  /** Install `version` on the USB side: the touch, its drive, the copy, back on that version. */
  async function installUsb({ app, gw, sim }: Launched, version: string) {
    app.drive.onTouch = () => (app.drive.mounted = DRIVE)
    app.drive.onCopied = () => {
      sim.usb = version
      gw.uploader.bundle = stampedImage(version)
    }
    const done = app.invoke(CTRL.updateStart)
    await vi.waitFor(() => expect(app.touches()).toHaveLength(1), { timeout: 10_000, interval: 5 })
    await gw.run(1_000)
    app.serial.open()
    await gw.run(12_000)
    await done
  }

  it('version.list: each side’s own, the version it runs left out; the USB side none with the old USB ID', async () => {
    const { app } = await launch(LEVEL)
    expect(listed(app, 'cockpit')).toEqual(['0.4.0', '0.3.0'])
    expect(install(app).cockpit!.lostUpTo).toBeUndefined()
    expect(listed(app, 'usb')).toEqual(['0.4.0'])
    expect(install(app).usb).toMatchObject({ lostUpTo: '0.3.0' })
    expect(install(app).usb.blocked).toBeUndefined()
  })

  it('version.list: only versions with the old USB ID saved → nothing for the USB side, and why', async () => {
    const { app } = await launch({ usb: '0.2.9' })
    expect(install(app).usb).toEqual({ versions: [], blocked: 'none-findable', lostUpTo: '0.3.0' })
    // Its ordinary *Update* is as before.
    expect(fwRow(app, 'usb')).toMatchObject({ status: 'update', action: 'update' })
  })

  it('version.list: main opens nothing the lists don’t offer', async () => {
    const { app, gw } = await launch(LEVEL)
    const refused = (kind: 'usb' | 'cockpit', version: string) => {
      app.invoke(CTRL.updateOpen, { kind }, version)
      expect(update(app) ?? null).toBeNull()
    }
    refused('usb', '0.3.0') // saved, but its USB side has the old USB ID
    refused('usb', '0.5.0') // the version it runs
    refused('cockpit', '0.5.0')
    refused('cockpit', '0.2.9') // not saved
    gw.unplug()
    await gw.run(2_000)
    expect(install(app)).toMatchObject({ usb: { blocked: 'link' }, cockpit: { blocked: 'link' } })
    refused('usb', '0.4.0')
    refused('cockpit', '0.4.0')
  })

  it('a cockpit side that doesn’t respond: its own list waits for Retry, the USB side’s doesn’t', async () => {
    const { app, gw } = await launch(LEVEL)
    gw.roster(false)
    await gw.run(30_000, 100)
    expect(install(app).cockpit!.blocked).toBe('cockpit-silent')
    expect(install(app).usb.blocked).toBeUndefined()
  })

  it('a failed write: the side reads as silent at once, not as what it ran, until its row is back', async () => {
    const r = await launch(LEVEL)
    const { app, gw, sim } = r
    await pickCockpit(r, '0.4.0')
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
    await finish(r)
    expect(update(app)).toMatchObject({ failure: { kind: 'write-failed' }, after: 'erased' })
    app.invoke(CTRL.updateClose) // *Install another version…*
    const erased = () => {
      expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'not-responding', action: 'retry' })
      expect(fwRow(app, 'cockpit').version).toBeUndefined()
      expect(install(app).cockpit!.blocked).toBe('cockpit-silent')
      expect(listed(app, 'cockpit')).toEqual(['0.5.0', '0.4.0', '0.3.0'])
      expect(install(app).usb.blocked).toBeUndefined()
    }
    erased()
    await gw.run(30_000, 100) // its silence noticed: nothing changes
    erased()
    sim.bridge = '0.5.0'
    await gw.run(12_000, 100)
    expect(fwRow(app, 'cockpit')).toMatchObject({ status: 'ok', version: '0.5.0' })
    expect(listed(app, 'cockpit')).toEqual(['0.4.0', '0.3.0'])
  })

  it('no bootloader: nothing to install on the cockpit side', async () => {
    const { app } = await launch({ ...LEVEL, bootloader: false })
    expect(install(app).cockpit).toBeUndefined()
    expect(install(app).usb.blocked).toBeUndefined()
  })

  it('rollback.cockpit-side: another version than the USB side carries is staged, then flashed', async () => {
    const r = await launch(LEVEL)
    r.gw.uploader.state = UPL_STATE.STAGED // a board's image, left by another update
    await pickCockpit(r, '0.4.0')
    expect(update(r.app)).toMatchObject({
      from: '0.5.0',
      to: '0.4.0',
      manual: true,
      status: 'ok',
      canStart: true
    })
    expect(update(r.app)!.bundle).toBeUndefined()
    expect(update(r.app)!.checks).toContainEqual({ kind: 'built-for', ok: true, nodeId: 0 })
    await finish(r)
    expect(update(r.app)).toMatchObject({ phase: 'done', done: { reports: '0.4.0' } })
    expect(r.gw.asked().filter((t) => t !== 'UPL_DATA')).toEqual([
      'UPL_ABORT',
      'UPL_BEGIN',
      'UPL_END',
      'UPL_FLASH'
    ])
    expect(r.app.lastPush('update:history')!.boards.cockpit![0]).toMatchObject({
      from: '0.5.0',
      to: '0.4.0',
      result: { kind: 'ok' }
    })
  })

  it('rollback.cockpit-side: the version the USB side carries needs nothing staged', async () => {
    const r = await launch({ ...LEVEL, bridge: '0.4.0' })
    await pickCockpit(r, '0.5.0')
    expect(update(r.app)).toMatchObject({ bundle: true, to: '0.5.0', manual: true })
    await finish(r)
    expect(update(r.app)).toMatchObject({ phase: 'done', done: { reports: '0.5.0' } })
    expect(r.gw.asked()).toEqual(['UPL_FLASH'])
  })

  it('rollback.usb-side: the picked image is copied; the done step says the sides differ, until they match', async () => {
    const r = await launch(LEVEL)
    const { app, gw } = r
    app.invoke(CTRL.updateOpen, { kind: 'usb' }, '0.4.0')
    expect(update(app)).toMatchObject({
      from: '0.5.0',
      to: '0.4.0',
      manual: true,
      status: 'ok',
      canStart: true
    })
    await installUsb(r, '0.4.0')
    expect(app.drive.files.map((f) => f.name)).toEqual(['gateway-0.4.0.uf2'])
    expect(update(app)).toMatchObject({
      phase: 'done',
      done: { reports: '0.4.0', cockpitDiffers: true }
    })
    app.invoke(CTRL.updateClose)
    // Matching it needs no staging: the USB side now carries that version.
    await pickCockpit(r, '0.4.0')
    expect(update(app)).toMatchObject({ bundle: true })
    await finish(r)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.4.0' } })
    await gw.run(6_000, 100)
    expect(fwRow(app, 'cockpit').version).toBe('0.4.0')
    expect(listed(app, 'cockpit')).toEqual(['0.5.0', '0.3.0'])
  })

  it('an ordinary USB-side Update says nothing about the sides: its row does', async () => {
    const r = await launch({ ...LEVEL, usb: '0.4.0', bundle: '0.4.0', bridge: '0.4.0' })
    r.app.invoke(CTRL.updateOpen, { kind: 'usb' })
    expect(update(r.app)).toMatchObject({ to: '0.5.0' })
    await installUsb(r, '0.5.0')
    expect(update(r.app)!.done).toEqual({ reports: '0.5.0' })
    expect(fwRow(r.app, 'cockpit')).toMatchObject({ status: 'update', to: '0.5.0' })
  })

  it('rollback.usb-side: a cockpit side already on the picked version gets no note', async () => {
    const r = await launch({ ...LEVEL, bridge: '0.4.0' })
    r.app.invoke(CTRL.updateOpen, { kind: 'usb' }, '0.4.0')
    await installUsb(r, '0.4.0')
    expect(update(r.app)!.done).toEqual({ reports: '0.4.0' })
  })

  it('rollback.guard: a major back → the boards left behind and the halves, acknowledged first', async () => {
    const at1 = { usb: '1.0.0', bundle: '1.0.0', bridge: '1.0.0', panel: '1.0.0' }
    const r = await launch({ ...at1, saved: ['0.4.0', '1.0.0'] })
    await pickCockpit(r, '0.4.0')
    expect(update(r.app)).toMatchObject({
      canStart: false,
      halves: { usb: 1, cockpit: 0 },
      majors: { gateway: 0, stays: [{ version: '1.0.0' }] }
    })
    r.app.invoke(CTRL.updateAck, true)
    expect(update(r.app)!.canStart).toBe(true)
    r.app.invoke(CTRL.updateClose)
    r.app.invoke(CTRL.updateOpen, { kind: 'usb' }, '0.4.0')
    expect(update(r.app)).toMatchObject({ canStart: false, halves: { usb: 0, cockpit: 1 } })
  })

  it('rollback.guard: the ordinary Update too, when it leaves boards on another major', async () => {
    const { app } = await launch({ usb: '1.0.0', bundle: '1.0.0', bridge: '0.4.0', panel: '0.4.0' })
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)).toMatchObject({
      canStart: false,
      majors: { gateway: 1, stays: [{ version: '0.4.0' }] }
    })
    expect(update(app)!.manual).toBeUndefined()
  })

  it('rollback.guard: Retry of a silent cockpit side warns by what the boards last reported', async () => {
    const o = { usb: '1.0.0', bundle: '1.0.0', bridge: '0.4.0', panel: '0.4.0' }
    const { app, gw } = await launch(o)
    gw.roster(false)
    await gw.run(30_000, 100)
    expect(fwRow(app, 'cockpit').status).toBe('not-responding')
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)).toMatchObject({
      fromState: 'not-responding',
      canStart: false,
      majors: { gateway: 1, stays: [{ version: '0.4.0' }] }
    })
    app.invoke(CTRL.updateAck, true)
    expect(update(app)!.canStart).toBe(true)
  })

  it('rollback.guard: a board that was offline before the silence isn’t counted', async () => {
    const o = { usb: '1.0.0', bundle: '1.0.0', bridge: '0.4.0', panel: '0.4.0' }
    const { app, gw } = await launch(o)
    app.serial.receive(row(1, 1, '0.4.0', true, false))
    gw.roster(false)
    await gw.run(30_000, 100)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)).toMatchObject({ fromState: 'not-responding', canStart: true })
    expect(update(app)!.majors).toBeUndefined()
  })

  it('joined flash: another version’s, left running, is waited out; then this one is installed', async () => {
    const r = await launch(LEVEL)
    const { app, gw } = r
    await pickCockpit(r, '0.4.0')
    gw.uploader.stepMs = 3_000
    const left = app.invoke(CTRL.updateStart)
    await untilStaging(gw)
    await gw.run(2_000)
    gw.unplug()
    await gw.run(6_000, 100)
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await left
    gw.plug()
    await gw.run(4_000, 50)
    expect(gw.uploader.state).toBe(UPL_STATE.FLASHING)
    expect(install(app).usb.blocked).toBe('updating')
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' }) // to 0.5.0, the bundle
    const sent = gw.asked().length
    await finish(r)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.5.0' } })
    expect(gw.asked().slice(sent)).toEqual(['UPL_ABORT', 'UPL_FLASH'])
  })
})

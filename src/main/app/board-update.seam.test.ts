// SESSION-seam tests for a board's update from the saved release (#175), through the services
// harness: the release check saves firmware 0.3.0 from a fake GitHub, its PDU #3 image the real
// release's. A simulated Gateway answers HELLO and GET_CAL, runs the uploader
// (test-harness/fake-uploader, after Uploader.cpp), and answers the roster with its own row, PDU
// #3's and panel group #1's — never while it flashes anything: it drops every request then. The PDU
// sends its telemetry once a second, except while it is flashed. The test reads only pushes, intents
// and the bytes on the wire.
import { chmodSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { CTRL } from '@shared/app'
import {
  BOOT,
  BOOT_STATE,
  CAL_DATA_FIELD,
  CAL_PROTO,
  NODE_BOOT_STATE,
  NODE_KINDS,
  UPL_STATE,
  UPL_TARGET,
  type UplResultName
} from '@shared/firmware'
import type { FirmwareRow } from '@shared/nodes'
import type { UpdateHistory, UpdateState } from '@shared/update'
import { stampedImage } from '../../test-fixtures/firmware-image'
import { makeServices, type Services } from '../test-harness/services'

// After the harness, so main is loaded against its fakes.
const { CAL_TYPE, buildFrame } = await import('../hid/calibration/codec')
const { buildRelease, FakeGitHub } = await import('../../test-fixtures/releases')
const { FakeUploader, FAKE_SESSION_IDLE_MS, flashSteps } =
  await import('../test-harness/fake-uploader')
const { nodeForgetRequest, nodeRosterRequest } = await import('../nodes/node-status-wire')
const { UPL_TYPE, encodeFlash } = await import('../update/uploader/upl-codec')

const REQUEST = Buffer.from(nodeRosterRequest()).toString('latin1')
/** PDU #3, and panel group #1 which it feeds, are in your cockpit. */
const COCKPIT = {
  'node-mapping.json': {
    version: 4,
    nodes: { 1: { added: true, pduId: 3 }, 3: { added: true } }
  }
}
const MAGIC = CAL_PROTO.magic
const PDU = { kind: 'node', nodeId: 3 } as const
/** The release's own PDU #3 image (update/fixtures/README.md). */
const PDU_030 = new Uint8Array(
  readFileSync(join(__dirname, '..', 'update', 'fixtures', 'pdu-left-0.3.0.bin'))
)
const BLOCKS = Math.ceil(PDU_030.length / BOOT.blockBytes)

const hex = (n: number) => n.toString(16).padStart(2, '0')

/** What a board's row says. */
interface Board {
  version: string
  present: boolean
  bootloader: boolean
  bootState: number
}
const row = (id: number, kind: number, b: Board) =>
  `_NODE_STATUS ${hex(id)}${hex(+b.present)}000064000a00001e000000${hex(kind)}` +
  `${b.version.split('.').map(Number).map(hex).join('')}${hex(+b.bootloader)}${hex(b.bootState)}\n`

const board = (version: string, over: Partial<Board> = {}): Board => ({
  version,
  present: true,
  bootloader: true,
  bootState: NODE_BOOT_STATE.APP,
  ...over
})

interface Sim {
  usb: string
  bridge: Board
  pdu: Board
  panel: Board
}

function gateway(app: Services, sim: Sim, bundle: string) {
  /** The USB cable is out, or the PC asleep: nothing gets through, the Gateway carries on. */
  let unplugged = false
  const send = (bytes: Uint8Array | string) => {
    if (!unplugged) app.serial.receive(bytes as never)
  }
  const uploader = new FakeUploader(send, stampedImage(bundle))
  /** What the board is once a flash ends; a test replaces it for its own case. */
  const after = {
    flash(result: UplResultName, reported: string) {
      if (result === 'OK') sim.pdu = board(reported)
      if (result === 'WRITE_FAILED') sim.pdu.bootState = BOOT_STATE.APP_INVALID
    }
  }
  uploader.onFlashEnd = (result, reported, target) => {
    if (target === 0) sim.bridge = board(reported)
    else after.flash(result, reported)
  }
  let roster = true
  /** The next UPL_FLASH is lost, and the cable with it: the Gateway never sees it. */
  let loseFlash = false
  /** The next UPL_FLASH is taken, but the cable goes before its ACK gets back. */
  let cutOnFlash = false
  let n = 0
  let sincePageMs = 0
  const answer = () => {
    const out = app.serial.written()
    for (; n < out.length; n++) {
      const w = out[n]!
      if (unplugged) continue
      if ((loseFlash || cutOnFlash) && w[4] === UPL_TYPE.UPL_FLASH && w[0] === MAGIC[0]) {
        unplugged = true
        if (cutOnFlash) uploader.receive(w)
        loseFlash = cutOnFlash = false
        app.serial.close()
        continue
      }
      uploader.receive(w)
      if (w.toString('latin1') === REQUEST) {
        if (roster && uploader.state !== UPL_STATE.FLASHING) {
          send(
            row(0, NODE_KINDS.BRIDGE, sim.bridge) +
              row(1, NODE_KINDS.PANEL_GROUP, sim.panel) +
              row(3, NODE_KINDS.PDU, sim.pdu) +
              '_NODE_STATUS_END 3\n'
          )
        }
        continue
      }
      if (!MAGIC.every((m, k) => w[k] === m)) continue
      const reply = (t: number, p?: Uint8Array) => send(buildFrame(t, w[5]!, p))
      if (w[4] === CAL_TYPE.HELLO) {
        reply(CAL_TYPE.HELLO_ACK, Uint8Array.of(1, 1, 8, ...sim.usb.split('.').map(Number)))
      }
      if (w[4] === CAL_TYPE.GET_CAL) {
        reply(
          CAL_TYPE.CAL_DATA,
          new Uint8Array(CAL_DATA_FIELD.RECORDS + 8 * CAL_PROTO.dataRecBytes)
        )
      }
    }
  }
  return {
    uploader,
    after,
    /** A line the Gateway sends unasked (a board's row as it changes). */
    push: (line: string) => send(line),
    unplug() {
      unplugged = true
      app.serial.close()
    },
    plug() {
      unplugged = false
      app.serial.open()
    },
    loseFlash() {
      loseFlash = true
    },
    cutOnFlash() {
      cutOnFlash = true
    },
    /** Answer the roster, or lose every request. */
    roster(on: boolean) {
      roster = on
    },
    /** Let main run for `ms`, answering whatever it asks on the way. */
    async run(ms: number, step = 20) {
      for (let t = 0; t < ms; t += step) {
        await vi.advanceTimersByTimeAsync(step)
        answer()
        sincePageMs += step
        const app3 = sim.pdu.present && sim.pdu.bootState === NODE_BOOT_STATE.APP
        if (sincePageMs >= 1000 && app3 && uploader.state !== UPL_STATE.FLASHING) {
          sincePageMs = 0
          send('_NODE_TELEM 030100E02E182EBC02\n') // its 12 V page
        }
      }
    },
    /** The uploader requests on the wire, by name, in order: no UPL_INFO, a run of chunks as one. */
    asked(): string[] {
      const name = Object.fromEntries(Object.entries(UPL_TYPE).map(([k, v]) => [v, k]))
      return uploader.requests
        .map((t) => name[t]!)
        .filter((t) => t.startsWith('UPL_') && t !== 'UPL_INFO')
        .filter((t, i, all) => t !== 'UPL_DATA' || all[i - 1] !== 'UPL_DATA')
    }
  }
}
type Gw = ReturnType<typeof gateway>

const STAGED = ['UPL_BEGIN', 'UPL_DATA', 'UPL_END', 'UPL_FLASH']

const update = (app: Services) => app.lastPush('update:state') as UpdateState | null
const snap = (app: Services) => app.lastPush('cockpit:snapshot')!
const fwRow = (app: Services, key: string): FirmwareRow =>
  snap(app).firmware.rows.find((r) => r.key === key)!
const entry = (app: Services, id: number) =>
  snap(app).views.find((v) => v.entry.nodeId === id)!.entry
const attention = (app: Services) => snap(app).attention.items.map((i) => i.key)
const check = (app: Services, kind: string) => update(app)!.checks.find((c) => c.kind === kind)

interface Launch {
  usb?: string
  bridge?: string
  /** The cockpit side has a bootloader; default true. */
  bridgeBootloader?: boolean
  pdu?: Partial<Board>
  panel?: Partial<Board>
  /** The release's version, its PDU #3 image stamped with it; default: the real 0.3.0 one. */
  release?: string
}

/** Launch with the release saved and the Gateway connected, PDU #3 on 0.2.9. */
async function launch(o: Launch = {}) {
  const release = o.release ?? '0.3.0'
  const image =
    release === '0.3.0' ? PDU_030 : stampedImage(release, { nodeId: 3, nodeKind: NODE_KINDS.PDU })
  const github = new FakeGitHub()
  github.publish(buildRelease(release, { images: { [`pdu-left-${release}.bin`]: image } }))
  const app = makeServices({ github: github.fetch, paths: { files: COCKPIT } })
  await vi.waitFor(() => expect(app.lastPush('releases:state')?.cached).toHaveLength(1))
  const sim: Sim = {
    usb: o.usb ?? '0.3.0',
    bridge: board(o.bridge ?? '0.3.0', { bootloader: o.bridgeBootloader ?? true }),
    pdu: board('0.2.9', o.pdu),
    panel: board('0.3.0', o.panel)
  }
  const gw = gateway(app, sim, sim.usb)
  app.serial.open()
  await gw.run(4_000) // HELLO, the DIAG timeout, GET_CAL, UPL_INFO, and the PDU's first page
  return { app, gw, sim }
}

/** Run until `check` holds: the saved image is read with real I/O between the exchanges. */
const until = (gw: Gw, check: () => void, step = 20) =>
  vi.waitFor(
    async () => {
      await gw.run(step)
      check()
    },
    { timeout: 10_000, interval: 1 }
  )

/** Open the dialog for PDU #3, its image read. */
async function open(app: Services, gw: Gw) {
  app.invoke(CTRL.updateOpen, PDU)
  await until(gw, () => expect(check(app, 'image')).not.toHaveProperty('checking'))
}

/** Start (or retry) and run on to the flash itself; `done`: the run's end. */
async function start(app: Services, gw: Gw, intent: string = CTRL.updateStart) {
  const done = app.invoke(intent as typeof CTRL.updateStart) as Promise<unknown>
  await until(gw, () => expect(gw.uploader.state).toBe(UPL_STATE.FLASHING))
  return { done }
}

/** Start (or retry) and run to the result. */
async function finish(app: Services, gw: Gw, intent: string = CTRL.updateStart) {
  const done = app.invoke(intent as typeof CTRL.updateStart) as Promise<unknown>
  await until(gw, () => expect(['done', 'fail']).toContain(update(app)?.phase), 100)
  await done
}

describe('#175 a board updated from the saved release', { timeout: 30_000 }, () => {
  it('board.update-ok: staged, flashed, reports 0.3.0; nothing else reads as a fault', async () => {
    const { app, gw } = await launch()
    expect(fwRow(app, '3')).toMatchObject({ status: 'update', version: '0.2.9', action: 'update' })
    const before = attention(app)
    await open(app, gw)
    expect(update(app)).toMatchObject({
      target: PDU,
      boardKind: 'pdu',
      from: '0.2.9',
      to: '0.3.0',
      sizeKb: 33,
      estimateSec: 5,
      canStart: true
    })
    expect(update(app)!.checks).toEqual([
      { kind: 'relay', ok: true },
      { kind: 'link', ok: true },
      { kind: 'uploader', ok: true },
      { kind: 'cockpit-side', ok: true },
      { kind: 'calibration', ok: true },
      { kind: 'image', ok: true, version: '0.3.0' },
      { kind: 'built-for', ok: true, nodeId: 3 },
      { kind: 'fits', ok: true, maxKb: 124 }
    ])
    expect(update(app)!.majors).toBeUndefined()

    gw.uploader.stepMs = 2_000 // 20 s with no roster reply: longer than any silence it would judge
    const mark = app.pushesOf('cockpit:snapshot').length
    const statuses = app.pushesOf('device:status').length
    const { done } = await start(app, gw)
    expect(snap(app).boardUpdating).toBe(3)
    expect(fwRow(app, '3')).toMatchObject({ status: 'updating', version: '0.2.9', to: '0.3.0' })
    expect(snap(app).firmware.rows.some((r) => r.action)).toBe(false)
    await gw.run(24_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked()).toEqual(STAGED)

    const runs = app.pushesOf('update:state').filter((s) => s?.phase === 'run') as UpdateState[]
    expect(runs[0]!.steps.map((s) => s.key)).toEqual([
      'stage',
      'boot',
      'write',
      'verify',
      'restart',
      'ver'
    ])
    const on = runs.map((s) => s.steps.findIndex((st) => st.state === 'on'))
    expect(on).toEqual([...on].sort((a, b) => a - b))
    expect(runs.some((s) => s.steps.some((st) => st.key === 'write' && st.pct === 50))).toBe(true)

    // Through the whole flash: no board offline, no Gateway trouble, no new Attention item.
    for (const s of app.pushesOf('cockpit:snapshot').slice(mark)) {
      expect(s!.views.map((v) => v.entry.availability)).toEqual(s!.views.map(() => 'online'))
      expect(s!.attention.items.map((i) => i.key)).toEqual(before)
      expect(s!.firmware.rows.find((r) => r.key === 'cockpit')!.status).toBe('ok')
    }
    const first = app.pushesOf('device:status')[statuses - 1]!
    for (const s of app.pushesOf('device:status').slice(statuses)) {
      expect(s!.state).toBe(first.state)
      expect(s!.gateway?.kind).toBe(first.gateway!.kind)
    }
    await gw.run(6_000, 100)
    expect(snap(app).boardUpdating).toBeUndefined()
    expect(fwRow(app, '3')).toMatchObject({ status: 'ok', version: '0.3.0' })
  })

  it('board.retry-note: attempt 1 is a note, never a step back; then recovered', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: [...flashSteps(BLOCKS).slice(0, 5), ...flashSteps(BLOCKS, 1)] }
    await finish(app, gw)
    const runs = app.pushesOf('update:state').filter((s) => s?.phase === 'run') as UpdateState[]
    const notes = runs.map((s) => s.note?.kind).filter((k, i, a) => k && k !== a[i - 1])
    expect(notes.slice(-2)).toEqual(['retrying', 'recovered'])
    const on = runs.map((s) => s.steps.findIndex((st) => st.state === 'on'))
    expect(on).toEqual([...on].sort((a, b) => a - b))
    expect(update(app)?.phase).toBe('done')
  })

  it('board.write-failed: needs firmware; Retry flashes what is staged, or stages it again', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    const failure = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' as const }
    gw.uploader.next = failure
    await finish(app, gw)
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'write-failed' },
      after: 'erased'
    })
    await gw.run(6_000, 100)
    expect(fwRow(app, '3')).toMatchObject({ status: 'needs-firmware', action: 'retry' })
    expect(attention(app)).toContain('b-3')

    let sent = gw.asked().length
    gw.uploader.next = failure
    await finish(app, gw, CTRL.updateRetry)
    expect(gw.asked().slice(sent)).toEqual(['UPL_FLASH'])

    // The Gateway dropped it after 30 s with no client frame.
    gw.uploader.state = UPL_STATE.IDLE
    sent = gw.asked().length
    await finish(app, gw, CTRL.updateRetry)
    expect(gw.asked().slice(sent)).toEqual(STAGED)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(FAKE_SESSION_IDLE_MS).toBe(30_000)
  })

  it('board.retry-from-row: a board its bootloader holds opens as a retry', async () => {
    const { app, gw } = await launch({ pdu: { bootState: BOOT_STATE.APP_INVALID } })
    await open(app, gw)
    expect(update(app)).toMatchObject({ fromState: 'needs-firmware', canStart: true })
    expect(update(app)!.from).toBeUndefined()
    await finish(app, gw)
    expect(update(app)?.phase).toBe('done')
  })

  it.each([
    ['won’t start', BOOT_STATE.APP_UNSTABLE, { kind: 'wont-start' }, 'erased'],
    ['needs firmware', BOOT_STATE.APP_INVALID, { kind: 'needs-firmware' }, 'erased'],
    ['the old app running', NODE_BOOT_STATE.APP, { kind: 'no-confirmation' }, undefined]
  ])('board.timeout: TIMEOUT, then its row: %s', async (_name, bootState, failure, after) => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => void (sim.pdu.bootState = bootState)
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'fail', failure })
    expect(update(app)!.after).toBe(after)
  })

  it('board.confirm-rejudged: TIMEOUT, but the next roster has the new version → done', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => void (sim.pdu = board('0.3.0'))
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
  })

  it('board.confirm-rejudged: a stale row reads VERSION_MISMATCH; the roster after it decides', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'VERSION_MISMATCH', reports: '0.2.9' }
    gw.after.flash = () => {
      gw.push(row(3, NODE_KINDS.PDU, sim.pdu)) // the old row once more, unasked
      sim.pdu = board('0.3.0')
    }
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
  })

  it('board.wrong-version: a real VERSION_MISMATCH names what it reports', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'VERSION_MISMATCH', reports: '0.2.8' }
    gw.after.flash = () => void (sim.pdu = board('0.2.8'))
    await finish(app, gw)
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'wrong-version', reported: '0.2.8' }
    })
  })

  it('board.judge-ends: no whole roster after TIMEOUT → no confirmation, never a hang', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => gw.roster(false)
    const { done } = await start(app, gw)
    await gw.run(8_000, 50)
    expect(update(app)?.phase).toBe('run')
    await gw.run(12_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'fail', failure: { kind: 'no-confirmation' } })
    expect(snap(app).boardUpdating).toBeUndefined()
  })

  it('board.judge-ends: the link goes while it waits → no confirmation, never a hang', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => gw.roster(false)
    const { done } = await start(app, gw)
    await gw.run(3_000, 50)
    gw.unplug()
    await gw.run(14_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'fail', failure: { kind: 'no-confirmation' } })
  })

  it('board.slow-ready: a PDU with no readings and an absent row is no fault while it updates', async () => {
    const { app, gw, sim } = await launch()
    await gw.run(2_000)
    expect(entry(app, 3)).toMatchObject({ availability: 'online', readings: 'live' })
    const before = attention(app)
    const mark = app.pushesOf('cockpit:snapshot').length
    await open(app, gw)
    gw.uploader.stepMs = 2_000
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => void (sim.pdu.present = false) // GO → READY takes longer than the 3 s
    const { done } = await start(app, gw)
    await gw.run(16_000, 50)
    gw.push(row(3, NODE_KINDS.PDU, board('0.2.9', { present: false }))) // dropped off the bus
    await gw.run(9_000, 50) // and the whole roster after the result says so too
    expect(update(app)?.phase).toBe('run')
    for (const s of app.pushesOf('cockpit:snapshot').slice(mark)) {
      const pdu = s!.views.find((v) => v.entry.nodeId === 3)!
      expect(pdu.entry).toMatchObject({ availability: 'online', readings: 'live' })
      expect(s!.views.find((v) => v.entry.nodeId === 1)!.entry.availability).toBe('online')
      expect(s!.attention.items.map((i) => i.key)).toEqual(before)
      expect(s!.panels[3]!.faults).toEqual([])
    }
    sim.pdu = board('0.3.0') // READY at last
    await gw.run(8_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
  })

  it('board.stays-gone: once the run settles, a board still absent reads offline', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => void (sim.pdu.present = false)
    const { done } = await start(app, gw)
    await gw.run(10_000, 50)
    expect(entry(app, 3).availability).toBe('online')
    await gw.run(8_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'fail', failure: { kind: 'no-confirmation' } })
    expect(entry(app, 3).availability).toBe('offline')
    expect(fwRow(app, '3').status).toBe('off')
    expect(snap(app).attention.items.some((i) => i.nodeId === 3)).toBe(true)
  })

  it('board.other-gone: another board that drops off meanwhile still reads offline', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 1_000
    const { done } = await start(app, gw)
    sim.panel.present = false
    gw.push(row(1, NODE_KINDS.PANEL_GROUP, sim.panel))
    await gw.run(2_000)
    expect(snap(app).boardUpdating).toBe(3)
    expect(entry(app, 1).availability).toBe('offline')
    await gw.run(12_000, 50)
    await done
  })

  it('board.foreign-staged: an image that isn’t this run’s is dropped, then its own staged', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.state = UPL_STATE.STAGED
    await finish(app, gw)
    expect(gw.asked()).toEqual(['UPL_ABORT', ...STAGED])
    expect(update(app)?.phase).toBe('done')
  })

  it.each([
    ['KIND_MISMATCH', { kind: 'refused', why: 'wrong-kind' }],
    ['TOO_BIG_FOR_BOARD', { kind: 'refused', why: 'too-big' }],
    ['NO_BOOTLOADER', { kind: 'no-bootloader' }],
    ['ID_MISMATCH', { kind: 'refused', why: 'wrong-id' }]
  ] as const)('board.refusals: %s before the erase → nothing written', async (result, failure) => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 2), result }
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'fail', failure, after: 'refused' })
  })

  it('board.refusals: ID_MISMATCH after the writing began → erased', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 5), result: 'ID_MISMATCH' }
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'fail', after: 'erased' })
  })

  it('board.no-bootloader-manual / no-image: nothing offered, nothing on the wire', async () => {
    const { app, gw } = await launch({ pdu: { bootloader: false } })
    expect(fwRow(app, '3')).toMatchObject({ status: 'manual' })
    expect(fwRow(app, '1')).toMatchObject({ status: 'custom' })
    for (const nodeId of [1, 3]) {
      expect(fwRow(app, String(nodeId)).action).toBeUndefined()
      app.invoke(CTRL.updateOpen, { kind: 'node', nodeId })
      expect(update(app) ?? null).toBeNull()
    }
    expect(gw.asked()).toEqual([])
  })

  it('board.no-uploader: a USB side that never answers UPL_INFO blocks the start', async () => {
    const { app, gw } = await launch()
    gw.unplug()
    await gw.run(1_000)
    gw.uploader.receive = () => {} // firmware from before the uploader
    gw.plug()
    await gw.run(6_000)
    await open(app, gw)
    expect(check(app, 'uploader')).toEqual({ kind: 'uploader', ok: false })
    expect(update(app)!.canStart).toBe(false)
  })

  it('board.cockpit-behind: the cockpit side goes first; or the USB side that would carry it', async () => {
    const behind = await launch({ bridge: '0.2.9' })
    await open(behind.app, behind.gw)
    expect(check(behind.app, 'cockpit-side')).toEqual({
      kind: 'cockpit-side',
      ok: false,
      first: 'cockpit'
    })
    expect(update(behind.app)!.canStart).toBe(false)
    behind.app.dispose()

    const usb = await launch({ usb: '0.2.9', bridge: '0.2.9' })
    await open(usb.app, usb.gw)
    expect(check(usb.app, 'cockpit-side')).toMatchObject({ ok: false, first: 'usb' })
  })

  it('board.busy-calibration: a session opened after the confirm → calibration open', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.calibrationSession = true
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'fail', failure: { kind: 'busy' } })
  })

  it('board.no-response-retry: Retry flashes the same staged image', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
    await finish(app, gw)
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'no-response' },
      after: 'refused'
    })
    const sent = gw.asked().length
    await finish(app, gw, CTRL.updateRetry)
    expect(gw.asked().slice(sent)).toEqual(['UPL_FLASH'])
    expect(update(app)?.phase).toBe('done')
  })

  it('board.client-cut-off: back to a flash still running, or after its end', async () => {
    for (const awayMs of [6_000, 24_000]) {
      const { app, gw } = await launch()
      await open(app, gw)
      gw.uploader.stepMs = 2_000
      const { done } = await start(app, gw)
      await gw.run(2_000)
      gw.unplug()
      await gw.run(awayMs, 100)
      expect(update(app)).toMatchObject({ phase: 'run', note: { kind: 'cut-off' } })
      gw.plug()
      await gw.run(20_000, 50)
      await done
      expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
      expect(gw.asked()).toEqual(STAGED) // never aborted
      app.dispose()
    }
  })

  it('board.cut-off-close: closed while cut off; a later update follows the running flash', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 3_000
    const { done } = await start(app, gw)
    await gw.run(2_000)
    gw.unplug()
    await gw.run(6_000, 100)
    expect(update(app)).toMatchObject({ note: { kind: 'cut-off' }, closable: true })
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    expect(update(app)).toBeNull()
    expect(snap(app).boardUpdating).toBeUndefined()
    gw.plug()
    await gw.run(5_000, 50)
    // Still flashing, with no run of ours: the roster goes unanswered and nothing reads as gone.
    expect(gw.uploader.state).toBe(UPL_STATE.FLASHING)
    expect(entry(app, 3).availability).not.toBe('offline')
    expect(snap(app).attention.items.some((i) => i.nodeId === 3)).toBe(false)
    // The Gateway pushes the board's row as it changes, during a flash too: its Update is back.
    gw.push(row(3, NODE_KINDS.PDU, board('0.2.9', { bootState: NODE_BOOT_STATE.UPDATING })))
    await gw.run(500)
    await open(app, gw)
    await finish(app, gw)
    expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
    expect(gw.asked()).toEqual(STAGED)
  })

  it.each([
    [
      'needs firmware',
      board('0.2.9', { bootState: BOOT_STATE.APP_INVALID }),
      { phase: 'fail', failure: { kind: 'needs-firmware', lost: true }, after: 'erased' }
    ],
    [
      'the old version',
      board('0.2.9'),
      { phase: 'fail', failure: { kind: 'interrupted' }, after: 'refused' }
    ],
    ['the new version', board('0.3.0'), { phase: 'done', done: { reports: '0.3.0' } }]
  ])('board.usb-power-cycle: the result lost, its row says %s', async (_name, now, expected) => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 1_000
    const { done } = await start(app, gw)
    await gw.run(3_000)
    gw.unplug()
    gw.uploader.powerCycle()
    sim.pdu = { ...now }
    await gw.run(3_000, 100)
    gw.plug()
    await gw.run(12_000, 50)
    await done
    expect(update(app)).toMatchObject(expected)
  })

  it('board.abort-on-close: Close after a result drops the staged image; at confirm, nothing', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    app.invoke(CTRL.updateClose)
    await gw.run(500)
    expect(gw.asked()).toEqual([])
    await open(app, gw)
    await finish(app, gw)
    app.invoke(CTRL.updateClose)
    await gw.run(500)
    expect(gw.asked()).toEqual([...STAGED, 'UPL_ABORT'])
  })

  const NO_ANSWER = { steps: [{ phase: 'ENTERING_BOOT' as const }], result: 'NO_RESPONSE' as const }

  it('board.retry-erased: after a failed write, a Retry that writes nothing promises no old app', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
    await finish(app, gw)
    gw.uploader.next = NO_ANSWER
    await finish(app, gw, CTRL.updateRetry)
    expect(update(app)).toMatchObject({ failure: { kind: 'no-response' }, after: 'erased' })
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 2), result: 'KIND_MISMATCH' }
    await finish(app, gw, CTRL.updateRetry)
    expect(update(app)).toMatchObject({ failure: { kind: 'refused' }, after: 'erased' })
  })

  it.each([
    ['needs firmware', BOOT_STATE.APP_INVALID],
    ['won’t start', BOOT_STATE.APP_UNSTABLE]
  ])(
    'board.retry-erased: a board that reads %s has no old app to go back to',
    async (_n, bootState) => {
      for (const result of ['NO_RESPONSE', 'NO_BOOTLOADER', 'TOO_BIG_FOR_BOARD'] as const) {
        const { app, gw } = await launch({ pdu: { bootState } })
        await open(app, gw)
        gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result }
        await finish(app, gw)
        expect(update(app)).toMatchObject({ phase: 'fail', after: 'erased' })
        app.dispose()
      }
    }
  )

  it('board.retry-unknown: after no confirmation, a Retry with no answer says neither', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => {}
    await finish(app, gw)
    expect(update(app)).toMatchObject({ failure: { kind: 'no-confirmation' } })
    gw.uploader.next = NO_ANSWER
    await finish(app, gw, CTRL.updateRetry)
    expect(update(app)).toMatchObject({ failure: { kind: 'no-response' }, after: 'unknown' })
  })

  it('board.cockpit-manual: behind with no bootloader blocks; a USB side behind too goes first', async () => {
    const manual = await launch({ bridge: '0.2.9', bridgeBootloader: false })
    expect(fwRow(manual.app, 'cockpit').status).toBe('manual')
    await open(manual.app, manual.gw)
    expect(check(manual.app, 'cockpit-side')).toMatchObject({ ok: false, first: 'manual' })
    expect(update(manual.app)!.canStart).toBe(false)
    manual.app.dispose()

    const both = await launch({ usb: '0.2.9', bridge: '0.2.9', bridgeBootloader: false })
    await open(both.app, both.gw)
    expect(check(both.app, 'cockpit-side')).toMatchObject({ ok: false, first: 'usb' })
    both.app.dispose()

    const current = await launch({ bridgeBootloader: false })
    await open(current.app, current.gw)
    expect(check(current.app, 'cockpit-side')).toEqual({ kind: 'cockpit-side', ok: true })
    current.app.dispose()

    // It reports no version: not known to be behind.
    const silent = await launch({ bridge: '0.0.0', bridgeBootloader: false })
    await open(silent.app, silent.gw)
    expect(check(silent.app, 'cockpit-side')).toMatchObject({ ok: true })
  })

  it.each([
    ['a board', 3],
    ['its cockpit side', 0]
  ])(
    'board.usb-waits: the USB side can’t update while the Gateway flashes %s',
    async (_n, target) => {
      const { app, gw } = await launch({ usb: '0.2.9' })
      expect(fwRow(app, 'usb').action).toBe('update')
      gw.unplug()
      await gw.run(1_000)
      // Left flashing by a run that was closed: it carries on by itself.
      gw.uploader.stepMs = 2_000
      gw.uploader.state = UPL_STATE.STAGED
      const flash = encodeFlash(target, UPL_TARGET.nodeIdKeep)
      gw.uploader.receive(buildFrame(UPL_TYPE.UPL_FLASH, 1, flash))
      expect(gw.uploader.state).toBe(UPL_STATE.FLASHING)
      gw.plug()
      await gw.run(4_000)
      app.invoke(CTRL.updateOpen, { kind: 'usb' })
      expect(gw.uploader.state).toBe(UPL_STATE.FLASHING)
      expect(check(app, 'flashing')).toEqual({ kind: 'flashing', ok: false })
      expect(update(app)!.canStart).toBe(false)
      expect(fwRow(app, 'usb')).toMatchObject({ status: 'update' })
      expect(fwRow(app, 'usb').action).toBeUndefined()
      await gw.run(26_000, 50)
      expect(gw.uploader.state).not.toBe(UPL_STATE.FLASHING)
      expect(check(app, 'flashing')).toBeUndefined()
      expect(update(app)!.canStart).toBe(true)
      expect(fwRow(app, 'usb').action).toBe('update')
    }
  )

  it('forget.while-flashing (#188): local, one frame the Gateway drops, never sent again', async () => {
    const { app, gw } = await launch({ panel: { present: false } })
    const frame = Buffer.from(nodeForgetRequest(1))
    const sent = () => app.serial.written().filter((w) => w.equals(frame)).length
    await open(app, gw)
    gw.uploader.stepMs = 1_000
    const { done } = await start(app, gw)
    expect(app.invoke(CTRL.nodeMappingForget, 1).ok).toBe(true)
    expect(snap(app).views.some((v) => v.entry.nodeId === 1)).toBe(false)
    expect(sent()).toBe(1)
    await gw.run(14_000, 50)
    await done
    expect(update(app), 'the update is undisturbed').toMatchObject({ phase: 'done' })
    expect(sent(), 'no retry once the flash is over').toBe(1)
  })

  it('board.usb-waits: after a run left cut off, from the reconnect on, before the uploader is read', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 3_000
    const { done } = await start(app, gw)
    gw.unplug()
    await gw.run(6_000, 100)
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    gw.plug()
    await until(gw, () => expect(fwRow(app, 'usb').status).toBe('ok'))
    app.invoke(CTRL.updateOpen, { kind: 'usb' })
    expect(check(app, 'link')).toEqual({ kind: 'link', ok: true })
    expect(update(app)!.canStart).toBe(false)
    await gw.run(3_000)
    expect(check(app, 'flashing')).toEqual({ kind: 'flashing', ok: false })
    await gw.run(30_000, 50)
    expect(update(app)!.canStart).toBe(true)
  })

  it('board.usb-waits: also when only the uploader went quiet, the port still open', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 3_000
    const { done } = await start(app, gw)
    // Only the uploader goes quiet: the port stays open, so no connect reads it again.
    const receive = gw.uploader.receive.bind(gw.uploader)
    gw.uploader.receive = () => {}
    await until(gw, () => expect(update(app)!.closable).toBe(true), 100)
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    gw.uploader.receive = receive
    await gw.run(3_000)
    expect(gw.uploader.state).toBe(UPL_STATE.FLASHING)
    app.invoke(CTRL.updateOpen, { kind: 'usb' })
    expect(check(app, 'flashing')).toEqual({ kind: 'flashing', ok: false })
  })

  it('board.retry-no-link: Retry with the Gateway gone says so, and not that nothing was written', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { result: 'TIMEOUT' }
    gw.after.flash = () => gw.roster(false)
    const { done } = await start(app, gw)
    await gw.run(3_000, 50)
    gw.unplug()
    await gw.run(14_000, 50)
    await done
    expect(update(app)).toMatchObject({ failure: { kind: 'no-confirmation' } })
    await finish(app, gw, CTRL.updateRetry)
    expect(update(app)).toMatchObject({ failure: { kind: 'no-answer' }, after: 'unknown' })
  })

  it('board.stale-ok: an earlier OK for this board isn’t this run’s, its UPL_FLASH lost', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    await finish(app, gw)
    expect(update(app)?.phase).toBe('done')
    app.invoke(CTRL.updateClose)
    sim.pdu = board('0.2.9') // back on old firmware, by a programmer say; the Gateway keeps its OK
    await gw.run(6_000, 100)
    await open(app, gw)
    gw.loseFlash()
    const done = app.invoke(CTRL.updateStart)
    await until(gw, () => expect(update(app)!.note).toEqual({ kind: 'cut-off' }), 100)
    gw.plug()
    await gw.run(16_000, 50)
    await done
    expect(update(app)).toMatchObject({
      phase: 'fail',
      failure: { kind: 'no-answer' },
      after: 'refused'
    })
  })

  it('board.stale-ok: a board’s kept OK isn’t the cockpit side’s, its UPL_FLASH lost', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    await finish(app, gw)
    app.invoke(CTRL.updateClose)
    sim.bridge = board('0.2.9')
    await gw.run(6_000, 100)
    app.invoke(CTRL.updateOpen, { kind: 'cockpit' })
    expect(update(app)!.canStart).toBe(true)
    gw.loseFlash()
    const done = app.invoke(CTRL.updateStart)
    await until(gw, () => expect(update(app)!.note).toEqual({ kind: 'cut-off' }), 100)
    gw.plug()
    await gw.run(16_000, 50)
    await done
    expect(update(app)).toMatchObject({ phase: 'fail', failure: { kind: 'no-answer' } })
  })

  it('board.stale-ok: a flash that ran with its ACK lost still ends as done', async () => {
    for (const awayMs of [1_000, 24_000]) {
      const { app, gw } = await launch()
      await open(app, gw)
      gw.uploader.stepMs = 1_000
      gw.cutOnFlash()
      const done = app.invoke(CTRL.updateStart)
      await until(gw, () => expect(update(app)!.note).toEqual({ kind: 'cut-off' }), 100)
      await gw.run(awayMs, 100)
      gw.plug()
      await gw.run(20_000, 50)
      await done
      expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
      app.dispose()
    }
  })

  it('board.majors: another major than the Gateway asks for I understand', async () => {
    // The release is 1.0.0's; the cockpit side is on it already, the panel group isn't.
    const mixed = await launch({ usb: '1.0.0', bridge: '1.0.0', release: '1.0.0' })
    expect(fwRow(mixed.app, '3')).toMatchObject({ status: 'mismatch', action: 'update' })
    await open(mixed.app, mixed.gw)
    expect(update(mixed.app)).toMatchObject({
      mismatch: true,
      majors: { gateway: 1, stays: [{ version: '0.3.0' }] }
    })
    expect(update(mixed.app)!.majors!.change).toBeUndefined()
    expect(update(mixed.app)!.canStart).toBe(false)
    mixed.app.invoke(CTRL.updateAck, true)
    expect(update(mixed.app)!.canStart).toBe(true)
  })
})

describe('#177 the update history, over a board’s update', { timeout: 20_000 }, () => {
  const FILE = 'firmware-history.json'
  const ENTRY = {
    target: PDU,
    name: 'PDU_Left',
    from: '0.2.9',
    to: '0.3.0',
    source: { kind: 'release', version: '0.3.0' }
  }
  const history = (app: Services) => app.invoke(CTRL.updateHistoryGet) as UpdateHistory

  it('history.record: a failure, then its Retry, newest first; kept across a restart', async () => {
    const { app, gw } = await launch()
    expect(history(app)).toEqual({ count: 0, boards: {} })
    await open(app, gw)
    gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
    await finish(app, gw)
    const failed = {
      ...ENTRY,
      t: expect.any(Number),
      result: { kind: 'failed', failure: { kind: 'no-response' }, after: 'refused' }
    }
    expect(app.lastPush('update:history')).toEqual({
      count: 1,
      last: failed,
      boards: { 3: [failed] }
    })
    await finish(app, gw, CTRL.updateRetry)
    const ok = { ...ENTRY, t: expect.any(Number), result: { kind: 'ok' } }
    const both = { count: 2, last: ok, boards: { 3: [ok, failed] } }
    expect(app.lastPush('update:history')).toEqual(both)
    app.invoke(CTRL.updateClose)
    expect(app.pushesOf('update:history')).toHaveLength(2)

    const file = app.files.json(FILE)
    const again = makeServices({ paths: { files: { [FILE]: file } } })
    expect(history(again)).toEqual(both)
    // Its launch reads the saved releases (real I/O): over before the test ends, or it runs on into
    // the next one's app.
    await vi.waitFor(() => expect(again.lastPush('releases:state')?.check.kind).toBe('offline'))
  })

  it('history.record: a board its bootloader holds is recorded by that state, not its old version', async () => {
    const { app, gw } = await launch({ pdu: { bootState: BOOT_STATE.APP_INVALID } })
    await open(app, gw)
    await finish(app, gw)
    const { from: _from, ...entry } = ENTRY
    expect(history(app).last).toEqual({
      ...entry,
      t: expect.any(Number),
      fromState: 'needs-firmware',
      result: { kind: 'ok' }
    })
  })

  /** Close, and open again at once: the roster hasn't answered since. */
  async function reopen(app: Services, gw: Gw) {
    gw.roster(false)
    app.invoke(CTRL.updateClose)
    await open(app, gw)
  }
  const NO_ANSWER = { steps: [{ phase: 'ENTERING_BOOT' as const }], result: 'NO_RESPONSE' as const }

  it('history.reopened: after a failed write, a new dialog never claims the old version', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
    gw.roster(false)
    await finish(app, gw)
    for (let n = 0; n < 2; n++) {
      await reopen(app, gw)
      expect(update(app)).toMatchObject({ phase: 'confirm', fromState: 'needs-firmware' })
      expect(update(app)!.from).toBeUndefined()
      gw.uploader.next = NO_ANSWER
      await finish(app, gw)
      expect(update(app)).toMatchObject({ failure: { kind: 'no-response' }, after: 'erased' })
      const last = history(app).last!
      expect(last).toMatchObject({ fromState: 'needs-firmware', result: { after: 'erased' } })
      expect(last.from).toBeUndefined()
    }
    // The board's row is back: it says so itself, and once it runs an app again, that.
    gw.roster(true)
    app.invoke(CTRL.updateClose)
    await gw.run(6_000, 100)
    await open(app, gw)
    expect(update(app)).toMatchObject({ fromState: 'needs-firmware' })
    app.invoke(CTRL.updateClose)
  })

  it('history.reopened: a fresh row takes over from what the last attempt left', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.next = { steps: flashSteps(BLOCKS).slice(0, 6), result: 'WRITE_FAILED' }
    await finish(app, gw)
    app.invoke(CTRL.updateClose)
    sim.pdu = board('0.2.8') // put back by other means
    await gw.run(6_000, 100)
    await open(app, gw)
    expect(update(app)).toMatchObject({ from: '0.2.8' })
    gw.uploader.next = NO_ANSWER
    await finish(app, gw)
    expect(history(app).last).toMatchObject({ from: '0.2.8', result: { after: 'refused' } })
  })

  it('history.reopened: after an OK, from the version it reported, not its old row’s', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.roster(false)
    await finish(app, gw)
    await reopen(app, gw)
    expect(update(app)).toMatchObject({ phase: 'confirm', from: '0.3.0' })
  })

  it('history.reopened: after a run left cut off, its version isn’t known', async () => {
    const { app, gw, sim } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 3_000
    const { done } = await start(app, gw)
    gw.unplug()
    await gw.run(6_000, 100)
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    // Whole rosters come again, the board's row still from the update: not what it runs.
    sim.pdu = board('0.2.9', { bootState: NODE_BOOT_STATE.UPDATING })
    gw.uploader.powerCycle()
    gw.plug()
    await gw.run(12_000, 100)
    await open(app, gw)
    expect(update(app)!.phase).toBe('confirm')
    expect(update(app)!.from).toBeUndefined()
    expect(update(app)!.fromState).toBeUndefined()
  })

  it('history.record: closed while cut off → once, its result not seen', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    gw.uploader.stepMs = 3_000
    const { done } = await start(app, gw)
    gw.unplug()
    await gw.run(6_000, 100)
    app.invoke(CTRL.updateClose)
    await gw.run(100)
    await done
    gw.plug()
    await gw.run(40_000, 100) // the Gateway finishes; nothing more is recorded
    expect(history(app)).toMatchObject({
      count: 1,
      last: { ...ENTRY, result: { kind: 'not-seen' } }
    })
  })

  it('history.record: the app quits mid-flash → its result not seen', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    await start(app, gw)
    app.quit()
    expect(app.files.json(FILE)).toMatchObject({
      entries: [{ ...ENTRY, result: { kind: 'not-seen' } }]
    })
  })

  it('history.clear-survives: Clear deletes the saved releases, not the history', async () => {
    const { app, gw } = await launch()
    await open(app, gw)
    await finish(app, gw)
    app.invoke(CTRL.updateClose)
    const before = app.files.text(FILE)
    await app.invoke(CTRL.releasesClear)
    await vi.waitFor(() => expect(app.lastPush('releases:state')?.cached).toEqual([]))
    expect(app.files.text(FILE)).toBe(before)
    expect(history(app).count).toBe(1)
  })

  it.skipIf(process.getuid?.() === 0 || process.platform === 'win32')(
    'history.write-fails: one warn row, the update unaffected, the entries kept',
    async () => {
      const { app, gw } = await launch()
      await open(app, gw)
      chmodSync(app.files.dir, 0o500) // read-only <userData>
      try {
        gw.uploader.next = { steps: [{ phase: 'ENTERING_BOOT' }], result: 'NO_RESPONSE' }
        await finish(app, gw)
        await finish(app, gw, CTRL.updateRetry)
        expect(update(app)).toMatchObject({ phase: 'done', done: { reports: '0.3.0' } })
        const rows = app.invoke(CTRL.eventsGet).filter((e) => e.name === FILE)
        expect(rows).toEqual([
          expect.objectContaining({
            severity: 'warn',
            detail: expect.stringMatching(
              /^firmware-history\.json could not be saved \(permission denied/
            )
          })
        ])
        expect(history(app).count).toBe(2)
        expect(app.files.text(FILE)).toBeUndefined()
      } finally {
        chmodSync(app.files.dir, 0o700)
      }
    }
  )
})

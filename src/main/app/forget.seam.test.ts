// SESSION-seam tests for Forget reaching the Gateway (#188), through the services harness: once the
// board is out of your cockpit, one frame asks PanelBridge to forget it too. No ack, no queue, no
// retry. A test reads only pushes, intents, files and the bytes on the wire. While the Gateway
// flashes: board-update.seam.test.ts.
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CTRL } from '@shared/app'
import { NODE_KINDS } from '@shared/firmware'
import type { NodeMappingFile } from '@shared/nodes'
import { statusLine } from '../../test-fixtures/nodes'
import { makeServices, type Services } from '../test-harness/services'

// After the harness, so main is loaded against its fakes.
const { nodeForgetRequest } = await import('../nodes/node-status-wire')

/** Panel groups 1 and 2 and PDU 4, which feeds 2, are in your cockpit. */
const COCKPIT = {
  'node-mapping.json': {
    version: 4,
    nodes: { 1: { added: true }, 2: { added: true, pduId: 4 }, 4: { added: true } }
  }
}
const KIND: Record<number, number> = { 4: NODE_KINDS.PDU }

/** One whole roster: the bridge's own row, a row per board on the bus, the END with its count. */
const roster = (...ids: number[]) =>
  statusLine(0, true, NODE_KINDS.BRIDGE) +
  ids.map((id) => statusLine(id, true, KIND[id] ?? NODE_KINDS.PANEL_GROUP)).join('') +
  `_NODE_STATUS_END ${ids.length + 1}\n`

/** The NODE_IDs of the forget frames on the wire, in order, whichever board they name. */
function forgets(app: Services): number[] {
  const head = Buffer.from(nodeForgetRequest(0)).subarray(0, -2)
  return app.serial
    .written()
    .filter((w) => w.subarray(0, -2).equals(head))
    .map((w) => w.readUInt16LE(w.length - 2))
}

/** Launch with the Gateway connected and these boards on the bus. */
function launch(...ids: number[]): Services {
  const app = makeServices({ paths: { files: COCKPIT } })
  app.serial.open()
  app.serial.receive(roster(...ids))
  app.clock.advance(200)
  return app
}

const model = (app: Services) => app.invoke(CTRL.nodesGet).model
const states = (app: Services) =>
  Object.fromEntries(model(app).nodes.map((n) => [n.nodeId, n.availability]))
const saved = (app: Services) => app.files.json<NodeMappingFile>('node-mapping.json')!.nodes

describe('#188 Forget also asks the Gateway to forget the board', () => {
  it('forget.writes-once: the mapping loses the board, and one frame names it', () => {
    const app = launch(1, 4)
    expect(states(app)).toEqual({ 1: 'online', 2: 'offline', 4: 'online' })
    expect(app.invoke(CTRL.nodeMappingForget, 2).ok).toBe(true)
    expect(saved(app)[2]).toBeUndefined()
    expect(forgets(app)).toEqual([2])
    app.clock.advance(20_000) // several polls on: never sent again
    expect(forgets(app)).toEqual([2])
  })

  it('forget.refused-writes-nothing: the board is online', () => {
    const app = launch(1, 2, 4)
    expect(app.invoke(CTRL.nodeMappingForget, 2).ok).toBe(false)
    expect(saved(app)[2]).toBeDefined()
    expect(forgets(app)).toEqual([])
  })

  it('forget.refused-writes-nothing: no complete roster yet (a v2 Gateway, M3)', () => {
    const app = makeServices({ paths: { files: COCKPIT } })
    app.serial.open()
    app.serial.receive('_NODE_STATUS 01010000000000000080000000\n_NODE_STATUS_END 1\n')
    app.clock.advance(200)
    expect(app.invoke(CTRL.nodeMappingForget, 2).ok).toBe(false)
    expect(forgets(app)).toEqual([])
  })

  it('forget.save-failed-writes-nothing: a board still in your cockpit stays on the Gateway', () => {
    const app = launch(1, 4)
    // A folder where the file goes: the save fails.
    const file = join(app.files.dir, 'node-mapping.json')
    rmSync(file)
    mkdirSync(file)
    expect(app.invoke(CTRL.nodeMappingForget, 2).ok).toBe(false)
    expect(states(app)[2]).toBe('offline')
    expect(forgets(app)).toEqual([])
  })

  it('forget.link-down-local-only: unplugged, the board goes and nothing is written, then or later', () => {
    const app = launch(1, 4)
    app.serial.close()
    app.serial.clearWritten()
    expect(app.invoke(CTRL.nodeMappingForget, 2).ok).toBe(true)
    expect(saved(app)[2]).toBeUndefined()
    expect(app.serial.written()).toEqual([])
    app.serial.open()
    app.serial.receive(roster(1, 4))
    app.clock.advance(6_000)
    expect(forgets(app), 'no queue: the reconnect sends nothing').toEqual([])
  })

  it('forget.unmapped: a board not in your cockpit is still named to the Gateway', () => {
    // A new board that left the bus: nothing to remove from the mapping, but the bridge counts it
    // dead. The UI draws no Forget for it; an intent sent as it leaves can still arrive.
    const app = launch(1, 4)
    app.serial.receive(statusLine(41) + statusLine(41, false))
    app.clock.advance(200)
    const before = app.files.text('node-mapping.json')
    expect(app.invoke(CTRL.nodeMappingForget, 41).ok).toBe(true)
    expect(app.files.text('node-mapping.json')).toBe(before)
    expect(forgets(app)).toEqual([41])
  })

  it('forget.roster-after: the roster the bridge sends unasked reconciles as normal', () => {
    const app = launch(1, 4)
    app.invoke(CTRL.nodeMappingForget, 2)
    const events = app.invoke(CTRL.eventsGet).length
    app.serial.receive(roster(1, 4))
    app.clock.advance(200)
    expect(states(app)).toEqual({ 1: 'online', 4: 'online' })
    expect(model(app).rosterComplete).toBe(true)
    expect(app.invoke(CTRL.eventsGet).slice(events), 'no board came or went').toEqual([])
  })

  it('forget.comes-back: a forgotten board that reports is new on the bus', () => {
    const app = launch(1, 4)
    app.invoke(CTRL.nodeMappingForget, 2)
    app.serial.receive(roster(1, 4) + statusLine(2))
    app.clock.advance(200)
    expect(model(app).nodes.find((n) => n.nodeId === 2)).toMatchObject({
      source: 'new',
      availability: 'online'
    })
    expect(saved(app)[2]).toBeUndefined()
  })

  it('forget.pdu: an offline PDU is named once, and its boards lose their link as before', () => {
    const app = launch(1, 2)
    expect(app.invoke(CTRL.nodeMappingForget, 4).ok).toBe(true)
    expect(saved(app)[4]).toBeUndefined()
    expect(saved(app)[2]?.pduId).toBeNull()
    expect(forgets(app)).toEqual([4])
  })
})

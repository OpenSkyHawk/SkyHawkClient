// The update history's own rules (#177): the cap, each board's newest entries, a moved board under
// both NODE_IDs, and a file that is damaged, unreadable or from a newer client.
import { describe, expect, it, vi } from 'vitest'
import type { UpdateHistoryEntry } from '@shared/update'
import { HISTORY_MAX, HISTORY_SHOWN, UpdateHistoryLog, type HistoryFileIO } from './update-history'

const entry = (nodeId: number, over: Partial<UpdateHistoryEntry> = {}): UpdateHistoryEntry => ({
  t: 1,
  target: { kind: 'node', nodeId },
  name: `Board ${nodeId}`,
  from: '1.0.0',
  to: '1.0.1',
  source: { kind: 'release', version: '1.0.1' },
  result: { kind: 'ok' },
  ...over
})

type Read = ReturnType<HistoryFileIO['read']>

function log(first: Read = { kind: 'missing' }) {
  const io = { read: first, wrote: undefined as unknown, fail: false }
  const events = { warn: vi.fn(), forget: vi.fn() }
  let now = 100
  const h = new UpdateHistoryLog(() => {}, {
    file: {
      read: () => io.read,
      write: (v) => {
        if (io.fail) return { note: 'not saved' }
        io.wrote = v
        return undefined
      }
    },
    events,
    now: () => now++
  })
  return { h, io, events }
}
const file = (...entries: unknown[]): Read => ({ kind: 'read', data: { version: 1, entries } })

describe('UpdateHistoryLog (#177)', () => {
  it('stamps the time, newest first, and shows each board its newest ones', () => {
    const { h, io } = log()
    for (let n = 0; n <= HISTORY_SHOWN; n++) h.record(entry(1, { t: undefined, to: `1.0.${n}` }))
    h.record(entry(0, { t: undefined, target: { kind: 'cockpit' } }))
    const v = h.view()
    expect(v.count).toBe(HISTORY_SHOWN + 2)
    expect(v.last).toMatchObject({ t: 100 + HISTORY_SHOWN + 1, target: { kind: 'cockpit' } })
    expect(v.boards[1]!.map((e) => e.to)).toEqual(['1.0.3', '1.0.2', '1.0.1'])
    expect(v.boards.cockpit).toHaveLength(1)
    expect(io.wrote).toMatchObject({ version: 1, entries: { length: HISTORY_SHOWN + 2 } })
  })

  it('a board that changed its NODE_ID is under both', () => {
    const { h } = log(file(entry(3, { newNodeId: 45 })))
    expect(Object.keys(h.view().boards)).toEqual(['3', '45'])
  })

  it('keeps the newest HISTORY_MAX', () => {
    const old = Array.from({ length: HISTORY_MAX }, (_, n) => entry(1, { t: -n }))
    const { h, io } = log(file(...old))
    h.record(entry(2))
    expect(h.view().count).toBe(HISTORY_MAX)
    const { entries } = io.wrote as { entries: UpdateHistoryEntry[] }
    expect(entries[0]!.target).toEqual({ kind: 'node', nodeId: 2 })
    expect(entries.at(-1)!.t).toBe(-(HISTORY_MAX - 2))
  })

  it('leaves out what it can’t show, and keeps the rest', () => {
    const failed = (failure: unknown) => entry(1, { result: { kind: 'failed', failure } as never })
    const good = [
      entry(1, { source: { kind: 'file', name: 'a.bin' } }),
      failed({ kind: 'refused', why: 'too-big' }),
      entry(1, { from: undefined, fromState: 'wont-start' })
    ]
    const { h } = log(
      file(
        null,
        'x',
        {},
        entry(1, { target: { kind: 'blank' } as never }),
        entry(1, { source: { kind: 'web' } as never }),
        entry(1, { result: { kind: 'odd' } as never }),
        failed({ kind: 'from-a-newer-client' }),
        failed({ kind: 'toString' }),
        failed({ kind: 'refused', why: 'odd' }),
        ...good
      )
    )
    expect(h.view().boards[1]).toEqual(good)
    expect(h.view().count).toBe(good.length)
  })

  it.each([[null], [[]], [{ entries: 'x' }]])('a file that holds %j reads as empty', (data) => {
    expect(log({ kind: 'read', data }).h.view()).toEqual({ count: 0, boards: {} })
  })

  it('a damaged file: its backup, or none, with a warn row', () => {
    const bak = log({
      kind: 'fallback',
      data: { entries: [entry(1)] },
      note: 'from backup',
      aside: { kind: 'moved' }
    })
    expect(bak.h.view().count).toBe(1)
    expect(bak.events.warn).toHaveBeenCalledExactlyOnceWith('firmware-history.json', 'from backup')
    const none = log({ kind: 'failed', note: 'damaged', aside: { kind: 'moved' } })
    none.h.record(entry(1))
    expect(none.io.wrote).toBeDefined()
  })

  it('a file that can’t be read now is not overwritten; read later, both are kept', () => {
    const { h, io, events } = log({ kind: 'failed', note: 'busy', aside: { kind: 'left' } })
    h.record(entry(2))
    expect(io.wrote).toBeUndefined()
    expect(events.warn).toHaveBeenCalledWith('firmware-history.json', 'busy')
    expect(h.view().count).toBe(1)
    io.read = file(entry(1))
    h.record(entry(3))
    const { entries } = io.wrote as { entries: UpdateHistoryEntry[] }
    expect(entries.map((e) => e.name)).toEqual(['Board 3', 'Board 2', 'Board 1'])
  })

  it('an entry recorded while the file couldn’t be read is saved as soon as it can be', () => {
    const { h, io } = log({ kind: 'failed', note: 'busy', aside: { kind: 'left' } })
    h.record(entry(2))
    io.read = file(entry(1))
    h.view() // the renderer's pull
    const { entries } = io.wrote as { entries: UpdateHistoryEntry[] }
    expect(entries.map((e) => e.name)).toEqual(['Board 2', 'Board 1'])
  })

  it('a bad file stuck in place: its backup is shown, and nothing overwrites it', () => {
    const data = { version: 1, entries: [entry(1)] }
    const { h, io } = log({ kind: 'fallback', data, note: 'stuck', aside: { kind: 'stuck' } })
    h.record(entry(2))
    expect(h.view().count).toBe(2)
    expect(io.wrote).toBeUndefined()
  })

  it('a newer client’s file is shown and never written, with one warn row', () => {
    const { h, io, events } = log({ kind: 'read', data: { version: 2, entries: [entry(1)] } })
    h.record(entry(2))
    h.record(entry(3))
    expect(h.view().count).toBe(3)
    expect(io.wrote).toBeUndefined()
    expect(events.warn).toHaveBeenCalledExactlyOnceWith(
      'firmware-history.json',
      'firmware-history.json was written by a newer client. Updates run now are not saved in it.'
    )
  })

  it('an entry it can’t show, and a field it doesn’t know, are written back as they were', () => {
    const odd = { ...entry(1), result: { kind: 'failed', failure: { kind: 'later', n: 1 } } }
    const extra = { ...entry(1), note: 'later' }
    const { h, io } = log(file(odd, extra))
    h.record(entry(2))
    expect(h.view().count).toBe(2)
    const { entries } = io.wrote as { entries: unknown[] }
    expect(entries.slice(1)).toEqual([odd, extra])
  })

  it('a failed write warns; the next one writes every entry', () => {
    const { h, io, events } = log()
    io.fail = true
    h.record(entry(1))
    expect(events.warn).toHaveBeenCalledExactlyOnceWith('firmware-history.json', 'not saved')
    io.fail = false
    h.record(entry(2))
    expect(io.wrote).toMatchObject({ entries: { length: 2 } })
    expect(events.forget).toHaveBeenCalled()
  })
})

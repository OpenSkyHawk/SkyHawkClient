import { describe, expect, it } from 'vitest'
import type { UpdateHistoryEntry } from '@shared/update'
import { historyRow, historyText } from './history-view'

const AT = new Date(2026, 10, 29, 20, 35).getTime()
const entry = (over: Partial<UpdateHistoryEntry> = {}): UpdateHistoryEntry => ({
  t: AT,
  target: { kind: 'node', nodeId: 1 },
  name: 'Center_Armament',
  from: '1.0.0',
  to: '1.0.1',
  source: { kind: 'release', version: '1.0.1' },
  result: { kind: 'ok' },
  ...over
})
const noVersion = (over: Partial<UpdateHistoryEntry>) => entry({ from: undefined, ...over })

describe('the update history’s one format (#177)', () => {
  it.each<[string, UpdateHistoryEntry]>([
    ['1.0.0 → 1.0.1 · release 1.0.1 · OK', entry()],
    [
      '1.0.0 → 1.0.1 · file pdu_left.bin · OK · now node 45',
      entry({ source: { kind: 'file', name: 'pdu_left.bin' }, newNodeId: 45 })
    ],
    [
      '1.0.0 → 1.0.1 · release 1.0.1 · failed (no response) · still on 1.0.0',
      entry({
        result: { kind: 'failed', failure: { kind: 'no-response' }, after: 'refused' }
      })
    ],
    [
      '1.0.0 → 1.0.1 · release 1.0.1 · failed (needs firmware)',
      entry({
        result: { kind: 'failed', failure: { kind: 'write-failed' }, after: 'erased' }
      })
    ],
    [
      '1.0.0 → 1.0.1 · release 1.0.1 · failed (no confirmation)',
      entry({
        result: { kind: 'failed', failure: { kind: 'no-confirmation' }, after: 'unknown' }
      })
    ],
    ['1.0.0 → 1.0.1 · release 1.0.1 · result not seen', entry({ result: { kind: 'not-seen' } })],
    ['needs firmware → 1.0.1 · release 1.0.1 · OK', noVersion({ fromState: 'needs-firmware' })],
    ['won’t start → 1.0.1 · release 1.0.1 · OK', noVersion({ fromState: 'wont-start' })],
    ['not responding → 1.0.1 · release 1.0.1 · OK', noVersion({ fromState: 'not-responding' })],
    ['in its update drive → 1.0.1 · release 1.0.1 · OK', noVersion({ inDrive: true })],
    ['version not reported → 1.0.1 · release 1.0.1 · OK', noVersion({})],
    [
      'version not reported → 1.0.1 · release 1.0.1 · failed (no response)',
      noVersion({
        result: { kind: 'failed', failure: { kind: 'no-response' }, after: 'refused' }
      })
    ]
  ])('%s', (text, e) => {
    expect(historyText(e)).toBe(text)
  })

  it('Settings: the count and the newest entry, or none', () => {
    expect(historyRow({ count: 0, boards: {} })).toEqual({
      count: '0',
      desc: 'No updates from this computer yet.'
    })
    expect(historyRow({ count: 12, last: entry(), boards: {} })).toEqual({
      count: '12',
      desc: '12 updates from this computer · last: Center_Armament 1.0.0 → 1.0.1 · release 1.0.1 · OK, 29 Nov 20:35. Each board’s history is in its Cockpit panel.'
    })
    expect(historyRow({ count: 1, last: entry(), boards: {} }).desc).toMatch(/^1 update from/)
  })
})

// What a board won't start, as this client's own installs leave it (#177).
import { describe, expect, it } from 'vitest'
import { LeftBehinds } from './left-behind'
import type { RunResult } from './update-flow'

const failed = (kind: 'wont-start' | 'write-failed'): RunResult => ({
  ok: false,
  failure: { kind },
  at: 0,
  retryFrom: 0
})

describe('the version a board won’t start (#177)', () => {
  it('stays until another install, or until an app runs there again', () => {
    let now = 1
    const left = new LeftBehinds(() => now++)
    const crash = () => left.memory(3).ended(failed('wont-start'), 'erased', '0.4.0', true)
    crash()
    expect(left.crashed()).toEqual({ 3: '0.4.0' })
    left.rowsCame(
      () => true,
      () => false
    ) // a fresh row that still says *won't start*
    expect(left.crashed()).toEqual({ 3: '0.4.0' })
    left.rowsCame(
      () => true,
      () => true
    )
    expect(left.crashed()).toEqual({})
    // One that may not have written says nothing about what is there.
    crash()
    left.memory(3).ended(failed('write-failed'), 'erased', '0.3.0', false)
    left.memory(3).ended(failed('wont-start'), 'erased', '0.3.0', false)
    expect(left.crashed()).toEqual({ 3: '0.4.0' })
    // Another install that wrote, one that failed otherwise too: what it holds now isn't 0.4.0.
    left.memory(3).ended(failed('write-failed'), 'erased', '0.3.0', true)
    expect(left.crashed()).toEqual({})
  })
})

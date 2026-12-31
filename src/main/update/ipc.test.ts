// update's intents as the renderer sends them: what reaches the host.
import { describe, expect, it, vi } from 'vitest'
import type { IpcListener } from '@shared/app'
import { UPDATE_CTRL } from '@shared/update'
import { registerUpdateIpc, type UpdateIpcDeps } from './ipc'

describe('update intents', () => {
  it('update:open: the target, and the version picked by hand when there is one (#177)', () => {
    const on = new Map<string, IpcListener>()
    const openUpdate = vi.fn()
    registerUpdateIpc({ handle: (channel, listener) => void on.set(channel, listener) }, {
      update: { openUpdate },
      history: {}
    } as unknown as UpdateIpcDeps)
    const target = { kind: 'node', nodeId: 3 }
    on.get(UPDATE_CTRL.updateOpen)!(undefined, target)
    expect(openUpdate).toHaveBeenLastCalledWith(target, undefined)
    on.get(UPDATE_CTRL.updateOpen)!(undefined, target, '0.3.0')
    expect(openUpdate).toHaveBeenLastCalledWith(target, '0.3.0')
  })
})

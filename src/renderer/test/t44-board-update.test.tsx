// T44 — a board's update from a release (#175): *Update* / *Retry* on its Firmware sheet row and in
// its Cockpit panel open the dialog for its NODE_ID; its tile, or a PDU's header, alone is marked while it updates; the
// dialog's warnings wait for *I understand* and its blocking checks open the Gateway's updates.
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import { BOOT_STATE } from '@shared/firmware'
import type { NodeStatus } from '@shared/nodes'
import type { UpdateState } from '@shared/update'
import { App } from '../src/app/App'
import { useNav } from '../src/app/kit'
import { renderScenario, settle } from './render'
import { skyhawk } from './skyhawk-mock'
import { connected, gateway, model, nodeStatus, panel, pdu, savedRelease } from './scenarios'

const fw = (nodeId: number, kind: number, v: string, over: Partial<NodeStatus> = {}) => {
  const [fwMajor, fwMinor, fwPatch] = v.split('.').map(Number)
  return nodeStatus(nodeId, { nodeKind: kind, fwMajor, fwMinor, fwPatch, bootloader: 1, ...over })
}

/** The release has images for the PDUs: #3 is behind, #4 waits in its bootloader, #5 is current. */
const BENCH = {
  device: connected(gateway({ fwMajor: 1, fwMinor: 0, fwPatch: 1, bootloader: 1 })),
  model: model([
    pdu(3, 'PDU_Left', { status: fw(3, 2, '1.0.0') }),
    pdu(4, 'PDU_Right', { status: fw(4, 2, '1.0.0', { bootState: BOOT_STATE.APP_INVALID }) }),
    pdu(5, 'PDU_Center', { status: fw(5, 2, '1.0.1') }),
    panel(10, 'Left_Throttle', { status: fw(10, 1, '1.0.0') }),
    panel(11, 'Left_Fuel', { status: fw(11, 1, '1.0.0') })
  ]),
  firmware: { release: savedRelease('1.0.1') }
}

const CONFIRM: UpdateState = {
  target: { kind: 'node', nodeId: 3 },
  name: 'PDU_Left',
  boardKind: 'pdu',
  from: '1.0.0',
  to: '1.0.1',
  phase: 'confirm',
  checks: [{ kind: 'link', ok: true }],
  ack: false,
  canStart: true,
  estimateSec: 5,
  steps: [],
  pct: 0,
  relayRunning: false
}

async function cockpit(extra: Parameters<typeof renderScenario>[1] = {}) {
  const r = await renderScenario(<App />, { ...BENCH, ...extra })
  useNav.getState().set({ tab: 'cockpit' })
  await settle()
  return r
}
const row = (name: RegExp) =>
  within(screen.getByRole('list', { name: 'Boards' }))
    .getAllByRole('listitem')
    .find((li) => name.test(li.textContent!))!
const dialog = () => screen.getByRole('dialog', { name: 'Firmware update' })

describe('T44 a board’s update (#175)', () => {
  it('the Firmware sheet: Update and Retry open the dialog for the board', async () => {
    const { user } = await cockpit()
    await user.click(screen.getByRole('button', { name: /^Firmware/ }))
    await user.click(within(row(/PDU_Left/)).getByRole('button', { name: 'Update' }))
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'node', nodeId: 3 })
    await user.click(within(row(/PDU_Right/)).getByRole('button', { name: 'Retry' }))
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'node', nodeId: 4 })
  })

  it('the board’s panel: Update to 1.0.1, Retry the update, and no button when current or custom', async () => {
    const { user } = await cockpit()
    const open = async (name: string) => {
      await user.click(screen.getByRole('button', { name: /^Firmware/ }))
      const all = screen.queryByRole('button', { name: /^All · / })
      if (all) await user.click(all)
      await user.click(screen.getByRole('button', { name: `Open ${name}` }))
      return screen.getByRole('dialog', { name: new RegExp(name.split(' ')[0]!) })
    }
    await user.click(
      within(await open('PDU_Left · #3')).getByRole('button', { name: 'Update to 1.0.1' })
    )
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'node', nodeId: 3 })
    await user.click(
      within(await open('PDU_Right · #4')).getByRole('button', { name: 'Retry the update' })
    )
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'node', nodeId: 4 })
    for (const name of ['PDU_Center · #5', 'Left_Fuel · #11']) {
      const sheet = await open(name)
      expect(within(sheet).queryByRole('button', { name: /^(Update to|Retry the)/ })).toBeNull()
    }
  })

  it('while a board updates its tile alone is marked, and no row offers a button', async () => {
    const { user } = await cockpit({
      firmware: {
        release: savedRelease('1.0.1'),
        boardUpdating: { nodeId: 10, from: '1.0.0', to: '1.0.1' }
      }
    })
    const tile = screen.getByTitle(/^#10 Left_Throttle/)
    expect(tile).toHaveClass('tile2--upd')
    expect(tile.title).toMatch(/— updating/)
    expect(within(tile).getByLabelText('updating')).toHaveTextContent('↻')
    expect(screen.getByTitle(/^#11 Left_Fuel/)).not.toHaveClass('tile2--upd')
    await user.click(screen.getByRole('button', { name: /^Firmware/ }))
    const sheet = screen.getByRole('dialog', { name: 'Firmware' })
    expect(within(sheet).queryByRole('button', { name: /^(Update|Retry)$/ })).toBeNull()
  })

  it('while a PDU updates a blue ↻ replaces its header’s dot; its own dot returns after', async () => {
    const release = savedRelease('1.0.1')
    const { container, sky } = await cockpit({
      firmware: { release, boardUpdating: { nodeId: 3, from: '1.0.0', to: '1.0.1' } }
    })
    const head = (name: string) =>
      [...container.querySelectorAll<HTMLElement>('.gh')].find((h) =>
        h.textContent!.includes(name)
      )!
    const mark = within(head('PDU_Left')).getByRole('img', { name: 'updating' })
    expect(mark).toHaveTextContent('↻')
    expect(mark).toHaveClass('node__dot', 'new', 'sym')
    expect(head('PDU_Left').querySelectorAll('.node__dot')).toHaveLength(1)
    expect(within(head('PDU_Right')).queryByRole('img', { name: 'updating' })).toBeNull()
    expect(container.querySelector('.tile2--upd')).toBeNull()

    sky.emitScenario({ firmware: { boardUpdating: undefined } })
    await settle()
    expect(within(head('PDU_Left')).queryByRole('img', { name: 'updating' })).toBeNull()
    expect(head('PDU_Left').querySelectorAll('.node__dot')).toHaveLength(1)
  })

  it('the majors warning waits for I understand', async () => {
    const { user } = await renderScenario(<App />, {
      ...BENCH,
      update: {
        ...CONFIRM,
        canStart: false,
        majors: { gateway: 2, change: 1, stays: [{ name: 'Left_Fuel', version: '1.0.0' }] }
      }
    })
    expect(within(dialog()).getByText('Major version mismatch stays')).toBeInTheDocument()
    expect(within(dialog()).getByText('Major version change')).toBeInTheDocument()
    expect(within(dialog()).getByRole('button', { name: 'Update to 1.0.1' })).toBeDisabled()
    await user.click(within(dialog()).getByRole('button', { name: 'I understand' }))
    expect(skyhawk().updateAck).toHaveBeenCalledWith(true)
  })

  it('a blocking check opens the Gateway update it names', async () => {
    const { user } = await renderScenario(<App />, {
      ...BENCH,
      update: {
        ...CONFIRM,
        canStart: false,
        checks: [
          { kind: 'uploader', ok: false },
          { kind: 'cockpit-side', ok: false, first: 'cockpit' }
        ]
      }
    })
    await user.click(within(dialog()).getByRole('button', { name: 'Update the Gateway' }))
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'usb' })
    await user.click(within(dialog()).getByRole('button', { name: 'Update cockpit side' }))
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'cockpit' })
  })
})

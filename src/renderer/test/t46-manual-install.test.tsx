// T46 — *Install version…* on a board (#177): the Settings tab's manual install, its list and why it
// is disabled, the history under it, and *Install another version…* after a failure.
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import type { NodeStatus } from '@shared/nodes'
import type { SavedReleases } from '@shared/releases'
import type { UpdateState } from '@shared/update'
import { App } from '../src/app/App'
import { useNav } from '../src/app/kit'
import { renderScenario, settle } from './render'
import { skyhawk } from './skyhawk-mock'
import { connected, gateway, model, nodeStatus, panel, pdu, savedRelease } from './scenarios'

const fw = (nodeId: number, kind: number, over: Partial<NodeStatus> = {}) =>
  nodeStatus(nodeId, {
    nodeKind: kind,
    fwMajor: 1,
    fwMinor: 0,
    fwPatch: 1,
    bootloader: 1,
    ...over
  })
const day = (d: number, month: number) => new Date(2026, month - 1, d, 12).getTime()
const saved: SavedReleases = {
  versions: [
    { version: '1.0.1', date: day(27, 11), latest: true },
    { version: '1.0.0', date: day(22, 11) },
    { version: '2.0.0', date: day(3, 12), tooNew: true }
  ],
  hasImage: (_v, of) => 'nodeId' in of && of.nodeId === 3,
  usbSide: { findable: () => true, lostUpTo: '0.3.0' }
}
const BENCH = {
  device: connected(gateway({ fwMajor: 1, fwMinor: 0, fwPatch: 1, bootloader: 1 })),
  model: model([
    pdu(3, 'PDU_Left', { status: fw(3, 2) }),
    panel(10, 'Left_Throttle', { status: fw(10, 1, { bootloader: 0 }) }),
    panel(11, 'Left_Fuel', { status: fw(11, 1) })
  ]),
  firmware: { release: savedRelease('1.0.1'), saved }
}
const FAILED: UpdateState = {
  target: { kind: 'node', nodeId: 3 },
  name: 'PDU_Left',
  boardKind: 'pdu',
  from: '1.0.0',
  to: '1.0.1',
  phase: 'fail',
  checks: [],
  ack: false,
  canStart: false,
  estimateSec: 5,
  steps: [],
  pct: 0,
  relayRunning: false,
  failure: { kind: 'wont-start' },
  after: 'erased'
}

async function cockpit(extra: Parameters<typeof renderScenario>[1] = {}) {
  const r = await renderScenario(<App />, { ...BENCH, ...extra })
  useNav.getState().set({ tab: 'cockpit' })
  await settle()
  return r
}
async function settingsTab(title: RegExp, name: RegExp, extra = {}) {
  const { user } = await cockpit(extra)
  await user.click(screen.getByTitle(title))
  const sheet = within(screen.getByRole('dialog', { name }))
  await user.click(sheet.getByRole('tab', { name: 'Settings' }))
  return { user, sheet }
}
const list = (sheet: ReturnType<typeof within>) =>
  sheet.getByRole('combobox', { name: 'Install version' }) as HTMLSelectElement

describe('T46 Install version… on a board (#177)', () => {
  it('lists the saved versions but the one it runs; a pick opens the dialog and the list resets', async () => {
    const { user, sheet } = await settingsTab(/PDU_Left/, /PDU_Left/)
    const select = list(sheet)
    expect([...select.options].map((o) => [o.text, o.disabled])).toEqual([
      ['Install version…', false],
      ['1.0.0 · 22 Nov', false],
      ['2.0.0 · 3 Dec · needs a newer client', true]
    ])
    await user.selectOptions(select, '1.0.0')
    expect(skyhawk().updateOpen).toHaveBeenCalledExactlyOnceWith(
      { kind: 'node', nodeId: 3 },
      '1.0.0'
    )
    expect(select.value).toBe('')
    const section = sheet.getByText('Firmware · manual install').closest('.sh__sec') as HTMLElement
    expect(within(section).getByText('History · this computer')).toBeInTheDocument()
    expect(section).toHaveTextContent(
      'Installs over what the board runs now: go back to an earlier release.'
    )
  })

  it('a board with no image says so; one with no bootloader has no section', async () => {
    const { sheet } = await settingsTab(/^#11 Left_Fuel/, /Left_Fuel/)
    expect(list(sheet)).toBeDisabled()
    expect(sheet.getByText('No saved firmware has an image for this board.')).toBeInTheDocument()
  })

  it('no bootloader: no manual install', async () => {
    const { sheet } = await settingsTab(/^#10 Left_Throttle/, /Left_Throttle/)
    expect(sheet.queryByText('Firmware · manual install')).toBeNull()
  })

  it.each([
    ['nothing else', saved.versions.slice(0, 1)],
    ['only one that needs a newer client', [saved.versions[0]!, saved.versions[2]!]]
  ])('saved besides the version it runs: %s → disabled, and why', async (_n, versions) => {
    const { sheet } = await settingsTab(/PDU_Left/, /PDU_Left/, {
      firmware: { release: savedRelease('1.0.1'), saved: { ...saved, versions } }
    })
    expect(list(sheet)).toBeDisabled()
    expect(sheet.getByText('No other version is saved on this computer.')).toBeInTheDocument()
  })

  it('Install another version… closes the dialog and opens the board’s Settings tab', async () => {
    const { user } = await cockpit()
    await user.click(screen.getByTitle(/PDU_Left/)) // open already, on Status
    skyhawk().emitScenario({ update: FAILED })
    await settle()
    const dialog = screen.getByRole('dialog', { name: 'Firmware update' })
    expect(
      within(dialog)
        .getAllByRole('button')
        .slice(-3)
        .map((b) => b.textContent)
    ).toEqual(['Close', 'Install another version…', 'Retry'])
    await user.click(within(dialog).getByRole('button', { name: 'Install another version…' }))
    expect(skyhawk().updateClose).toHaveBeenCalledOnce()
    const sheet = within(screen.getByRole('dialog', { name: /PDU_Left/ }))
    expect(sheet.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true')
    expect(list(sheet)).toBeEnabled()
  })

  it.each([
    ['a PDU', 3, /PDU_Left/, /PDU_Left/],
    ['a panel group', 11, /^#11 Left_Fuel/, /Left_Fuel/]
  ] as const)(
    'Install another version… keeps unsaved edits: %s',
    async (_n, nodeId, title, name) => {
      const { user, sheet } = await settingsTab(title, name)
      const field = sheet.getByRole('textbox', { name: 'Display name' })
      await user.clear(field)
      await user.type(field, 'Unsaved')
      await user.click(sheet.getByRole('tab', { name: 'Status' }))
      skyhawk().emitScenario({ update: { ...FAILED, target: { kind: 'node', nodeId } } })
      await settle()
      await user.click(screen.getByRole('button', { name: 'Install another version…' }))
      const after = within(screen.getByRole('dialog', { name }))
      expect(after.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true')
      expect(after.getByRole('textbox', { name: 'Display name' })).toHaveValue('Unsaved')
    }
  )

  it('Install another version… from another tab goes to the Cockpit', async () => {
    const { user } = await renderScenario(<App />, { ...BENCH, update: FAILED })
    await user.click(screen.getByRole('button', { name: 'Install another version…' }))
    await settle()
    const sheet = within(screen.getByRole('dialog', { name: /PDU_Left/ }))
    expect(sheet.getByRole('tab', { name: 'Settings' })).toHaveAttribute('aria-selected', 'true')
  })

  it('the Gateway’s USB side offers no other version after a failure', async () => {
    await renderScenario(<App />, {
      ...BENCH,
      update: { ...FAILED, target: { kind: 'usb' }, failure: { kind: 'copy-failed' } }
    })
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Install another version…' })).toBeNull()
  })
})

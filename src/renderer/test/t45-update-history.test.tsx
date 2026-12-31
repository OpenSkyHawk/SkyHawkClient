// T45 — the update history (#177), as main pushes it (`update:history`): a board's newest entries in
// its panel's Settings tab, and Settings › Cockpit › Firmware updates › Update history.
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import type { UpdateHistory, UpdateHistoryEntry } from '@shared/update'
import { App } from '../src/app/App'
import { useNav } from '../src/app/kit'
import { Settings } from '../src/app/settings/Settings'
import { renderScenario, settle } from './render'
import { skyhawk } from './skyhawk-mock'
import { connected, gateway, model, nodeStatus, panel, pdu } from './scenarios'

const entry = (nodeId: number, name: string, from: string): UpdateHistoryEntry => ({
  t: new Date(2026, 10, 29, 20, 35).getTime(),
  target: { kind: 'node', nodeId },
  name,
  from,
  to: '1.0.1',
  source: { kind: 'release', version: '1.0.1' },
  result: { kind: 'ok' }
})
const HISTORY: UpdateHistory = {
  count: 12,
  last: entry(3, 'PDU_Left', '1.0.0'),
  boards: { 3: [entry(3, 'PDU_Left', '1.0.0'), entry(3, 'PDU_Left', '0.9.0')] }
}
const status = (id: number, nodeKind: number, bootloader: number) =>
  nodeStatus(id, { nodeKind, fwMajor: 1, fwMinor: 0, fwPatch: 1, bootloader })

async function settingsTab(title: RegExp, name: RegExp) {
  const { user } = await renderScenario(<App />, {
    device: connected(gateway({ fwMajor: 1, fwMinor: 0, fwPatch: 1, bootloader: 1 })),
    model: model([
      pdu(3, 'PDU_Left', { status: status(3, 2, 1) }),
      panel(10, 'Left_Throttle', { status: status(10, 1, 0) }),
      panel(11, 'Left_Fuel', { status: status(11, 1, 1) })
    ]),
    history: HISTORY
  })
  useNav.getState().set({ tab: 'cockpit' })
  await settle()
  await user.click(screen.getByTitle(title))
  const sheet = screen.getByRole('dialog', { name })
  await user.click(within(sheet).getByRole('tab', { name: 'Settings' }))
  return within(sheet)
}

describe('T45 the update history (#177)', () => {
  it('a PDU’s Settings tab lists its entries, newest first', async () => {
    const sheet = await settingsTab(/PDU_Left/, /PDU_Left/)
    expect(sheet.getByText('History · this computer')).toBeInTheDocument()
    const rows = within(sheet.getByRole('list', { name: 'Update history' })).getAllByRole(
      'listitem'
    )
    expect(rows.map((r) => r.textContent)).toEqual([
      '29 Nov 20:351.0.0 → 1.0.1 · release 1.0.1 · OK',
      '29 Nov 20:350.9.0 → 1.0.1 · release 1.0.1 · OK'
    ])
  })

  it('an update that ends while the tab is open joins the list (`update:history`)', async () => {
    const sheet = await settingsTab(/PDU_Left/, /PDU_Left/)
    const now = entry(3, 'PDU_Left', '0.8.0')
    skyhawk().emitScenario({ history: { count: 13, last: now, boards: { 3: [now] } } })
    const list = sheet.getByRole('list', { name: 'Update history' })
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((r) => r.textContent)
    ).toEqual(['29 Nov 20:350.8.0 → 1.0.1 · release 1.0.1 · OK'])
  })

  it('a panel group with none says so', async () => {
    const fuel = await settingsTab(/^#11 Left_Fuel/, /Left_Fuel/)
    expect(fuel.getByText('No updates from this computer yet.')).toBeInTheDocument()
  })

  it('a board with no bootloader has no history section', async () => {
    const throttle = await settingsTab(/^#10 Left_Throttle/, /Left_Throttle/)
    expect(throttle.queryByText('History · this computer')).toBeNull()
  })

  it.each([
    [HISTORY, '12', /^12 updates from this computer · last: PDU_Left 1\.0\.0 → 1\.0\.1/],
    [undefined, '0', /^No updates from this computer yet\.$/]
  ])('Settings › Update history: the count and the newest entry', async (history, count, desc) => {
    const { user } = await renderScenario(<Settings />, {
      device: connected(),
      ...(history && { history })
    })
    await user.click(screen.getByRole('button', { name: /^Cockpit/ }))
    await settle()
    const row = screen.getByText('Update history').closest('.set-row') as HTMLElement
    expect(within(row).getByText(desc)).toBeInTheDocument()
    expect(within(row).getByText(count)).toBeInTheDocument()
    expect(within(row).queryByRole('button')).toBeNull()
  })
})

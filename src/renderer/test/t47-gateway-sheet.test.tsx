// T47 — the Gateway sheet (#177): what each side runs, its update, *Install version…* and history; how
// it opens, and the update dialog's words about the two sides.
import { describe, expect, it } from 'vitest'
import { screen, within } from '@testing-library/react'
import type { SavedReleases } from '@shared/releases'
import type { UpdateHistoryEntry, UpdateState } from '@shared/update'
import { App } from '../src/app/App'
import { useNav } from '../src/app/kit'
import { renderScenario, settle } from './render'
import { skyhawk } from './skyhawk-mock'
import { connected, gateway, model, savedRelease } from './scenarios'

const day = (d: number, month: number) => new Date(2026, month - 1, d, 12).getTime()
const saved: SavedReleases = {
  versions: [
    { version: '1.0.1', date: day(27, 11), latest: true },
    { version: '1.0.0', date: day(22, 11) },
    { version: '0.3.0', date: day(27, 10) }
  ],
  hasImage: () => true,
  usbSide: { findable: (v) => v !== '0.3.0', lostUpTo: '0.3.0' }
}
const device = (over: Parameters<typeof gateway>[0] = {}) =>
  connected(gateway({ fwMajor: 1, fwMinor: 0, fwPatch: 0, bootloader: 1, ...over }))
const BENCH = {
  device: device(),
  model: model([]),
  firmware: {
    usb: { major: 1, minor: 0, patch: 1 },
    bridge: { uploader: true, bundled: '1.0.1' },
    release: savedRelease('1.0.1'),
    saved
  }
}
const ENTRY: UpdateHistoryEntry = {
  t: day(28, 11),
  target: { kind: 'usb' },
  name: 'Gateway · USB side',
  from: '1.0.0',
  to: '1.0.1',
  source: { kind: 'release', version: '1.0.1' },
  result: { kind: 'ok' }
}
const FAILED: UpdateState = {
  target: { kind: 'cockpit' },
  name: 'Gateway · cockpit side',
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
  failure: { kind: 'write-failed' },
  after: 'erased'
}

const LOST =
  'Firmware 0.3.0 and earlier isn’t listed: this client couldn’t find the Gateway afterwards.'
const sheet = () => screen.getByRole('dialog', { name: 'Gateway firmware' })
const side = (name: 'USB side' | 'Cockpit side') =>
  within(within(sheet()).getByRole('region', { name }))
const list = (name: 'USB side' | 'Cockpit side') =>
  side(name).getByRole('combobox') as HTMLSelectElement
const options = (name: 'USB side' | 'Cockpit side') => [...list(name).options].map((o) => o.text)

async function open(extra: Partial<Parameters<typeof renderScenario>[1]> = {}, from = /USB side/) {
  const { user } = await renderScenario(<App />, { ...BENCH, ...extra })
  useNav.getState().set({ tab: 'cockpit' })
  await settle()
  await user.click(screen.getByRole('button', { name: /^Firmware/ }))
  await user.click(screen.getByRole('button', { name: 'All · 2' }))
  await user.click(screen.getByRole('button', { name: from }))
  return user
}

describe('T47 the Gateway sheet (#177)', () => {
  it.each([/^Open Gateway · USB side/, /^Open Gateway · cockpit side/])(
    '%s opens it in place of the Firmware sheet',
    async (row) => {
      await open({}, row)
      expect(screen.queryByRole('dialog', { name: 'Firmware' })).toBeNull()
      expect(sheet()).toHaveTextContent('USB side and cockpit side — one board, two firmwares')
    }
  )

  it('each side: its version, chip, update, list, hint and history', async () => {
    const history = { count: 1, last: ENTRY, boards: { usb: [ENTRY] } }
    const user = await open({ history }, /^Open Gateway · USB side/)
    expect(side('USB side').getByText('UP TO DATE')).toBeInTheDocument()
    expect(options('USB side')).toEqual(['Install version…', '1.0.0 · 22 Nov'])
    expect(side('USB side').getByText(LOST)).toBeInTheDocument()
    expect(
      side('USB side').getByText(
        'A .uf2 can’t be checked, so the USB side installs saved releases only.'
      )
    ).toBeInTheDocument()
    expect(side('USB side').getAllByRole('listitem')).toHaveLength(1)

    expect(side('Cockpit side').getByText('UPDATE AVAILABLE')).toBeInTheDocument()
    expect(options('Cockpit side')).toEqual([
      'Install version…',
      '1.0.1 · 27 Nov · latest',
      '0.3.0 · 27 Oct'
    ])
    expect(side('Cockpit side').queryByText(LOST)).toBeNull()
    expect(side('Cockpit side').getByText('No updates from this computer yet.')).toBeInTheDocument()

    await user.click(side('Cockpit side').getByRole('button', { name: 'Update to 1.0.1' }))
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'cockpit' })
    await user.selectOptions(list('Cockpit side'), '0.3.0')
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'cockpit' }, '0.3.0')
    await user.selectOptions(list('USB side'), '1.0.0')
    expect(skyhawk().updateOpen).toHaveBeenLastCalledWith({ kind: 'usb' }, '1.0.0')
  })

  it('only versions the USB side can’t take: disabled, and the one line says why', async () => {
    await open(
      { firmware: { ...BENCH.firmware, saved: { ...saved, versions: saved.versions.slice(2) } } },
      /^Open Gateway · USB side/
    )
    expect(list('USB side')).toBeDisabled()
    expect(side('USB side').getByText(LOST)).toBeInTheDocument()
    expect(side('USB side').queryByText(/No other version/)).toBeNull()
  })

  it('no saved image for a side: its own words', async () => {
    await open(
      { firmware: { ...BENCH.firmware, saved: { ...saved, hasImage: () => false } } },
      /^Open Gateway · USB side/
    )
    expect(screen.getAllByText('No saved firmware has an image for this side.')).toHaveLength(2)
  })

  it('no bootloader on the cockpit side: no list, a programmer', async () => {
    await open({ device: device({ bootloader: 0 }) }, /^Open Gateway · cockpit side/)
    expect(side('Cockpit side').queryByRole('combobox')).toBeNull()
    expect(
      side('Cockpit side').getByText('No bootloader — update it with a programmer.')
    ).toBeInTheDocument()
  })

  it('Device details closes it and opens the Device popover', async () => {
    const user = await open({}, /^Open Gateway · USB side/)
    await user.click(within(sheet()).getByRole('button', { name: 'Device details' }))
    expect(screen.queryByRole('dialog', { name: 'Gateway firmware' })).toBeNull()
    expect(useNav.getState().devicePopOpen).toBe(true)
  })

  it('Install another version… after the cockpit side failed opens it, from any tab', async () => {
    const { user } = await renderScenario(<App />, { ...BENCH, update: FAILED })
    await user.click(screen.getByRole('button', { name: 'Install another version…' }))
    expect(skyhawk().updateClose).toHaveBeenCalledOnce()
    await settle()
    expect(sheet()).toBeInTheDocument()
  })

  it('done, the sides on different versions: the note says how to match them', async () => {
    const done: UpdateState = {
      ...FAILED,
      target: { kind: 'usb' },
      phase: 'done',
      done: { reports: '1.0.0', cockpitDiffers: true }
    }
    const note =
      'The cockpit side now differs from the USB side’s firmware — Install version… on the cockpit side matches it.'
    await renderScenario(<App />, { ...BENCH, update: done })
    expect(screen.getByText(note)).toBeInTheDocument()
    skyhawk().emitScenario({ update: { ...done, done: { reports: '1.0.0' } } })
    await settle()
    expect(screen.queryByText(note)).toBeNull()
  })
})

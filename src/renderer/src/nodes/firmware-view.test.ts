// #173: the Firmware button's tooltip and the Overview banner's words, for the counts the bench
// tests don't reach.
import { describe, expect, it } from 'vitest'
import type { FirmwareBanner, FirmwareRow, FirmwareSheet } from '@shared/nodes'
import {
  boardFirmwareView,
  firmwareBannerText,
  firmwareButton,
  firmwareRowView
} from './firmware-view'

const banner = (over: Partial<FirmwareBanner>): FirmwareBanner => ({
  version: '1.0.1',
  gateway: false,
  pdus: 0,
  boards: 0,
  manual: 0,
  ...over
})

describe('firmware words (#173)', () => {
  it('the banner lists what can update by kind, and counts the manual boards', () => {
    expect(firmwareBannerText(banner({ gateway: true, pdus: 1, boards: 2, manual: 2 }))).toEqual({
      head: 'Firmware 1.0.1 is out',
      detail: 'the Gateway, 1 PDU and 2 boards can update. 2 more boards need a manual update.'
    })
    expect(firmwareBannerText(banner({ pdus: 3 })).detail).toBe('3 PDUs can update.')
    expect(firmwareBannerText(banner({ manual: 2 })).detail).toBe('2 boards need a manual update.')
  })

  it('the button: one board needs attention', () => {
    const sheet: FirmwareSheet = { target: '1.0.1', rows: [], attention: 1, allCurrent: false }
    expect(firmwareButton(sheet)).toEqual({
      count: 1,
      dot: 'new',
      title: '1 board needs attention · latest release 1.0.1'
    })
  })

  it('custom firmware on a Gateway side names no NODE_ID', () => {
    const r = firmwareRowView(
      {
        key: 'usb',
        side: 'usb',
        name: 'Gateway · USB side',
        status: 'custom',
        version: '1.0.0',
        attention: false
      },
      '1.0.1'
    )
    expect(r).toMatchObject({ chip: 'CUSTOM FIRMWARE', sub: '1.0.0 · no image in 1.0.1' })
    expect(r.opens).toBeUndefined()
  })
})

describe('the Gateway cockpit side’s row in words (#187)', () => {
  const ck = (over: Partial<FirmwareRow>): FirmwareRow => ({
    key: 'cockpit',
    side: 'cockpit',
    name: 'Gateway · cockpit side',
    status: 'update',
    attention: true,
    ...over
  })

  it('against the bundle: carried by the USB side; behind the release: the USB side first', () => {
    const carried = firmwareRowView(
      ck({ version: '1.0.0', to: '1.0.1', bundled: true, action: 'update' }),
      '1.0.1'
    )
    expect(carried).toMatchObject({
      chip: 'UPDATE AVAILABLE',
      sub: '1.0.0 → 1.0.1 · carried by the USB side',
      button: 'Update',
      action: 'update'
    })
    expect(
      firmwareRowView(
        ck({ version: '1.0.0', to: '1.0.2', bundled: true, action: 'usb-first' }),
        '1.0.2'
      )
    ).toMatchObject({ sub: '1.0.0 → 1.0.2 · update the USB side first', button: 'Update' })
    expect(
      firmwareRowView(
        ck({ status: 'newer', version: '1.0.2', to: '1.0.1', bundled: true }),
        '1.0.1'
      ).sub
    ).toBe('1.0.2 · the USB side carries 1.0.1')
  })

  it('not responding: red, Retry; updating; every board paused', () => {
    expect(
      firmwareRowView(ck({ status: 'not-responding', to: '1.0.1', action: 'retry' }), '1.0.1')
    ).toMatchObject({
      chip: 'NOT RESPONDING',
      chipCls: 'vchip--err',
      dot: 'off',
      sub: 'the Gateway answers; its cockpit side doesn’t',
      button: 'Retry'
    })
    expect(
      firmwareRowView(ck({ status: 'updating', version: '1.0.0', to: '1.0.1' }), '1.0.1')
    ).toMatchObject({ chip: 'UPDATING', sym: '↻', sub: '1.0.0 → 1.0.1' })
    expect(
      firmwareRowView(
        { key: '1', nodeId: 1, name: 'Left_AFCS', status: 'paused', attention: false },
        '1.0.1'
      )
    ).toMatchObject({ chip: 'PAUSED', sub: 'Gateway cockpit side updating' })
  })
})

describe('a board its bootloader holds, in words (#175)', () => {
  const board = (over: Partial<FirmwareRow>): FirmwareRow => ({
    key: '3',
    nodeId: 3,
    name: 'PDU_Left',
    kind: 'pdu',
    status: 'ok',
    attention: false,
    ...over
  })

  it('the sheet: red chips, a red dot, and the button’s dot turns red', () => {
    const needs = board({ status: 'needs-firmware', attention: true, image: true })
    expect(firmwareRowView(needs, '0.3.0')).toMatchObject({
      name: 'PDU_Left · #3',
      chip: 'NEEDS FIRMWARE',
      chipCls: 'vchip--err',
      dot: 'off',
      sym: '✕',
      sub: 'the last update didn’t finish'
    })
    expect(firmwareRowView(board({ status: 'wont-start' }), '0.3.0')).toMatchObject({
      chip: 'WON’T START',
      sub: 'its firmware kept restarting'
    })
    // Its Retry as main offers it (#175); from no version once its bootloader runs.
    expect(firmwareRowView({ ...needs, action: 'retry' }, '0.3.0').button).toBe('Retry')
    expect(firmwareRowView(needs, '0.3.0').button).toBeUndefined()
    const run = board({ status: 'updating', version: '0.2.9', to: '0.3.0' })
    expect(firmwareRowView(run, '0.3.0')).toMatchObject({ chip: 'UPDATING', sub: '0.2.9 → 0.3.0' })
    expect(firmwareRowView({ ...run, version: undefined }, '0.3.0').sub).toBe('→ 0.3.0')
    const sheet: FirmwareSheet = { target: '0.3.0', rows: [needs], attention: 1, allCurrent: false }
    expect(firmwareButton(sheet).dot).toBe('off')
    expect(firmwareButton({ ...sheet, target: undefined }).dot).toBe('off')
  })

  it('a board its bootloader holds: its note, never the not-reported hint', () => {
    const row = board({ status: 'needs-firmware', image: true, notReported: true })
    expect(
      boardFirmwareView({ installed: 'version not reported', hint: 'not this', row }).note
    ).toBe('Its bootloader is intact and waits for an image. Retry, or install another version.')
  })

  it('the board’s Firmware section: the chip beside the version, and the note only with an image', () => {
    const row = board({ status: 'needs-firmware', version: '0.3.0', image: true })
    expect(boardFirmwareView({ installed: '0.3.0', row })).toEqual({
      installed: '0.3.0',
      chip: 'NEEDS FIRMWARE',
      chipCls: 'vchip--err',
      noBootloader: false,
      note: 'Its bootloader is intact and waits for an image. Retry, or install another version.'
    })
    expect(
      boardFirmwareView({ installed: '0.3.0', row: board({ status: 'wont-start', image: true }) })
        .note
    ).toBe('Its bootloader is intact and waits for an image. Retry, or install another version.')
    const panel = board({ status: 'wont-start', kind: 'panel' })
    expect(boardFirmwareView({ installed: '0.3.0', row: panel })).toEqual({
      installed: '0.3.0',
      chip: 'WON’T START',
      chipCls: 'vchip--err',
      noBootloader: false
    })
  })

  it('its button: Update to the release, or Retry the update; none without an action', () => {
    const at = (row: FirmwareRow) => boardFirmwareView({ installed: '0.2.9', row }, '0.3.0').button
    expect(at(board({ status: 'update', action: 'update' }))).toEqual({
      label: 'Update to 0.3.0',
      action: 'update'
    })
    expect(at(board({ status: 'wont-start', image: true, action: 'retry' }))).toEqual({
      label: 'Retry the update',
      action: 'retry'
    })
    expect(at(board({ status: 'ok' }))).toBeUndefined()
  })

  it('no bootloader gets its box; not reported keeps its hint and no chip', () => {
    expect(
      boardFirmwareView({
        installed: '0.3.0',
        noBootloader: true,
        row: board({ status: 'manual', version: '0.3.0' })
      })
    ).toMatchObject({ chip: 'MANUAL UPDATE ONLY', noBootloader: true })
    // Offline with the version it last reported: the box still shows, as drawn.
    expect(
      boardFirmwareView({
        installed: '0.3.0',
        noBootloader: true,
        row: board({ status: 'off', version: '0.3.0' })
      }).noBootloader
    ).toBe(true)
    const hint = 'This board hasn’t reported its firmware version yet.'
    expect(
      boardFirmwareView({
        installed: 'version not reported',
        hint,
        row: board({ status: 'not-reported', notReported: true })
      })
    ).toEqual({ installed: 'version not reported', noBootloader: false, note: hint })
    expect(
      boardFirmwareView({ installed: '—', row: board({ status: 'off' }) }).chip
    ).toBeUndefined()
  })
})

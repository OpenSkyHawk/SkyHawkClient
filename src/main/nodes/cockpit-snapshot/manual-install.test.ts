// #177: what a board's *Install version…* lists, and why it is disabled.
import { describe, expect, it } from 'vitest'
import type { BoardFirmware, FirmwareRow, NodeModelEntry, NodeView } from '@shared/nodes'
import type { SavedReleases } from '@shared/releases'
import { gatewayInstall, manualInstall, type ManualInstallInputs } from './manual-install'

const view = (firmware: Partial<BoardFirmware> = {}, entry: Partial<NodeModelEntry> = {}) =>
  ({
    entry: { nodeId: 3, availability: 'online', ...entry },
    firmware: { version: { major: 1, minor: 0, patch: 1 }, ...firmware }
  }) as NodeView

const saved = (nodes = [3]): SavedReleases => ({
  versions: [
    { version: '1.0.1', latest: true },
    { version: '1.0.0' },
    { version: '2.0.0', tooNew: true }
  ],
  hasImage: (_v, of) => 'side' in of || nodes.includes(of.nodeId),
  usbSide: { findable: (v) => v !== '1.0.0', lostUpTo: '1.0.0' }
})
const at = (v: NodeView, over: Partial<ManualInstallInputs> = {}) =>
  manualInstall(v, {
    live: true,
    cockpitSilent: false,
    updating: false,
    saved: saved(),
    ...over
  })!
const listed = (...a: Parameters<typeof at>) => at(...a).versions.map((c) => c.version)

describe('manual install (#177)', () => {
  it('leaves out the version it runs; one on a newer major stays listed', () => {
    expect(listed(view())).toEqual(['1.0.0', '2.0.0'])
    expect(at(view()).blocked).toBeUndefined()
    expect(listed(view({ version: { major: 0, minor: 9, patch: 0 } }))).toEqual([
      '1.0.1',
      '1.0.0',
      '2.0.0'
    ])
  })

  it('needs firmware: every version, the one it last reported too', () => {
    const v = view({ boot: 'needs-firmware' })
    expect(listed(v)).toEqual(['1.0.1', '1.0.0', '2.0.0'])
    expect(listed(v, { crashed: '1.0.0' })).toContain('1.0.0')
    expect(at(view({ boot: 'needs-firmware', version: null })).blocked).toBeUndefined()
  })

  it('won’t start: only the version this client installed last is left out, never the row’s', () => {
    const v = view({ boot: 'wont-start' })
    expect(listed(v)).toEqual(['1.0.1', '1.0.0', '2.0.0'])
    expect(listed(v, { crashed: '1.0.0' })).toEqual(['1.0.1', '2.0.0'])
  })

  it('no bootloader: nothing', () => {
    expect(at(view({ noBootloader: true }))).toBeUndefined()
  })

  it.each([
    ['link', view(), { live: false }],
    ['cockpit-silent', view({}, { availability: 'offline' }), { cockpitSilent: true }],
    ['offline', view({}, { availability: 'offline' }), {}],
    ['offline', view({}, { notSeen: true }), {}],
    ['not-reported', view({}, { availability: 'unknown' }), {}],
    ['not-reported', view({ version: null, notReported: true }), {}],
    ['updating', view(), { updating: true }],
    ['no-image', view(), { saved: saved([4]) }],
    ['no-image', view(), { saved: undefined }]
  ] as const)('blocked: %s', (blocked, v, over) => {
    expect(at(v, over).blocked).toBe(blocked)
  })

  it('only the version it runs is saved: blocked, and not for want of an image', () => {
    const only = { ...saved(), versions: [{ version: '1.0.1', latest: true as const }] }
    expect(at(view(), { saved: only })).toEqual({ versions: [], blocked: 'only-installed' })
    // One that needs a newer client is still listed, but can't be installed either.
    const tooNew = { version: '2.0.0', tooNew: true as const }
    const both = { ...only, versions: [...only.versions, tooNew] }
    expect(at(view(), { saved: both })).toEqual({ versions: [tooNew], blocked: 'only-installed' })
  })
})

describe('the Gateway sides’ manual install (#177)', () => {
  const side = (
    side: 'usb' | 'cockpit',
    row: Partial<FirmwareRow> = {},
    over: Partial<ManualInstallInputs> = {}
  ) =>
    gatewayInstall(
      { key: side, side, name: '', status: 'ok', version: '1.0.1', attention: false, ...row },
      { live: true, cockpitSilent: false, updating: false, saved: saved([0]), ...over }
    )

  it('the cockpit side by node 0’s image; the USB side only what this client can find after', () => {
    expect(side('cockpit')!.versions.map((c) => c.version)).toEqual(['1.0.0', '2.0.0'])
    expect(side('cockpit', {}, { saved: saved([3]) })!.blocked).toBe('no-image')
    // 1.0.0 is left out: 1.0.1, which it runs, is the only one it could take.
    expect(side('usb')).toEqual({
      versions: [{ version: '2.0.0', tooNew: true }],
      blocked: 'none-findable',
      lostUpTo: '1.0.0'
    })
  })

  it.each([
    ['link', 'usb', {}, { live: false }],
    ['link', 'cockpit', {}, { live: false }],
    ['cockpit-silent', 'cockpit', { status: 'not-responding' }, { cockpitSilent: true }],
    ['updating', 'usb', {}, { updating: true }],
    ['not-reported', 'usb', { version: undefined }, {}],
    ['not-reported', 'cockpit', { version: undefined }, {}]
  ] as const)('blocked: %s (%s)', (blocked, key, row, over) => {
    expect(side(key, row, over)!.blocked).toBe(blocked)
  })

  it('a silent cockpit side doesn’t hold the USB side', () => {
    const r = side('usb', { version: '0.9.0' }, { cockpitSilent: true })!
    expect(r.blocked).toBeUndefined()
    expect(r.versions[0]!.version).toBe('1.0.1')
  })

  it('no bootloader: nothing', () => {
    expect(side('cockpit', { status: 'manual' })).toBeUndefined()
  })
})

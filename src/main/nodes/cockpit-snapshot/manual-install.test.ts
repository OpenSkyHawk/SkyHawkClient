// #177: what a board's *Install version…* lists, and why it is disabled.
import { describe, expect, it } from 'vitest'
import type { BoardFirmware, NodeModelEntry, NodeView } from '@shared/nodes'
import type { SavedReleases } from '@shared/releases'
import { manualInstall, type ManualInstallInputs } from './manual-install'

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
  hasImage: (_v, nodeId) => nodes.includes(nodeId)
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

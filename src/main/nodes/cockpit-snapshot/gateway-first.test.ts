// What the Gateway updates before a board: for its *Update* (#175), and for a version picked by
// hand, which doesn't need the Gateway on the latest release (#177, decision B).
import { describe, expect, it } from 'vitest'
import type { DeviceStatus, FirmwareVersion } from '@shared/gateway'
import type { ReleaseTarget } from '@shared/releases'
import { gatewayFirst } from './firmware-sheet'

const v = (s: string): FirmwareVersion => {
  const [major, minor, patch] = s.split('.').map(Number)
  return { major: major!, minor: minor!, patch: patch! }
}
const release: ReleaseTarget = {
  version: '0.5.0',
  compare: (x) => {
    const [a, b] = [x, '0.5.0'].map((s) => Number(s.split('.')[1]))
    return Math.sign(a! - b!) as -1 | 0 | 1
  },
  hasImage: () => true
}
const first = (
  picked: boolean,
  o: { cockpit: string; usb: string; bundled?: string; noBootloader?: true }
) =>
  gatewayFirst(
    true,
    {
      gateway: { firmware: { version: v(o.cockpit), noBootloader: o.noBootloader } }
    } as unknown as DeviceStatus,
    { usb: v(o.usb), release, bridge: { uploader: true, bundled: o.bundled } },
    picked
  )

describe('what the Gateway updates before a board', () => {
  it.each([
    // cockpit side, USB side, its bundled cockpit side → for Update, for a picked version
    ['level, behind the release', '0.4.0', '0.4.0', '0.4.0', 'usb', undefined],
    ['behind its USB side, both behind', '0.3.0', '0.4.0', '0.4.0', 'usb', 'cockpit'],
    ['behind a current USB side', '0.4.0', '0.5.0', '0.5.0', 'cockpit', 'cockpit'],
    ['current', '0.5.0', '0.5.0', '0.5.0', undefined, undefined],
    ['nothing bundled, behind both', '0.3.0', '0.4.0', undefined, 'usb', 'cockpit'],
    ['nothing bundled, level', '0.4.0', '0.4.0', undefined, 'usb', undefined],
    ['nothing bundled, the release no newer', '0.5.0', '0.6.0', undefined, undefined, undefined]
  ] as const)('%s', (_n, cockpit, usb, bundled, update, picked) => {
    expect(first(false, { cockpit, usb, bundled })).toBe(update)
    expect(first(true, { cockpit, usb, bundled })).toBe(picked)
  })

  it('a cockpit side behind with no bootloader needs a programmer, for both', () => {
    const o = { cockpit: '0.4.0', usb: '0.5.0', bundled: '0.5.0', noBootloader: true as const }
    expect(first(false, o)).toBe('manual')
    expect(first(true, o)).toBe('manual')
  })
})

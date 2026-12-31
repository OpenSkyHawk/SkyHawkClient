// #187: the update dialog's words for the Gateway's cockpit side — its node-0 path as the design
// draws it: the bundle, a retry from *not responding*, the run's notes, each failure's footer.
import { describe, expect, it } from 'vitest'
import type { UpdateState, UpdateStep } from '@shared/update'
import { updateView } from './update-view'

const steps = (on: number, pct?: number): UpdateStep[] =>
  (['boot', 'write', 'verify', 'restart', 'ver'] as const).map((key, n) => ({
    key,
    state: n < on ? 'done' : n === on ? 'on' : 'waiting',
    ...(key === 'write' && n === on && pct !== undefined && { pct })
  }))

const COCKPIT: UpdateState = {
  target: { kind: 'cockpit' },
  name: 'Gateway · cockpit side',
  from: '1.0.0',
  bundle: true,
  to: '1.0.1',
  phase: 'confirm',
  checks: [
    { kind: 'relay', ok: true },
    { kind: 'link', ok: true },
    { kind: 'uploader', ok: true },
    { kind: 'calibration', ok: true },
    { kind: 'image', ok: true, version: '1.0.1', bundle: true }
  ],
  ack: false,
  canStart: true,
  estimateSec: 5,
  steps: steps(-1),
  pct: 0,
  relayRunning: false
}

describe('update dialog words: the Gateway cockpit side (#187)', () => {
  it('the confirm: carried by the USB side, its checks, the whole cockpit pauses, about 5 s', () => {
    const v = updateView(COCKPIT)
    expect(v.title).toBe('Update Gateway · cockpit side')
    expect(v.sub).toBe('1.0.0 → 1.0.1 · carried by the USB side')
    // The uploader is listed only when it is missing.
    expect(v.checks.map((c) => c.text)).toEqual([
      'DCS relay stopped',
      'Gateway connected',
      'No calibration session open',
      'Carried by the Gateway’s firmware'
    ])
    expect(v.notes).toEqual([
      {
        title: 'The whole cockpit pauses',
        text: 'every board’s input goes through the Gateway’s cockpit side. About 5 s; the boards’ warning LEDs light briefly.'
      }
    ])
    expect(v.foot).toBe('about 5 s')
    expect(v.startLabel).toBe('Update to 1.0.1')
  })

  it('a retry reads the state, not a version; a staged image shows its size and checks', () => {
    const v = updateView({
      ...COCKPIT,
      from: undefined,
      fromState: 'not-responding',
      bundle: undefined,
      sizeKb: 34,
      checks: [
        { kind: 'relay', ok: true },
        { kind: 'link', ok: true },
        { kind: 'uploader', ok: false },
        { kind: 'calibration', ok: false },
        { kind: 'image', ok: true, version: '1.0.1' },
        { kind: 'built-for', ok: true, nodeId: 0 },
        { kind: 'fits', ok: true, maxKb: 124 }
      ]
    })
    expect(v.sub).toBe('not responding → 1.0.1 · firmware 1.0.1')
    expect(v.board).toMatchObject({ chip: 'NOT RESPONDING', chipCls: 'vchip--err' })
    expect(v.startLabel).toBe('Retry the update')
    expect(v.foot).toBe('34 KB · about 5 s')
    expect(v.checks.slice(2)).toEqual([
      {
        ok: false,
        text: 'The Gateway’s USB side needs newer firmware to update its cockpit side — update the USB side first.',
        fix: 'usb-first'
      },
      { ok: false, text: 'A calibration session is open — finish or cancel it first.' },
      { ok: true, text: 'Firmware 1.0.1 · saved on this computer, checked' },
      { ok: true, text: 'Built for #0 · Gateway · cockpit side — matches this board' },
      {
        ok: true,
        text: 'Fits the board; the board checks its own flash before anything is erased.'
      }
    ])
  })

  it('the run: its note above the steps, Writing · n%, and the cut-off foot', () => {
    const v = updateView({
      ...COCKPIT,
      phase: 'run',
      steps: steps(1, 42),
      note: { kind: 'retrying', n: 1, of: 2 }
    })
    expect(v.runNote).toEqual({
      cls: 'sh__fault--warn',
      title: 'Write interrupted',
      text: 'retrying automatically (1 of 2).'
    })
    expect(v.steps.map((s) => s.label)).toEqual([
      'Entering its bootloader',
      'Writing · 42%',
      'Verifying',
      'Restarting',
      'Confirming the version it reports'
    ])
    expect(v.foot).toBe(
      'Don’t unplug the Gateway. Closing the client is fine — the Gateway finishes on its own.'
    )
    const cut = updateView({ ...COCKPIT, phase: 'run', steps: steps(1), note: { kind: 'cut-off' } })
    expect(cut.foot).toBe(
      'The client can’t reach the Gateway — it finishes this board by itself. You can close this; the Firmware sheet shows what it runs once it’s back.'
    )
    expect(cut.canClose).toBe(false)
    expect(updateView({ ...COCKPIT, phase: 'run', steps: steps(1), closable: true }).canClose).toBe(
      true
    )
    expect(
      updateView({ ...COCKPIT, phase: 'run', steps: steps(0), note: { kind: 'press-reset' } })
        .runNote?.title
    ).toBe('Press the reset button on the Gateway board')
  })

  it('failures: the instruction with nothing written; the bootloader footer after the erase', () => {
    const fail = (f: UpdateState['failure'], after?: UpdateState['after']) =>
      updateView({
        ...COCKPIT,
        phase: 'fail',
        steps: steps(1),
        failure: f,
        ...(after && { after })
      })
    expect(fail({ kind: 'no-response' }, 'refused')).toMatchObject({
      fail: {
        title: 'No response',
        text: 'click Retry, then press the reset button on the Gateway board while it tries again. If nothing happens within a few seconds, press it again. Check the cockpit is powered.'
      },
      foot: 'Nothing was written.'
    })
    expect(fail({ kind: 'write-failed' }, 'erased')).toMatchObject({
      fail: { title: 'Needs firmware' },
      foot: 'Nothing else changed. The cockpit side waits in its bootloader; Retry finishes it.'
    })
    expect(fail({ kind: 'refused', why: 'wrong-kind' }, 'refused').foot).toBe(
      'Nothing was written. The board goes back to its old firmware within 30 s.'
    )
    expect(fail({ kind: 'no-confirmation' })).toMatchObject({
      fail: { text: 'it didn’t report its new version after the update.' },
      foot: 'Check its version on the Firmware sheet.'
    })
    expect(fail({ kind: 'not-responding' }, 'erased').fail?.text).toBe(
      'the Gateway lost power while its cockpit side was updating, and the cockpit side doesn’t answer now. Retry the update.'
    )
  })
})

const BOARD: UpdateState = {
  target: { kind: 'node', nodeId: 3 },
  name: 'PDU_Left',
  boardKind: 'pdu',
  from: '1.0.0',
  to: '1.0.1',
  sizeKb: 33,
  phase: 'confirm',
  checks: [
    { kind: 'relay', ok: true },
    { kind: 'link', ok: true },
    { kind: 'uploader', ok: true },
    { kind: 'cockpit-side', ok: true },
    { kind: 'calibration', ok: true },
    { kind: 'image', ok: true, version: '1.0.1' },
    { kind: 'built-for', ok: true, nodeId: 3 },
    { kind: 'fits', ok: true, maxKb: 124 }
  ],
  ack: false,
  canStart: true,
  estimateSec: 5,
  steps: steps(-1),
  pct: 0,
  relayRunning: false
}

describe('update dialog words: a board (#175)', () => {
  it('the confirm: its checks, calibration stays, panels pause', () => {
    const v = updateView(BOARD)
    expect(v.title).toBe('Update PDU_Left')
    expect(v.sub).toBe('1.0.0 → 1.0.1 · firmware 1.0.1')
    expect(v.board.chip).toBe('UPDATE AVAILABLE')
    expect(v.checks.map((c) => c.text)).toEqual([
      'DCS relay stopped',
      'Gateway connected',
      'No calibration session open',
      'Firmware 1.0.1 · saved on this computer, checked',
      'Built for #3 · PDU — matches this board',
      'Fits the board; the board checks its own flash before anything is erased.'
    ])
    expect(v.notes.map((n) => `${n.title} — ${n.text}`)).toEqual([
      'PDU calibration — stays on the board — a firmware update doesn’t touch it.',
      'Panels pause — the board restarts once — its panels stop for about 5 s.'
    ])
    expect(v.warns).toEqual([])
    expect(v.foot).toBe('33 KB · about 5 s')
    expect(v.startLabel).toBe('Update to 1.0.1')
    expect(updateView({ ...BOARD, boardKind: 'panel' }).notes.map((n) => n.title)).toEqual([
      'Panels pause'
    ])
  })

  it('a retry reads the state, with the sheet’s chip; a mismatch its own', () => {
    const v = updateView({ ...BOARD, from: undefined, fromState: 'needs-firmware' })
    expect(v.board).toEqual({
      name: 'PDU_Left',
      sub: 'needs firmware → 1.0.1',
      chip: 'NEEDS FIRMWARE',
      chipCls: 'vchip--err'
    })
    expect(v.startLabel).toBe('Retry the update')
    expect(updateView({ ...BOARD, fromState: 'wont-start' }).board.chip).toBe('WON’T START')
    expect(updateView({ ...BOARD, status: 'mismatch' }).board.chip).toBe('MAJOR MISMATCH')
  })

  it('a version picked by hand (#177): the board’s own chip, and never a retry', () => {
    const picked = { ...BOARD, manual: true as const, to: '0.9.0' }
    const v = updateView({ ...picked, status: 'ok' })
    expect(v.board).toMatchObject({
      sub: '1.0.0 → 0.9.0',
      chip: 'UP TO DATE',
      chipCls: 'vchip--ok'
    })
    expect(v.startLabel).toBe('Update to 0.9.0')
    const held = updateView({ ...picked, from: undefined, fromState: 'needs-firmware' })
    expect(held.board).toMatchObject({ sub: 'needs firmware → 0.9.0', chip: 'NEEDS FIRMWARE' })
    expect(held.startLabel).toBe('Update to 0.9.0')
  })

  it('a failed write points a board at another version, the cockpit side at Retry', () => {
    const text = (s: UpdateState) =>
      updateView({
        ...s,
        phase: 'fail',
        steps: steps(1),
        failure: { kind: 'write-failed' },
        after: 'erased'
      }).fail!.text
    expect(text(BOARD)).toMatch(/nothing is lost\. Retry, or install another version\.$/)
    expect(text(COCKPIT)).toMatch(/nothing is lost\. Retry finishes it\.$/)
  })

  it('what the Gateway must update first, with the button that opens it', () => {
    const failing = (c: UpdateState['checks'][number]) =>
      updateView({ ...BOARD, checks: [c] }).checks
    expect(failing({ kind: 'uploader', ok: false })).toEqual([
      {
        ok: false,
        text: 'The Gateway needs newer firmware to update boards — update the Gateway first.',
        fix: 'gateway-first'
      }
    ])
    expect(failing({ kind: 'cockpit-side', ok: false, first: 'cockpit' })).toEqual([
      {
        ok: false,
        text: 'Update the Gateway’s cockpit side first — it’s behind its USB side.',
        fix: 'cockpit-first'
      }
    ])
    expect(failing({ kind: 'cockpit-side', ok: false, first: 'usb' })[0]!.fix).toBe('gateway-first')
    // Nothing here can update it: the words of its row, and no button.
    expect(failing({ kind: 'cockpit-side', ok: false, first: 'manual' })).toEqual([
      {
        ok: false,
        text: 'Gateway · cockpit side: no bootloader — update it with a programmer.'
      }
    ])
  })

  it('majors: what changes and what stays, one board or several', () => {
    const v = updateView({
      ...BOARD,
      majors: { gateway: 2, change: 1, stays: [{ name: 'Left_Fuel', version: '1.0.0' }] }
    })
    expect(v.warns).toEqual([
      {
        title: 'Major version mismatch stays',
        text: 'Left_Fuel stays on 1.0.0 while the Gateway is on 2.x, and won’t work with the rest of the bus.'
      },
      {
        title: 'Major version change',
        text: 'PDU_Left will be on 1.x while the Gateway is on 2.x. Boards on different major versions don’t work together on the bus.'
      }
    ])
    const two = updateView({
      ...BOARD,
      majors: {
        gateway: 2,
        stays: [
          { name: 'A', version: '1.0.0' },
          { name: 'B', version: '1.0.1' }
        ]
      }
    })
    expect(two.warns[0]!.text).toMatch(/^A, B stay on 1\.0\.0 \/ 1\.0\.1 while/)
  })

  it('failures, and no string of the board path names the transport', () => {
    const fail = (failure: UpdateState['failure'], after?: UpdateState['after']) =>
      updateView({ ...BOARD, phase: 'fail', steps: steps(1), failure, ...(after && { after }) })
    expect(fail({ kind: 'needs-firmware', lost: true }, 'erased')).toMatchObject({
      fail: {
        title: 'Needs firmware',
        text: 'the Gateway lost power during the update, so the result was lost. The board waits in its bootloader — Retry finishes it.'
      },
      foot: 'Nothing else changed. The board waits in its bootloader.'
    })
    expect(fail({ kind: 'needs-firmware' }, 'erased').fail!.text).toBe(
      'the board waits in its bootloader — Retry finishes it.'
    )
    expect(fail({ kind: 'wont-start' }, 'erased').fail).toEqual({
      title: 'Won’t start',
      text: 'the new firmware restarted 3 times without starting up properly, so its bootloader stopped starting it. Install another version — the earlier versions saved on this computer are listed in its Settings tab.'
    })
    expect(fail({ kind: 'no-response' }, 'refused')).toMatchObject({
      fail: { title: 'No response' },
      foot: 'Nothing was written. The board goes back to its old firmware within 30 s.'
    })
    // A Retry that wrote nothing, after an attempt that did or may have.
    for (const kind of ['no-response', 'no-bootloader', 'no-answer', 'busy'] as const) {
      expect(fail({ kind }, 'erased').foot).toBe(
        'Nothing else changed. The board waits in its bootloader.'
      )
      expect(fail({ kind }, 'unknown').foot).toBe('Check its version on the Firmware sheet.')
    }
    expect(fail({ kind: 'no-answer' }).foot).toBe('Nothing was written.')
    const all = [
      updateView(BOARD),
      ...(['cockpit', 'usb', 'manual'] as const).map((first) =>
        updateView({ ...BOARD, checks: [{ kind: 'cockpit-side', ok: false, first }] })
      ),
      updateView({ ...BOARD, checks: [{ kind: 'flashing', ok: false }] }),
      updateView({
        ...BOARD,
        majors: { gateway: 2, change: 1, stays: [{ name: 'A', version: '1.0.0' }] }
      }),
      updateView({ ...BOARD, phase: 'done', done: { reports: '1.0.1' } }),
      updateView({ ...BOARD, checks: BOARD.checks.map((c) => ({ ...c, ok: false })) }),
      updateView({ ...BOARD, phase: 'run', steps: steps(1, 10) }),
      ...(
        [
          { kind: 'no-response' },
          { kind: 'no-bootloader' },
          { kind: 'refused', why: 'wrong-id' },
          { kind: 'refused', why: 'wrong-kind' },
          { kind: 'refused', why: 'too-big' },
          { kind: 'wrong-version', reported: '1.0.0' },
          { kind: 'image', message: 'The saved image of firmware 1.0.1 is damaged.' },
          { kind: 'unknown-result' },
          { kind: 'write-failed' },
          { kind: 'needs-firmware', lost: true },
          { kind: 'wont-start' },
          { kind: 'interrupted' },
          { kind: 'busy' },
          { kind: 'no-uploader' },
          { kind: 'no-answer' },
          { kind: 'no-confirmation' }
        ] as const
      ).map((f) => fail(f, 'refused'))
    ]
    expect(JSON.stringify(all)).not.toMatch(/\bCAN\b|UART|USB link|serial/i)
  })
})

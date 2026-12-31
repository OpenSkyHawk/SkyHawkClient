import { describe, expect, it } from 'vitest'
import { nodeStatusAddresses } from './node-status-addresses'

// Made-up addresses: what is under test is the parse, not the firmware's values. CI's sync check
// covers those (it regenerates from the pinned NodeStatus.h and diffs).
const REQ = '#define NODE_STATUS_REQ_ADDR      0x1230\n'
const FORGET = '#define NODE_FORGET_REQ_ADDR      0x1234\n'

describe('sync.forget-address: the addresses parsed from NodeStatus.h', () => {
  it('reads both defines', () => {
    expect(nodeStatusAddresses(`#pragma once\n${REQ}// note\n${FORGET}`)).toEqual({
      reqAddress: 0x1230,
      forgetAddress: 0x1234
    })
  })

  it('fails loudly, naming the define that is missing', () => {
    expect(() => nodeStatusAddresses(REQ)).toThrow(/NodeStatus\.h: NODE_FORGET_REQ_ADDR/)
    expect(() => nodeStatusAddresses(FORGET)).toThrow(/NodeStatus\.h: NODE_STATUS_REQ_ADDR/)
  })
})

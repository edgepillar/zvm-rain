import assert from 'node:assert/strict'
import {test} from 'node:test'
import {maxUint256} from 'viem'
import {checkAllowance, describeAllowance, formatApprovalAmount, parseApprovalAmount} from '../src/approval.ts'

test('parses zero for revocation and exact decimal amounts in the token scale', () => {
  for (const [input, decimals, expected] of [
    ['0.00', 8, 0n],
    [' 1,234.50 ', 8, 123_450_000_000n],
    ['.000000000000000001', 18, 1n],
    ['12.', 0, 12n],
  ]) {
    assert.equal(parseApprovalAmount(input, decimals), expected)
  }
})

test('rejects malformed, over-precision and out-of-range amounts before approval', () => {
  for (const input of ['1,00', '1,,000', '1/2', '-1', '1e2', '.']) {
    assert.throws(() => parseApprovalAmount(input, 8), /decimal amount/)
  }
  assert.throws(() => parseApprovalAmount('1.000000001', 8), /8 decimal places/)
  assert.equal(parseApprovalAmount(maxUint256.toString(), 0), maxUint256)
  assert.throws(() => parseApprovalAmount((maxUint256 + 1n).toString(), 0), /allowance range/)
  assert.throws(() => parseApprovalAmount('0'.repeat(513), 8), /too long/)
})

test('displays a single base unit and large finite allowances exactly', () => {
  assert.equal(formatApprovalAmount(1n, 18), '0.000000000000000001')
  assert.equal(formatApprovalAmount(100_000_001n, 5), '1,000.00001')
  assert.equal(describeAllowance(maxUint256 - 1n, 0), formatApprovalAmount(maxUint256 - 1n, 0))
  assert.equal(describeAllowance(maxUint256, 0), 'maximum')
})

test('distinguishes a matching allowance from a different or unavailable read', async () => {
  const receiptBlock = 42n
  const observedBlocks = []
  assert.equal(await checkAllowance(1n, receiptBlock, async (block) => {
    observedBlocks.push(block)
    return 1n
  }), 'verified')
  assert.deepEqual(observedBlocks, [receiptBlock])
  assert.equal(await checkAllowance(0n, receiptBlock, async () => 0n), 'verified')
  assert.equal(await checkAllowance(0n, receiptBlock, async () => 1n), 'different')
  assert.equal(await checkAllowance(1n, receiptBlock, async () => {throw new Error('Unavailable')}), 'unavailable')
})

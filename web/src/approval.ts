import {formatUnits, maxUint256, parseUnits} from 'viem'

export function parseApprovalAmount(input: string, decimals: number): bigint {
  if (input.length > 512) throw new Error('The amount is too long.')
  const text = input.trim()
  const decimal = /^(?:(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)(?:\.[0-9]*)?|\.[0-9]+)$/
  if (!decimal.test(text)) throw new Error('Type a decimal amount.')
  const fraction = text.split('.')[1] ?? ''
  if (fraction.length > decimals) throw new Error(`This token supports at most ${decimals} decimal places.`)
  const value = parseUnits(text.replace(/,/g, ''), decimals)
  if (value > maxUint256) throw new Error('The amount exceeds the token allowance range.')
  return value
}

export function formatApprovalAmount(value: bigint, decimals: number): string {
  const [whole, fraction] = formatUnits(value, decimals).split('.')
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return fraction ? `${grouped}.${fraction}` : grouped
}

export function describeAllowance(value: bigint, decimals: number): string {
  return value === maxUint256 ? 'maximum' : formatApprovalAmount(value, decimals)
}

export async function checkAllowance(
  expected: bigint,
  blockNumber: bigint,
  read: (blockNumber: bigint) => Promise<bigint>,
): Promise<'verified' | 'different' | 'unavailable'> {
  try {
    return await read(blockNumber) === expected ? 'verified' : 'different'
  } catch {
    return 'unavailable'
  }
}

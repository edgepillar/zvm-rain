// Loaded only by the loopback test server before the built application starts.
const alice = '0x0000000000000000000000000000000000002001'
const bravo = '0x0000000000000000000000000000000000002002'
const listeners = new Map()
let account = alice
let rpcID = 0
let accountsReads = 0
let accountPrompts = 0
let chainReads = 0
let switchRequests = 0
let walletChain = '0x1'
let walletRegistered = false
let returnUnknownChain = false
const registrations = []

async function post(path, body = {}) {
  const response = await fetch(path, {
    method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error('Fixture request failed: ' + path)
  return response.json()
}

window.ethereum = {
  on(event, listener) {listeners.set(event, listener)},
  async request({method, params}) {
    if (method === 'eth_accounts') {
      accountsReads++
      return [account]
    }
    if (method === 'eth_requestAccounts') {
      accountPrompts++
      return [account]
    }
    if (method === 'eth_chainId') {
      chainReads++
      return walletChain
    }
    if (method === 'wallet_switchEthereumChain') {
      switchRequests++
      if (params[0].chainId !== '0x7a69') throw new Error('Unexpected fixture chain')
      if (!walletRegistered) {
        const failure = Object.assign(new Error('Fixture switch unavailable'), {code: -32603})
        if (returnUnknownChain) failure.data = {originalError: {code: 4902}}
        throw failure
      }
      walletChain = params[0].chainId
      return null
    }
    if (method === 'wallet_addEthereumChain') {
      registrations.push(params[0])
      walletRegistered = true
      return null
    }
    if (method === 'eth_sendTransaction') return post('/wallet', params)
    const response = await post('/rpc', {jsonrpc: '2.0', id: ++rpcID, method, params})
    if (response.error) throw Object.assign(new Error(response.error.message), {code: response.error.code})
    return response.result
  },
}

function switchAccount(next) {
  account = next
  listeners.get('accountsChanged')?.([account])
}

const element = (selector) => document.querySelector(selector)
const text = (selector) => element(selector)?.textContent ?? ''
const state = () => post('/state')
const latestStep = () => text('#steps li:first-child .state')
const checks = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function waitFor(predicate, label) {
  const stop = performance.now() + 10_000
  while (performance.now() < stop) {
    if (await predicate()) return
    await new Promise(resolve => setTimeout(resolve, 75))
  }
  throw new Error(`${label}. Latest step: ${latestStep()}. Note: ${text('#fund-note')}.`)
}

function enterAmount(amount) {
  const field = element('#amount')
  field.value = amount
  field.dispatchEvent(new Event('input', {bubbles: true}))
  element('#fund-form').requestSubmit()
}

const units = (lastDigit) => `0.00000000000000000${lastDigit} ZNN`
const displayed = (lastDigit) => !element('#token-rows').hidden && text('#approved') === units(lastDigit)

async function check() {
  await waitFor(() => accountsReads > 0 && chainReads > 0, 'Passive wallet restoration did not run')
  assert(text('#chain-state') === 'not connected', 'A wallet on another chain was shown as connected')
  assert(accountPrompts === 0 && switchRequests === 0 && registrations.length === 0, 'Page load prompted the wallet')
  checks.push('Page load observes a wallet on another chain without requesting a change')

  element('#connect').click()
  await waitFor(() => text('#wallet-note').includes('Fixture switch unavailable'), 'Generic switch failure was not shown')
  assert(registrations.length === 0, 'A generic wallet failure triggered registration')
  checks.push('A generic provider failure leaves wallet network settings alone')

  returnUnknownChain = true
  element('#connect').click()
  if (manualNetwork) {
    await waitFor(() => text('#wallet-note').includes('Add this network in your wallet'), 'Manual wallet setup was not requested')
    assert(registrations.length === 0 && walletChain === '0x1', 'Unconfigured registration modified the wallet')
    assert(text('#chain-state') === 'not connected' && (await state()).writes.length === 0, 'Unconfigured wallet reached an active session')
    checks.push('An unknown chain without registration settings requires manual wallet setup')
    return
  }
  await waitFor(() => text('#chain-state') === 'target chain 31337' && displayed(1) && !element('#unlink-box').hidden,
    'Linked wallet and initial allowance did not load')
  assert(registrations.length === 1 && registrations[0].chainId === '0x7a69' &&
    registrations[0].rpcUrls?.join() === 'https://wallet-rpc.example/rpc',
    'Wallet registration did not use the independently configured fixture network')
  assert(walletChain === '0x7a69' && switchRequests === 3, 'Wallet registration did not verify the selected network')
  checks.push('An unknown chain uses the configured wallet RPC and an explicit switch after registration')
  assert(text('#fund-card').includes('the Rain operator can request payouts'), 'Missing explanation of operator authority')
  checks.push('Linked wallet displays the operator description and exact allowance')

  enterAmount('0.0000000000000000001')
  await waitFor(() => text('#fund-note').includes('18 decimal places'), 'Excess precision was not rejected')
  assert((await state()).writes.length === 0, 'Invalid amount prompted a wallet write')
  checks.push('Excess precision is rejected before a wallet request')

  enterAmount('0.000000000000000002')
  await waitFor(() => latestStep().includes('allowance verified') && displayed(2), 'Exact approval was not verified')
  assert((await state()).writes.join() === '2', 'Approval amount differs from the displayed base units')
  checks.push('An exact approval is verified and shown in the wallet allowance')

  await waitFor(() => !!element('#approvals button'), 'Revoke control was missing')
  element('#approvals button').click()
  await waitFor(() => latestStep().includes('allowance verified') && !element('#token-rows').hidden &&
    text('#approved') === '0 ZNN' && text('#approvals').includes('none'), 'Revocation was not verified')
  assert(!element('#approvals button'), 'Zero allowance still has a revoke action')
  checks.push('The approval list revokes the token and shows its verified zero')

  await post('/control', {mode: 'different'})
  enterAmount('0.000000000000000003')
  await waitFor(() => latestStep().includes('confirmed with a different allowance') && displayed(4), 'Different state was not distinguished')
  assert(element('#steps li:first-child .state a')?.href.includes('/tx/'), 'Confirmed transaction link was missing')
  checks.push('A confirmed transaction with a different allowance keeps its own status and link')

  await post('/control', {mode: 'unavailable'})
  enterAmount('0.000000000000000005')
  await waitFor(() => latestStep().includes('confirmed, allowance unavailable') && displayed(5), 'Unavailable historical read was not distinguished')
  assert(element('#steps li:first-child .state a')?.href.includes('/tx/'), 'Confirmed transaction link was missing')
  checks.push('An unavailable receipt-block read stays unverified even when the current allowance is visible')

  await post('/control', {hold: true})
  element('#refresh').click()
  await waitFor(async () => (await state()).heldReads >= 2, 'Previous wallet reads were not held')
  switchAccount(bravo)
  await waitFor(() => displayed(8) && text('#approvals').includes('0.000000000000000008'), 'New wallet allowance did not appear')
  await post('/control', {release: true})
  await waitFor(async () => (await state()).heldReads === 0, 'Previous wallet responses did not complete')
  await new Promise(resolve => setTimeout(resolve, 300))
  assert(displayed(8) && text('#approvals').includes('0.000000000000000008'), 'Previous wallet responses replaced the new wallet data')
  checks.push('Outdated responses leave the new wallet allowance in place')
}

document.addEventListener('DOMContentLoaded', () => {
  void check()
    .then(() => post('/result', {passed: true, checks}))
    .catch(error => post('/result', {passed: false, checks, error: error.message}))
})

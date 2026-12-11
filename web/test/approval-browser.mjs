// Run the built Rain page in Chrome with simulated wallet requests and receipts.
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {existsSync, mkdtempSync, readFileSync, rmSync} from 'node:fs'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {extname, resolve} from 'node:path'
import {decodeFunctionData, encodeFunctionResult, parseAbi, toHex} from 'viem'

const dist = process.argv[2]
const manualNetwork = process.argv[3] === 'manual-network'
assert.ok(process.argv[3] === undefined || manualNetwork, 'Unknown browser fixture mode.')
assert.ok(dist && existsSync(resolve(dist, 'index.html')), 'Pass the site built with the approval fixture deployment.')
const chrome = process.env.CHROME_BIN ?? ['/usr/bin/google-chrome', '/usr/bin/chromium'].find(existsSync)
assert.ok(chrome, 'Set CHROME_BIN to an installed Chrome or Chromium executable.')
const deployment = JSON.parse(readFileSync(new URL('./approval-browser-deployment.json', import.meta.url), 'utf8'))
const clientSource = `const manualNetwork = ${JSON.stringify(manualNetwork)};\n` +
  await readFile(new URL('./approval-browser-client.js', import.meta.url), 'utf8')
const html = (await readFile(resolve(dist, 'index.html'), 'utf8'))
  .replace('</head>', '<script src="/fixture.js"></script></head>')

const abi = parseAbi([
  'function linked(address) view returns (bool)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
])
const alice = '0x0000000000000000000000000000000000002001'
const bravo = '0x0000000000000000000000000000000000002002'
const blockNumber = '0x42'
const blockHash = toHex(66, {size: 32})
const allowances = new Map([[alice, 1n], [bravo, 8n]])
const transactions = new Map()
const observedReads = []
const fixtureErrors = []
let mode = 'matched'
let held = null
let heldReads = 0
let release = () => {}
let finish
const completion = new Promise(resolve => {finish = resolve})

function submitWalletTransaction([call]) {
  assert.equal(call.from, alice)
  assert.equal(call.to, deployment.wznn)
  assert.equal(BigInt(call.value ?? '0x0'), 0n)
  const {functionName, args} = decodeFunctionData({abi, data: call.data})
  assert.equal(functionName, 'approve')
  const [spender, amount] = args
  assert.equal(spender, deployment.rain)
  const hash = toHex(100 + transactions.size, {size: 32})
  transactions.set(hash, amount)
  allowances.set(alice, mode === 'different' ? amount + 1n : amount)
  return hash
}

async function rpc({id, method, params}) {
  const header = {jsonrpc: '2.0', id}
  let result
  switch (method) {
    case 'eth_chainId': result = toHex(deployment.chainId); break
    case 'eth_blockNumber': result = blockNumber; break
    case 'eth_getBalance': result = '0x0'; break
    case 'eth_estimateGas': result = '0xc350'; break
    case 'eth_getBlockByNumber':
      result = {number: blockNumber, hash: blockHash, timestamp: '0x6b49d200', baseFeePerGas: '0x10', transactions: []}
      break
    case 'eth_getTransactionReceipt': {
      const [hash] = params
      if (!transactions.has(hash)) {result = null; break}
      result = {
        transactionHash: hash, blockNumber, blockHash, transactionIndex: '0x0', status: '0x1',
        type: '0x2', from: alice, to: deployment.wznn, contractAddress: null, gasUsed: '0xc350',
        effectiveGasPrice: '0x10', cumulativeGasUsed: '0xc350', logs: [], logsBloom: '0x' + '0'.repeat(512),
      }
      break
    }
    case 'eth_call': {
      const [call, block] = params
      const {functionName, args} = decodeFunctionData({abi, data: call.data})
      const [owner, spender] = args
      assert.ok(owner === alice || owner === bravo)
      assert.equal(call.to, functionName === 'linked' ? deployment.rain : deployment.wznn)
      let value
      switch (functionName) {
        case 'linked': value = true; break
        case 'balanceOf': value = 100n; break
        case 'allowance':
          assert.equal(spender, deployment.rain)
          assert.ok(block === 'latest' || block === blockNumber)
          value = allowances.get(owner)
          if (block === blockNumber) {
            observedReads.push({owner, block, mode})
            if (mode === 'unavailable') return {...header, error: {code: -32602, message: 'Fixture historical read unavailable'}}
          }
          if (owner === alice && block === 'latest' && held) {
            heldReads++
            try { await held } finally { heldReads-- }
          }
          break
        default: assert.fail('Unexpected contract read: ' + functionName)
      }
      result = encodeFunctionResult({abi, functionName, result: value})
      break
    }
    default: assert.fail('Unexpected RPC method: ' + method)
  }
  return {...header, result}
}

const mime = {'.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2'}
let requests = 0
const server = createServer(async (req, res) => {
  try {
    assert.ok(++requests <= 300, 'Fixture request cap exceeded')
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    if (req.method === 'GET') {
      if (path === '/') {
        res.writeHead(200, {
          'content-type': 'text/html',
          'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
        }).end(html)
      } else if (path === '/fixture.js') {
        res.writeHead(200, {'content-type': 'text/javascript'}).end(clientSource)
      } else if (path === '/favicon.svg' || /^\/assets\/[A-Za-z0-9_.-]+$/.test(path)) {
        const asset = await readFile(resolve(dist, path.slice(1)))
        res.writeHead(200, {'content-type': mime[extname(path)] ?? 'application/octet-stream'}).end(asset)
      } else res.writeHead(404).end()
      return
    }
    assert.equal(req.method, 'POST')
    let body = ''
    for await (const chunk of req) {
      body += chunk.toString()
      assert.ok(body.length <= 32_768, 'Fixture body cap exceeded')
    }
    const data = JSON.parse(body)
    let result
    switch (path) {
      case '/rpc': result = await rpc(data); break
      case '/wallet': result = submitWalletTransaction(data); break
      case '/control':
        if (data.hold) held = new Promise(resolve => {release = resolve})
        if (data.release) {held = null; release()}
        if (data.mode) {
          assert.ok(['matched', 'different', 'unavailable'].includes(data.mode))
          mode = data.mode
        }
        result = true
        break
      case '/state':
        result = {heldReads, writes: [...transactions.values()].map(String), observedReads}
        break
      case '/result':
        finish(data)
        result = true
        break
      default: assert.fail('Unexpected fixture path')
    }
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(result))
  } catch (error) {
    fixtureErrors.push(error.message)
    if (!res.headersSent) res.writeHead(500)
    res.end()
  }
})
server.maxConnections = 32
server.requestTimeout = 10_000
const port = 47_692
server.listen(port, '127.0.0.1')
await once(server, 'listening')
const profile = mkdtempSync(resolve(process.env.RUNNER_TEMP ?? process.env.SPV_TASK_SCRATCH ?? tmpdir(), 'rain-approval-'))
const browser = spawn(chrome, [
  '--headless', '--no-sandbox', '--disable-background-networking', '--disable-component-update',
  '--disable-sync', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${profile}`, `http://127.0.0.1:${port}/`,
], {detached: true, stdio: ['ignore', 'ignore', 'pipe']})
let browserErrors = ''
browser.stderr.on('data', chunk => {browserErrors = (browserErrors + chunk).slice(-4096)})
const browserExit = once(browser, 'exit')

async function closeBrowser() {
  if (browser.exitCode !== null || browser.signalCode !== null) return
  let socket
  try {
    // Close through Chrome so profile writers finish before directory removal.
    const [port, path] = (await readFile(resolve(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n')
    assert.match(port, /^[0-9]{1,5}$/)
    assert.match(path, /^\/devtools\/browser\/[a-f0-9-]+$/i)
    const limit = AbortSignal.timeout(5000)
    socket = new WebSocket(`ws://127.0.0.1:${port}${path}`)
    await once(socket, 'open', {signal: limit})
    socket.send(JSON.stringify({id: 1, method: 'Browser.close'}))
    limit.throwIfAborted()
    await Promise.race([browserExit, once(limit, 'abort')])
    limit.throwIfAborted()
  } catch {
    if (browser.exitCode === null && browser.signalCode === null) {
      process.kill(-browser.pid, 'SIGKILL')
      await browserExit
    }
  } finally {
    socket?.close()
  }
}

let timer
try {
  const result = await Promise.race([
    completion,
    browserExit.then(([code]) => {throw new Error('Chrome exited before reporting a result: ' + code)}),
    new Promise((_, reject) => {timer = setTimeout(() => reject(new Error('Browser fixture timed out')), 65_000)}),
  ])
  assert.deepEqual(fixtureErrors, [])
  assert.equal(result.passed, true, result.error)
  assert.deepEqual([...transactions.values()], manualNetwork ? [] : [2n, 0n, 3n, 5n])
  assert.deepEqual(observedReads.map(({block, mode}) => [block, mode]), manualNetwork ? [] : [
    [blockNumber, 'matched'], [blockNumber, 'matched'], [blockNumber, 'different'], [blockNumber, 'unavailable'],
  ])
  assert.equal(result.checks.length, manualNetwork ? 3 : 10)
  for (const check of result.checks) console.log('PASS ' + check)
} catch (error) {
  console.error({fixtureErrors, chrome: browserErrors})
  throw error
} finally {
  clearTimeout(timer)
  release()
  await closeBrowser()
  server.close()
  server.closeAllConnections()
  try {
    rmSync(profile, {recursive: true, force: true, maxRetries: 8, retryDelay: 100})
  } catch (error) {
    console.error('Chrome fixture profile cleanup failed:', error.message)
    process.exitCode = 1
  }
}

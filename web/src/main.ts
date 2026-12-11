// Rain's page: the two things the bot cannot do for anyone, done as
// transactions their own wallet signs. Linking calls link(secret) on Rain;
// letting Rain spend calls approve(Rain, amount) on the token itself, since an
// ERC-20 approval can only come from its owner. ZNN has no approve, so it is
// approved as WZNN, wrapped first when the wallet holds too little.
//
// The bot sends people here with the work filled in: ?link=<secret> from
// /link, ?token=<name or 0x…>&amount=<n> from /fund, and &revoke=1 from
// /revoke.
import '@fontsource-variable/space-grotesk'
import '@fontsource-variable/jetbrains-mono'
import './style.css'
import {
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  encodeFunctionData,
  getAddress,
  http,
  isAddress,
  parseAbi,
  type Address,
  type Hex,
} from 'viem'
import {checkAllowance, describeAllowance, formatApprovalAmount, parseApprovalAmount} from './approval'
import {record as deployed} from './deployment'
import {startRain} from './rain'

startRain(document.getElementById('rain') as HTMLCanvasElement)

// --- the chain ---------------------------------------------------------------

// boot.ts starts the page only when the record is there.
const record = deployed!
const RAIN = getAddress(record.rain)
const WZNN = getAddress(record.wznn)
const CHAIN_ID = record.chainId
// The node this page reads, and where the explorer is, come from the
// environment (see .env.example), so no node is written into the source.
// VITE_ZVM_NODE is a ZVM node's base URL, its JSON-RPC at /rpc; a local
// zvm-devnet's is http://localhost:47080/zvm.
const RPC = `${import.meta.env.VITE_ZVM_NODE.replace(/\/+$/, '')}/rpc`
const EXPLORER = `${import.meta.env.VITE_GATEWAY.replace(/\/+$/, '')}/explorer`

// Reads use the application node. The wallet uses its own network settings.
const zvm = defineChain({
  id: CHAIN_ID,
  name: 'ZVM testnet',
  nativeCurrency: {name: 'Zenon', symbol: 'ZNN', decimals: 18},
  rpcUrls: {default: {http: [RPC]}},
})
const reader = createPublicClient({chain: zvm, transport: http(RPC)})

const erc20 = parseAbi([
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address, address) view returns (uint256)',
  'function approve(address, uint256) returns (bool)',
  'function deposit() payable',
])
const rainAbi = parseAbi(['function link(uint64 secret)', 'function unlink()', 'function linked(address) view returns (bool)'])

// The relayer refuses a tip under 50 gwei; zvm's own senders offer 100.
const TIP = 100_000_000_000n

// --- tokens ------------------------------------------------------------------

interface Token {
  key: string // what goes in ?token=
  name: string // what is shown
  address: Address // where the approval lives: WZNN for ZNN
  decimals: number
  native: boolean
}

// RAIN_TOKENS from zvm-rain/.env, compiled in: "wQSR=0x…,BULLET=0x…".
const named: {name: string; address: Address}[] = __RAIN_TOKENS__
  .split(',')
  .map((p) => p.trim().split('='))
  .filter(([n, a]) => n && a && isAddress(a.trim()))
  .map(([n, a]) => ({name: n.trim(), address: getAddress(a.trim())}))

const tokenCache = new Map<string, Token>()

async function tokenFor(key: string): Promise<Token> {
  const k = key.trim()
  if (!k || k.toLowerCase() === 'znn') return {key: 'znn', name: 'ZNN', address: WZNN, decimals: 18, native: true}
  const hit = named.find((n) => n.name.toLowerCase() === k.toLowerCase())
  const address = hit?.address ?? (isAddress(k) ? getAddress(k) : null)
  if (!address) throw new Error(`Unknown token ${k}. Use ${['ZNN', ...named.map((n) => n.name)].join(', ')}, or a 0x address.`)
  const cached = tokenCache.get(address)
  if (cached) return cached
  const [decimals, symbol] = await Promise.all([
    reader.readContract({address, abi: erc20, functionName: 'decimals'}),
    hit ? Promise.resolve(hit.name) : reader.readContract({address, abi: erc20, functionName: 'symbol'}).catch(() => address.slice(0, 8)),
  ])
  const t = {key: hit ? hit.name.toLowerCase() : address, name: symbol, address, decimals, native: false}
  tokenCache.set(address, t)
  return t
}

function fmt(v: bigint, decimals: number): string {
  const [whole, fraction] = formatApprovalAmount(v, decimals).split('.')
  return fraction ? `${whole}.${fraction.slice(0, 6)}` : whole
}

// --- the wallet --------------------------------------------------------------

const wallets = new Map<string, any>()
window.addEventListener('eip6963:announceProvider', (e: any) => {
  if (e.detail?.info?.uuid) wallets.set(e.detail.info.uuid, e.detail.provider)
})
window.dispatchEvent(new Event('eip6963:requestProvider'))

let provider: any = null
let me: Address | null = null

function pickProvider(): any {
  return [...wallets.values()][0] ?? (window as any).ethereum ?? null
}

async function onChain(p: any) {
  if (!Number.isSafeInteger(CHAIN_ID) || CHAIN_ID <= 0) throw new Error('Invalid wallet chain ID')
  const hexId = '0x' + CHAIN_ID.toString(16)
  const switchChain = () => p.request({method: 'wallet_switchEthereumChain', params: [{chainId: hexId}]})
  let registered = false
  try {
    await switchChain()
  } catch (err) {
    const failure = err as {code?: number; data?: {originalError?: {code?: number}}} | null
    const code = failure?.code
    const unknownChain = code === 4902 ||
      ((code === undefined || code === -32603) && failure?.data?.originalError?.code === 4902)
    if (!unknownChain) throw err
    const rpc = import.meta.env.VITE_ZVM_WALLET_RPC?.trim()
    if (!rpc || Number(import.meta.env.VITE_ZVM_WALLET_CHAIN_ID) !== CHAIN_ID) {
      throw new Error('Add this network in your wallet using independently verified settings.')
    }
    let url: URL
    try {
      url = new URL(rpc)
    } catch {
      throw new Error('The configured wallet RPC must be an absolute HTTPS URL.')
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
      throw new Error('The configured wallet RPC must use HTTPS without credentials or fragments.')
    }
    await p.request({
      method: 'wallet_addEthereumChain',
      params: [{
        chainId: hexId,
        chainName: 'ZVM testnet (Zenon based rollup)',
        nativeCurrency: {name: 'Zenon', symbol: 'ZNN', decimals: 18},
        rpcUrls: [url.href],
      }],
    })
    registered = true
  }
  if (isTargetChain(await p.request({method: 'eth_chainId'}))) return
  if (registered) {
    await switchChain()
    if (isTargetChain(await p.request({method: 'eth_chainId'}))) return
  }
  throw new Error('The wallet did not switch to the requested network.')
}

function isTargetChain(value: unknown): boolean {
  return typeof value === 'string' && /^0x[\da-f]+$/i.test(value) && Number(value) === CHAIN_ID
}

// Disconnecting is remembered, so a reload does not quietly reconnect a
// wallet that still trusts the page. Only this page's own convenience lives
// here; losing it costs one extra click.
const DISCONNECTED = 'rain.disconnected'
const remember = (off: boolean) => {
  try {
    if (off) localStorage.setItem(DISCONNECTED, '1')
    else localStorage.removeItem(DISCONNECTED)
  } catch {}
}
const chosenOff = () => {
  try {
    return localStorage.getItem(DISCONNECTED) === '1'
  } catch {
    return false
  }
}

const listening = new WeakSet<object>()
let connection = 0

async function connect(): Promise<Address> {
  if (me && provider) return me
  const request = ++connection
  const selected = pickProvider()
  if (!selected) {
    // No wallet in this browser: on a phone that is usually Telegram's own.
    const here = location.href.replace(/^https?:\/\//, '')
    throw new Error(`No wallet in this browser. Open this page in MetaMask's app: https://metamask.app.link/dapp/${here}`)
  }
  const accounts: string[] = await selected.request({method: 'eth_requestAccounts'})
  if (!accounts?.length) throw new Error('The wallet shared no account.')
  const address = getAddress(accounts[0])
  if (request !== connection) throw new Error('The wallet connection changed.')
  await onChain(selected)
  if (request !== connection) throw new Error('The wallet connection changed.')
  return setConnectedWallet(selected, address)
}

async function setConnectedWallet(selected: any, address: Address): Promise<Address> {
  provider = selected
  me = address
  remember(false)
  if (!listening.has(selected)) {
    listening.add(selected)
    selected.on?.('accountsChanged', (a: string[]) => {
      if (provider !== selected) return
      // An empty list is the wallet disconnecting from its own side.
      me = a?.length ? getAddress(a[0]) : null
      if (!me) provider = null
      void refreshAll()
    })
  }
  await refreshAll()
  if (provider !== selected || me !== address) throw new Error('The connected account changed.')
  return address
}

// disconnect asks the wallet to forget this page too, where it can
// (MetaMask and others take wallet_revokePermissions). A wallet that cannot
// is still disconnected here, and stays so until Connect is pressed again.
async function disconnect() {
  const p = provider ?? pickProvider()
  connection++
  me = null
  provider = null
  remember(true)
  await refreshAll()
  try {
    await p?.request({method: 'wallet_revokePermissions', params: [{eth_accounts: {}}]})
  } catch {}
}

// --- sending -----------------------------------------------------------------

interface Call {
  label: string
  to: Address
  data: Hex
  value?: bigint
  expectedAllowance?: bigint
}

const stepsCard = document.getElementById('steps-card')!
const stepsList = document.getElementById('steps')!

function stepRow(label: string) {
  stepsCard.hidden = false
  const li = document.createElement('li')
  const name = document.createElement('span')
  name.textContent = label
  const state = document.createElement('span')
  state.className = 'state'
  li.append(name, state)
  stepsList.prepend(li)
  return (text: string, kind: '' | 'busy' | 'done' | 'failed', hash?: Hex) => {
    state.className = `state ${kind}`
    state.textContent = ''
    if (hash) {
      const a = document.createElement('a')
      a.href = `${EXPLORER}/tx/${hash}`
      a.textContent = `${text} ${hash.slice(0, 10)}…`
      state.append(a)
    } else state.textContent = text
  }
}

// run sends calls one after another, each after the last has landed, since the
// wallet estimates each against the chain as it then is.
async function run(calls: Call[], expectedAccount?: Address): Promise<boolean> {
  if (expectedAccount && expectedAccount !== me) throw new Error('The connected account changed. Review the amount again.')
  const from = await connect()
  if (expectedAccount && expectedAccount !== from) throw new Error('The connected account changed. Review the amount again.')
  const selected = provider
  await onChain(selected)
  const signer = createWalletClient({account: from, chain: zvm, transport: custom(selected)})
  const requireCurrentAccount = () => {
    if (provider !== selected || me !== from) throw new Error('The connected account changed. Review the request again.')
  }
  try {
    for (const c of calls) {
      const set = stepRow(c.label)
      let hash: Hex | undefined
      try {
        requireCurrentAccount()
        set('waiting for your wallet', 'busy')
        const gas = ((await reader.estimateGas({account: from, to: c.to, data: c.data, value: c.value ?? 0n})) * 13n) / 10n
        const block = await reader.getBlock()
        const maxFeePerGas = (block.baseFeePerGas ?? 0n) * 2n + TIP
        requireCurrentAccount()
        hash = await signer.sendTransaction({to: c.to, data: c.data, value: c.value ?? 0n, gas, maxFeePerGas, maxPriorityFeePerGas: TIP})
        set('landing', 'busy', hash)
        const r = await reader.waitForTransactionReceipt({hash, pollingInterval: 2_000, timeout: 600_000})
        if (r.status !== 'success') throw new Error('reverted')
        if (c.expectedAllowance !== undefined) {
          const check = await checkAllowance(c.expectedAllowance, r.blockNumber, (blockNumber) => reader.readContract({
            address: c.to, abi: erc20, functionName: 'allowance', args: [from, RAIN], blockNumber,
          }))
          if (check !== 'verified') {
            set(check === 'different' ? 'confirmed with a different allowance' : 'confirmed, allowance unavailable', 'failed', hash)
            return false
          }
          set('allowance verified', 'done', hash)
        } else {
          set('done', 'done', hash)
        }
      } catch (err: any) {
        set(err?.shortMessage ?? err?.details ?? err?.message ?? String(err), 'failed', hash)
        return false
      }
    }
    return true
  } finally {
    await refreshAll()
  }
}

// --- the page ----------------------------------------------------------------

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const params = new URLSearchParams(location.search)
const bot = __RAIN_BOT__
for (const a of document.querySelectorAll<HTMLAnchorElement>('[data-bot-link]')) {
  if (bot) a.href = `https://t.me/${bot}`
  else a.removeAttribute('href')
}

function say(el: HTMLElement, text: string, bad = false) {
  el.textContent = text
  el.style.color = bad ? 'var(--danger)' : ''
}

$('connect').addEventListener('click', () => {
  if (me) return
  say($('wallet-note'), '')
  connect().catch((e) => say($('wallet-note'), e.message, true))
})
for (const id of ['disconnect', 'disconnect-card']) {
  $(id).addEventListener('click', () => void disconnect())
}

// The token picker: ZNN, the named tokens, and any address.
const select = $<HTMLSelectElement>('token')
for (const [value, label] of [['znn', 'ZNN'], ...named.map((n) => [n.name.toLowerCase(), n.name]), ['custom', 'Other, by address']]) {
  const o = document.createElement('option')
  o.value = value
  o.textContent = label
  select.append(o)
}
const custom_ = $<HTMLInputElement>('custom')
const amount = $<HTMLInputElement>('amount')
const tokenKey = () => (select.value === 'custom' ? custom_.value.trim() : select.value)
let walletRead = 0
let tokenRead = 0
let approvalsRead = 0

async function refreshWallet() {
  const read = ++walletRead
  const account = me
  const pill = $('chain-state')
  const connected = me !== null
  $('disconnect').hidden = !connected
  $('disconnect-card').hidden = !connected
  $('connect').classList.toggle('is-connected', connected)
  if (!me) {
    $('me').textContent = '—'
    $('linked').textContent = '—'
    $('linked').style.color = ''
    pill.textContent = 'not connected'
    pill.className = 'pill'
    $('connect').textContent = 'Connect wallet'
    showLinked(false)
    return
  }
  $('me').innerHTML = `<a class="mono" href="${EXPLORER}/address/${me}">${me.slice(0, 8)}…${me.slice(-6)}</a>`
  pill.textContent = `target chain ${CHAIN_ID}`
  pill.className = 'pill ok'
  $('connect').textContent = `${me.slice(0, 6)}…${me.slice(-4)}`
  $('linked').textContent = 'Reading…'
  $('linked').style.color = ''
  $('link-box').hidden = true
  $('unlink-box').hidden = true
  const linked = await reader.readContract({address: RAIN, abi: rainAbi, functionName: 'linked', args: [me]}).catch(() => null)
  if (read !== walletRead || me !== account) return
  if (linked === null) {
    $('linked').textContent = 'Unavailable'
    return
  }
  $('linked').textContent = linked ? 'yes' : 'not yet'
  $('linked').style.color = linked ? 'var(--znn-ink)' : 'var(--dim)'
  showLinked(linked)
}

// showLinked swaps the Link form for Unlink once the wallet is linked. A
// secret that came in the URL keeps the form too: the bot learns a new link
// only from a new link transaction, as when relinking after /unlink or tying
// this wallet to another Telegram account.
function showLinked(linked: boolean) {
  $('unlink-box').hidden = !linked
  $('link-box').hidden = linked && !params.get('link')
}

async function refreshToken() {
  const read = ++tokenRead
  const account = me
  const key = tokenKey()
  const amt = amount.value.trim()
  const isCurrent = () => read === tokenRead && account === me && key === tokenKey() && amt === amount.value.trim()
  const rows = $('token-rows')
  const go = $<HTMLButtonElement>('fund-go')
  const note = $('fund-note')
  rows.hidden = true
  const t = await tokenFor(key).catch(() => null)
  if (!isCurrent()) return
  if (!t) {
    go.textContent = 'Approve'
    say(note, 'Token details are unavailable.', true)
    return
  }
  let want: bigint | null = null
  let amountError = ''
  if (amt) {
    try {
      want = parseApprovalAmount(amt, t.decimals)
    } catch (err) {
      amountError = (err as Error).message
    }
  }
  go.textContent = want === 0n ? `Revoke ${t.name}` : `Approve${want === null ? '' : ` ${formatApprovalAmount(want, t.decimals)}`} ${t.name}`
  if (!account) {
    say(note, 'Connect a wallet to see what you hold and what Rain may spend.')
    return
  }
  // For ZNN, held is WZNN (what the approval covers) and coin is the plain
  // ZNN in the wallet, which is what the person thinks of as their balance.
  const values = await Promise.all([
    reader.readContract({address: t.address, abi: erc20, functionName: 'balanceOf', args: [account]}),
    reader.readContract({address: t.address, abi: erc20, functionName: 'allowance', args: [account, RAIN]}),
    t.native ? reader.getBalance({address: account}) : Promise.resolve(0n),
  ]).catch(() => null)
  if (!isCurrent()) return
  if (!values) {
    say(note, 'Balance and allowance could not be read.', true)
    return
  }
  const [held, approved, coin] = values
  rows.hidden = false
  $('held').textContent = !t.native
    ? `${fmt(held, t.decimals)} ${t.name}`
    : held > 0n
      ? `${fmt(coin, 18)} ZNN, and ${fmt(held, 18)} already wrapped`
      : `${fmt(coin, 18)} ZNN`
  $('approved').textContent = `${describeAllowance(approved, t.decimals)} ${t.name}`
  if (amountError) {
    say(note, amountError, true)
  } else if (t.native && want !== null && want > held + coin) {
    say(note, `You have ${formatApprovalAmount(held + coin, 18)} ZNN in all, less than ${formatApprovalAmount(want, 18)}.`, true)
  } else if (t.native && want !== null && want > held) {
    say(note, `The wallet will ask you to wrap ${formatApprovalAmount(want - held, 18)} ZNN, then approve the allowance.`)
  } else say(note, '')
}

async function refreshApprovals() {
  const read = ++approvalsRead
  const account = me
  const list = $('approvals')
  if (!account) {
    list.innerHTML = '<div><dt class="note">Connect a wallet to see what Rain may spend.</dt></div>'
    return
  }
  list.innerHTML = '<div><dt class="note">Reading approvals…</dt></div>'
  const rows = await Promise.all(['znn', ...named.filter((n) => n.address !== WZNN).map((n) => n.name)].map(async (key) => {
    const t = await tokenFor(key)
    const allowance = await reader.readContract({address: t.address, abi: erc20, functionName: 'allowance', args: [account, RAIN]})
    return [t, allowance] as const
  })).catch(() => null)
  if (read !== approvalsRead || account !== me) return
  if (!rows) {
    list.innerHTML = '<div><dt class="note">Approvals are unavailable. Refresh to try again.</dt></div>'
    return
  }
  list.replaceChildren()
  for (const [t, v] of rows) {
    const row = document.createElement('div')
    row.className = 'approval-row'
    const dt = document.createElement('dt')
    dt.textContent = t.name
    const dd = document.createElement('dd')
    const val = document.createElement('span')
    val.textContent = v === 0n ? 'none' : describeAllowance(v, t.decimals)
    dd.append(val)
    if (v > 0n) {
      const b = document.createElement('button')
      b.className = 'btn btn-small'
      b.type = 'button'
      b.textContent = 'Revoke'
      b.onclick = () => void run([{
        label: `Revoke ${t.name}`, to: t.address, expectedAllowance: 0n,
        data: encodeFunctionData({abi: erc20, functionName: 'approve', args: [RAIN, 0n]}),
      }], account).catch((err: Error) => say($('fund-note'), err.message, true))
      dd.append(b)
    }
    row.append(dt, dd)
    list.append(row)
  }
}

async function refreshAll() {
  await Promise.allSettled([refreshWallet(), refreshToken(), refreshApprovals()])
}

select.addEventListener('change', () => {
  $('custom-field').hidden = select.value !== 'custom'
  void refreshToken()
})
custom_.addEventListener('change', () => void refreshToken())
amount.addEventListener('input', () => void refreshToken())
$('refresh').addEventListener('click', () => void refreshAll())

$('link-form').addEventListener('submit', (e) => {
  e.preventDefault()
  const s = $<HTMLInputElement>('secret').value.trim()
  if (!/^\d+$/.test(s) || BigInt(s) === 0n || BigInt(s) >= 1n << 64n) {
    say($('wallet-note'), 'The secret is the number /link gave you.', true)
    return
  }
  void run([{label: 'Link this wallet', to: RAIN, data: encodeFunctionData({abi: rainAbi, functionName: 'link', args: [BigInt(s)]})}]).then((ok) => {
    if (ok) say($('wallet-note'), 'Linked. The bot will message you in a moment.')
  }).catch((err: Error) => say($('wallet-note'), err.message, true))
})

// Unlinking on the contract stops every rain to or from this wallet at once,
// whatever it has approved.
$('unlink').addEventListener('click', () => {
  void run([{label: 'Unlink this wallet', to: RAIN, data: encodeFunctionData({abi: rainAbi, functionName: 'unlink'})}]).then((ok) => {
    if (ok) say($('wallet-note'), 'Wallet unlinked. Token approvals remain in place until you revoke them.')
  }).catch((err: Error) => say($('wallet-note'), err.message, true))
})

$('fund-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const note = $('fund-note')
  const key = tokenKey()
  const raw = amount.value
  try {
    const t = await tokenFor(key)
    const want = parseApprovalAmount(raw, t.decimals)
    const from = await connect()
    const calls: Call[] = []
    if (t.native && want > 0n) {
      const held = await reader.readContract({address: WZNN, abi: erc20, functionName: 'balanceOf', args: [from]})
      if (want > held) calls.push({label: `Wrap ${formatApprovalAmount(want - held, 18)} ZNN`, to: WZNN, data: encodeFunctionData({abi: erc20, functionName: 'deposit'}), value: want - held})
    }
    calls.push({
      label: want === 0n ? `Revoke ${t.name}` : `Approve ${formatApprovalAmount(want, t.decimals)} ${t.name}`,
      to: t.address,
      expectedAllowance: want,
      data: encodeFunctionData({abi: erc20, functionName: 'approve', args: [RAIN, want]}),
    })
    await run(calls, from)
  } catch (err: any) {
    say(note, err?.message ?? String(err), true)
  }
})

// What the bot filled in.
function prefill() {
  const link = params.get('link')
  if (link) {
    $<HTMLInputElement>('secret').value = link
    $('link-card').classList.add('flash')
    $('link-card').scrollIntoView({block: 'center'})
  }
  const tok = params.get('token')
  if (tok) {
    const hit = [...select.options].find((o) => o.value === tok.toLowerCase())
    if (hit) select.value = hit.value
    else {
      select.value = 'custom'
      $('custom-field').hidden = false
      custom_.value = tok
    }
    amount.value = params.get('revoke') ? '0' : params.get('amount') ?? ''
    $('fund-card').classList.add('flash')
    if (!link) $('fund-card').scrollIntoView({block: 'center'})
  }
}
prefill()
void refreshToken()

// The addresses, from the deployment record the bot uses.
const addrs: [string, string][] = [
  ['Rain contract', RAIN],
  ['WZNN, which ZNN is approved as', WZNN],
  ['Bot, the contract’s operator', getAddress(record.bot)],
]
for (const [label, a] of addrs) {
  const row = document.createElement('div')
  const dt = document.createElement('dt')
  dt.textContent = label
  const dd = document.createElement('dd')
  const link = document.createElement('a')
  link.href = `${EXPLORER}/address/${a}?tab=contract`
  link.className = 'mono'
  link.textContent = a
  dd.append(link)
  row.append(dt, dd)
  $('addr').append(row)
}

// Restore an already authorized account on the selected chain without prompts.
async function restoreWallet() {
  const selected = pickProvider()
  if (!selected || chosenOff()) return
  const request = ++connection
  const accounts: string[] = await selected.request({method: 'eth_accounts'})
  if (request !== connection || !accounts?.length) return
  const chain = await selected.request({method: 'eth_chainId'})
  if (request !== connection || !isTargetChain(chain)) return
  await setConnectedWallet(selected, getAddress(accounts[0]))
}
void restoreWallet().catch(() => {})

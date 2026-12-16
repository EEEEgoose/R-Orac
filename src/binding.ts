import type { Page, Event, Receipt } from './home'

export type Offer = {
  endpoint: string
  deviceToken: string
  publicKeyB64: string
  pairedDeviceId?: string
}

export type Credential = {
  v: 1
  endpoint: string
  hostPublicKeyB64: string
  clientPublicKeyB64: string
  clientSecretKeyB64: string
  deviceToken: string
  deviceId?: string
  pairedAt: number
  botId?: string | null
}

export type Bot = {
  id: string
  name: string
  agent?: string
  folder?: string
  avatar?: string | null
  avatarColor?: string | null
  paused?: boolean
  chatSessionId?: string | null
}

export type SpeechModel = {
  id: string
  provider: string
  status: string
}

export type SpeechModels = {
  enabled: boolean
  selectedModelId?: string
  models: SpeechModel[]
}

export interface SpeechRpc {
  speechModels(): Promise<SpeechModels>
  dictationStart(dictationId: string, modelId: string): Promise<{ dictationId: string, modelId: string }>
  dictationChunk(dictationId: string, seq: number, audioBase64: string): Promise<{ dictationId: string, audioLimitReached?: boolean }>
  dictationFinish(dictationId: string): Promise<{ dictationId: string, text: string }>
  dictationCancel(dictationId: string): Promise<unknown>
}

export interface Session extends SpeechRpc {
  bots(): Promise<Bot[]>
  checkHome(id: string): Promise<Page>
  watch(id:string, cursor:Page['liveCursor'], event:(value:Event)=>void):void
  unwatch():void
  reconnect():void
  operationId():string
  send(id:string, fence:number, operation:string, text:string):Promise<Receipt>
  avatar(id: string): Promise<string | null>
  close(): void
}

export interface Store {
  load(): Promise<Credential | null>
  save(value: Credential): Promise<void>
  remove(): Promise<void>
}

export type Open = (cred: Credential, lost: (reason: Error) => void) => Promise<Session>

export function parseOffer(text: string, host: string): Offer {
  const url = new URL(text.trim())
  if (url.protocol !== 'orca:' || url.hostname !== 'pair') throw Error('invite')
  const code = url.searchParams.get('code') || url.hash.slice(1)
  const offer = JSON.parse(Buffer.from(code.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'))
  if (offer.scope !== 'mobile' || offer.relay) throw Error('scope')
  if (!offer.deviceToken || typeof offer.deviceToken !== 'string' ||
      typeof offer.publicKeyB64 !== 'string' || Buffer.from(offer.publicKeyB64, 'base64').length !== 32) {
    throw Error('invite')
  }
  const endpoint = new URL(offer.endpoint)
  if (!['ws:', 'wss:'].includes(endpoint.protocol) || endpoint.hostname !== host) throw Error('host')
  return offer
}

export function available(bot: Bot) {
  return !bot.paused && !!bot.chatSessionId
}

export function botDetails(bot: Bot, bots: Bot[]) {
  if (bot.paused) return '已暂停'
  if (!bot.chatSessionId) return '暂无主会话'
  const agent = bot.agent === 'antigravity' ? 'Antigravity' : bot.agent
  if (bots.some(other => other.name === bot.name && other.id !== bot.id)) {
    return [agent, bot.folder || bot.id].filter(Boolean).join(' · ')
  }
  return agent || '可用'
}

export class Binding {
  phase: 'idle' | 'connecting' | 'reconnecting' | 'online' | 'offline' | 'revoked' = 'idle'
  bots: Bot[] = []
  bound: Bot | null = null
  message = ''
  busy = false
  switching = false
  private session?: Session
  page?:Page
  get connection() { return this.session }
  get hostKey() { return this.saved?.hostPublicKeyB64 ?? '' }
  private saved: Credential | null = null
  private pending?: Credential
  private generation = 0
  private retryTimer?: ReturnType<typeof setTimeout>
  private retries = 0
  private store: Store
  private open: Open
  private changed: () => void
  private targetHost?: string

  constructor(store: Store, open: Open, changed: () => void, targetHost?: string) {
    this.store = store
    this.open = open
    this.changed = changed
    this.targetHost = targetHost
  }

  get host() {
    const address = this.saved?.endpoint
    return address ? new URL(address).hostname : ''
  }

  async boot() {
    const generation = this.generation
    this.busy = true
    this.message = '正在读取本地配对…'
    this.changed()
    try {
      const saved = await this.store.load()
      if (generation !== this.generation) return
      this.saved = saved
      if (saved) return this.retry()
      this.phase = 'idle'
      this.message = ''
    } catch {
      this.message = '无法读取本地配对，请重新打开应用'
    }
    this.busy = false
    this.changed()
  }

  async pair(exchange: () => Promise<Credential>) {
    if (this.busy) return
    const generation = this.generation
    this.busy = true
    this.message = '正在与电脑配对…'
    this.changed()
    try {
      const next = await exchange()
      if (generation !== this.generation) return
      await this.connect(next, true)
    } catch (error) {
      if (generation !== this.generation) return
      this.busy = false
      this.message = (error as Error).message === 'auth'
        ? '配对码已失效，请重新扫码' : '配对失败，请检查局域网和电脑上的 Orca'
      this.changed()
    }
  }

  retry() {
    this.retries = 0
    if (this.pending) return this.connect(this.pending, true)
    if (this.saved) return this.connect(this.saved)
  }

  subscriptionReady() {
    this.retries = 0
  }

  private lost(error: Error) {
    const transient = !['auth','storage','identity'].includes(error.message)
    const wait = transient ? [1000, 2000, 4000][this.retries++] : undefined
    this.dispose(!!wait)
    this.busy = false
    if (error.message === 'auth') {
      this.phase = 'revoked'
      this.pending = undefined
      this.message = '授权已失效，请重新配对'
    } else if (error.message === 'storage') {
      this.phase = 'offline'
      this.message = '无法保存配对，请重试'
    } else if (error.message === 'identity') {
      this.phase = 'revoked'
      this.pending = undefined
      this.message = '电脑身份不匹配，请核对后重新配对'
    } else {
      this.phase = wait ? 'reconnecting' : 'offline'
      this.busy = !!wait
      this.message = wait ? '连接中断，正在重连…' : '连接失败，请检查电脑和网络'
      if (wait) this.retryTimer = setTimeout(() => {
        const credential = this.pending ?? this.saved
        if (credential) void this.connect(credential, !!this.pending)
      }, wait)
    }
    this.changed()
  }

  async connect(credential: Credential, fresh = false) {
    const reconnecting = this.phase === 'reconnecting'
    this.dispose(reconnecting)
    const generation = this.generation
    if (fresh) this.pending = credential
    if (!reconnecting) {
      this.phase = 'connecting'
      this.busy = true
      this.message = fresh ? '正在验证新配对…' : '正在恢复已保存的配对…'
      this.changed()
    }
    try {
      // Only the endpoint moves. E2EE must still verify the saved host key.
      if (!fresh && this.targetHost) {
        const endpoint = new URL(credential.endpoint)
        if (endpoint.hostname !== this.targetHost) {
          endpoint.hostname = this.targetHost
          credential = { ...credential, endpoint: endpoint.href }
        }
      }
      const session = await this.open(credential, error => {
        if (generation === this.generation) this.lost(error)
      })
      if (generation !== this.generation) return session.close()
      this.session = session
      const sameHost = this.saved?.hostPublicKeyB64 === credential.hostPublicKeyB64
      const id = fresh && !sameHost ? null : this.saved?.botId ?? null
      await this.sync(id, credential, fresh)
      if (generation !== this.generation) return
      this.phase = 'online'
      // A successful history read alone does not mean the stream recovered.
      if (!this.bound) this.retries = 0
      this.busy = false
      this.changed()
    } catch (error) {
      if (generation === this.generation) this.lost(error as Error)
    }
  }

  private async sync(id: string | null, credential: Credential, fresh: boolean) {
    const session = this.session!
    const rows = await session.bots()
    if (session !== this.session) return
    const candidate = rows.find(item => item.id === id && available(item))
    // A candidate may disappear between opening the chooser and confirming it.
    const bot = candidate ?? rows.find(item => item.id === this.bound?.id && available(item)) ?? null
    const page=bot?.chatSessionId ? await session.checkHome(bot.chatSessionId) : undefined
    if (session !== this.session) return
    const next = { ...credential, botId: rows.length ? bot?.id ?? null : this.bound?.id ?? id }
    if (fresh || next.botId !== this.saved?.botId || next.endpoint !== this.saved?.endpoint) {
      try {
        await this.store.save(next)
      } catch {
        throw Error('storage')
      }
    }
    if (session !== this.session) return
    this.pending = undefined
    this.saved = next
    const sameRows = rows.length===this.bots.length && rows.every((row,i)=>{
      const old=this.bots[i]
      return row.id===old.id && row.name===old.name && row.agent===old.agent &&
        row.folder===old.folder && row.avatar===old.avatar && row.avatarColor===old.avatarColor &&
        row.paused===old.paused && row.chatSessionId===old.chatSessionId
    })
    if (!sameRows) this.bots = rows
    this.bound = bot
    this.page = page
    this.message = id && !candidate ? (rows.length ? '助手已不可用，请重新选择' : '暂未读取到助手，请刷新') : ''
  }

  async refresh(id: string | null = this.saved?.botId ?? null, quiet = false) {
    if (!this.session || this.busy || !this.saved) return
    const session = this.session
    const previousRows=this.bots, previousMessage=this.message, previousId=this.bound?.id
    this.switching=!!previousId && previousId!==id
    this.busy = true
    if (!quiet) {
      this.message = id ? '正在核对主会话…' : '正在刷新…'
      this.changed()
    }
    try {
      await this.sync(id, this.saved, false)
    } catch (error) {
      if (session !== this.session) return
      this.message = (error as Error).message === 'storage'
        ? '未能保存选择，请重试' : '无法读取助手，请刷新后重试'
      if ((error as Error).message === 'auth') return this.lost(error as Error)
    }
    if (session !== this.session) return
    this.busy = false
    this.switching = false
    if (quiet && this.bots===previousRows && this.message===previousMessage && this.bound?.id===previousId) return
    this.changed()
  }

  bind(id: string) {
    if (this.bots.some(bot=>bot.id === id && available(bot))) return this.refresh(id)
  }

  async avatar(id: string) {
    const session = this.session
    if (!session) return null
    const png = await session.avatar(id)
    return this.session === session ? png : null
  }

  disconnect() {
    this.dispose()
    this.phase = 'offline'
    this.message = '已断开连接'
    this.busy = false
    this.changed()
  }

  async forget() {
    if (this.busy) return
    this.busy = true
    this.dispose()
    try {
      await this.store.remove()
      this.saved = null
      this.pending = undefined
      this.phase = 'idle'
      this.message = ''
    } catch {
      this.phase = 'offline'
      this.message = '本地配对清除失败，请重试'
    }
    this.busy = false
    this.changed()
  }

  dispose(keepSelection=false) {
    this.switching=false
    this.generation++
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.session?.close()
    this.session = undefined
    this.page = undefined
    if (!keepSelection) {
      this.bots = []
      this.bound = null
    }
  }
}

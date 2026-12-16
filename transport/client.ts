import nacl from './nacl.mjs'
import { message, operationId } from './send'
import type { Event, Page } from '../src/home'
import { createPairedE2EEClientHandshake } from './src/shared/remote-runtime/e2ee/paired-e2ee-client-handshake'
import { derivePairedE2EEV2KeySchedule } from './src/shared/remote-runtime/e2ee/paired-e2ee-v2-key-schedule'

const CAPS = [
  'agent-session.structured.v1',
  'agent-session.structured.registered-agents.v1',
  'agent-session.turn-item.v1'
]

const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
const fromBase64 = (text: string) => new Uint8Array(Buffer.from(text, 'base64'))
const randomBytes = (size: number) => crypto.getRandomValues(new Uint8Array(size))
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
nacl.setPRNG((x: Uint8Array, n: number) => x.set(randomBytes(n)))

const primitives = {
  generateKeyPair: () => nacl.box.keyPair(),
  deriveSharedKey: (secret: Uint8Array, peer: Uint8Array) => nacl.box.before(peer, secret),
  randomBytes,
  encodeBase64: toBase64,
  decodeBase64: fromBase64,
  publicKeyToBase64: toBase64,
  publicKeyFromBase64: fromBase64,
  openSecretbox: nacl.secretbox.open,
  sealSecretbox: nacl.secretbox,
  decodeUtf8: (data: Uint8Array) => new TextDecoder().decode(data),
  deriveV2KeySchedule: derivePairedE2EEV2KeySchedule
}

import type { Bot, Credential, Offer } from '../src/binding'

export const host = __ORCA_HOST__

class Client {
  private socket: WebSocket
  private handshake: any
  private nextId = 0
  private pending = new Map<string, (frame: any) => void>()
  private stream?: {id:string, sessionId:string, holderId:string, receive:(event:Event)=>void}
  private authed: Promise<void>
  private resolveAuth!: () => void
  private rejectAuth!: (err: Error) => void
  private isReady = false
  private authChecked = false
  private closed = false
  private timer: ReturnType<typeof setTimeout>
  constructor(private cred: Pick<Credential, 'deviceToken' | 'clientPublicKeyB64' | 'clientSecretKeyB64' | 'hostPublicKeyB64' | 'endpoint'>, private lost: (err: Error) => void) {
    this.authed = new Promise((resolve, reject) => {
      this.resolveAuth = resolve
      this.rejectAuth = reject
    })
    this.handshake = createPairedE2EEClientHandshake({
      primitives,
      hostPublicKeyB64: cred.hostPublicKeyB64,
      framing: 'v2',
      transport: 'direct',
      clientKeyPair: {
        publicKey: fromBase64(cred.clientPublicKeyB64),
        secretKey: fromBase64(cred.clientSecretKeyB64)
      }
    })
    this.socket = new WebSocket(cred.endpoint)
    this.timer = setTimeout(() => this.fail(new Error('timeout')), 12000)
    this.socket.onopen = () => this.socket.send(this.handshake.helloText())
    this.socket.onerror = () => this.fail(new Error('socket error'))
    this.socket.onclose = (event) => this.fail(new Error(event.code === 4001 ? 'auth' : 'closed'))
    this.socket.onmessage = (event) => this.onMessage(event)
  }
  private fail(err: Error) {
    if (this.closed) return
    this.closed = true
    this.stream = undefined
    clearTimeout(this.timer)
    this.socket.close()
    this.rejectAuth(err)
    for (const fn of this.pending.values()) fn({ ok: false, error: { code: 'closed', message: err.message } })
    this.pending.clear()
    if (this.authChecked) this.lost(err)
  }
  private async onMessage(event: MessageEvent) {
    if (this.closed) return
    try {
      if (!this.isReady) {
        const verdict = this.handshake.acceptReadyText(event.data)
        if (verdict !== 'accepted') throw new Error('identity')
        this.isReady = true
        const auth = await this.handshake.sealAuth(
          { kind: 'token', deviceToken: this.cred.deviceToken },
          { clientCapabilities: CAPS }
        )
        this.socket.send(auth)
        return
      }
      const text = this.handshake.channel.openText(event.data)
      if (text === null) throw new Error('invalid frame')
      if (!this.authChecked) {
        const verdict = this.handshake.classifyAuthReply(text)
        if (verdict.kind !== 'authenticated') throw new Error('auth')
        this.authChecked = true
        clearTimeout(this.timer)
        this.resolveAuth()
        return
      }
      const frame = JSON.parse(text)
      if (frame.type === 'e2ee_error' || frame.error?.code === 'device_revoked') throw Error('auth')
      if (!frame.id) return
      const waiter = this.pending.get(frame.id)
      if (waiter) {
        this.pending.delete(frame.id)
        waiter(frame)
      }
      if (this.stream?.id === frame.id) {
        if (!frame.ok || !['batch','reset','snapshot'].includes(frame.result?.type)) return this.reconnect()
        this.stream.receive(frame.result)
      }
    } catch (err) {
      this.fail(err as Error)
    }
  }
  async ready() { await this.authed }
  async request(method: string, params: any, timeoutMs = 15000, id = 'direct-' + (++this.nextId)): Promise<any> {
    if (this.closed) throw Error('closed')
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(method + ' timeout'))
      }, timeoutMs)
      this.pending.set(id, (frame) => {
        clearTimeout(timer)
        if (!frame.ok) {
          const code = frame.error?.code ?? 'request_failed'
          reject(Error(code === 'unauthorized' ? 'auth' : code))
          return
        }
        resolve(frame.result)
      })
      this.socket.send(this.handshake.channel.sealText(JSON.stringify({
        id, deviceToken: this.cred.deviceToken, method, params
      })))
    })
  }
  close() {
    if (this.closed) return
    this.lost = () => {}
    this.fail(new Error('closed'))
  }
  async bots(): Promise<Bot[]> {
    const result = await this.request('bots.list', {})
    return result.botsEnabled === false ? [] : result.bots
  }
  async checkHome(sessionId: string):Promise<Page> {
    const result = await this.request('agentSession.history', { sessionId, direction: 'tail', limit: 40 })
    if (!result.ok || result.page?.sessionId !== sessionId || !result.page.liveCursor) throw Error('home')
    return result.page
  }
  reconnect() { this.fail(Error('stream')) }
  operationId() { return operationId() }
  send(sessionId:string, fence:number, id:string, text:string) {
    return this.request('agentSession.send',message(sessionId,fence,id,text),30000)
  }
  async watch(sessionId:string, cursor:Page['liveCursor'], receive:(event:Event)=>void) {
    this.unwatch()
    const stream={id:'live-'+(++this.nextId), sessionId, holderId:'rorca-'+hex(randomBytes(8)), receive}
    this.stream=stream
    try {
      const hold=await this.request('agentSession.hold',{sessionId,holderId:stream.holderId})
      if (this.stream!==stream) return
      if (!hold.held) throw Error('hold')
      await this.request('agentSession.subscribe',{sessionId,cursor,capabilities:{textAppend:1}},15000,stream.id)
    } catch {
      if (this.stream===stream) this.reconnect()
    }
  }
  unwatch() {
    const stream=this.stream
    if (!stream) return
    this.stream=undefined
    const {sessionId,holderId}=stream
    void this.request('agentSession.unsubscribe',{sessionId}).catch(()=>{})
    void this.request('agentSession.release',{sessionId,holderId}).catch(()=>{})
  }
  async avatar(botId: string) {
    const result = await this.request('bots.avatar.read', { botId })
    return result.png
  }
  speechModels() {
    return this.request('speech.models.list', { locale: 'zh-CN' })
  }
  dictationStart(dictationId: string, modelId: string) {
    return this.request('speech.dictation.start', { dictationId, modelId }, 45000)
  }
  dictationChunk(dictationId: string, seq: number, audioBase64: string) {
    return this.request('speech.dictation.chunk', { dictationId, seq, sampleRate: 16000, audioBase64 })
  }
  dictationFinish(dictationId: string) {
    return this.request('speech.dictation.finish', { dictationId }, 60000)
  }
  dictationCancel(dictationId: string) {
    return this.request('speech.dictation.cancel', { dictationId }, 4000)
  }
}

export async function connect(cred: Credential, lost: (e: Error) => void) {
  if (new URL(cred.endpoint).hostname !== host) throw Error('host')
  const client = new Client(cred, lost)
  try {
    await client.ready()
    await client.request('runtime.clientCapabilities.update', { clientCapabilities: CAPS })
    return client
  } catch (err) {
    client.close()
    throw err
  }
}

export async function exchange(offer: Offer): Promise<Credential> {
  const keyPair = nacl.box.keyPair()
  const pending: Credential = {
    v: 1,
    endpoint: offer.endpoint,
    hostPublicKeyB64: offer.publicKeyB64,
    deviceToken: offer.deviceToken,
    clientPublicKeyB64: toBase64(keyPair.publicKey),
    clientSecretKeyB64: toBase64(keyPair.secretKey),
    ...(offer.pairedDeviceId ? { deviceId: offer.pairedDeviceId } : {}),
    pairedAt: Date.now()
  }
  const first = await connect(pending, () => {})
  try {
    const deviceToken = hex(randomBytes(24))
    await first.request('pairing.exchangeTicket', { deviceToken })
    return { ...pending, deviceToken }
  } finally {
    first.close()
  }
}

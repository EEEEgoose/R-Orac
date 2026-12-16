import type { AudioCapture, AudioFrame } from 'rapp'
import type { SpeechRpc } from './binding'
import { isPcm16, Pcm16 } from './audio.ts'

export type VoiceState = 'starting' | 'recording' | 'processing' | 'unavailable' | 'empty' | 'final'
type Update = (state:VoiceState,text?:string,code?:string,step?:string)=>void

const KNOWN=/^(ORCA_OFFLINE|DICTATION_DISABLED|LOCAL_MODEL_REQUIRED|MODEL_NOT_READY|SOURCE_UNAVAILABLE|AUDIO_UNAVAILABLE|UNSUPPORTED_FORMAT|PERMISSION_DENIED|BUSY|AUDIO_GAP|CHUNK_FAILED|AUDIO_FAILED|AUDIO_ERROR|PCM_FORMAT|START_MISMATCH|FINISH_MISMATCH|START_FAILED|FINISH_FAILED|UNAVAILABLE|TIMEOUT)$/

function reason(error:unknown,fallback:string) {
  if (error instanceof Error && (error.message==='closed' || error.message==='auth')) return 'ORCA_OFFLINE'
  const e=error as {data?:unknown,code?:unknown,message?:string}
  let data=e?.data
  if (typeof data==='string') {
    try { data=JSON.parse(data) } catch { /* No structured code. */ }
  }
  const detail=data as {code?:unknown,message?:string} | undefined
  const code=String(detail?.code ?? e?.code ?? '')
  if (KNOWN.test(code)) return code
  const text=[e?.message,detail?.message].filter(Boolean).join(' ')
  if (/timeout|timed out|超时/i.test(text)) return 'TIMEOUT'
  if (/permission|denied|权限/i.test(text)) return 'PERMISSION_DENIED'
  if (/in use|busy|占用|繁忙/i.test(text)) return 'BUSY'
  if (error instanceof TypeError) return 'TYPE_ERROR'
  if (typeof e?.code==='number') return 'RPC_'+e.code
  return fallback
}

function newId() {
  const bytes=crypto.getRandomValues(new Uint8Array(8))
  return 'rorca-'+Date.now()+'-'+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
}

export class SpeechCapture {
  private epoch=0
  private client?:SpeechRpc
  private dictationId=''
  private streaming=false
  private recording=false
  private finishing=false
  private off:(()=>void)[]=[]
  private timer?:ReturnType<typeof setTimeout>
  private wake?:()=>void
  private drain?:()=>Promise<number>
  private api:AudioCapture
  private rpc:()=>SpeechRpc | undefined
  private update:Update
  private maxMs:number
  private retryMs:number

  constructor(api:AudioCapture, rpc:()=>SpeechRpc | undefined, update:Update, maxMs=300000, retryMs=300) {
    this.api=api
    this.rpc=rpc
    this.update=update
    this.maxMs=maxMs
    this.retryMs=retryMs
  }

  async start() {
    this.cancel()
    const epoch=this.epoch
    let step='rpc'
    this.update('starting')
    try {
      const client=this.rpc()
      if (!client) return this.fail('ORCA_OFFLINE',step)
      step='caps'
      const caps=await this.api.capabilities()
      if (epoch!==this.epoch) return
      if (!caps.available) return this.fail('AUDIO_UNAVAILABLE',step)
      step='sources'
      const inputs=(await this.api.sources()).filter(s=>s.kind==='glasses' && s.provenance!=='simulator')
      if (epoch!==this.epoch) return
      const source=inputs.find(s=>s.channelId==='microphone.beam') ?? inputs[0]
      if (!source) return this.fail('SOURCE_UNAVAILABLE',step)
      if (!isPcm16(source.format) || ![16000,48000].includes(source.sampleRate) || ![1,2].includes(source.channels)) {
        return this.fail('UNSUPPORTED_FORMAT',step)
      }
      step='models'
      const info=await client.speechModels()
      if (epoch!==this.epoch) return
      if (!info.enabled) return this.fail('DICTATION_DISABLED',step)
      const model=info.models.find(m=>m.id===info.selectedModelId)
      if (!model || model.provider!=='local') return this.fail('LOCAL_MODEL_REQUIRED',step)
      if (model.status!=='ready') return this.fail('MODEL_NOT_READY',step)

      step='dstart'
      const dictationId=newId()
      this.client=client
      this.dictationId=dictationId
      const started=await client.dictationStart(dictationId,model.id)
      if (epoch!==this.epoch) {
        void client.dictationCancel(dictationId).catch(()=>{})
        return
      }
      if (started.dictationId!==dictationId || started.modelId!==model.id) {
        return this.fail('START_MISMATCH',step)
      }

      let retried=false
      let attempt=0
      let streamEpoch:number | undefined
      let lastSeq:number | undefined
      let frames=0
      let seq=0
      let uploaded=0
      let chunkError=''
      let queue=Promise.resolve()
      let currentSource=source
      const makeConverter=(rate:number,channels:number)=>new Pcm16(rate,channels,bytes=>{
        const chunkSeq=seq++
        const payload=Buffer.from(bytes).toString('base64')
        queue=queue.then(async()=>{
          if (epoch!==this.epoch || chunkError) return
          let res
          try {
            res=await client.dictationChunk(dictationId,chunkSeq,payload)
          } catch (error) {
            if (epoch!==this.epoch) return
            if (reason(error,'CHUNK_FAILED')==='ORCA_OFFLINE') throw error
            res=await client.dictationChunk(dictationId,chunkSeq,payload)
          }
          if (epoch!==this.epoch) return
          if (res.dictationId!==dictationId || res.audioLimitReached) throw Error('CHUNK_FAILED')
          uploaded+=bytes.length
        }).catch(error=>{
          if (epoch!==this.epoch || chunkError) return
          chunkError=reason(error,'CHUNK_FAILED')
          this.fail(chunkError,'chunk')
        })
      })
      let converter=makeConverter(source.sampleRate,source.channels)

      const salvage=async(code:string,errStep:string)=>{
        if (epoch!==this.epoch || this.finishing || !this.client || !this.dictationId || !this.drain) return
        const c=this.client, id=this.dictationId, drain=this.drain
        this.finishing=true
        this.recording=false
        clearTimeout(this.timer)
        this.timer=undefined
        this.update('processing')
        try {
          if (this.streaming) {
            this.streaming=false
            await this.api.stopStream().catch(()=>{})
          }
          this.unsubscribe()
          if (epoch!==this.epoch) return
          const bytes=await drain()
          if (epoch!==this.epoch) return
          if (!bytes) return this.fail(code,errStep)
          const result=await c.dictationFinish(id)
          if (epoch!==this.epoch) return
          if (result.dictationId!==id) return this.fail('FINISH_MISMATCH','finish')
          this.dictationId=''
          this.client=undefined
          this.finishing=false
          this.drain=undefined
          const text=result.text.trim()
          if (text) this.update('final',text)
          else this.fail(code,errStep)
        } catch {
          if (epoch===this.epoch) this.fail(code,errStep)
        }
      }

      const retryStartup=async()=>{
        if (retried || seq>0 || epoch!==this.epoch || this.finishing) return false
        retried=true
        attempt++
        clearTimeout(this.timer)
        this.timer=undefined
        this.recording=false
        this.drain=undefined
        frames=0
        this.update('starting')
        if (this.streaming) {
          this.streaming=false
          await this.api.stopStream().catch(()=>{})
        }
        this.unsubscribe()
        if (epoch!==this.epoch) return true
        if (this.retryMs>0) {
          await new Promise<void>(resolve=>{
            this.wake=resolve
            this.timer=setTimeout(()=>{ this.wake=undefined; this.timer=undefined; resolve() },this.retryMs)
          })
        }
        if (epoch!==this.epoch) return true
        step='sources'
        const list=(await this.api.sources()).filter(s=>s.kind==='glasses' && s.provenance!=='simulator')
        if (epoch!==this.epoch) return true
        const nextSource=list.find(s=>s.channelId==='microphone.beam') ?? list[0]
        if (!nextSource) { this.fail('SOURCE_UNAVAILABLE',step); return true }
        if (!isPcm16(nextSource.format) || ![16000,48000].includes(nextSource.sampleRate) || ![1,2].includes(nextSource.channels)) {
          this.fail('UNSUPPORTED_FORMAT',step); return true
        }
        currentSource=nextSource
        converter=makeConverter(nextSource.sampleRate,nextSource.channels)
        await openStream()
        return true
      }

      const openStream=async()=>{
        const myAttempt=++attempt
        streamEpoch=undefined
        lastSeq=undefined
        const activeSource=currentSource
        const receive=(frame:AudioFrame)=>{
          if (epoch!==this.epoch || myAttempt!==attempt || !this.recording || frame.epoch!==streamEpoch) return
          if (frame.sourceId!==activeSource.sourceId || frame.channelId!==activeSource.channelId) return
          if (lastSeq!==undefined && frame.sequence<=lastSeq) return
          lastSeq=frame.sequence
          frames++
          try { converter.write(frame.bytes) }
          catch { this.fail('PCM_FORMAT','frame') }
        }
        const tag=activeSource.channelId==='microphone.beam'?'beam':activeSource.channelId.replace(/[^a-zA-Z0-9._-]/g,'').slice(0,12)||'mic'
        this.off.push(this.api.onError(error=>{
          if (epoch!==this.epoch || myAttempt!==attempt || this.finishing) return
          const code=reason(error,'AUDIO_ERROR')
          if (code==='UNAVAILABLE' && seq===0 && !retried) {
            void retryStartup().catch(err=>{ if (epoch===this.epoch) this.fail(reason(err,'START_FAILED'),step) })
            return
          }
          if (seq>0) { void salvage(code,`onError(${tag},${frames})`); return }
          this.fail(code,`onError(${tag},${frames})`)
        }))
        this.off.push(this.api.onSourceChanged(change=>{
          if (epoch===this.epoch && myAttempt===attempt && !this.finishing && (change.stopped || change.lost?.length || change.dropped?.length)) {
            if (seq>0) { void salvage('SOURCE_UNAVAILABLE','source'); return }
            this.fail('SOURCE_UNAVAILABLE','source')
          }
        }))
        this.off.push(this.api.onData(receive))

        step='stream'
        let status
        try {
          status=await this.api.startStream({
            sources:[activeSource],mode:'independent',onSourceLoss:'stopAll',delivery:'json'
          })
        } catch (error) {
          if (epoch!==this.epoch || myAttempt!==attempt) return
          const code=reason(error,'START_FAILED')
          if (code==='UNAVAILABLE' && seq===0 && !retried) {
            await retryStartup()
            return
          }
          throw error
        }
        if (epoch!==this.epoch || myAttempt!==attempt) {
          if (epoch!==this.epoch) await this.api.stopStream().catch(()=>{})
          return
        }
        this.streaming=true
        streamEpoch=status.epoch
        if (!status.streaming || status.deliveryFailed || status.dropped.length ||
            !status.active.some(s=>s.sourceId===activeSource.sourceId && s.channelId===activeSource.channelId)) {
          return this.fail('SOURCE_UNAVAILABLE',step)
        }
        this.recording=true
        this.drain=async()=>{
          if (frames) converter.finish()
          await queue
          if (chunkError) throw Error(chunkError)
          return uploaded
        }
        if (this.maxMs>0) this.timer=setTimeout(()=>{ if (epoch===this.epoch) void this.finish() },this.maxMs)
        this.update('recording')
      }

      await openStream()
    } catch (error) {
      if (epoch===this.epoch) this.fail(reason(error,'START_FAILED'),step)
    }
  }

  async finish() {
    if (!this.recording || this.finishing || !this.client || !this.dictationId || !this.drain) return
    const epoch=this.epoch
    const client=this.client
    const dictationId=this.dictationId
    const drain=this.drain
    let step='stop'
    this.finishing=true
    this.recording=false
    clearTimeout(this.timer)
    this.timer=undefined
    this.update('processing')
    try {
      if (this.streaming) {
        this.streaming=false
        const end=await this.api.stopStream()
        this.unsubscribe()
        if (epoch!==this.epoch) return
        if (end?.deliveryFailed) return this.fail('AUDIO_FAILED',step)
      } else {
        this.unsubscribe()
      }
      step='drain'
      const bytes=await drain()
      if (epoch!==this.epoch) return
      if (!bytes) {
        this.cancel()
        this.update('empty')
        return
      }
      step='finish'
      const result=await client.dictationFinish(dictationId)
      if (epoch!==this.epoch) return
      if (result.dictationId!==dictationId) return this.fail('FINISH_MISMATCH',step)
      this.dictationId=''
      this.client=undefined
      this.finishing=false
      this.drain=undefined
      const text=result.text.trim()
      if (text) this.update('final',text)
      else this.update('empty')
    } catch (error) {
      if (epoch===this.epoch) this.fail(reason(error,'FINISH_FAILED'),step)
    }
  }

  private unsubscribe() {
    for (const off of this.off.splice(0)) off()
  }

  private fail(code:string,step?:string) {
    this.cancel()
    this.update('unavailable',undefined,code,step)
  }

  cancel() {
    this.epoch++
    clearTimeout(this.timer)
    this.timer=undefined
    this.wake?.()
    this.wake=undefined
    this.unsubscribe()
    this.recording=false
    this.finishing=false
    this.drain=undefined
    if (this.streaming) {
      this.streaming=false
      void this.api.stopStream().catch(()=>{})
    }
    if (this.client && this.dictationId) {
      const client=this.client
      const id=this.dictationId
      this.client=undefined
      this.dictationId=''
      void client.dictationCancel(id).catch(()=>{})
    } else {
      this.client=undefined
      this.dictationId=''
    }
  }
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { Pcm16 } from '../src/audio.ts'
import { SpeechCapture } from '../src/speech.ts'

const model={id:'whisper-large-v3-turbo',provider:'local',status:'ready'}
const models={enabled:true,selectedModelId:model.id,models:[model]}
const beam={kind:'glasses',sourceId:'g1',channelId:'microphone.beam',label:'beam',provenance:'real',format:'pcm16',sampleRate:48000,channels:2}
const rawMic={kind:'glasses',sourceId:'g0',channelId:'microphone',label:'mic',provenance:'real',format:'pcm16',sampleRate:48000,channels:1}
const simMic={...beam,sourceId:'sim',provenance:'simulator'}
const phoneMic={...beam,kind:'phone',sourceId:'p0'}
const next=()=>new Promise(resolve=>setImmediate(resolve))

function tone(hz:number,samples=960,channels=2) {
  const b=Buffer.alloc(samples*channels*2)
  for (let i=0;i<samples;i++) for (let ch=0;ch<channels;ch++) {
    b.writeInt16LE(Math.round(20000*Math.sin(2*Math.PI*hz*i/48000)),(i*channels+ch)*2)
  }
  return b
}

function fixture(maxMs=300000,retryMs=0) {
  const states:Array<[string,string|undefined,string|undefined]>=[]
  const off:string[]=[]
  const rpcCalls:Array<{method:string,args:any[]}>=[]
  let onData:any, onError:any, onSourceChanged:any
  let startOptions:any, stopCount=0, startCount=0
  const rpc={
    speechModels:async()=>{rpcCalls.push({method:'models',args:[]});return models},
    dictationStart:async(dictationId:string,modelId:string)=>{
      rpcCalls.push({method:'start',args:[dictationId,modelId]})
      return {dictationId,modelId}
    },
    dictationChunk:async(dictationId:string,seq:number,audioBase64:string)=>{
      rpcCalls.push({method:'chunk',args:[dictationId,seq,audioBase64]})
      return {dictationId}
    },
    dictationFinish:async(dictationId:string)=>{
      rpcCalls.push({method:'finish',args:[dictationId]})
      return {dictationId,text:' 整段 123。 '}
    },
    dictationCancel:async(dictationId:string)=>{
      rpcCalls.push({method:'cancel',args:[dictationId]})
      return {ok:true}
    }
  }
  let activeRpc:typeof rpc | undefined=rpc
  const api:any={
    capabilities:async()=>({available:true,binaryFrames:false,provenance:'real',sources:[rawMic,beam]}),
    sources:async()=>[simMic,phoneMic,rawMic,beam],
    onData:(fn:any)=>{onData=fn;return ()=>off.push('data')},
    onError:(fn:any)=>{onError=fn;return ()=>off.push('error')},
    onSourceChanged:(fn:any)=>{onSourceChanged=fn;return ()=>off.push('source')},
    startStream:async(opts:any)=>{
      startCount++
      startOptions=opts
      return {delivery:'json',deliveryFailed:false,streaming:true,mode:'independent',onSourceLoss:'stopAll',epoch:7,active:opts.sources,dropped:[],terminal:null}
    },
    stopStream:async()=>{
      stopCount++
      return {delivery:'json',deliveryFailed:false,streaming:false,mode:null,onSourceLoss:null,epoch:7,active:[],terminal:{reason:'applicationStopped',active:[]}}
    }
  }
  const speech=new SpeechCapture(api,()=>activeRpc,(state,text,code)=>states.push([state,text,code]),maxMs,retryMs)
  const sendFrame=(sequence:number,samples=960,epoch=7,src=beam)=>
    onData({...src,epoch,sequence,sampleOffset:0,timestampMicros:0,bytes:Array.from(tone(1000,samples,src.channels))})
  return {
    speech,states,api,rpc,rpcCalls,off,sendFrame,
    setRpc:(value:any)=>{activeRpc=value},
    emitError:(err:any)=>onError(err),
    emitChange:(change:any)=>onSourceChanged(change),
    get startOptions(){return startOptions},
    get startCount(){return startCount},
    get stopCount(){return stopCount}
  }
}

test('T07 48kHz stereo resampler produces ordered 16kHz mono chunks, low-passes and passes 16kHz mono through',()=>{
  const b=tone(900,49002,2)
  const run=(size:number)=>{
    const chunks:Uint8Array[]=[]
    const pcm=new Pcm16(48000,2,c=>chunks.push(c))
    for(let i=0;i<b.length;i+=size) pcm.write(b.subarray(i,i+size))
    pcm.finish()
    return Buffer.concat(chunks)
  }
  const full=run(b.length)
  assert.deepEqual(run(484),full)
  assert.equal(full.length,32668)
  const highChunks:Uint8Array[]=[]
  const lp=new Pcm16(48000,2,c=>highChunks.push(c))
  lp.write(tone(12500,48000,2));lp.finish()
  const high=Buffer.concat(highChunks)
  for(let i=80;i<high.length-80;i+=2) assert.ok(Math.abs(high.readInt16LE(i))<30)
  const raw=tone(1000,300,1)
  let mono:Uint8Array|undefined
  const pass=new Pcm16(16000,1,c=>{mono=c})
  pass.write(raw);pass.finish()
  assert.deepEqual(Buffer.from(mono!),raw)
})

test('T07 asymmetric stereo downmix preserves dominant channel level without clipping or NaN',()=>{
  const samples=24000
  const make=(leftAmp:number,rightAmp:number)=>{
    const b=Buffer.alloc(samples*4)
    for (let i=0;i<samples;i++) {
      const s=Math.sin(2*Math.PI*1000*i/48000)
      b.writeInt16LE(Math.round(leftAmp*s),i*4)
      b.writeInt16LE(Math.round(rightAmp*s),i*4+2)
    }
    return b
  }
  const rms=(pcm:Buffer)=>{
    let sum=0, count=0
    for (let i=400;i<pcm.length-400;i+=2) { const v=pcm.readInt16LE(i); sum+=v*v; count++ }
    return Math.sqrt(sum/count)
  }
  const run=(input:Buffer)=>{
    const chunks:Uint8Array[]=[]
    const p=new Pcm16(48000,2,c=>chunks.push(c))
    for (let i=0;i<input.length;i+=3840) p.write(input.subarray(i,i+3840))
    p.finish()
    return Buffer.concat(chunks)
  }
  const balanced=run(make(20000,20000))
  const leftOnly=run(make(20000,240))
  const rightOnly=run(make(0,20000))
  const silent=run(make(0,0))
  const ref=rms(balanced)
  assert.ok(20*Math.log10(rms(leftOnly)/ref)>-0.3,'left-dominant should avoid -6 dB loss')
  assert.ok(20*Math.log10(rms(rightOnly)/ref)>-0.1,'right-dominant should avoid -6 dB loss')
  assert.equal(rms(silent),0)
  const loud=run(make(30000,30000))
  assert.ok(rms(loud)>rms(balanced)*1.45 && rms(loud)<rms(balanced)*1.55)
})

test('T07 prefers real glasses microphone.beam with JSON delivery and ignores simulator or phone sources',async()=>{
  const f=fixture()
  await f.speech.start()
  assert.equal(f.startOptions.delivery,'json')
  assert.deepEqual(f.startOptions.sources,[beam])
  assert.equal(f.states.at(-1)?.[0],'recording')
  f.speech.cancel()
  assert.equal(f.stopCount,1)
})

test('T07 blocks start before opening mic when Orca offline, model invalid, or glasses mic missing',async()=>{
  const cases:[string, (f:ReturnType<typeof fixture>)=>void, string][]=[
    ['offline',f=>f.setRpc(undefined),'ORCA_OFFLINE'],
    ['audio off',f=>{f.api.capabilities=async()=>({available:false,sources:[]})},'AUDIO_UNAVAILABLE'],
    ['phone/sim only',f=>{f.api.sources=async()=>[simMic,phoneMic]},'SOURCE_UNAVAILABLE'],
    ['disabled',f=>{f.rpc.speechModels=async()=>({...models,enabled:false})},'DICTATION_DISABLED'],
    ['cloud model',f=>{f.rpc.speechModels=async()=>({...models,models:[{...model,provider:'openai'}]})},'LOCAL_MODEL_REQUIRED'],
    ['not ready',f=>{f.rpc.speechModels=async()=>({...models,models:[{...model,status:'loading'}]})},'MODEL_NOT_READY'],
  ]
  for (const [,setup,expected] of cases) {
    const f=fixture()
    setup(f)
    await f.speech.start()
    assert.equal(f.startCount,0)
    assert.deepEqual(f.states.at(-1),['unavailable',undefined,expected])
  }
})

test('T07 manual finish releases mic before waiting for finish, drains tail once and ignores duplicate finish',async()=>{
  const f=fixture()
  let micStoppedBeforeFinish=false
  let listenersActiveDuringStop=false
  const origStop=f.api.stopStream
  f.api.stopStream=async()=>{
    listenersActiveDuringStop=f.off.length===0
    f.emitChange({epoch:7,active:[],stopped:true})
    return origStop()
  }
  const origFinish=f.rpc.dictationFinish
  f.rpc.dictationFinish=async id=>{
    micStoppedBeforeFinish=f.stopCount===1
    return origFinish(id)
  }
  await f.speech.start()
  for (let i=0;i<15;i++) f.sendFrame(i)
  await Promise.all([f.speech.finish(),f.speech.finish()])
  assert.equal(listenersActiveDuringStop,true)
  assert.equal(micStoppedBeforeFinish,true)
  assert.equal(f.stopCount,1)
  assert.equal(f.off.length,3)
  assert.equal(f.rpcCalls.filter(c=>c.method==='finish').length,1)
  const chunks=f.rpcCalls.filter(c=>c.method==='chunk')
  assert.equal(chunks.length,2)
  assert.deepEqual(chunks.map(c=>c.args[1]),[0,1])
  assert.deepEqual(f.states.at(-1),['final','整段 123。',undefined])
})

test('T07 default recording continues past 15s/60s until manual finish and auto-stops at 5-minute safety cap',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f=fixture()
  let stoppedAtFinish=false
  const origFinish=f.rpc.dictationFinish
  f.rpc.dictationFinish=async id=>{stoppedAtFinish=f.stopCount===1;return origFinish(id)}
  await f.speech.start()
  f.sendFrame(0)
  t.mock.timers.tick(60000)
  await next()
  assert.equal(f.states.at(-1)?.[0],'recording')
  assert.equal(f.rpcCalls.filter(c=>c.method==='finish').length,0)
  t.mock.timers.tick(240000)
  await next();await next();await next()
  assert.equal(stoppedAtFinish,true)
  assert.equal(f.rpcCalls.filter(c=>c.method==='finish').length,1)
  assert.deepEqual(f.states.at(-1),['final','整段 123。',undefined])
})

test('T07 empty capture or blank transcript cancels cleanly without becoming a draft',async()=>{
  const emptyCap=fixture()
  await emptyCap.speech.start()
  await emptyCap.speech.finish()
  assert.equal(emptyCap.rpcCalls.filter(c=>c.method==='finish').length,0)
  assert.equal(emptyCap.rpcCalls.filter(c=>c.method==='cancel').length,1)
  assert.deepEqual(emptyCap.states.at(-1),['empty',undefined,undefined])

  const blank=fixture()
  blank.rpc.dictationFinish=async id=>({dictationId:id,text:'   '})
  await blank.speech.start()
  blank.sendFrame(0)
  await blank.speech.finish()
  assert.deepEqual(blank.states.at(-1),['empty',undefined,undefined])
})

test('T07 BLE frame gaps continue cleanly, mid-stream loss salvages uploaded speech, and chunk errors retry once before failing',async()=>{
  const gap=fixture()
  await gap.speech.start()
  gap.sendFrame(0);gap.sendFrame(2)
  assert.equal(gap.stopCount,0)
  assert.equal(gap.states.at(-1)?.[0],'recording')
  await gap.speech.finish()
  assert.deepEqual(gap.states.at(-1),['final','整段 123。',undefined])

  const lostEarly=fixture()
  await lostEarly.speech.start()
  lostEarly.emitChange({epoch:7,active:[],stopped:true})
  assert.equal(lostEarly.stopCount,1)
  assert.deepEqual(lostEarly.states.at(-1),['unavailable',undefined,'SOURCE_UNAVAILABLE'])

  const lostMid=fixture()
  await lostMid.speech.start()
  for (let i=0;i<15;i++) lostMid.sendFrame(i)
  await next()
  lostMid.emitChange({epoch:7,active:[],stopped:true})
  await next();await next();await next()
  assert.equal(lostMid.stopCount,1)
  assert.equal(lostMid.rpcCalls.filter(c=>c.method==='finish').length,1)
  assert.deepEqual(lostMid.states.at(-1),['final','整段 123。',undefined])

  const chunkRetry=fixture()
  let firstFail=true
  const origChunk=chunkRetry.rpc.dictationChunk
  chunkRetry.rpc.dictationChunk=async(id,seq,b64)=>{
    if (firstFail) { firstFail=false; throw Error('transient') }
    return origChunk(id,seq,b64)
  }
  await chunkRetry.speech.start()
  for (let i=0;i<15;i++) chunkRetry.sendFrame(i)
  await next();await next()
  await chunkRetry.speech.finish()
  assert.deepEqual(chunkRetry.states.at(-1),['final','整段 123。',undefined])

  const chunkFail=fixture()
  chunkFail.rpc.dictationChunk=async()=>{throw {data:{code:'UNAVAILABLE'},message:'sensitive payload'}}
  await chunkFail.speech.start()
  for(let i=0;i<15;i++) chunkFail.sendFrame(i)
  await next();await next();await next()
  assert.deepEqual(chunkFail.states.at(-1),['unavailable',undefined,'UNAVAILABLE'])
  assert.equal(JSON.stringify(chunkFail.states).includes('sensitive'),false)
  assert.equal(chunkFail.rpcCalls.filter(c=>c.method==='finish').length,0)

  const timeout=fixture()
  timeout.rpc.dictationFinish=async()=>{throw Error('speech.dictation.finish timeout sensitive')}
  await timeout.speech.start()
  timeout.sendFrame(0)
  await timeout.speech.finish()
  assert.deepEqual(timeout.states.at(-1),['unavailable',undefined,'TIMEOUT'])
  assert.equal(JSON.stringify(timeout.states).includes('sensitive'),false)
})

test('T17 cancellation during startStream or dictationFinish releases resources and discards late final',async()=>{
  const duringStart=fixture()
  const origStart=duringStart.api.startStream
  duringStart.api.startStream=async(opts:any)=>{
    duringStart.speech.cancel()
    return origStart(opts)
  }
  await duringStart.speech.start()
  assert.equal(duringStart.stopCount,1)
  assert.equal(duringStart.rpcCalls.filter(c=>c.method==='cancel').length,1)
  assert.deepEqual(duringStart.states,[['starting',undefined,undefined]])

  const duringFinish=fixture()
  let resolveFinish!:()=>void
  duringFinish.rpc.dictationFinish=id=>new Promise(resolve=>{
    resolveFinish=()=>resolve({dictationId:id,text:'迟到终稿'})
  })
  await duringFinish.speech.start()
  duringFinish.sendFrame(0)
  const finishing=duringFinish.speech.finish()
  await next();await next()
  duringFinish.speech.cancel()
  resolveFinish()
  await finishing
  assert.equal(duringFinish.states.some(([s])=>s==='final'),false)
  assert.equal(duringFinish.rpcCalls.filter(c=>c.method==='cancel').length,1)
})

test('T07 startup UNAVAILABLE before first uploaded chunk retries once after backoff, never twice or after upload',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const f1=fixture(15000,300)
  let calls=0
  const origStart=f1.api.startStream
  f1.api.startStream=async(opts:any)=>{
    if (++calls===1) throw {code:'UNAVAILABLE'}
    return origStart(opts)
  }
  const starting=f1.speech.start()
  await next();await next();await next()
  assert.equal(f1.states.at(-1)?.[0],'starting')
  t.mock.timers.tick(300)
  await starting
  assert.equal(f1.startCount,1)
  assert.equal(f1.states.at(-1)?.[0],'recording')
  f1.sendFrame(0)
  await f1.speech.finish()
  assert.deepEqual(f1.states.at(-1),['final','整段 123。',undefined])

  const f2=fixture(15000,300)
  await f2.speech.start()
  for (let i=0;i<6;i++) f2.sendFrame(i)
  f2.emitError({code:'UNAVAILABLE'})
  await next();await next()
  assert.equal(f2.states.at(-1)?.[0],'starting')
  t.mock.timers.tick(300)
  await next();await next();await next()
  assert.equal(f2.states.at(-1)?.[0],'recording')
  assert.equal(f2.startCount,2)
  f2.emitError({code:'UNAVAILABLE'})
  assert.deepEqual(f2.states.at(-1),['unavailable',undefined,'UNAVAILABLE'])

  const f3=fixture(15000,300)
  await f3.speech.start()
  for (let i=0;i<15;i++) f3.sendFrame(i)
  await next()
  f3.emitError({code:'UNAVAILABLE'})
  await next();await next();await next()
  assert.deepEqual(f3.states.at(-1),['final','整段 123。',undefined])
  assert.equal(f3.startCount,1)

  const f4=fixture(15000,300)
  f4.api.startStream=async()=>{throw {code:'UNAVAILABLE'}}
  const pending=f4.speech.start()
  await next();await next();await next()
  f4.speech.cancel()
  t.mock.timers.tick(300)
  await pending
  assert.equal(f4.startCount,0)
  assert.equal(f4.rpcCalls.filter(c=>c.method==='cancel').length,1)
})

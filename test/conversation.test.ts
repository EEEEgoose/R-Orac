import test from 'node:test'
import assert from 'node:assert/strict'
import { Home } from '../src/home.ts'
import { Conversation, paginate, actionsFor } from '../src/conversation.ts'

const next=()=>new Promise(resolve=>setImmediate(resolve))
const bot={id:'a',chatSessionId:'chat'}
const cursor={epoch:'e',sequence:0}
const page={sessionId:'chat',liveCursor:cursor,items:[],submissions:[],removedItemIds:[],fence:3}
const width=ch=>ch==='A'?10:20
const long='第一段 🐋\n'+'中A'.repeat(240)+'最后一行。'

function fixture() {
  let dialog,receive,seq=0,onData,onError,onChange
  const sent=[]
  const source={kind:'glasses',sourceId:'g1',channelId:'microphone.beam',label:'beam',provenance:'real',format:'pcm16',sampleRate:48000,channels:2}
  const home=new Home(()=>dialog.sync('Ray bot',home.ready?'已就绪':'正在连接'))
  const api={
    capabilities:async()=>({available:true,binaryFrames:false,provenance:'real',sources:[source]}),
    sources:async()=>[source],
    onData:fn=>{onData=fn;return ()=>{}},
    onError:fn=>{onError=fn;return ()=>{}},
    onSourceChanged:fn=>{onChange=fn;return ()=>{}},
    startStream:async()=>({delivery:'json',deliveryFailed:false,streaming:true,mode:'independent',onSourceLoss:'stopAll',epoch:1,active:[source],dropped:[],terminal:null}),
    stopStream:async()=>({delivery:'json',deliveryFailed:false,streaming:false,mode:null,onSourceLoss:null,epoch:1,active:[],terminal:{reason:'applicationStopped',active:[]}})
  }
  const session={
    watch:(_id,_cursor,fn)=>{receive=fn},unwatch:()=>{},
    bots:async()=>[bot],checkHome:async()=>page,operationId:()=> 'id',
    send:async(...args)=>{
      sent.push(args)
      return {ok:true,value:{submission:{clientMessageId:'id',providerItemId:'user',dispatchState:'accepted'}}}
    },
    speechModels:async()=>({enabled:true,selectedModelId:'whisper-large-v3-turbo',models:[{id:'whisper-large-v3-turbo',provider:'local',status:'ready'}]}),
    dictationStart:async(dictationId,modelId)=>({dictationId,modelId}),
    dictationChunk:async(dictationId)=>({dictationId}),
    dictationFinish:async(dictationId)=>({dictationId,text:long}),
    dictationCancel:async()=>({ok:true})
  }
  dialog=new Conversation(home,api,width,()=>{})
  dialog.show(true)
  home.follow(session,bot,page,'host')
  dialog.sync('Ray bot','正在订阅')
  function batch(items=[]){
    receive({type:'batch',sessionId:'chat',batch:{...page,cursor:{...cursor,sequence:++seq},items}})
  }
  function reply(text,userItemId='other') {
    const turnItemId='turn'+seq
    batch([
      {itemId:turnItemId,sequence:seq,revision:1,body:{kind:'turn',state:'completed',userItemId}},
      {itemId:'item'+seq,sequence:seq,revision:1,turnScope:{turnItemId},
       body:{kind:'message',role:'assistant',blocks:[{type:'text',text}]}}
    ])
  }
  function speak(sequence=0) {
    onData?.({...source,epoch:1,sequence,sampleOffset:0,timestampMicros:0,bytes:new Array(3840).fill(1)})
  }
  batch()
  return {dialog,home,reply,sent,api,session,speak,
    emitError:e=>onError?.(e),emitChange:c=>onChange?.(c)}
}

test('T08 mixed width pages keep all graphemes, punctuation and blank lines',()=>{
  const text='a\n\nb\n'+long
  const pages=paginate(text,width)
  assert.equal(pages.join('').replaceAll('\n',''),text.replaceAll('\n',''))
  assert.ok(pages[0].startsWith('a\n\nb\n第一段 🐋\n'))
  assert.equal(pages[0].split('\n').length,5)
  for(const p of pages) {
    assert.ok(p.split('\n').length<=5)
    for(const line of p.split('\n')) assert.ok(Array.from(line).reduce((w,ch)=>w+width(ch),0)<=488)
  }
  for(const n of [1,2,4,131]) for(let i=0;i<n;i++) {
    const actions=actionsFor(true,i,n)
    assert.equal(actions[0],'取消')
    assert.equal(actions.includes('发送'),i===n-1)
    assert.ok(actions.length<=3)
    assert.equal(actionsFor(false,i,n).includes('追问'),i===n-1)
  }
})

test('T08/T09 first input wakes only, long drafts send once after last page and only linked answer auto-opens',async()=>{
  const {dialog:d,sent,reply,speak}=fixture()
  d.wake()
  assert.deepEqual(d.frame.actions,['语音','收起'])
  d.act('语音');await next();await next()
  speak(0)
  d.act('说完了');await next();await next();await next()
  assert.equal(d.frame.screen,'confirm')
  d.act('发送')
  assert.equal(sent.length,0)
  const draft=d.frame
  reply('external')
  assert.equal(d.frame,draft)
  while(d.frame.actions.includes('下一页')) d.act('下一页')
  d.act('发送');d.act('发送')
  await next()
  assert.deepEqual(sent,[['chat',3,'id',long]])
  assert.equal(d.frame.screen,'wait')
  reply('unrelated')
  assert.equal(d.frame.screen,'wait')
  reply('linked','user')
  assert.equal(d.frame.screen,'read')
  assert.equal(d.frame.detail,'linked')
  d.show(false)
})

test('T13 notice coalesces for four seconds, does not steal focus or change frozen reading',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {dialog:d,reply}=fixture()
  reply('one')
  assert.equal(d.frame.screen,'notice')
  t.mock.timers.tick(2500)
  reply('two')
  t.mock.timers.tick(3999)
  assert.equal(d.frame.screen,'notice')
  t.mock.timers.tick(1)
  assert.equal(d.frame.screen,'off')
  reply('three')
  d.act('查看')
  reply('four')
  assert.equal(d.frame.detail,'three')
  d.act('追问')
  await next()
  reply('five')
  assert.equal(d.frame.screen,'voice')
  d.act('取消')
  assert.equal(d.frame.detail,'three')
  d.act('返回')
  assert.equal(d.frame.detail,'有新回复')
  d.act('最近回复')
  assert.equal(d.frame.detail,'five')
})

test('T17 hide while recording or checking, switch assistants while previewing',async()=>{
  const {dialog:d,home,reply,sent,speak}=fixture()
  d.wake();d.act('语音');d.show(false)
  await next()
  reply('hidden')
  d.show(true)
  assert.equal(d.frame.screen,'off')
  d.wake();d.act('语音');await next();await next();speak(0);d.act('说完了');await next();await next();await next()
  assert.equal(home.draft,long)
  home.stop()
  d.sync('','请在手机选择助手')
  assert.equal(d.frame.screen,'error')
  assert.equal(home.draft,'')
  d.act('发送')
  assert.equal(sent.length,0)
  d.show(false)
})

test('T07 glasses audioCapture + Orca local dictation keeps recording controls and surfaces sanitized errors',async()=>{
  const {dialog:d,sent,emitError,session,speak}=fixture()
  d.wake()
  d.act('语音')
  await next();await next()
  assert.equal(d.frame.title,'眼镜正在听…')
  assert.deepEqual(d.frame.actions,['说完了','取消'])
  emitError({code:'AUDIO_ERROR',message:'capture failed'})
  assert.equal(d.frame.detail,'onError(beam,0) · AUDIO_ERROR')
  assert.equal(d.frame.title,'音频采集失败')
  assert.deepEqual(d.frame.actions,['重试','返回'])
  assert.equal(sent.length,0)

  session.speechModels=async()=>({enabled:false,models:[]})
  d.act('重试')
  await next();await next()
  assert.equal(d.frame.title,'请在电脑开启听写')
  assert.equal(d.frame.detail,'models · DICTATION_DISABLED')
  assert.deepEqual(d.frame.actions,['重试','返回'])
  d.act('返回')
  assert.equal(d.frame.screen,'home')
  d.show(false)
})

test('T08/T09 default selected actions, direct confirm, continuous wrap-around, and sync focus retention',async()=>{
  const {dialog:d,reply,sent,speak}=fixture()
  d.confirm()
  assert.equal(d.frame.screen,'off')
  d.wake()
  assert.equal(d.frame.screen,'home')
  assert.equal(d.frame.actions[d.frame.selected],'语音')

  d.move(-1)
  assert.equal(d.frame.actions[d.frame.selected],'收起')
  d.sync('Ray bot','已就绪')
  assert.equal(d.frame.actions[d.frame.selected],'收起')
  d.move(1)
  assert.equal(d.frame.actions[d.frame.selected],'语音')

  d.confirm();await next();await next()
  assert.equal(d.frame.screen,'voice')
  assert.equal(d.frame.actions[d.frame.selected],'说完了')
  speak(0)
  d.confirm();await next();await next();await next()
  assert.equal(d.frame.screen,'confirm')
  assert.equal(d.frame.actions[d.frame.selected],'下一页')
  while (d.frame.actions.includes('下一页')) {
    assert.equal(d.frame.actions[d.frame.selected],'下一页')
    d.confirm()
  }
  assert.equal(d.frame.actions[d.frame.selected],'发送')
  d.move(1)
  assert.equal(d.frame.actions[d.frame.selected],'取消')
  d.move(-1)
  assert.equal(d.frame.actions[d.frame.selected],'发送')
  d.confirm();await next()
  assert.equal(sent.length,1)
  reply('短回复','user')
  assert.equal(d.frame.screen,'read')
  assert.equal(d.frame.actions[d.frame.selected],'返回')
  d.confirm()
  assert.equal(d.frame.screen,'home')
  d.show(false)
})

test('T14/T17 standby timeout auto-hides idle screens, resets on activity, never interrupts voice or wait, and 0 disables standby',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const {dialog:d,speak}=fixture()
  d.wake()
  assert.equal(d.frame.screen,'home')
  t.mock.timers.tick(20000)
  d.activity()
  t.mock.timers.tick(20000)
  assert.equal(d.frame.screen,'home')
  t.mock.timers.tick(10000)
  assert.equal(d.frame.screen,'off')

  d.setStandby(15)
  d.wake()
  t.mock.timers.tick(14000)
  assert.equal(d.frame.screen,'home')
  t.mock.timers.tick(1000)
  assert.equal(d.frame.screen,'off')

  d.setStandby(60)
  d.wake()
  t.mock.timers.tick(59000)
  assert.equal(d.frame.screen,'home')
  t.mock.timers.tick(1000)
  assert.equal(d.frame.screen,'off')

  d.setStandby(30)
  d.wake()
  d.act('语音');await next();await next()
  assert.equal(d.frame.screen,'voice')
  speak(0)
  t.mock.timers.tick(10000)
  assert.equal(d.frame.screen,'voice')
  d.act('取消')
  assert.equal(d.frame.screen,'home')

  d.setStandby(0)
  t.mock.timers.tick(120000)
  assert.equal(d.frame.screen,'home')
  d.act('收起')
  assert.equal(d.frame.screen,'off')
  d.sync('Ray bot','已就绪')
  assert.equal(d.frame.screen,'off')
  d.show(false);d.show(true)
  assert.equal(d.frame.screen,'home')
})

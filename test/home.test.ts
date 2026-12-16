import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { sha256 as nobleSha256 } from '@noble/hashes/sha256'
import { hkdf as nobleHkdf } from '@noble/hashes/hkdf'
import { sha256 as nativeSha256, hkdf as nativeHkdf } from '../transport/hash.ts'
import { Home } from '../src/home.ts'
import { message, operationId } from '../transport/send.ts'

const bot={id:'b',chatSessionId:'s'}
const cursor=(sequence:number)=>({epoch:'e',sequence})
const base={sessionId:'s',liveCursor:cursor(0),fence:2,items:[],submissions:[],removedItemIds:[]}
const accepted={clientMessageId:'op',dispatchState:'accepted',providerItemId:'u'}
function reply(id:string,sequence:number,text:string,revision=1) {
  return {itemId:id,revision,sequence,turnScope:{turnItemId:'t'+id},
    body:{kind:'message',role:'assistant',blocks:[{type:'text',text}]}}
}
function turn(id:string,state='completed',userItemId='u') {
  return {itemId:'t'+id,sequence:1,revision:state==='running'?1:2,body:{kind:'turn',state,userItemId}}
}
function fixture(page:any=base) {
  const h=new Home(()=>{})
  const f={sent:[] as unknown[],stops:0,reconnect:0,events:[] as Function[],page,bot:{...bot}}
  const s={
    bots:async()=>[f.bot],checkHome:async()=>f.page,
    watch:(_id,_cursor,receive)=>f.events.push(receive),
    unwatch:()=>f.stops++,reconnect:()=>f.reconnect++,operationId:()=> 'op',
    send:async(...args)=>{f.sent.push(args);return {ok:true,value:{submission:accepted}}}
  }
  function batch(seq:number,items:any[],submissions:any[]=[]){
    f.events.at(-1)!({sessionId:'s',type:'batch',batch:{cursor:cursor(seq),items,removedItemIds:[],submissions}})
  }
  h.follow(s,bot,page,'host')
  assert.equal(h.ready,false)
  batch(0,[])
  return {s,h,f,batch}
}

test('T01 native node:crypto sha256 and hkdf match @noble/hashes bit-for-bit',()=>{
  const data=new TextEncoder().encode('orca-mobile-e2ee/v2/test')
  assert.deepEqual(nativeSha256(data),nobleSha256(data))
  const ikm=new Uint8Array(32).fill(7), salt=new Uint8Array(32).fill(9), info=new TextEncoder().encode('session-info')
  assert.deepEqual(nativeHkdf(nativeSha256,ikm,salt,info,96),nobleHkdf(nobleSha256,ikm,salt,info,96))
})

test('T09 operation and fingerprint match the canonical wire message, even with quotes and Unicode',()=>{
  const id=operationId()
  assert.match(id,/^\d{13}-[a-f0-9]{32}$/)
  assert.notEqual(id,operationId())
  const text=' 你好 "ok"\n'
  const payload=message('s',2,id,text)
  const input=JSON.stringify({fields:{body:{blocks:[{text,type:'text'}],kind:'message',role:'user'}},method:'agentSession.send',sessionId:'s'})
  assert.equal(payload.envelope.payloadFingerprint,createHash('sha256').update(input).digest('hex'))
  assert.equal(payload.body.blocks[0].text,text)
})
test('T09 preview cancellation and repeated confirmation, explicit reply attribution',async()=>{
  const {f,h,batch}=fixture()
  h.prepare('cancel');h.cancel();await h.confirm()
  assert.equal(f.sent.length,0)
  h.prepare(' hello ')
  await Promise.all([h.confirm(),h.confirm()])
  assert.deepEqual(f.sent,[['s',2,'op',' hello ']])
  assert.equal(h.delivery,'accepted')
  batch(2,[turn('x','completed','other'),reply('x',2,'unrelated')])
  assert.equal(h.delivery,'accepted')
  batch(3,[turn('y'),reply('y',3,'ok')])
  assert.equal(h.delivery,'answered')
})
test('T10 refusal, replaced home and fence prevent stale sends',async()=>{
  for (const change of ['home','fence','refusal']) {
    const {h,f,s}=fixture()
    h.prepare('x')
    if (change==='home') f.bot.chatSessionId='new'
    if (change==='fence') f.page={...base,fence:3}
    if (change==='refusal') s.send=async()=>({ok:false,refusal:{code:'denied'}})
    await h.confirm()
    assert.equal(h.delivery,change==='refusal'?'rejected':'changed')
    assert.equal(f.sent.length,0)
  }
})
test('T10 timeout checks submission identity and never retries',async()=>{
  const {h,f,s}=fixture()
  s.send=async()=>{f.sent.push('attempt');throw Error('timeout')}
  h.prepare('x');await h.confirm()
  assert.equal(h.delivery,'unknown')
  h.prepare('x');await h.confirm()
  assert.equal(f.sent.length,1)
  f.page={...base,submissions:[accepted]}
  await h.reconcile()
  assert.equal(h.delivery,'accepted')
})
test('T11/12 partial, repeated, missing, completed and same-text rows',()=>{
  const {h,batch,f}=fixture()
  batch(1,[turn('a','running'),reply('a',1,'你')])
  const delta={...reply('a',1,'',2),textAppend:{from:1,text:'好'}}
  batch(2,[delta]);batch(2,[delta])
  assert.equal(h.latest,undefined)
  batch(3,[turn('a')]);batch(3,[turn('a')])
  assert.equal(h.latest?.text,'你好')
  assert.equal(h.notifications,1)
  batch(4,[turn('b'),reply('b',4,'你好')])
  assert.equal(h.notifications,2)
  batch(5,[{...reply('b',4,'',3),textAppend:{from:9,text:'!'}}])
  assert.equal(f.reconnect,1)
  assert.equal(h.ready,false)
})
test('T12/13 baseline, hidden replies, reconnect and old listeners never replay alerts',()=>{
  const page={...base,items:[turn('a'),reply('a',1,'past')]}
  const {h,batch,s,f}=fixture(page)
  assert.equal(h.latest?.text,'past')
  h.show(false)
  batch(2,[turn('b'),reply('b',2,'hidden')])
  h.show(true)
  assert.equal(h.latest?.text,'hidden')
  h.prepare('x')
  h.stop();h.follow(s,bot,page,'host')
  batch(0,[])
  f.events[0]({type:'batch',sessionId:'s',batch:{cursor:cursor(5),items:[turn('c'),reply('c',5,'old')],submissions:[],removedItemIds:[]}})
  assert.equal(h.draft,'')
  assert.equal(h.latest?.text,'past')
  assert.equal(h.notifications,0)
  assert.equal(f.stops,1)
})

test('T06/T11 changing assistants drops the old confirmation, subscription and late responses',async()=>{
  const {h,s,f,batch}=fixture()
  batch(1,[turn('old'),reply('old',1,'old')])
  h.prepare('only for the first assistant')
  const next={id:'ray',chatSessionId:'second'}
  h.follow(s,next,{...base,sessionId:'second'},'host')
  assert.equal(f.stops,1)
  assert.equal(h.latest,undefined)
  assert.equal(h.notifications,0)
  assert.equal(h.ready,false)
  const event=(sessionId,seq,items)=>({sessionId,type:'batch',batch:{cursor:cursor(seq),items,submissions:[],removedItemIds:[]}})
  f.events[1](event('second',0,[]))
  await h.confirm()
  assert.equal(f.sent.length,0)
  f.events[0](event('s',2,[turn('late'),reply('late',2,'late')]))
  assert.equal(h.latest,undefined)
  f.events[1](event('second',1,[turn('new'),reply('new',1,'new')]))
  assert.equal(h.latest?.text,'new')
  assert.equal(h.notifications,1)
})

test('T10 a steered follow-up is acknowledged by its own submission and answered turn',async()=>{
  const {h,s,batch}=fixture()
  s.send=async()=>{throw Error('timeout')}
  h.prepare('follow-up')
  await h.confirm()
  assert.equal(h.delivery,'unknown')
  batch(1,[turn('q','running','first')],[{...accepted,answeredInTurn:{turnItemId:'tq'}}])
  assert.equal(h.delivery,'accepted')
  batch(2,[turn('q','completed','first'),reply('q',2,'answer')])
  assert.equal(h.delivery,'answered')
})

test('T10 the RPC receipt identifies its own submission even when the host assigns a message ID',async()=>{
  const {h,s,batch}=fixture()
  const submission={...accepted,clientMessageId:'host-row'}
  s.send=async()=>({ok:true,value:{clientMessageId:'host-row',submission}})
  h.prepare('first')
  await h.confirm()
  assert.equal(h.delivery,'accepted')
  batch(2,[turn('x'),reply('x',2,'answer')])
  assert.equal(h.delivery,'answered')
})
test('T09/T17 an old draft cannot send after hiding during preflight',async()=>{
  const {h,f}=fixture()
  h.prepare('abc')
  const sending=h.confirm()
  h.cancel()
  await sending
  assert.equal(f.sent.length,0)
})
test('T10 after disconnect, reconcile the existing operation without dispatching it again',async()=>{
  const {h,f,s,batch}=fixture()
  let resolve
  s.send=()=>new Promise(r=>{resolve=r})
  h.prepare('test')
  const sending=h.confirm()
  await new Promise(r=>setImmediate(r))
  h.stop()
  h.follow(s,bot,{...base,submissions:[accepted]},'host')
  batch(0,[])
  resolve({ok:false,refusal:{code:'denied'}})
  await sending
  assert.equal(h.delivery,'accepted')
  assert.equal(f.events.length,2)
})

test('T10 a late RPC receipt cannot overwrite a follow-up accepted via the live journal',async()=>{
  const {f,h,s,batch}=fixture()
  let resolve
  let op='first'
  s.operationId=()=>op
  s.send=()=>new Promise(r=>{resolve=r})
  h.prepare('one')
  const sending=h.confirm()
  await new Promise(r=>setImmediate(r))
  const first={...accepted,clientMessageId:'first'}
  batch(1,[],[first])
  op='next'
  s.send=async()=>({ok:true,value:{submission:{...accepted,clientMessageId:'next',providerItemId:'second'}}})
  h.prepare('two')
  await h.confirm()
  resolve({ok:true,value:{clientMessageId:'first',submission:first}})
  await sending
  batch(2,[turn('z','completed','second'),reply('z',2,'second reply')])
  assert.equal(h.delivery,'answered')
})

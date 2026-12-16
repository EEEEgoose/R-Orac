import test from 'node:test'
import assert from 'node:assert/strict'
import { OrcaSession, credentialKey } from '../src/session.ts'

const host='192.0.2.44'
const identity={v:1,endpoint:'ws://'+host+':6768/',hostPublicKeyB64:'host'}
const a={id:'a',name:'助手一',chatSessionId:'aa'}
const b={id:'b',name:'助手二',chatSessionId:'bb'}
const cursor={epoch:'one',sequence:1}
const rows={items:[],removedItemIds:[],submissions:[]}
const idle=()=>new Promise(resolve=>setImmediate(resolve))

function fixture() {
  const events=[]
  const log=[]
  const data=new Map([['endpoint',{url:'rorca://old'}],['orca.credential.v1',{...identity,botId:a.id}]])
  const store={
    load:async()=>data.get(credentialKey),
    save:async c=>data.set(credentialKey,c),
    remove:async()=>data.delete(credentialKey)
  }
  const session=new OrcaSession(store,async()=>{
    log.push('open')
    return {
      bots:async()=>[a,b],
      checkHome:async id=>({...rows,sessionId:id,liveCursor:cursor}),
      watch:(id,_cursor,receive)=>{log.push('watch '+id);events.push(()=>receive({type:'batch',sessionId:id,batch:{...rows,cursor}}))},
      unwatch:()=>log.push('unwatch'),
      close:()=>log.push('close')
    }
  },host)
  return {session,data,log,events}
}

test('T01/T16 formal first run ignores experimental and old bridge keys; joining glasses share one phone session',async()=>{
  const {session,data,log,events}=fixture()
  const phone=session.observe(()=>{})
  await idle()
  assert.deepEqual(log,[])
  assert.equal(session.status,'请在手机连接 Orca')
  await session.client.pair(async()=>identity)
  assert.equal(session.status,'请在手机选择助手')
  assert.equal(session.client.bound,null)
  await session.client.bind(b.id)
  assert.equal(session.status,'正在订阅…')
  events[0]()
  let view
  const glasses=session.observe(()=>{view=[session.client.bound?.id,session.status]})
  assert.deepEqual(view,['b','已就绪'])
  assert.equal(data.get(credentialKey).botId,'b')
  phone()
  assert.deepEqual(log,['open','watch bb'])
  glasses()
  assert.deepEqual(log,['open','watch bb','unwatch','close'])
})
test('T03/T04/T06 replacing the target retires the first stream; late ready cannot reach either scene',async()=>{
  const {session,data,events,log}=fixture()
  data.set(credentialKey,{...identity,botId:'a'})
  const one=session.observe(()=>{})
  const two=session.observe(()=>{})
  await idle()
  events[0]()
  await session.client.bind('b')
  events[0]()
  assert.equal(session.status,'正在订阅…')
  assert.deepEqual(log,['open','watch aa','unwatch','watch bb'])
  events[1]()
  assert.equal(session.status,'已就绪')
  await session.client.forget()
  events[1]()
  assert.equal(session.status,'请在手机连接 Orca')
  assert.equal(session.home.latest,undefined)
  assert.ok(!data.has(credentialKey))
  assert.equal(data.size,2)
  one();two()
})

test('T16 standby setting loads from store, updates observers, and persists',async()=>{
  let saved:number|null=0
  const writes:number[]=[]
  const s=new OrcaSession({load:async()=>null,save:async()=>{},remove:async()=>{}},async()=>({} as any),host,{
    load:async()=>saved,
    save:async v=>{saved=v;writes.push(v)}
  })
  const seen:number[]=[]
  const off=s.observe(()=>seen.push(s.standby))
  await idle()
  assert.equal(s.standby,0)
  s.setStandby(15)
  assert.equal(s.standby,15)
  s.setStandby(60)
  assert.equal(s.standby,60)
  assert.deepEqual(writes,[15,60])
  assert.equal(seen.at(-1),60)
  off()
})

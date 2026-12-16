import test from 'node:test'
import assert from 'node:assert/strict'
import { Binding, parseOffer, botDetails } from '../src/binding.ts'

const address = '192.0.2.10'
const cred = {v:1, endpoint:'ws://192.0.2.10:6768/', hostPublicKeyB64:'test-host', deviceToken:'fixture'}
const a = {id:'a', name:'同名', folder:'one', chatSessionId:'a1'}
const b = {id:'b', name:'同名', folder:'two', chatSessionId:'b1'}
const encode = (data:object) => 'orca://pair?code=' + Buffer.from(JSON.stringify(data)).toString('base64url')
const offer = {scope:'mobile', endpoint:cred.endpoint, publicKeyB64:Buffer.alloc(32, 1).toString('base64'), deviceToken:'sample'}

function fixture(saved:any = null) {
  const data = { saved, roster:[a,b], histories:[] as string[], failWrite:false, refused:false, closes:0 }
  const port = {
    load: async () => data.saved,
    save: async value => { if (data.failWrite) throw Error(); data.saved=value },
    remove: async () => { data.saved=null },
  }
  const open = async (credential, onLost) => {
    if (data.refused) throw Error('auth')
    return {
      bots:async()=>data.roster,
      checkHome:async id=>{data.histories.push(id)},
      close:()=>{data.closes++},
      onLost,
    }
  }
  const app = new Binding(port, open, ()=>{})
  return {app,data,port,open}
}

test('T02 accepts mobile invitations only for the configured LAN host',()=>{
  assert.equal(parseOffer(encode(offer),address).endpoint,cred.endpoint)
  for(const bad of ['rapp-dev://pair?code=x', 'rorca://pair?token=x', 'invalid', encode({...offer,scope:'runtime'}),
    encode({...offer,relay:{}}),encode({...offer,endpoint:'ws://192.0.2.12:6768'}),encode({...offer,publicKeyB64:'x'})]){
    assert.throws(()=>parseOffer(bad,address))
  }
})

test('T01/T05 no auto-select, even a single candidate; disabled or missing Home Chat cannot bind',async()=>{
  for(const roster of [[],[a],[{...a,paused:true}],[{...a,chatSessionId:null}]]){
    const {app,data}=fixture()
    data.roster=roster
    await app.connect(cred)
    assert.equal(app.bound,null)
    assert.deepEqual(data.histories,[])
    if(roster[0]!==a){
      await app.bind('a')
      assert.equal(app.bound,null)
    }
    app.dispose()
  }
})
test('T03/T05 same-name assistants retain the selected ID after reorder and use the new Home Chat',async()=>{
  const {app,data,port,open}=fixture()
  await app.connect(cred)
  assert.notEqual(botDetails(a,data.roster), botDetails(b,data.roster))
  await app.bind('b')
  assert.equal(data.saved.botId,'b')
  app.dispose()
  data.roster=[{...b,chatSessionId:'replacement'},a]
  const restored = new Binding(port,open,()=>{})
  await restored.boot()
  assert.equal(restored.bound?.id,'b')
  assert.deepEqual(data.histories,['b1','replacement'])
  restored.dispose()
})
test('T04 disconnect retains selection; forget removes it; revoked credentials stop retries',async()=>{
  const {app,data}=fixture({...cred,botId:'a'})
  await app.boot()
  app.disconnect()
  assert.equal(app.phase,'offline')
  assert.equal(data.saved.botId,'a')
  await app.retry()
  assert.equal(app.bound?.id,'a')
  app.disconnect()
  data.refused=true
  await app.retry()
  assert.equal(app.phase,'revoked')
  await app.forget()
  assert.equal(data.saved,null)
  await app.boot()
  assert.equal(app.phase,'idle')
})
test('T02/T06 failed replacement or storage write preserves prior identity; stale target cannot bind',async()=>{
  const {app,data}=fixture({...cred,botId:'a'})
  await app.boot()
  data.failWrite=true
  await app.bind('b')
  assert.equal(app.bound?.id,'a')
  assert.equal(data.saved.botId,'a')
  data.failWrite=false
  data.roster=[b]
  await app.refresh()
  assert.equal(app.bound,null)
  assert.equal(data.saved.botId,null)
  await app.bind('a')
  assert.equal(app.bound,null)
  data.refused=true
  await app.connect({...cred,hostPublicKeyB64:'another'},true)
  assert.equal(data.saved.hostPublicKeyB64,cred.hostPublicKeyB64)
  app.dispose()
})
test('T06 a disconnected session cannot publish late history results',async()=>{
  const f=fixture({...cred,botId:'a'})
  let release
  const history=new Promise<void>(resolve=>{release=resolve})
  let started
  const ready=new Promise<void>(resolve=>{started=resolve})
  const app=new Binding(f.port,async(...args)=>({...await f.open(...args),checkHome:async()=>{started();await history}}),()=>{})
  const boot=app.boot()
  await ready
  app.disconnect()
  release()
  await boot
  assert.equal(app.phase,'offline')
  assert.equal(app.bound,null)
})

test('T06 switching to a different ID and host never carries the old target over', async () => {
  const {app,data}=fixture({...cred,botId:'a'})
  await app.boot()
  await app.bind('b')
  assert.equal(app.bound?.id,'b')
  assert.equal(data.saved.botId,'b')
  await app.connect({...cred,hostPublicKeyB64:'other-host'},true)
  assert.equal(app.bound,null)
  assert.equal(data.saved.botId,null)
  assert.deepEqual(data.histories,['a1','b1'])
  app.dispose()
})

test('T02 invalid authorization during re-pair leaves the previous record intact',async()=>{
  const {app,data}=fixture({...cred,botId:'a'})
  await app.boot()
  app.disconnect()
  await app.pair(async()=>{throw Error('auth')})
  assert.match(app.message,/失效/)
  await app.retry()
  assert.equal(app.bound?.id,'a')
  assert.equal(data.saved.deviceToken,cred.deviceToken)
  app.dispose()
})

test('T01 a failed local write after exchange allows retry without another invitation',async()=>{
  const {app,data}=fixture()
  data.failWrite=true
  await app.connect(cred,true)
  assert.equal(data.saved,null)
  assert.match(app.message,/保存/)
  data.failWrite=false
  await app.retry()
  assert.equal(data.saved.deviceToken,cred.deviceToken)
  assert.equal(app.phase,'online')
  app.dispose()
})

test('T03 revised LAN build keeps the saved host key and binding; commits address only after verification',async()=>{
  const original = {...cred,botId:'b'}
  const f = fixture(original)
  const nextHost = '192.0.2.23'
  const client = new Binding(f.port, async (candidate,lost)=>{
    assert.equal(candidate.hostPublicKeyB64, original.hostPublicKeyB64)
    assert.equal(new URL(candidate.endpoint).hostname, nextHost)
    assert.equal(f.data.saved.endpoint, original.endpoint)
    return f.open(candidate,lost)
  },()=>{},nextHost)
  await client.boot()
  assert.equal(client.bound?.id,'b')
  assert.equal(f.data.saved.endpoint, 'ws://192.0.2.23:6768/')
  client.dispose()
})

test('T03 transient empty roster must not erase the stored choice during host startup',async()=>{
  const {app,data}=fixture({...cred,botId:'b'})
  data.roster=[]
  await app.boot()
  assert.equal(app.bound,null)
  assert.equal(data.saved.botId,'b')
  data.roster=[a,b]
  await app.refresh()
  assert.equal(app.bound?.id,'b')
  app.dispose()
})

test('T04 management is reachable after revocation and failed boot does not replace credentials',async()=>{
  const f=fixture({...cred,botId:'a'})
  f.data.refused=true
  const client = new Binding(f.port,f.open,()=>{},'192.0.2.23')
  await client.boot()
  assert.equal(client.phase,'revoked')
  assert.equal(client.host, address)
  assert.equal(f.data.saved.botId,'a')
  await client.forget()
  assert.equal(client.phase,'idle')
})

test('T12 transient loss keeps one reconnect state and caps retries until subscription is ready',async()=>{
  const {app}=fixture({...cred,botId:'a'})
  await app.boot()
  for(let i=0;i<3;i++){
    app.connection.onLost(Error('stream'))
    assert.equal(app.phase,'reconnecting')
    assert.equal(app.connection,undefined)
    await app.connect({...cred,botId:'a'})
  }
  app.connection.onLost(Error('stream'))
  assert.equal(app.phase,'offline')
  await app.retry()
  app.subscriptionReady()
  app.connection.onLost(Error('stream'))
  assert.equal(app.phase,'reconnecting')
  app.dispose()
})

test('T13 refreshing unchanged data preserves rows while selecting another assistant still works',async()=>{
  const {app,data}=fixture({...cred,botId:'a'})
  await app.boot()
  const rows=app.bots
  data.roster=[{...a},{...b}]
  await app.refresh()
  assert.equal(app.bots,rows)
  await app.bind('b')
  assert.equal(app.bound?.id,'b')
  data.roster=[a,{...b,avatar:'mascot:G1'}]
  await app.refresh()
  assert.notEqual(app.bots,rows)
  assert.equal(app.bound?.avatar,'mascot:G1')
  app.dispose()
})

test('T13 foreground recheck publishes nothing for unchanged assistant and updates a new Home Chat',async()=>{
  const {data,port,open}=fixture({...cred,botId:'a'})
  const updates:string[]=[]
  const app=new Binding(port,open,()=>updates.push(app.message))
  await app.boot()
  updates.length=0
  data.roster=[{...a},{...b}]
  await app.refresh(undefined,true)
  assert.deepEqual(updates,[])
  data.roster=[{...a,chatSessionId:'replacement'},b]
  await app.refresh(undefined,true)
  assert.equal(app.bound?.chatSessionId,'replacement')
  assert.deepEqual(updates,[''])
  app.dispose()
})

test('T05 disappearing candidate cannot erase a still available original selection',async()=>{
  const {app,data}=fixture({...cred,botId:'a'})
  await app.boot()
  data.roster=[a]
  await app.bind('b')
  assert.equal(app.bound?.id,'a')
  assert.equal(data.saved.botId,'a')
  assert.deepEqual(app.bots,[a])
  assert.match(app.message,/不可用/)
  app.dispose()
})

import type { Bot, Session, SpeechRpc } from './binding'

type Cursor = {epoch:string, sequence:number}
type Turn = {state:string, userItemId?:string}
type Item = {
  itemId:string, sequence:number, revision:number, shortened?:boolean
  turnScope?:{turnItemId?:string}
  body:{kind:string, role?:string, blocks?:{type:string,text?:string}[], completedAt?:number} & Partial<Turn>
  textAppend?:{from:number,text:string}
}
type Submission = {
  clientMessageId:string, dispatchState:string, providerItemId?:string
  answeredInTurn?:{turnItemId:string}
}
type Rows = {items:Item[], removedItemIds:string[], submissions:Submission[]}
type Head = {sessionId:string, fence?:number, latestTurn?:{itemId:string,turn:Turn}|null}
export type Page = Head & Rows & {liveCursor:Cursor}
export type Event = Head & ({type:'batch',batch:Rows & {cursor:Cursor},hasNewer?:boolean} |
  {type:'reset'|'snapshot',page:Page})
export type Receipt = {ok:boolean, value?:{clientMessageId?:string,submission?:Submission}, refusal?:{code:string}}
type Delivery = 'idle'|'checking'|'sending'|'pending'|'accepted'|'answered'|'rejected'|'unknown'|'changed'
type Reply = {id:string, text:string, sequence:number, turn?:string, user?:string}

export class Home {
  ready=false
  delivery:Delivery='idle'
  latest?:Reply
  notifications=0
  draft=''
  private draftFence?:number
  private session?:Session
  private target=''
  private botId=''
  private sessionId=''
  private cursor?:Cursor
  private fence?:number
  private rows=new Map<string,Item>()
  private operation=''
  private check=0
  private submission?:Submission
  private visible=true
  private generation=0
  private changed:()=>void

  constructor(changed:()=>void) { this.changed=changed }

  show(visible:boolean) { this.visible=visible }

  get targetId() { return this.session ? this.target : '' }
  get speech(): SpeechRpc | undefined { return this.ready ? this.session : undefined }

  follow(session:Session|undefined, bot:Bot|null, page:Page|undefined, hostKey:string) {
    const id=bot?.chatSessionId
    if (!session || !bot || !id || !page) {
      this.stop()
      return
    }
    const target=JSON.stringify([hostKey,bot.id,id])
    if (session===this.session && target===this.target) return
    this.stop()
    if (target!==this.target) {
      this.delivery='idle'
      this.operation=''
      this.submission=undefined
      this.notifications=0
    }
    this.target=target
    this.session=session
    this.sessionId=id
    this.botId=bot.id
    this.baseline(page)
    const generation=this.generation
    session.watch(id,page.liveCursor,event=>{
      if (generation!==this.generation || event.sessionId!==id) return
      const wasReady=this.ready, reply=this.latest, delivery=this.delivery
      if (event.type==='batch') {
        const {cursor}=event.batch
        if (cursor.epoch!==this.cursor?.epoch) return this.recover()
        if (cursor.sequence<this.cursor.sequence) return
        this.cursor=cursor
        if (!this.apply(event.batch,event.latestTurn,this.ready && !event.hasNewer)) return this.recover()
        this.ready=!event.hasNewer
      } else {
        this.draft=''
        this.baseline(event.page)
        this.ready=true
      }
      this.fence=event.fence ?? this.fence
      if (event.type!=='batch' || wasReady!==this.ready || reply?.id!==this.latest?.id ||
          reply?.text!==this.latest?.text || delivery!==this.delivery) this.changed()
    })
  }

  stop() {
    this.generation++
    this.session?.unwatch()
    this.session=undefined
    this.draft=''
    this.ready=false
    this.rows.clear()
    this.latest=undefined
    if (this.delivery==='sending') this.delivery='unknown'
    if (this.delivery==='checking') this.delivery='changed'
  }

  private baseline(page:Page) {
    this.cursor=page.liveCursor
    this.fence=page.fence
    this.rows.clear()
    this.latest=undefined
    this.apply(page,page.latestTurn,false)
  }

  private apply(rows:Rows, last:Head['latestTurn'], notify:boolean) {
    for (const id of rows.removedItemIds) this.rows.delete(id)
    for (const row of rows.items) {
      const prev=this.rows.get(row.itemId)
      if (prev && row.revision<=prev.revision) continue
      if (row.body.kind==='turn') this.rows.set(row.itemId,row)
      if (row.body.kind!=='message' || row.body.role!=='assistant') continue
      if (row.textAppend) {
        const base=prev?.body.blocks?.[0]?.text ?? ''
        const {from,text}=row.textAppend
        if (from!==base.length) return false
        this.rows.set(row.itemId,{...row,body:{...row.body,blocks:[{type:'text',text:base+text}]}})
      } else this.rows.set(row.itemId,row)
    }
    const before=this.latest
    let newest:Reply|undefined
    for (const row of this.rows.values()) {
      if (row.body.kind!=='message' || row.shortened) continue
      const turn=row.turnScope?.turnItemId
      const state=turn && last?.itemId===turn ? last.turn : turn ? this.rows.get(turn)?.body : undefined
      if (state ? state.state!=='completed' : row.body.completedAt===undefined) continue
      const text=row.body.blocks?.filter(b=>b.type==='text').map(b=>b.text).join('')
      if (!text || (newest && row.sequence<newest.sequence)) continue
      newest={id:row.itemId,text,sequence:row.sequence,turn,user:state?.userItemId}
    }
    this.latest=newest
    if (notify && this.visible && newest && (!before || newest.sequence>before.sequence) && newest.id!==before?.id) {
      this.notifications++
    }
    const sub=rows.submissions.find(s=>s.clientMessageId===this.operation)
    if (sub) this.record(sub)
    else if (this.submission) this.record(this.submission)
    while (this.rows.size>100) this.rows.delete(this.rows.keys().next().value!)
    return true
  }

  private record(sub:Submission) {
    if (sub.clientMessageId!==this.operation || this.delivery==='answered') return
    if (this.submission?.dispatchState==='accepted' && sub.dispatchState!=='accepted') return
    if (this.submission?.dispatchState==='rejected') return
    this.submission=sub
    const reply=this.latest
    if (sub.dispatchState==='accepted') {
      this.delivery=reply && ((reply.user && reply.user===sub.providerItemId) ||
        (reply.turn && reply.turn===sub.answeredInTurn?.turnItemId)) ? 'answered' : 'accepted'
    } else this.delivery=sub.dispatchState==='rejected'?'rejected':sub.dispatchState==='pending'?'pending':'unknown'
  }

  private recover() {
    this.ready=false
    this.session?.reconnect()
  }

  prepare(text:string) {
    if (!this.ready || !text.trim() || this.draft || this.locked) return
    this.draft=text
    this.draftFence=this.fence
    this.changed()
  }

  get locked() {
    return ['checking','sending','pending','unknown'].includes(this.delivery)
  }

  cancel() {
    this.draft=''
    if (this.delivery==='checking') {
      this.check++
      this.delivery='idle'
    }
  }

  async confirm() {
    const session=this.session, text=this.draft, gen=this.generation
    const id=this.sessionId, fence=this.draftFence
    if (!session || !text || !this.ready || this.locked) return
    const check=++this.check
    this.draft=''
    this.delivery='checking'
    this.operation=''
    this.submission=undefined
    this.changed()
    try {
      const bot=(await session.bots()).find(b=>b.id===this.botId)
      if (gen!==this.generation || check!==this.check) return
      if (!bot || bot.paused || bot.chatSessionId!==id) return this.stale()
      const page=await session.checkHome(id)
      if (gen!==this.generation || check!==this.check) return
      if (!this.ready || fence===undefined || fence!==page.fence || fence!==this.fence ||
          page.liveCursor.epoch!==this.cursor?.epoch) return this.stale()
      this.operation=session.operationId()
      this.delivery='sending'
      this.changed()
      const result=await session.send(id,fence,this.operation,text)
      if (gen!==this.generation || check!==this.check) return
      const submission=result.value?.submission
      const receiptId=result.value?.clientMessageId ?? this.operation
      if (result.ok && submission && submission.clientMessageId===receiptId) {
        this.operation=receiptId
        this.record(submission)
      } else if (!result.ok && result.refusal && result.refusal.code!=='agent_session_operation_unknown') this.delivery='rejected'
      else throw Error('unconfirmed')
    } catch {
      if (gen!==this.generation || check!==this.check) return
      if (!this.operation) this.delivery='rejected'
      else if (!this.submission || ['pending','unknown'].includes(this.delivery)) {
        this.delivery='unknown'
        await this.reconcile()
      }
    }
    if (gen===this.generation) this.changed()
  }

  private stale() {
    this.delivery='changed'
    this.recover()
  }

  async reconcile() {
    const gen=this.generation, check=this.check
    try {
      const page=await this.session?.checkHome(this.sessionId)
      if (!page || gen!==this.generation || check!==this.check) return
      const row=page.submissions.find(s=>s.clientMessageId===this.operation)
      if (row) this.record(row)
      this.changed()
    } catch { /* An unconfirmed operation is never replayed. */ }
  }
}

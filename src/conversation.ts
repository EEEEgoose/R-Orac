import type { AudioCapture } from 'rapp'
import type { Home } from './home'
import type { StandbySeconds } from './session'
import { SpeechCapture, type VoiceState } from './speech.ts'

export type Screen = 'off'|'home'|'voice'|'confirm'|'wait'|'read'|'notice'|'error'
export type Action = '语音'|'最近回复'|'收起'|'说完了'|'取消'|'重试'|'返回'|'重说'|'发送'|'上一页'|'下一页'|'追问'|'查看'|'核对'
export type Frame = {screen:Screen,title:string,detail:string,number:string,actions:Action[],selected:number}

export function paginate(text:string, width:(c:string)=>number, linesPerPage=5, maxWidth=488) {
  const lines:string[]=[]
  let line='', used=0
  for (const ch of text.replace(/\r\n?/g,'\n')) {
    if (ch==='\n') { lines.push(line); line=''; used=0; continue }
    const size=width(ch)
    if (line && used+size>maxWidth) {
      lines.push(line)
      line=''
      used=0
    }
    line+=ch
    used+=size
  }
  lines.push(line)
  const pages:string[]=[]
  for (let i=0;i<lines.length;i+=linesPerPage) pages.push(lines.slice(i,i+linesPerPage).join('\n'))
  return pages
}

export function actionsFor(confirm:boolean, index:number, count:number):Action[] {
  const back:Action[]=index ? ['上一页'] : []
  const last=index===count-1
  if (confirm) return count===1 ? ['取消','重说','发送'] : ['取消',...back,last?'发送':'下一页']
  return [...back,last?'追问':'下一页','返回']
}

export function defaultSelected(screen:Screen, actions:Action[]) {
  if (!actions.length) return 0
  if (screen==='confirm') {
    const pick=actions.indexOf('发送')
    if (pick>=0) return pick
    const next=actions.indexOf('下一页')
    if (next>=0) return next
  }
  if (screen==='read') {
    const next=actions.indexOf('下一页')
    if (next>=0) return next
    const back=actions.indexOf('返回')
    if (back>=0) return back
  }
  return 0
}

const voiceTitle={
  starting:'正在准备…',recording:'眼镜正在听…',processing:'正在转写…',
  unavailable:'语音不可用',empty:'没有听清'
}
const receipt={
  idle:'',checking:'正在核对助手…',sending:'正在提交…',pending:'已提交，等待受理',
  accepted:'已提交，等待回复',answered:'已回复',changed:'助手已变更',
  rejected:'发送失败',unknown:'结果未明'
}

export class Conversation {
  frame:Frame={screen:'off',title:'',detail:'',number:'',actions:[],selected:0}
  private target=''
  private name=''
  private status=''
  private home:Home
  private speech:SpeechCapture
  private draw:(frame:Frame)=>void
  private width:(c:string)=>number
  private pages:string[]=[]
  private index=0
  private reading?:{pages:string[],index:number}
  private notices=0
  private noticeTimer?:ReturnType<typeof setTimeout>
  private idleTimer?:ReturnType<typeof setTimeout>
  private standby:StandbySeconds=30
  private manualOff=false
  private unread=false
  private visible=false
  private waiting=false

  constructor(home:Home,api:AudioCapture,width:(c:string)=>number,draw:(frame:Frame)=>void) {
    this.home=home
    this.width=width
    this.draw=draw
    this.speech=new SpeechCapture(api,()=>this.home.speech,(state,text,code,step)=>this.voice(state,text,code,step))
  }

  show(visible:boolean) {
    this.visible=visible
    this.home.show(visible)
    if (!visible) {
      this.manualOff=false
      this.hide()
    } else if (this.standby===0 && this.frame.screen==='off') {
      this.wake()
    }
  }

  setStandby(seconds:StandbySeconds) {
    if (this.standby===seconds) return
    this.standby=seconds
    if (seconds===0) {
      this.manualOff=false
      this.clearIdle()
      if (this.visible && this.frame.screen==='off') this.wake()
    } else {
      this.scheduleIdle()
    }
  }

  activity() {
    if (this.visible && this.frame.screen!=='off') this.scheduleIdle()
  }

  move(delta:-1|1) {
    const count=this.frame.actions.length
    if (!this.visible || this.frame.screen==='off' || !count) return
    const selected=(this.frame.selected+delta+count)%count
    if (selected!==this.frame.selected) {
      this.frame={...this.frame,selected}
      this.draw(this.frame)
    }
    this.activity()
  }

  confirm() {
    if (!this.visible || this.frame.screen==='off') return
    const action=this.frame.actions[this.frame.selected]
    if (action) this.act(action)
  }

  private clearIdle() {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer=undefined
    }
  }

  private scheduleIdle() {
    this.clearIdle()
    if (!this.visible || !this.standby) return
    if (['home','read','confirm','error'].includes(this.frame.screen)) {
      this.idleTimer=setTimeout(()=>this.hide(),this.standby*1000)
    }
  }

  private render(screen:Screen,title:string,detail:string,actions:Action[],number='') {
    if (this.noticeTimer) clearTimeout(this.noticeTimer)
    const keep=this.frame.screen===screen && this.frame.number===number &&
      this.frame.actions.length===actions.length &&
      this.frame.actions.every((a,i)=>a===actions[i])
    const selected=keep && this.frame.selected<actions.length ? this.frame.selected : defaultSelected(screen,actions)
    this.frame={screen,title,detail,actions,number,selected}
    this.draw(this.frame)
    this.scheduleIdle()
  }

  private hide() {
    this.clearIdle()
    this.speech.cancel()
    if (this.frame.screen==='confirm' || !this.visible) this.home.cancel()
    this.reading=undefined
    this.pages=[]
    this.render('off','','',[])
  }

  sync(name:string,status:string) {
    const h=this.home
    this.name=name
    this.status=status
    const screen=this.frame.screen
    if (this.target!==h.targetId) {
      this.target=h.targetId
      this.notices=h.notifications
      this.unread=false
      this.reading=undefined
      this.pages=[]
      this.speech.cancel()
      this.waiting=h.locked || h.delivery==='accepted'
      if (screen!=='off') this.landing()
      return
    }
    const fresh=this.notices!==h.notifications
    this.notices=h.notifications
    if (fresh) this.unread=true
    if (!this.visible) return
    if (screen==='off' || screen==='notice') {
      if (screen==='off' && this.standby===0 && !this.manualOff) {
        this.wake()
      } else if (fresh && h.ready && h.latest) {
        this.render('notice',name,'有新回复，单击查看',['查看'])
        this.noticeTimer=setTimeout(()=>this.hide(),4000)
      }
    } else if (screen==='wait') this.progress()
    else if (screen==='home' || screen==='error') this.landing()
    else if (screen==='confirm' && !h.draft) this.landing()
  }

  wake() {
    if (!this.visible || this.frame.screen!=='off') return
    this.manualOff=false
    if (this.waiting && this.home.ready && this.home.delivery!=='answered') this.progress()
    else this.landing()
  }

  private landing() {
    const h=this.home
    if (!h.ready) {
      this.render('error',this.status,'',['收起'])
      return
    }
    this.waiting=false
    this.reading=undefined
    this.render('home',this.name,this.unread?'有新回复':'已连接',h.latest?['语音','最近回复','收起']:['语音','收起'])
  }

  private progress() {
    const state=this.home.delivery
    if (state==='answered' && this.home.latest) { this.read(); return }
    const uncertain=state==='unknown'
    const actions:Action[]=uncertain?['核对','返回'] : ['changed','rejected'].includes(state)?['返回']:['收起','返回']
    this.render('wait',receipt[state],uncertain?'请在 Orca 核对':state==='changed'?'请重新确认':this.name,actions)
  }

  private voice(state:VoiceState,text?:string,code?:string,step?:string) {
    if (state==='final') {
      if (!text || !this.home.ready) { this.landing(); return }
      this.home.prepare(text)
      if (!this.home.draft) { this.progress(); return }
      this.pages=paginate(this.home.draft,this.width)
      this.index=0
      this.page(true)
      return
    }
    const failed=state==='empty' || state==='unavailable'
    const titles:Record<string,string>={
      ORCA_OFFLINE:'电脑连接已断开',DICTATION_DISABLED:'请在电脑开启听写',
      LOCAL_MODEL_REQUIRED:'请在电脑选本地模型',MODEL_NOT_READY:'本地模型未就绪',
      SOURCE_UNAVAILABLE:'眼镜麦克风不可用',AUDIO_UNAVAILABLE:'音频采集不可用',
      UNSUPPORTED_FORMAT:'不支持此音频格式',PERMISSION_DENIED:'请授权麦克风',
      BUSY:'麦克风正在使用',AUDIO_GAP:'音频出现缺帧',CHUNK_FAILED:'音频上传失败',
      TIMEOUT:'语音转写超时',UNAVAILABLE:'采集服务暂不可用',
      FINISH_FAILED:'语音转写失败',START_FAILED:'语音启动失败',
      START_MISMATCH:'听写会话异常',FINISH_MISMATCH:'听写结果异常',
      AUDIO_FAILED:'音频采集失败',AUDIO_ERROR:'音频采集失败',PCM_FORMAT:'音频格式异常'
    }
    const detail=state==='unavailable' ? ([step,code].filter(Boolean).join(' · ') || '请检查电脑 Orca 听写设置') : ''
    this.render('voice',titles[code ?? ''] ?? voiceTitle[state],detail,
      failed?['重试','返回']:state==='recording'?['说完了','取消']:['取消'])
  }

  private read() {
    const reply=this.home.latest
    if (!reply) { this.landing(); return }
    this.waiting=false
    this.unread=false
    this.pages=paginate(reply.text,this.width)
    this.index=0
    this.page(false)
  }

  private page(confirm:boolean) {
    this.render(confirm?'confirm':'read',confirm?'发给 '+this.name:this.name,this.pages[this.index],
      actionsFor(confirm,this.index,this.pages.length),(this.index+1)+' / '+this.pages.length)
  }

  private back() {
    this.speech.cancel()
    this.home.cancel()
    if (this.reading) {
      this.pages=this.reading.pages
      this.index=this.reading.index
      this.reading=undefined
      this.page(false)
    } else this.landing()
  }

  act(action:Action) {
    const screen=this.frame.screen
    if (!this.visible || !this.frame.actions.includes(action)) return
    switch(action) {
      case '收起': this.manualOff=true; this.hide(); break
      case '查看': case '最近回复': this.read(); break
      case '上一页': case '下一页':
        this.index+=action==='上一页'?-1:1
        this.page(screen==='confirm')
        break
      case '重试': case '重说': case '语音': case '追问':
        if (this.home.locked) { this.progress(); break }
        if (action==='追问') this.reading={pages:this.pages,index:this.index}
        this.home.cancel()
        void this.speech.start()
        break
      case '说完了': void this.speech.finish(); break
      case '取消': case '返回': this.back(); break
      case '核对': void this.home.reconcile(); break
      case '发送':
        if (!this.home.ready || !this.home.draft || this.index!==this.pages.length-1) return
        this.reading=undefined
        this.pages=[]
        this.waiting=true
        this.render('wait',receipt.checking,this.name,['收起'])
        void this.home.confirm()
        break
    }
  }
}

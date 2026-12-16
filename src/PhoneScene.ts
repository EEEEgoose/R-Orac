import {
  appContext, phoneShell, scanner, state, imageLoader, Buffer, UIScene,
  Button, Text, Row, Column, ForEach, Scroll, Icon, Image, Space, TextField, Dimension,
  type UI, type Size, type ImageLoadTask, type State
} from 'rapp'
import { parseOffer, available, botDetails, type Bot } from './binding'
import type { StandbySeconds } from './session'
import { exchange, host } from './transport'
import { orca } from './orca'

const accent = 0x02a97b
const muted = 0xababab
const white = 0xffffff
const full = Dimension.percent(1)
const mascots = ['A1','B1','D1','E1','F1','G1','H1','H2','I1','J1','K2','L2','M1','N1','O1','P3','Q1','R3','S2','T1']

type Panel = 'connect' | 'manual' | 'choose' | 'bound' | 'manage' | 'forget' | 'offline'
type Entry = {
  bot: Bot
  detail: State<string>
  image: State<string>
  fallback: string
  tint: number
  checkOpacity: State<number>
  background: State<number>
}

export class PhoneScene extends UIScene {
  private width = state(352)
  private cardInner = state(320)
  private optionWidth = state(74)
  private textWidth = state(218)
  private topSpace = state(130)
  private page = state('')
  private invite = state('')
  private busy = state(false)
  private message = state('')
  private computer = state('')
  private linkStatus = state('已连接')
  private canConfirm = state(false)
  private revoked = state(false)
  private selected = ''
  private choosing = false
  private rows = state<Entry>([])
  private current = state<Entry>([])
  private images: ImageLoadTask[] = []
  private lastBots?: Bot[]
  private active = true
  private live = state('正在订阅…')
  private standbyTip = state('30 秒无操作自动黑屏，录音与等待回复不打断')
  private standbyBg: Record<StandbySeconds, State<number>> = {
    15: state(0x222222), 30: state(accent), 60: state(0x222222), 0: state(0x222222)
  }
  private client = orca.client

  protected override onCreate() {
    this.container.registerSceneCleanup(phoneShell.onBack(() => this.back()))
    this.container.registerSceneCleanup(appContext.onSceneVisibilityChanged(change => {
      if (change.target === 'phone' && change.visible && this.client.phase === 'online') {
        void this.client.refresh(undefined,this.page.get()==='bound')
      }
    }))
    this.container.registerSceneCleanup(() => {
      this.active = false
      this.releaseImages()
    })
    this.open('connect')
    this.container.registerSceneCleanup(orca.observe(()=>this.sync()))
  }

  protected override onResize(size: Size) {
    this.width.set(size.width - 32)
    this.cardInner.set(size.width - 64)
    this.optionWidth.set(Math.floor((size.width - 88) / 4))
    this.textWidth.set(size.width - 168)
    this.topSpace.set(Math.max(24, Math.floor((size.height - 454) / 2)))
  }

  private open(page: Panel) {
    if (this.page.get()===page) return
    this.page.set(page)
    const titles = {manual:'输入配对码', manage:'连接管理', forget:'忘记配对'}
    const title = page in titles ? titles[page as keyof typeof titles] : 'R-orca'
    const back = page === 'choose' || page in titles
    void phoneShell.setPage(title,back).catch(() => {})
  }

  private back() {
    if (this.busy.get()) return
    if (this.page.get() === 'forget') {
      this.open(this.client.phase === 'online' ? 'manage' : this.client.phase === 'revoked' ? 'connect' : 'offline')
      return
    }
    if (this.page.get() === 'manage') {
      this.open(this.client.bound ? 'bound' : 'choose')
      return
    }
    this.invite.set('')
    if (this.page.get() === 'choose' && !this.client.bound) {
      this.open('manage')
      return
    }
    this.choosing = false
    this.select(this.client.bound?.id ?? '')
    this.sync()
  }

  private releaseImages() {
    for (const task of this.images) task.dispose()
    this.images = []
  }

  private async loadUpload(row: Entry) {
    try {
      const png = await this.client.avatar(row.bot.id)
      if (!png || !this.active || !this.rows.get().includes(row)) return
      const task = imageLoader.registerImage(Buffer.from(png, 'base64'))
      this.images.push(task)
      const res = await task.result
      if (this.active && this.rows.get().includes(row)) row.image.set(res)
    } catch {
      // The initial remains visible when the host cannot supply the upload.
    }
  }

  private entry(bot: Bot): Entry {
    const avatar = bot.avatar ?? ''
    const asset = avatar.startsWith('mascot:') ? avatar.slice(7) : ''
    const image = mascots.includes(asset) ? '@avatars/' + asset + '.png' : ''
    const tint = bot.avatarColor && /^#[0-9a-f]{6}$/i.test(bot.avatarColor)
      ? parseInt(bot.avatarColor.slice(1),16) : 0xb3dbf4
    return {
      bot, detail:state(botDetails(bot,this.client.bots)), image:state(image),
      fallback:avatar && !avatar.includes(':') ? avatar : Array.from(bot.name)[0],
      tint:image ? tint : 0x323232, checkOpacity:state(0), background:state(0x141414)
    }
  }

  private select(id: string) {
    this.selected = id
    for (const entry of this.rows.get()) {
      const match = entry.bot.id === id
      entry.detail.set((match?'已选择 · ':'')+botDetails(entry.bot,this.client.bots))
      entry.checkOpacity.set(match ? 1 : 0)
      entry.background.set(match ? 0x0f2320 : 0x141414)
    }
    this.canConfirm.set(!this.busy.get() && this.client.bots.some(b=>b.id===id && available(b)))
  }

  private applyStandby(seconds:StandbySeconds) {
    this.standbyTip.set(seconds ? seconds+' 秒无操作自动黑屏，录音与等待回复不打断' : '打开直达主页、不自动黑屏，仍可手动收起')
    for (const s of [15,30,60,0] as const) this.standbyBg[s].set(s===seconds ? accent : 0x222222)
  }

  private sync() {
    if (!this.active) return
    const client=this.client
    this.applyStandby(orca.standby)
    this.live.set(orca.home.ready ? '✓  已就绪' : orca.status)
    const recovering=client.phase==='reconnecting'
    this.busy.set(client.busy)
    this.revoked.set(client.phase === 'revoked')
    this.linkStatus.set(recovering?'重连中':'已连接')
    this.message.set(recovering && client.bound ? '' : client.message)
    this.computer.set(client.host)
    const rowsChanged=this.lastBots !== client.bots
    if (rowsChanged) {
      this.releaseImages()
      this.lastBots = client.bots
      const entries = client.bots.map(bot=>this.entry(bot))
      this.rows.set(entries)
      for (const row of entries) {
        if (row.bot.avatar?.startsWith('upload:')) void this.loadUpload(row)
      }
    }
    if (rowsChanged || this.current.get()[0]?.bot.id!==client.bound?.id) {
      this.current.set(this.rows.get().filter(e=>e.bot.id===client.bound?.id))
      this.selected = client.bound?.id ?? ''
    }
    this.select(this.selected)
    if (client.phase === 'online' || (recovering && client.bound)) {
      if (this.page.get() !== 'manage' && this.page.get() !== 'forget') {
        this.open(client.bound && !this.choosing ? 'bound' : 'choose')
      }
    } else {
      this.choosing = false
      this.open(client.phase === 'offline' || recovering ? 'offline' : 'connect')
    }
  }

  private async pair(code: string) {
    this.invite.set('')
    try {
      const offer = parseOffer(code,host)
      await this.client.pair(()=>exchange(offer))
    } catch (error) {
      const reason = (error as Error).message
      this.message.set(reason === 'host' ? '此版本仅支持电脑地址 ' + host
        : reason === 'scope' ? '请选择 Orca 的局域网手机配对码' : '请使用电脑 Orca 的手机配对码')
    }
  }

  private async scan() {
    if (this.busy.get()) return
    this.busy.set(true)
    this.message.set('')
    try {
      const result = await scanner.scan({formats:['qrCode']})
      if (this.active && result) await this.pair(result.text)
    } catch {
      if (this.active) this.message.set('无法扫码，请检查相机权限或手动输入配对码')
    } finally {
      if (this.active) this.busy.set(this.client.busy)
    }
  }

  private async confirm() {
    if (this.client.busy || !this.canConfirm.get()) return
    const id=this.selected
    await this.client.bind(id)
    if (this.active && this.client.bound?.id === id && !this.client.message) {
      this.choosing = false
      this.open('bound')
    }
  }

  private action(label:string, click:()=>void, kind:'primary'|'secondary'|'quiet'|'danger'='primary'):UI {
    return Button({label,disabled:this.busy}).design({kind}).style({
      width:this.width,height:48,borderRadius:24,fontSize:16,
      textColor:kind==='secondary'?0x000000:white
    }).onClick(click)
  }

  private feedback():UI {
    return Text({str:this.message,gravity:'center'}).style({width:this.width,textColor:muted,fontSize:14})
  }

  private computerCard(manage=false):UI {
    return Column({},[
      Row({align:'center'},[
        Icon({name:'computer',size:24,color:accent}),Space(12),
        Text({str:this.computer,maxLines:1}).style({width:this.textWidth,textColor:white,fontSize:16}),
        Text({str:this.linkStatus}).style({textColor:accent,fontSize:14})
      ]).style({width:this.width,height:68,padding:16}),
      manage ? Row({align:'center',justify:'between'},[
        Text({str:'连接管理'}).style({fontSize:16,textColor:white}),
        Icon({name:'chevron',size:18,color:muted})
      ]).style({width:this.width,height:54,padding:16,disabled:this.busy}).onClick(()=>this.open('manage')) : null
    ]).style({width:this.width,background:0x141414,borderRadius:16})
  }

  private picture(row:Entry, size:number):UI {
    return Column({align:'center',justify:'center'},[
      row.image.get()
        ? Image({res:row.image,fit:'fit'}).style({width:size,height:size})
        : Text({str:row.fallback,gravity:'center'}).style({textColor:white,fontSize:size/2})
    ]).style({width:size,height:size,borderRadius:size/4,background:row.tint})
  }

  private connection():UI {
    return Column({align:'center'},[
      Space(this.topSpace),
      Column({align:'center',justify:'center'},[
        Icon({name:'computer',size:44,color:accent})
      ]).style({width:88,height:88,background:0x0f2320,borderRadius:24}),
      Space(24),
      Text({str:'连接 Orca'}).style({fontSize:30,textColor:white}),
      Space(10),
      Text({str:'请在电脑端 Orca 打开手机配对码。'}).style({fontSize:14,textColor:muted}),
      Space(20), this.feedback(), Space(this.topSpace),
      Button({label:'扫码连接',icon:'scan',disabled:this.busy}).design({kind:'primary'})
        .style({width:this.width,height:48,borderRadius:24,textColor:white,background:accent}).onClick(()=>void this.scan()),
      Space(8),
      this.action('输入配对码',()=>{this.message.set('');this.open('manual')},'quiet'),
      this.revoked.get() ? this.action('忘记配对',()=>this.open('forget'),'quiet') : null
    ]).style({width:this.width})
  }

  private manual():UI {
    return Column({},[
      Text({str:'粘贴电脑 Orca 生成的手机配对链接'}).style({textColor:muted,fontSize:15}),
      Space(16),
      TextField({bind:this.invite,obscureText:true,autoCorrect:false,placeholder:'Orca 手机配对码'})
        .design({}).style({width:this.width,height:52}),
      Space(12),this.feedback(),Space(12),
      this.action('连接',()=>void this.pair(this.invite.get())),
      this.action('取消',()=>this.back(),'quiet')
    ])
  }

  private botRow(row:Entry):UI {
    return Row({align:'center'},[
      this.picture(row,48),Space(12),
      Column({},[
        Text({str:row.bot.name,maxLines:2}).style({width:this.textWidth,fontSize:16,textColor:white}),
        Space(3),
        Text({str:row.detail,maxLines:2})
          .style({width:this.textWidth,fontSize:14,textColor:muted})
      ]),
      Icon({name:'check',size:22,color:accent}).style({opacity:row.checkOpacity})
    ]).style({width:this.width,padding:16,borderRadius:16,background:row.background,
      disabled:!available(row.bot),opacity:available(row.bot)?1:0.55})
      .onClick(()=>{if(!this.busy.get() && available(row.bot))this.select(row.bot.id)})
  }

  private choose():UI {
    return Column({},[
      Text({str:'选择眼镜助手'}).style({fontSize:24,textColor:white}),Space(12),
      Text({str:'绑定后，眼镜将与这个助手的主会话同步。'}).style({fontSize:14,textColor:muted}),
      Space(24),this.computerCard(),Space(24),
      Row({align:'center',justify:'between'},[
        Text({str:'Orca 助手'}).style({fontSize:14,textColor:muted}),
        Button({label:'刷新',disabled:this.busy}).design({kind:'quiet'}).onClick(()=>void this.client.refresh())
      ]).style({width:this.width}),
      this.rows.get().length===0 ? Text({str:'请先在电脑 Orca 创建助手，再刷新。'}).style({fontSize:15,textColor:white}) : null,
      ForEach(this.rows,row=>{return Column({},[this.botRow(row),Space(8)])}),
      Space(12),this.feedback(),Space(16),
      this.canConfirm.get()
        ? Button({label:'确认绑定'}).design({kind:'primary'}).style({width:this.width,height:48,borderRadius:24,textColor:white,background:accent}).onClick(()=>void this.confirm())
        : Button({label:'确认绑定',disabled:true}).design({kind:'primary'}).style({width:this.width,height:48,borderRadius:24}),
      this.choosing ? this.action('取消',()=>this.back(),'quiet') : this.action('连接管理',()=>this.open('manage'),'quiet')
    ]).style({width:this.width})
  }

  private bound():UI {
    return Column({align:'center'},[
      Space(this.topSpace),
      ForEach(this.current,row=>{return Column({align:'center'},[
        this.picture(row,96),Space(20),
        Text({str:row.bot.name,gravity:'center'}).style({width:this.width,fontSize:30,textColor:white}),
        Space(8),Text({str:this.live}).style({fontSize:16,textColor:accent})
      ])}),
      Space(12),this.feedback(),Space(this.topSpace),
      this.computerCard(true),
      Space(20),this.action('更换助手',()=>{
        this.select(this.client.bound?.id ?? '')
        this.choosing=true
        this.open('choose')
        void this.client.refresh()
      },'secondary')
    ]).style({width:this.width})
  }

  private standbyOption(seconds:StandbySeconds, label:string):UI {
    return Button({label}).style({
      width:this.optionWidth,height:40,borderRadius:20,fontSize:14,
      background:this.standbyBg[seconds],textColor:white
    }).onClick(()=>orca.setStandby(seconds))
  }

  private management():UI {
    return Column({},[
      this.computerCard(),Space(16),
      Column({},[
        Text({str:'镜上待机'}).style({fontSize:16,textColor:white}),Space(6),
        Text({str:this.standbyTip}).style({width:this.cardInner,fontSize:13,textColor:muted}),Space(12),
        Row({justify:'between'},[
          this.standbyOption(15,'15 秒'),
          this.standbyOption(30,'30 秒'),
          this.standbyOption(60,'60 秒'),
          this.standbyOption(0,'关闭')
        ]).style({width:this.cardInner})
      ]).style({width:this.width,background:0x141414,borderRadius:16,padding:16}),Space(20),
      this.action('断开连接',()=>this.client.disconnect(),'secondary'),Space(10),
      this.action('忘记配对',()=>this.open('forget'),'danger'),
      this.action('返回',()=>this.back(),'quiet')
    ])
  }

  private forget():UI {
    return Column({},[
      Text({str:'忘记这台电脑？'}).style({fontSize:22,textColor:white}),Space(12),
      Text({str:'将清除本机配对和助手选择，下次连接需要扫码。电脑端授权由 Orca 管理。'})
        .style({width:this.width,fontSize:15,textColor:muted}),Space(24),
      this.action('忘记配对',()=>void this.client.forget(),'danger'),
      this.action('取消',()=>this.back(),'quiet')
    ])
  }

  protected override buildContent():UI {
    return Scroll({axis:'vertical'},[
      Column({align:'center'},[
        this.page.get()==='connect' ? this.connection()
          : this.page.get()==='manual' ? this.manual()
          : this.page.get()==='choose' ? this.choose()
          : this.page.get()==='bound' ? this.bound()
          : this.page.get()==='manage' ? this.management()
          : this.page.get()==='forget' ? this.forget()
          : Column({},[
              Space(this.topSpace),this.feedback(),Space(24),
              this.action('重新连接',()=>void this.client.retry()),
              this.action('忘记配对',()=>this.open('forget'),'quiet')
            ])
      ]).style({width:full,padding:16})
    ]).style({width:full,height:full,background:0x000000})
  }
}

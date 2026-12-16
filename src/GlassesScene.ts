import { appContext, audioCapture, Color, Column, DrawFrameCanvas, ForEach, Image, imageLoader,
  KeyEvent, Row, Space, Text, UIScene, state,
  type DesignTokenOverrides, type InputEvent, type UI } from 'rapp'
import { Conversation, type Action, type Frame } from './conversation'
import { orca } from './orca'

const black=0x000000
const green=0x44ff66
const dim=Color.argb(0x6644ff66)
const focus=Color.argb(0x3344ff66)
const images={app:'@entry.png',mic:'@hud/mic.png',message:'@hud/message.png',network:'@hud/network.png',done:'@hud/done.png'}
type SymbolName=keyof typeof images

function textWidth() {
  const cache=new Map<string,number>()
  let canvas:DrawFrameCanvas|undefined
  try { canvas=new DrawFrameCanvas() } catch { /* Some Shadow hosts do not expose Canvas. */ }
  return (ch:string)=>{
    const cached=cache.get(ch)
    if (cached) return cached
    const floor=/^[ -~]$/.test(ch) ? (/[MW@%]/.test(ch)?18:12) : 19
    let width=floor
    try { width=Math.max(floor,canvas?.measureText(ch,{fontSize:18}).width || 0) } catch { canvas=undefined }
    cache.set(ch,width)
    return width
  }
}

function short(text:string,limit:number) {
  const chars=Array.from(text)
  return chars.length<=limit ? text : chars.slice(0,limit-1).join('')+'…'
}

export class GlassesScene extends UIScene {
  private frames=state<Frame>([])
  private icons=new Map<SymbolName,string>()
  private dialog=new Conversation(orca.home,audioCapture,textWidth(),frame=>this.frames.set([frame]))

  protected override onCreate() {
    this.setFocusWrapEnabled(false)
    this.frames.set([this.dialog.frame])
    this.dialog.show(appContext.isSceneVisible('glasses'))
    this.container.registerSceneCleanup(orca.observe(()=>{
      this.dialog.setStandby(orca.standby)
      this.dialog.sync(orca.client.bound?.name ?? '',orca.status)
    }))
    this.container.registerSceneCleanup(appContext.onSceneVisibilityChanged(change=>{
      if (change.target==='glasses') this.dialog.show(change.visible)
    }))
    this.container.registerSceneCleanup(()=>this.dialog.show(false))
    for (const name of Object.keys(images) as SymbolName[]) {
      const task=imageLoader.render({image:images[name],ops:{tint:green}})
      this.container.registerSceneCleanup(()=>task.dispose())
      void task.result.then(id=>this.icons.set(name,id)).catch(()=>{})
    }
  }

  protected override designToken():DesignTokenOverrides {
    return {colors:{primaryColor:green,onPrimaryColor:black,textColor:green,
      backgroundColor:black,surfaceColor:black,focusColor:green,
      focusContainerColor:focus,onFocusContainerColor:green,outlineColor:green}}
  }

  protected override onInputEvent(event:InputEvent) {
    if (!(event instanceof KeyEvent) || event.repeat) return
    if (this.dialog.frame.screen==='off') {
      if (event.code===37 || event.code===39 || event.code===13) this.dialog.wake()
      return
    }
    if (event.code===37) this.dialog.move(-1)
    else if (event.code===39) this.dialog.move(1)
    else if (event.code===13) this.dialog.confirm()
  }

  private icon(name:SymbolName,size:number):UI {
    const id=this.icons.get(name)
    return id ? Image({res:id,fit:'fit'}).style({width:size,height:size}) : Space(0)
  }

  private content(f:Frame):UI {
    if (f.screen==='read' || f.screen==='confirm') {
      return Column({},[
        Row({align:'center'},[
          this.icon(f.screen==='read'?'message':'mic',20),Space(8),
          Text({str:short(f.title,18),maxLines:1}).style({width:368,fontSize:18,textColor:dim}),
          Text({str:f.number,gravity:'centerEnd',maxLines:1}).style({width:112,fontSize:18,textColor:dim})
        ]).style({width:508,height:26}),
        Space(4),
        Text({str:f.detail,maxLines:5}).style({width:508,height:130,fontSize:18,textColor:green})
      ]).style({width:508,height:160})
    }
    if (f.screen==='voice') {
      return Column({align:'center',justify:'center'},[
        this.icon('mic',36),
        Space(10),
        Text({str:f.title}).style({fontSize:26,textColor:green}),
        f.detail ? Text({str:f.detail}).style({fontSize:18,textColor:dim}) : null
      ]).style({width:508,height:160})
    }
    const home=f.screen==='home'
    const accepted=f.screen==='wait' && f.title.startsWith('已提交')
    return Row({justify:'center',align:'center'},[
      home ? this.icon('app',60) : accepted ? this.icon('done',42) :
        f.screen==='error' ? this.icon('network',42) : null,
      Space(14),
      Column({},[
        Text({str:short(f.title,16),maxLines:1}).style({textColor:green,fontSize:22}),
        Space(6),
        Text({str:short(f.detail,19),maxLines:1}).style({textColor:dim,fontSize:18})
      ])
    ]).style({width:508,height:160})
  }

  private button(f:Frame,index:number):UI {
    const action=f.actions[index]
    const active=index===f.selected
    return Text({str:action,gravity:'center',maxLines:1}).style({width:160,height:40,borderRadius:20,
      textColor:green,fontSize:18,background:active?focus:black})
      .onClick(()=>{if (this.dialog.frame===f) this.dialog.act(action)})
  }

  private view(f:Frame):UI {
    if (f.screen==='off') return Text({str:''}).style({width:508,height:204,background:black})
      .onClick(()=>this.dialog.wake())
    if (f.screen==='notice') return Column({justify:'end'},[
      Row({align:'center'},[this.icon('message',28),Space(12),
        Text({str:short(f.title,18)}).style({fontSize:18,textColor:green})]),
      Space(4),Text({str:f.detail}).style({fontSize:18,textColor:green})
    ]).style({width:508,height:204}).onClick(()=>this.dialog.act('查看'))
    return Column({align:'center'},[
      this.content(f),
      Space(4),
      Row({align:'center',justify:'center'},[
        this.button(f,0),
        f.actions.length>1 ? Space(14) : null,
        f.actions.length>1 ? this.button(f,1) : null,
        f.actions.length>2 ? Space(14) : null,
        f.actions.length>2 ? this.button(f,2) : null
      ]).style({width:508,height:40})
    ]).style({width:508,height:204})
  }

  protected override buildContent():UI {
    return Column({},[
      ForEach(this.frames,f=>{return this.view(f)})
    ]).style({width:540,height:220,padding:{left:16,right:16,top:8,bottom:8},background:black})
  }
}

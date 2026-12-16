import { Binding, type Open, type Store } from './binding.ts'
import { Home } from './home.ts'

export const credentialKey = 'rorca.direct.v1'

// Both scenes observe one session. A hidden scene remains mounted.
export class OrcaSession {
  readonly client:Binding
  readonly home:Home
  private observers=new Set<()=>void>()

  constructor(store:Store, open:Open, host:string) {
    this.home=new Home(()=>{
      if (this.home.ready) this.client.subscriptionReady()
      this.publish()
    })
    this.client=new Binding(store,open,()=>{
      const client=this.client
      if (client.switching) this.home.stop()
      else this.home.follow(client.connection,client.bound,client.page,client.hostKey)
      this.publish()
    },host)
  }

  get status() {
    if (this.client.phase==='reconnecting') return '正在重连…'
    if (this.client.phase==='offline') return '连接已断开'
    if (this.client.phase==='revoked') return '请在手机重新配对'
    if (this.client.phase!=='online') return this.client.busy ? '正在连接…' : '请在手机连接 Orca'
    if (!this.client.bound) return '请在手机选择助手'
    return this.home.ready ? '已就绪' : '正在订阅…'
  }

  observe(update:()=>void) {
    this.observers.add(update)
    if (this.observers.size===1) void this.client.boot()
    else update()
    return ()=>{
      this.observers.delete(update)
      if (!this.observers.size) {
        this.home.stop()
        this.client.dispose()
      }
    }
  }

  private publish() {
    for (const update of this.observers) update()
  }
}

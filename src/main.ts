import { appContext } from 'rapp'
import { GlassesScene } from './GlassesScene'
import { PhoneScene } from './PhoneScene'

export async function main() {
  const results=await Promise.allSettled([
    appContext.runScene(PhoneScene,{on:'phone'}),
    appContext.runScene(GlassesScene,{on:'glasses'})
  ])
  if (results[0].status==='rejected' && results[1].status==='rejected') throw results[0].reason
}

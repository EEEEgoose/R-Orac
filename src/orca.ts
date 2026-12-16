import { storage } from 'rapp'
import type { Credential } from './binding'
import { credentialKey, OrcaSession, standbyKey } from './session'
import { connect, host } from './transport'

export const orca = new OrcaSession({
  load:()=>storage.get<Credential>(credentialKey),
  save:value=>storage.set(credentialKey,value),
  remove:()=>storage.remove(credentialKey)
},connect,host,{
  load:()=>storage.get<number>(standbyKey),
  save:seconds=>storage.set(standbyKey,seconds)
})

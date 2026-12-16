import type { Credential, Offer, Session } from './binding'

export const host: string
export function connect(cred: Credential, lost: (error: Error) => void): Promise<Session>
export function exchange(offer: Offer): Promise<Credential>

// 48 kHz -> 16 kHz. A 97-tap Blackman-windowed sinc, 7 kHz cutoff.
const delay=48
const taps=Array.from({length:2*delay+1},(_,i)=>{
  const n=i-delay
  const w=Math.PI*n/delay
  const sinc=n===0?7/24:Math.sin(Math.PI*n*7/24)/(Math.PI*n)
  return sinc*(0.42+0.5*Math.cos(w)+0.08*Math.cos(2*w))
})
const gain=taps.reduce((a,b)=>a+b,0)

export function isPcm16(format:string) {
  return /^(pcm16(le)?|pcms16le|s16le|int16le)$/.test(format.toLowerCase().replace(/[_ -]/g,''))
}

export class Pcm16 {
  private ring=new Float64Array(taps.length)
  private at=0
  private count=0
  private chunk=new Uint8Array(8000)
  private used=0
  private channels:number
  private rate:number
  private emit:(bytes:Uint8Array)=>void
  private left=0
  private right=0

  constructor(rate:number,channels:number,emit:(bytes:Uint8Array)=>void) {
    if (![16000,48000].includes(rate) || ![1,2].includes(channels)) throw Error('PCM_FORMAT')
    this.rate=rate
    this.channels=channels
    this.emit=emit
  }

  write(bytes:ArrayLike<number>) {
    const stride=this.channels*2
    if (bytes.length%stride) throw Error('PCM_ALIGN')
    for (let i=0;i<bytes.length;i+=stride) {
      const l=((bytes[i]|bytes[i+1]<<8)<<16)>>16
      let mono=l
      if (stride===4) {
        const r=((bytes[i+2]|bytes[i+3]<<8)<<16)>>16
        this.left+=l*l
        this.right+=r*r
        const rl=Math.sqrt(this.left), rr=Math.sqrt(this.right)
        mono=rl+rr ? (l*rl+r*rr)/(rl+rr) : 0
      }
      if (this.rate===48000) this.filter(mono)
      else this.output(mono)
    }
  }

  // Retain history across input frames. Emit only the output phases we keep.
  private filter(value:number) {
    this.ring[this.at]=value
    this.at=(this.at+1)%taps.length
    const pos=this.count++-delay
    if (pos<0 || pos%3!==0) return
    let sum=0, j=this.at
    for (const coefficient of taps) {
      sum+=this.ring[j++]*coefficient
      if (j===taps.length) j=0
    }
    this.output(sum/gain)
  }

  private output(value:number) {
    const v=Math.max(-32768,Math.min(32767,Math.round(value)))
    this.chunk[this.used++]=v&255
    this.chunk[this.used++]=(v>>8)&255
    if (this.used===this.chunk.length) this.flush()
  }

  private flush() {
    if (this.used) this.emit(this.chunk.slice(0,this.used))
    this.used=0
  }

  finish() {
    if (this.rate===48000) for (let i=0;i<delay;i++) this.filter(0)
    this.flush()
  }
}

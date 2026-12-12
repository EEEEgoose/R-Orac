export type Gesture = "nod" | "shake";
type Sample = { time: number; values: number[] };

export class GestureDetector {
    private stableSince?: number;
    private armed = false;
    private peak?: { axis: number; time: number; sign: number; returned: boolean };
    private shakeOnset?: number;
    private lastTime = -Infinity;
    private readonly nod: number;
    private readonly shake: number;

    constructor(nod: number, shake: number) {
        this.nod = nod;
        this.shake = shake;
    }

    feed({ time, values }: Sample): Gesture | undefined {
        if (time <= this.lastTime) return;
        this.lastTime = time;
        const magnitude = Math.hypot(...values);
        if (!this.armed) {
            if (magnitude < 0.25) this.stableSince ??= time;
            if (this.stableSince !== undefined && time - this.stableSince >= 300) this.armed = true;
            else {
                if (magnitude >= 0.25) this.stableSince = undefined;
                return;
            }
        }
        if (this.peak && time - this.peak.time > 1200) {
            this.peak = undefined;
            this.shakeOnset = undefined;
            this.armed = false;
            this.stableSince = magnitude < 0.25 ? time : undefined;
            return;
        }
        if (this.peak?.returned && magnitude < 0.25) {
            const { axis, time: start } = this.peak;
            this.peak = undefined;
            this.shakeOnset = undefined;
            this.armed = false;
            this.stableSince = time;
            if (time - start >= 350) return axis === this.nod ? "nod" : "shake";
            return;
        }
        const axis = Math.abs(values[this.nod]) >= Math.abs(values[this.shake]) ? this.nod : this.shake;
        const speed = values[axis];
        const dominant = values.every((value, index) => index === axis || Math.abs(value) <= Math.abs(speed) * 0.55);
        if (!this.peak) {
            if (axis === this.shake && dominant && Math.abs(speed) >= 0.25) this.shakeOnset ??= time;
            else this.shakeOnset = undefined;
        }
        const threshold = axis === this.shake && this.peak?.axis !== this.nod ? 0.55 : 0.85;
        if (Math.abs(speed) < threshold) return;
        if (!dominant) {
            this.peak = undefined;
            this.shakeOnset = undefined;
            this.armed = false;
            this.stableSince = undefined;
            return;
        }
        if (!this.peak || this.peak.axis !== axis) {
            const onset = this.shakeOnset ?? time;
            this.peak = { axis, time: axis === this.shake && time - onset <= 200 ? onset : time,
                sign: Math.sign(speed), returned: false };
            this.shakeOnset = undefined;
            return;
        }
        if (Math.sign(speed) !== this.peak.sign) {
            this.peak.returned = true;
            if (time - this.peak.time >= 350) return axis === this.nod ? "nod" : "shake";
        }
    }
}

export function calibrationAxes(nodEnergy: number[], shakeEnergy: number[]) {
    function dominant(energy: number[]) {
        const peak = Math.max(...energy);
        const index = energy.indexOf(peak);
        return peak >= 2 && peak >= (energy.reduce((sum, value) => sum + value, 0) - peak) * 2 ? index : -1;
    }
    const nod = dominant(nodEnergy);
    const shake = dominant(shakeEnergy);
    if (nod !== -1 && shake !== -1 && nod !== shake) return { nod, shake };
}

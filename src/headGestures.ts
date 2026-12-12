import { logger, sensors, type IMUEvent, type IMULease } from "rapp";
import { bridge } from "./bridgeStore";
import { calibrationAxes, GestureDetector, type Gesture } from "./gestureDetector";

type Step = "nod" | "shake";

class Calibration {
    private listeners = new Set<(message: string, button: string, busy: boolean) => void>();
    private nod?: { frameId: number; energy: number[] };
    private busy = false;
    private message = "";
    private button = "开始摇头采样";
    handler?: (step?: Step) => void;
    pending = false;

    subscribe(listener: (message: string, button: string, busy: boolean) => void) {
        this.listeners.add(listener);
        listener(this.message, this.button, this.busy);
        return () => { this.listeners.delete(listener); };
    }

    start() {
        if (this.busy) return;
        if (!this.handler) { this.report("请先连接并打开眼镜场景"); return; }
        this.pending = true;
        this.busy = true;
        this.report("正在启动眼镜传感器", "采集中…");
        this.handler(this.nod ? "shake" : "nod");
    }

    cancel() {
        if (this.pending) this.handler?.();
    }

    report(message: string, button = this.button) {
        this.message = message;
        this.button = button;
        for (const listener of this.listeners) listener(message, button, this.busy);
    }

    finish(message: string) {
        this.pending = false;
        this.busy = false;
        this.nod = undefined;
        this.report(message, "开始摇头采样");
    }

    complete(step: Step, frameId: number, energy: number[], readings: number) {
        if (!readings) { this.finish("未收到眼镜陀螺仪数据，请检查 BLE 与 Host"); return; }
        if (step === "nod") {
            if (Math.max(...energy) < 2) { this.finish("未检测到清晰的点头，请重试"); return; }
            this.nod = { frameId, energy };
            this.busy = false;
            this.report("点头已采集，准备好后开始摇头", "开始摇头校准");
            return;
        }
        const axes = this.nod?.frameId === frameId ? calibrationAxes(this.nod.energy, energy) : undefined;
        if (!axes) { this.finish("未能区分点头与摇头，请重试"); return; }
        void bridge.configure({ ...bridge.settings, gestures: true, calibration: { frameId, ...axes } })
            .then(() => this.finish("校准完成，点头与摇头已开启"))
            .catch(() => this.finish("校准完成，暂未保存到手机"));
    }
}

export const calibration = new Calibration();

type CaptureMode = "gesture" | Step;

export class HeadGestures {
    private epoch = 0;
    private transition = Promise.resolve();
    private lease?: IMULease;
    private deadline?: ReturnType<typeof setTimeout>;
    private sample?: (event: IMUEvent) => void;
    private readonly ready: (enabled: boolean) => void;

    constructor(ready: (enabled: boolean) => void) {
        this.ready = ready;
    }

    mount() {
        return sensors.imu.onStopped(event => {
            if (event.streamId !== this.lease?.streamId) return;
            this.stop();
            if (calibration.pending) calibration.finish("校准已停止，请确认眼镜在线并重试");
        });
    }

    stop() {
        this.epoch++;
        this.ready(false);
        this.sample = undefined;
        if (this.deadline) clearTimeout(this.deadline);
        const lease = this.lease;
        this.lease = undefined;
        if (lease) this.transition = this.transition.then(() => lease.stop()).catch(() => {});
    }

    start(mode: CaptureMode, onGesture: (gesture: Gesture) => void) {
        this.stop();
        const epoch = this.epoch;
        this.transition = this.transition.then(async () => {
            if (epoch !== this.epoch) return;
            const caps = await sensors.imu.capabilities({ target: "glasses" });
            const frame = caps.coordinateFrames.includes("device") ? "device" : "sensor";
            const saved = bridge.settings.calibration;
            if (!caps.available || !caps.coordinateFrames.includes(frame) || !caps.components.includes("gyroscope")
                || !caps.components.includes("accelerometer") || caps.minFrequencyHz > 50 || caps.maxFrequencyHz < 50) {
                if (mode !== "gesture") calibration.finish("当前眼镜无法提供校准所需的 IMU 采样");
                return;
            }
            if (epoch !== this.epoch || (mode === "gesture" && !saved)) return;
            const lease = await sensors.imu.start({
                target: "glasses", components: ["gyroscope", "accelerometer"], coordinateFrame: frame, frequencyHz: 50,
            });
            if (epoch !== this.epoch) { await lease.stop(); return; }
            this.lease = lease;
            const gyro = lease.components.find(item => item.component === "gyroscope");
            const frameId = frame === "device" ? caps.mountingProfileId : (gyro?.nativeFrameId ?? 0);
            if (mode !== "gesture") {
                this.calibrate(mode, frameId);
            } else if (saved && saved.frameId === frameId) {
                const detector = new GestureDetector(saved.nod, saved.shake);
                this.sample = event => {
                    const value = event.gyroscope;
                    if (!value || value.clockId !== gyro?.clockId) return;
                    const gesture = detector.feed({ time: value.timestampUs / 1000, values: [value.x, value.y, value.z] });
                    if (gesture) { this.stop(); onGesture(gesture); }
                };
                this.deadline = setTimeout(() => this.stop(), 15_000);
                this.ready(true);
            } else {
                await lease.stop();
                this.lease = undefined;
            }
        }).catch(() => {
            if (epoch !== this.epoch) return;
            this.stop();
            if (mode !== "gesture") calibration.finish("传感器未开启，请检查眼镜、前台状态和权限");
        });
    }

    private calibrate(step: Step, frameId: number) {
        const saved = bridge.settings.calibration;
        let start: number | undefined;
        const trace: number[][] = [[-1, saved?.nod ?? -1, saved?.shake ?? -1, frameId]];
        const detector = saved ? new GestureDetector(saved.nod, saved.shake) : undefined;
        const detected: Gesture[] = [];
        const gyro = this.lease?.components.find(item => item.component === "gyroscope");
        calibration.report("先静止一秒，再自然摇头两次");
        this.sample = event => {
            const value = event.gyroscope;
            if (!value || value.clockId !== gyro?.clockId) return;
            start ??= value.timestampUs;
            const time = (value.timestampUs - start) / 1000;
            const values = [value.x, value.y, value.z];
            if (trace.length < 425) trace.push([Math.round(time), ...values.map(speed => Math.round(speed * 1000) / 1000)]);
            const eventGesture = detector?.feed({ time, values });
            if (eventGesture) detected.push(eventGesture);
        };
        this.deadline = setTimeout(() => {
            this.stop();
            for (let offset = 0; offset < trace.length; offset += 20) {
                logger.log(`[rorca-imu-diag] shake ${offset} ${JSON.stringify(trace.slice(offset, offset + 20))}`);
            }
            const shakeHits = detected.filter(value => value === "shake").length;
            calibration.finish(`采样完成 · ${trace.length - 1} 帧 · 识别到 ${shakeHits} 次摇头`);
        }, 7500);
    }

    feed(event: IMUEvent) {
        if (event.streamId === this.lease?.streamId) this.sample?.(event);
    }
}

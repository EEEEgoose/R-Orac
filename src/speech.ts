import { speechRecognition, type SpeechError, type SpeechSession } from "rapp";

export class SpeechCapture {
    private session?: string;
    private epoch = 0;
    private finishing = false;
    private cleanups: (() => void)[] = [];
    private status?: (message: string, ready: boolean) => void;
    private result?: (text: string) => void;

    async start(status: (message: string, ready: boolean) => void, result: (text: string) => void) {
        this.cancel();
        const epoch = this.epoch;
        this.status = status;
        this.result = result;
        status("正在准备语音…", false);
        try {
            const caps = await speechRecognition.capabilities();
            if (epoch !== this.epoch) return;
            if (!caps.available) { status("语音未就绪，请用预设或手机", false); return; }
            const early: (SpeechSession | SpeechError)[] = [];
            const receive = (event: SpeechSession | SpeechError) => {
                if (epoch !== this.epoch) return;
                if (!this.session) { early.push(event); return; }
                if (event.sessionId !== this.session) return;
                if ("code" in event) {
                    this.cancel();
                    status(event.code === "ASR_UNCONFIGURED" ? "语音未就绪，请用预设或手机" : "没有听清，请重试", false);
                } else if (event.state === "completed") void this.finish();
                else if (event.state === "recognizing") status("正在处理…", false);
                else if (event.state === "recording") status("正在听…", true);
                else if (event.state === "cancelled") { this.cancel(); status("语音已取消", false); }
            };
            this.cleanups.push(
                speechRecognition.onState(receive),
                speechRecognition.onError(receive),
            );
            const session = await speechRecognition.start({ source: "default", language: "zh-CN" });
            if (epoch !== this.epoch) {
                await speechRecognition.cancel(session.sessionId);
                return;
            }
            this.session = session.sessionId;
            receive(session);
            for (const event of early) receive(event);
        } catch {
            if (epoch === this.epoch) { this.cancel(); status("语音未能启动，请用预设或手机", false); }
        }
    }

    async finish() {
        const session = this.session;
        const epoch = this.epoch;
        if (!session || this.finishing) return;
        this.finishing = true;
        this.status?.("正在处理…", false);
        try {
            const { text } = await speechRecognition.finish(session);
            if (epoch !== this.epoch) return;
            this.status?.("已完成", false);
            if (text.trim()) this.result?.(text.trim());
            else this.status?.("没有听清，请重试", false);
        } catch {
            if (epoch === this.epoch) this.status?.("没有听清，请重试", false);
        } finally {
            if (epoch === this.epoch) this.cancel();
        }
    }

    cancel() {
        this.epoch++;
        for (const cleanup of this.cleanups.splice(0)) cleanup();
        if (this.session) void speechRecognition.cancel(this.session).catch(() => {});
        this.session = undefined;
        this.finishing = false;
    }
}

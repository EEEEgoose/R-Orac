import { storage, WebSocketClient, webSocketTrust } from "rapp";
import { protocol, type AlertItem, type BridgeMessage, type Command, type CommandResult, type WorkspaceState } from "./protocol";

interface Pairing {
    url: string;
    certificateSha256: string;
    token: string;
}

type Intent = Omit<Extract<Command, { type: "cmd.send_message" }>, "clientRequestId">
    | Omit<Extract<Command, { type: "cmd.read_reply" }>, "clientRequestId">
    | Omit<Extract<Command, { type: "cmd.resolve_gate" }>, "clientRequestId">;

export interface BridgeView extends WorkspaceState {
    connection: "idle" | "authorizing" | "connecting" | "online" | "offline";
    endpoint: string;
    notice: string;
}

export interface Settings {
    presets: [string, string, string];
    gestures: boolean;
    calibration?: { frameId: number; nod: number; shake: number };
}

function parsePairing(code: string): Pairing {
    const invite = new URL(code.trim());
    if (invite.protocol !== "rorca:" || invite.hostname !== "pair") throw new Error();
    const endpoint = new URL(invite.searchParams.get("url") ?? "");
    const certificateSha256 = invite.searchParams.get("certificateSha256") ?? "";
    const token = invite.searchParams.get("token") ?? "";
    if (endpoint.protocol !== "wss:" || endpoint.pathname !== "/ws" || endpoint.username || endpoint.password
        || endpoint.search || endpoint.hash || !/^[a-f0-9]{64}$/.test(certificateSha256)
        || !/^[\w-]{43}$/.test(token)) throw new Error();
    return { url: endpoint.href, certificateSha256, token };
}

const empty = { worktrees: [], gates: [] };
const unknown: CommandResult = { ok: false, status: "unknown", message: "结果未明，请先在 Orca 确认" };

class BridgeStore {
    view: BridgeView = { ...empty, connection: "idle", endpoint: "", notice: "请粘贴 Mac 桥接配对码" };
    settings: Settings = { presets: ["继续", "先跑测试", "汇报当前进展"], gestures: false };
    private listeners = new Set<(alert?: AlertItem) => void>();
    private socket?: WebSocketClient;
    private pairing?: Pairing;
    private reconnect?: ReturnType<typeof setTimeout>;
    private epoch = 0;
    private retries = 0;
    private request = 0;
    private readonly requestPrefix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    private pending = new Map<string, (result: CommandResult) => void>();

    async load() {
        const presets = await storage.get<string[]>("presets");
        const gestures = await storage.get<boolean>("gestures");
        const calibration = await storage.get<{ frameId: number; nod: number; shake: number }>("calibration");
        this.settings = {
            presets: presets?.length === 3 ? [presets[0], presets[1], presets[2]] : this.settings.presets,
            gestures: gestures === true,
            calibration: calibration ?? undefined,
        };
        const endpoint = await storage.get<{url: string; certificateSha256: string}>("endpoint");
        if (endpoint && !this.pairing && this.view.connection === "idle") this.update({ endpoint: endpoint.url });
        else this.emit();
    }

    async configure(settings: Settings) {
        this.settings = settings;
        this.emit();
        await storage.set("presets", settings.presets);
        await storage.set("gestures", settings.gestures);
        if (settings.calibration) await storage.set("calibration", settings.calibration);
    }

    subscribe(listener: (alert?: AlertItem) => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    private emit(alert?: AlertItem) {
        for (const listener of this.listeners) listener(alert);
    }

    private update(view: Partial<BridgeView>) {
        this.view = { ...this.view, ...view };
        this.emit();
    }

    async pair(code: string): Promise<boolean> {
        let pairing: Pairing;
        try {
            pairing = parsePairing(code);
        } catch {
            this.update({ notice: "配对码格式不正确" });
            return false;
        }
        if (this.view.connection === "authorizing") return false;
        const epoch = this.reset();
        this.retries = 0;
        this.update({ ...empty, error: undefined, connection: "authorizing", endpoint: pairing.url, notice: "请在 Host 确认配对" });
        try {
            await webSocketTrust.authorize({ url: pairing.url, certificateSha256: pairing.certificateSha256 });
        } catch {
            if (epoch === this.epoch) this.update({ connection: "offline", notice: "Host 未授权，或当前版本不支持配对" });
            return false;
        }
        if (epoch !== this.epoch) return false;
        this.pairing = pairing;
        this.connect();
        return true;
    }

    disconnect() {
        this.reset();
        void webSocketTrust.revoke().catch(() => {});
        this.update({ ...empty, error: undefined, connection: "idle", notice: "已断开，重新粘贴配对码可连接" });
    }

    private reset() {
        this.epoch++;
        this.pairing = undefined;
        if (this.reconnect) clearTimeout(this.reconnect);
        if (this.socket) void this.socket.close().catch(() => {});
        this.socket = undefined;
        for (const finish of this.pending.values()) finish(unknown);
        return this.epoch;
    }

    private connect() {
        const pairing = this.pairing;
        if (!pairing) return;
        const { url, certificateSha256 } = pairing;
        const epoch = ++this.epoch;
        const socket = new WebSocketClient();
        this.socket = socket;
        let lastSeq = -1;
        let lastAlert = -1;
        let chunks = "";
        let authenticated = false;
        let ready = false;
        this.update({ connection: "connecting", notice: "正在连接 Mac 桥接" });
        const deadline = setTimeout(() => lost(), 12_000);
        const offMessage = socket.onMessage(receive);
        const offClose = socket.onClose(lost);
        const offError = socket.onError(lost);
        const close = () => {
            clearTimeout(deadline);
            offMessage();
            offClose();
            offError();
            void socket.close().catch(() => {});
        };
        const store = this;
        function lost() {
            close();
            if (epoch !== store.epoch) return;
            store.epoch++;
            store.socket = undefined;
            for (const finish of store.pending.values()) finish(unknown);
            const delay = [1000, 2000, 4000, 8000, 15000][store.retries++];
            store.update({ connection: "offline", notice: delay ? "连接中断，正在重连" : "连接失败，请检查 Mac 后重新配对" });
            if (delay) store.reconnect = setTimeout(() => store.connect(), delay);
        }
        function receive(raw: unknown) {
            if (epoch !== store.epoch || typeof raw !== "string") return;
            let message: BridgeMessage;
            try {
                const frame = JSON.parse(raw);
                if (frame.type === "chunk") {
                    chunks += frame.text;
                    if (!frame.last) return;
                    message = JSON.parse(chunks);
                    chunks = "";
                } else message = frame;
            } catch {
                lost();
                return;
            }
            if (message.type === "auth.error") {
                close();
                store.reset();
                void webSocketTrust.revoke().catch(() => {});
                store.update({ connection: "offline", notice: message.message });
            } else if (message.type === "auth.ok" && message.protocol === protocol) {
                authenticated = true;
            } else if (authenticated && message.type === "snapshot" && message.seq > lastSeq) {
                lastSeq = message.seq;
                if (!ready) {
                    ready = true;
                    clearTimeout(deadline);
                    store.retries = 0;
                    void storage.set("endpoint", { url, certificateSha256 }).catch(() => {});
                }
                store.update({ connection: "online", notice: message.error ?? "Mac 桥接已连接",
                    worktrees: message.worktrees, gates: message.gates, error: message.error });
            } else if (ready && message.type === "alert" && message.seq > lastAlert) {
                lastAlert = message.seq;
                store.emit(message);
            } else if (ready && message.type === "cmd.ack") {
                store.pending.get(message.clientRequestId)?.(message);
            }
        }
        void socket.connect({ url: pairing.url }).then(() => {
            if (epoch !== this.epoch) return close();
            return socket.send(JSON.stringify({ type: "auth", protocol, token: pairing.token, clientName: "R-orca" }));
        }).catch(lost);
    }

    async send(intent: Intent): Promise<CommandResult> {
        const socket = this.socket;
        if (!socket || this.view.connection !== "online" || this.view.error) {
            return { ok: false, status: "failed", message: "请先连接 Mac 桥接与 Orca" };
        }
        const clientRequestId = `${this.requestPrefix}-${++this.request}`;
        const payload = JSON.stringify({ ...intent, clientRequestId });
        if (payload.length > 16_000) return { ok: false, status: "failed", message: "消息太长，请在电脑发送" };
        return new Promise(resolve => {
            const finish = (result: CommandResult) => {
                this.pending.delete(clientRequestId);
                clearTimeout(deadline);
                resolve(result);
            };
            const deadline = setTimeout(() => finish(unknown), 20_000);
            this.pending.set(clientRequestId, finish);
            void socket.send(payload).catch(() => finish(unknown));
        });
    }
}

export const bridge = new BridgeStore();

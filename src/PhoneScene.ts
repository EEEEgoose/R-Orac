import { Button, Column, Dimension, ForEach, Scroll, Space, Text, TextField, UIScene,
    scanner, speechRecognition, state, type UI } from "rapp";
import { bridge } from "./bridgeStore";
import { calibration } from "./headGestures";
import type { AgentItem } from "./protocol";

type RowItem = { id: string; name: string; agent?: AgentItem };
const full = Dimension.percent(1);

export class PhoneScene extends UIScene {
    private readonly invite = state("");
    private readonly connection = state("");
    private readonly endpoint = state("");
    private readonly note = state("");
    private readonly speech = state("正在检查语音能力");
    private readonly rows = state<RowItem>([]);
    private readonly targetLabel = state("选择一个 Agent");
    private readonly reply = state("");
    private readonly replyStatus = state("");
    private readonly draft = state("");
    private readonly presets = [state(""), state(""), state("")] as const;
    private readonly gestureLabel = state("");
    private readonly calibrationStatus = state("");
    private readonly calibrationButton = state("开始点头校准");
    private readonly calibrating = state(false);
    private readonly canSend = state(false);
    private readonly busy = state(false);
    private target?: AgentItem;
    private replyRequest = 0;
    private syncedWorktrees = bridge.view.worktrees;

    protected override onCreate() {
        this.presets.forEach((field, index) => field.set(bridge.settings.presets[index]));
        this.sync();
        this.container.registerSceneCleanup(bridge.subscribe(() => this.sync()));
        this.container.registerSceneCleanup(calibration.subscribe((message, button, busy) => {
            this.calibrationStatus.set(message);
            this.calibrationButton.set(button);
            this.calibrating.set(busy);
        }));
        this.container.registerSceneCleanup(() => calibration.cancel());
        void speechRecognition.capabilities().then(caps => this.speech.set(caps.available
            ? "语音已就绪" : "语音未就绪，可使用预设或手机输入")).catch(() => this.speech.set("当前 Host 无法查询语音能力"));
    }

    private sync() {
        const view = bridge.view;
        this.connection.set(view.notice);
        this.endpoint.set(view.endpoint);
        this.gestureLabel.set(bridge.settings.gestures ? "关闭点头与摇头" : "开启点头与摇头");
        if (this.syncedWorktrees !== view.worktrees || !this.rows.get().length) {
            this.syncedWorktrees = view.worktrees;
            this.rows.set(view.worktrees.flatMap<RowItem>(worktree => [
                { id: worktree.id, name: worktree.name },
                ...worktree.agents.map(agent => ({ id: agent.id, name: `${agent.name} · ${agent.state}`, agent })),
            ]));
        }
        if (this.target) {
            const id = this.target.id;
            const row = this.rows.get().find(item => item.id === id);
            if (row?.agent) this.target = row.agent;
        }
        this.canSend.set(Boolean(this.target && view.connection === "online" && !view.error
            && this.rows.get().some(row => row.id === this.target?.id)));
    }

    private select(agent: AgentItem) {
        this.target = agent;
        const worktree = bridge.view.worktrees.find(item => item.agents.some(entry => entry.id === agent.id));
        this.targetLabel.set(`${worktree?.name ?? ""} · ${agent.name}`);
        this.reply.set(agent.reply || "暂无 Agent 回复");
        const view = bridge.view;
        this.canSend.set(view.connection === "online" && !view.error);
        void this.readReply();
    }

    private async readReply() {
        const agent = this.target;
        if (!agent) return;
        const request = ++this.replyRequest;
        this.replyStatus.set("正在读取回复");
        const result = await bridge.send({ type: "cmd.read_reply", targetId: agent.id, targetKind: agent.kind });
        if (request !== this.replyRequest || this.target?.id !== agent.id) return;
        if (result.reply) this.reply.set(result.reply);
        else this.reply.set(agent.reply || "暂无 Agent 回复");
        this.replyStatus.set(result.message);
    }

    private async pair(code: string) {
        if (await bridge.pair(code)) this.invite.set("");
    }

    private async scan() {
        try {
            const caps = await scanner.capabilities();
            if (!caps.available || !caps.formats.includes("qrCode")) {
                this.note.set("当前 Host 无法扫码，请粘贴配对码");
                return;
            }
            const result = await scanner.scan({ formats: ["qrCode"] });
            if (result) await this.pair(result.text);
        } catch {
            this.note.set("无法扫码，请粘贴配对码");
        }
    }

    private async send() {
        const agent = this.target;
        const text = this.draft.get().trim();
        if (!agent || !text || this.busy.get() || !this.canSend.get()) return;
        this.busy.set(true);
        this.note.set("正在提交");
        try {
            const result = await bridge.send({ type: "cmd.send_message", targetId: agent.id, targetKind: agent.kind, text });
            if (result.ok && text === this.draft.get().trim()) this.draft.set("");
            this.note.set(result.message);
        } finally {
            this.busy.set(false);
        }
    }

    private async savePresets() {
        const presets = this.presets.map(field => field.get().trim()) as [string, string, string];
        if (presets.some(value => !value || [...value].length > 32)) {
            this.note.set("每条快捷回复需要填写 1–32 个字符");
            return;
        }
        try {
            await bridge.configure({ ...bridge.settings, presets });
            this.note.set("快捷回复已保存");
        } catch {
            this.note.set("快捷回复暂未保存到手机");
        }
    }

    protected override buildContent(): UI {
        return Scroll({axis: "vertical"}, [
            Column({}, [
                Text({str: "R-orca"}).style({fontSize: 28}),
                Text({str: this.connection}),
                Text({str: this.endpoint}),
                TextField({bind: this.invite, obscureText: true, placeholder: "粘贴 Mac 桥接配对码"}).style({width: full, height: 48}),
                Button({label: "连接 Mac"}).design({kind: "primary"}).style({width: full, height: 46}).onClick(() => void this.pair(this.invite.get())),
                Button({label: "扫描配对码"}).style({width: full, height: 44}).onClick(() => void this.scan()),
                Button({label: "断开 Mac"}).style({width: full, height: 44}).onClick(() => bridge.disconnect()),
                Space(20),
                Text({str: "工作区"}).style({fontSize: 22}),
                ForEach(this.rows, row => {
                    return row.agent
                        ? Button({label: row.name}).style({width: full, height: 44}).onClick(() => { if (row.agent) this.select(row.agent); })
                        : Text({str: row.name}).style({fontSize: 18});
                }),
                Space(12),
                Text({str: this.targetLabel}).style({fontSize: 20}),
                Button({label: "刷新回复"}).style({width: full, height: 44, disabled: !this.canSend.get()}).onClick(() => void this.readReply()),
                Text({str: this.replyStatus}),
                Text({str: this.reply}).style({width: full}),
                TextField({bind: this.draft, placeholder: "输入要发给当前 Agent 的消息", multiline: true, minLines: 3, maxLines: 8})
                    .style({width: full, height: 108}),
                Button({label: "发送消息"}).design({kind: "primary"})
                    .style({width: full, height: 46, disabled: this.busy.get() || !this.canSend.get()}).onClick(() => void this.send()),
                Text({str: this.note}),
                Space(20),
                Text({str: "镜上快捷回复"}).style({fontSize: 22}),
                TextField({bind: this.presets[0], placeholder: "回复 1", maxLength: 32}).style({width: full, height: 44}),
                TextField({bind: this.presets[1], placeholder: "回复 2", maxLength: 32}).style({width: full, height: 44}),
                TextField({bind: this.presets[2], placeholder: "回复 3", maxLength: 32}).style({width: full, height: 44}),
                Button({label: "保存快捷回复"}).style({width: full, height: 44}).onClick(() => void this.savePresets()),
                Space(20),
                Text({str: this.speech}),
                Button({label: this.gestureLabel}).style({width: full, height: 44}).onClick(() => {
                    void bridge.configure({ ...bridge.settings, gestures: !bridge.settings.gestures })
                        .catch(() => this.note.set("手势设置暂未保存到手机"));
                }),
                Text({str: this.calibrationStatus}).style({width: full}),
                Button({label: this.calibrationButton, disabled: this.calibrating}).style({width: full, height: 44})
                    .onClick(() => calibration.start()),
            ]).style({width: full, padding: 18}),
        ]).style({width: full, height: full});
    }
}

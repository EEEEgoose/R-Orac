import { appContext, Button, Color, Column, IMUEvent, KeyEvent, Row, Space, Text, UIScene, state,
    type DesignTokenOverrides, type InputEvent, type State, type UI } from "rapp";
import { bridge } from "./bridgeStore";
import { calibration, HeadGestures } from "./headGestures";
import type { AgentItem, AlertItem } from "./protocol";
import { SpeechCapture } from "./speech";

const black = 0x000000;
const green = 0x44ff66;
const lowGreen = Color.argb(0x3344ff66);
const muted = Color.argb(0x6644ff66);
const actionBackground = { normal: black, focused: lowGreen, disabled: black };
type Page = "off" | "peek" | "inspect" | "alert" | "gate" | "menu" | "presets" | "speech" | "confirm" | "receipt";
type Action = { label: string; run: () => void };

function shorten(text: string, length: number) {
    const chars = [...text.replace(/\s+/g, " ")];
    return chars.length > length ? chars.slice(0, length - 1).join("") + "…" : chars.join("");
}

function stateName(value: string) {
    return ({ working: "运行中", done: "已完成", waiting: "待确认", blocked: "待确认", inactive: "空闲",
        error: "出错", failed: "失败", interrupted: "已中断" } as Record<string, string>)[value] ?? value;
}

export class GlassesScene extends UIScene {
    private page: Page = "off";
    private readonly screen = state("off");
    private readonly title = state("");
    private readonly fontSize = state(22);
    private readonly summary = state("");
    private readonly hint = state("");
    private readonly labels = [state(""), state(""), state("")];
    private actions: (Action | undefined)[] = [];
    private readonly motion = new HeadGestures(enabled => {
        this.hint.set(enabled ? this.page === "gate" ? "点头批准 · 摇头拒绝"
            : this.page === "alert" ? "点头继续 · 摇头收起" : "点头发送 · 摇头取消" : "");
    });
    private readonly speech = new SpeechCapture();
    private readonly queue: AlertItem[] = [];
    private readonly seenGates = new Set<string>();
    private activeAlert?: AlertItem;
    private workspaceId = "";
    private agent?: AgentItem;
    private draft = "";
    private draftBack: Page = "menu";
    private presetIndex = 0;
    private timer?: ReturnType<typeof setTimeout>;
    private visible = true;
    private speechStatus = "";
    private speechReady = false;
    private receipt = "";

    protected override onCreate() {
        this.setFocusWrapEnabled(false);
        this.container.registerSceneCleanup(bridge.subscribe(alert => this.sync(alert)));
        for (const gate of bridge.view.gates) {
            this.sync({ level: "focus", kind: "gate_pending", title: gate.title, summary: gate.summary, targetId: gate.id });
        }
        this.container.registerSceneCleanup(this.motion.mount());
        calibration.handler = step => {
            if (!step || !this.visible) {
                this.motion.stop();
                calibration.finish(step ? "请先唤醒眼镜场景" : "校准已取消");
            } else this.motion.start(step, () => {});
        };
        this.container.registerSceneCleanup(appContext.onSceneVisibilityChanged(change => {
            if (change.target !== "glasses") return;
            this.visible = change.visible;
            if (!change.visible) this.show("off");
            else this.present();
        }));
        this.container.registerSceneCleanup(() => {
            calibration.cancel();
            calibration.handler = undefined;
            this.motion.stop();
            this.speech.cancel();
            if (this.timer) clearTimeout(this.timer);
        });
    }

    protected override designToken(): DesignTokenOverrides {
        return { colors: { primaryColor: green, onPrimaryColor: black, textColor: green,
            backgroundColor: black, surfaceColor: black, focusColor: green,
            focusContainerColor: lowGreen, onFocusContainerColor: green, outlineColor: green } };
    }

    protected override onInputEvent(event: InputEvent) {
        if (event instanceof IMUEvent) this.motion.feed(event);
        else if (this.page === "off" && event instanceof KeyEvent
            && (event.key === "ArrowLeft" || event.key === "ArrowRight")) this.show("inspect");
    }

    private sync(alert?: AlertItem) {
        if (alert) {
            if (alert.kind === "gate_pending" && this.seenGates.has(alert.targetId)) return;
            if (alert.level === "focus" || this.page === "off") this.queue.push(alert);
        }
        const view = bridge.view;
        if (!calibration.pending && (!bridge.settings.gestures || view.connection !== "online" || view.error)) this.motion.stop();
        if (this.page === "gate" && !view.error && view.connection === "online"
            && !view.gates.some(gate => gate.id === this.activeAlert?.targetId)) this.show("inspect");
        else if (this.page === "inspect") this.render();
        this.present();
    }

    private present() {
        if (!this.visible || !(["off", "inspect", "peek"] as Page[]).includes(this.page)
            || bridge.view.connection !== "online" || bridge.view.error) return;
        while (this.queue.length) {
            const alert = this.queue.shift()!;
            if (alert.kind === "gate_pending") {
                if (this.seenGates.has(alert.targetId) || !bridge.view.gates.some(gate => gate.id === alert.targetId)) continue;
                this.seenGates.add(alert.targetId);
            }
            if (alert.level === "peek" && this.page !== "off") continue;
            this.activeAlert = alert;
            this.agent = bridge.view.worktrees.flatMap(worktree => worktree.agents).find(agent => agent.id === alert.targetId);
            if (alert.level === "peek") {
                this.show("peek");
                this.timer = setTimeout(() => this.show("off"), 4000);
            } else this.show(alert.kind === "gate_pending" ? "gate" : "alert");
            return;
        }
    }

    private show(page: Page) {
        if (this.timer) clearTimeout(this.timer);
        if (this.page === "speech" && page !== "speech") this.speech.cancel();
        if (!calibration.pending || !this.visible) this.motion.stop();
        if (!this.visible && calibration.pending) calibration.finish("眼镜场景已隐藏，校准停止");
        this.page = page;
        this.render();
        this.screen.set(page);
        if (this.visible && !calibration.pending && bridge.settings.gestures
            && bridge.view.connection === "online" && !bridge.view.error
            && (page === "gate" || page === "alert" || page === "confirm")) {
            this.motion.start("gesture", gesture => {
                if (this.page !== page) return;
                if (page === "gate") void this.resolve(gesture === "nod" ? "approved" : "rejected");
                else if (page === "confirm") {
                    if (gesture === "nod") void this.send();
                    else this.show("menu");
                } else if (gesture === "nod" && this.agent) this.confirm("继续", "alert");
                else this.dismiss();
            });
        }
    }

    private dismiss() {
        this.show("off");
        this.present();
    }

    private inspectBy(offset: number) {
        const worktrees = bridge.view.worktrees;
        const index = worktrees.findIndex(worktree => worktree.id === this.workspaceId);
        const next = worktrees[index + offset];
        if (next) { this.workspaceId = next.id; this.render(); }
    }

    private confirm(text: string, back: Page) {
        this.draft = text;
        this.draftBack = back;
        this.show("confirm");
    }

    private record() {
        if (!this.agent) return;
        this.speechStatus = "正在准备语音…";
        this.speechReady = false;
        this.show("speech");
        void this.speech.start((message, ready) => {
            this.speechStatus = message;
            this.speechReady = ready;
            if (this.page === "speech") this.render();
        }, text => {
            if (this.page !== "speech") return;
            if ([...text].length > 32) {
                this.speechStatus = "内容较长，请在手机输入";
                this.speechReady = false;
                this.render();
            } else this.confirm(text, "speech");
        });
    }

    private async send() {
        const agent = this.agent;
        if (this.page !== "confirm" || !agent) return;
        this.receipt = "正在提交";
        this.show("receipt");
        const result = await bridge.send({ type: "cmd.send_message", targetId: agent.id, targetKind: agent.kind, text: this.draft });
        if (this.page !== ("receipt" as Page)) return;
        this.receipt = result.message;
        this.render();
    }

    private async resolve(resolution: "approved" | "rejected") {
        const gateId = this.activeAlert?.targetId;
        if (this.page !== "gate" || !gateId) return;
        this.receipt = "正在提交审批";
        this.show("receipt");
        const result = await bridge.send({ type: "cmd.resolve_gate", gateId, resolution });
        if (this.page !== ("receipt" as Page)) return;
        this.receipt = result.message;
        this.render();
    }

    private render() {
        const view = bridge.view;
        const alert = this.activeAlert;
        const back = { label: "返回", run: () => this.show("inspect") };
        const close = { label: "收起", run: () => this.dismiss() };
        let title = "";
        let lines: string[] = [];
        let actions: (Action | undefined)[] = [];
        switch (this.page) {
            case "peek":
                title = alert?.title ?? "";
                lines = alert?.summary.slice(0, 1) ?? [];
                break;
            case "inspect": {
                const worktrees = view.worktrees;
                const index = Math.max(0, worktrees.findIndex(worktree => worktree.id === this.workspaceId));
                const item = worktrees[index];
                const agent = item?.agents[0];
                if (item) this.workspaceId = item.id;
                title = item ? `[${index + 1}/${worktrees.length}] ${item.name} · ${stateName(item.state)}` : "工作区巡检";
                lines = view.connection !== "online" || view.error ? ["请在手机连接 Orca"] : agent
                    ? [`${agent.name} · ${stateName(agent.state)}`, ...agent.summary.slice(0, 2)]
                    : [item ? "当前没有可用 Agent" : "暂无活跃工作区"];
                actions = [
                    index > 0 ? { label: "上一区", run: () => this.inspectBy(-1) } : undefined,
                    index + 1 < worktrees.length ? { label: "下一区", run: () => this.inspectBy(1) } : undefined,
                    agent && view.connection === "online" && !view.error
                        ? { label: "操作", run: () => { this.agent = agent; this.show("menu"); } } : close,
                ];
                break;
            }
            case "gate":
                title = alert?.title ?? "等待审批";
                lines = alert?.summary.slice(0, 2) ?? [];
                actions = [{ label: "批准", run: () => void this.resolve("approved") },
                    { label: "拒绝", run: () => void this.resolve("rejected") }, close];
                break;
            case "alert":
                title = alert?.title ?? "Agent 提醒";
                lines = alert?.summary.slice(0, 2) ?? [];
                actions = [this.agent ? { label: "快捷回复", run: () => { this.presetIndex = 0; this.show("presets"); } } : undefined,
                    this.agent ? { label: "语音回复", run: () => this.record() } : undefined, close];
                break;
            case "menu":
                title = this.agent ? `回复 ${this.agent.name}` : "操作";
                actions = [{ label: "快捷回复", run: () => { this.presetIndex = 0; this.show("presets"); } },
                    { label: "语音回复", run: () => this.record() }, close];
                break;
            case "presets": {
                const presets = bridge.settings.presets;
                const preset = presets[this.presetIndex];
                title = `快捷回复 ${this.presetIndex + 1}/${presets.length}`;
                lines = [preset];
                actions = [
                    { label: "选择", run: () => this.confirm(preset, "presets") },
                    this.presetIndex < presets.length - 1
                        ? { label: "下一条", run: () => { this.presetIndex++; this.render(); } } : undefined,
                    { label: "返回", run: () => this.show("menu") },
                ];
                break;
            }
            case "speech":
                title = "语音回复";
                lines = [this.speechStatus];
                actions = [this.speechReady ? { label: "说完了", run: () => void this.speech.finish() } : undefined,
                    { label: "取消", run: () => this.show("menu") }];
                break;
            case "confirm": {
                title = `发往 ${this.agent?.name ?? "Agent"}`;
                const draft = [...shorten(this.draft, 32)];
                lines = [draft.slice(0, 16).join(""), draft.slice(16).join("")];
                actions = [{ label: "确认发送", run: () => void this.send() },
                    { label: "重选", run: () => this.draftBack === "speech" ? this.record() : this.show(this.draftBack) },
                    { label: "取消", run: () => this.show("menu") }];
                break;
            }
            case "receipt":
                title = this.receipt;
                actions = this.receipt.startsWith("正在") ? [] : [back, close];
                break;
        }
        this.actions = actions;
        this.fontSize.set(this.page === "gate" || this.page === "alert" ? 26 : this.page === "peek" ? 18 : 22);
        this.title.set(shorten(title, 24));
        this.summary.set(lines.map(line => shorten(line, this.page === "speech" ? 24 : 16)).join("\n"));
        this.labels.forEach((label, index) => label.set(actions[index]?.label ?? ""));
    }

    private button(label: State<string>, index: number) {
        return Button({label}).style({
            width: 160, height: 42, fontSize: 18, textColor: green, focusable: true, background: actionBackground,
        }).onClick(() => this.actions[index]?.run());
    }

    protected override buildContent(): UI {
        return Column({}, [
            this.screen.get() === "off"
                ? Text({str: ""}).style({width: 508, height: 204, background: black, focusable: true})
                    .onClick(() => this.show("inspect"))
                : this.screen.get() === "peek"
                    ? Column({justify: "end"}, [
                        Text({str: this.title, maxLines: 1}).style({width: 508, height: 25, textColor: green, fontSize: 18}),
                        Text({str: this.summary, maxLines: 1}).style({width: 508, height: 25, textColor: muted, fontSize: 18}),
                    ]).style({width: 508, height: 204})
                    : Column({}, [
                        Text({str: this.title, maxLines: 1}).style({width: 508, height: 38, textColor: green, fontSize: this.fontSize}),
                        Text({str: this.summary, maxLines: 3}).style({width: 508, height: 86, textColor: green, fontSize: 18}),
                        Row({}, [
                            this.labels[0].get() ? this.button(this.labels[0], 0) : Space(160),
                            Space(14),
                            this.labels[1].get() ? this.button(this.labels[1], 1) : Space(160),
                            Space(14),
                            this.labels[2].get() ? this.button(this.labels[2], 2) : Space(160),
                        ]).style({width: 508, height: 42}),
                        Text({str: this.hint, maxLines: 1}).style({width: 508, height: 28, textColor: muted, fontSize: 18}),
                    ]).style({width: 508, height: 204}),
        ]).style({width: 540, height: 220, padding: {left: 16, right: 16, top: 8, bottom: 8}, background: black});
    }
}

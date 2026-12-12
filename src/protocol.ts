export const protocol = "rorca.v1";

export interface AgentItem {
    id: string;
    kind: "chat" | "terminal";
    name: string;
    state: string;
    reply: string;
    summary: string[];
    readId?: string;
}

export interface WorktreeItem {
    id: string;
    name: string;
    state: string;
    agents: AgentItem[];
}

export interface GateItem {
    id: string;
    runId: string;
    title: string;
    summary: string[];
}

export interface WorkspaceState {
    worktrees: WorktreeItem[];
    gates: GateItem[];
    error?: string;
}

export type AlertKind = "gate_pending" | "agent_done" | "agent_waiting" | "agent_error";

export interface AlertItem {
    level: "peek" | "focus";
    kind: AlertKind;
    targetId: string;
    title: string;
    summary: string[];
}

export type Command =
    | { type: "cmd.send_message"; clientRequestId: string; targetId: string; targetKind: AgentItem["kind"]; text: string; steerNow?: boolean }
    | { type: "cmd.read_reply"; clientRequestId: string; targetId: string; targetKind: AgentItem["kind"] }
    | { type: "cmd.resolve_gate"; clientRequestId: string; gateId: string; resolution: "approved" | "rejected" };

export type CommandResult = {
    ok: boolean;
    status: "accepted" | "done" | "failed" | "unknown";
    message: string;
    orcaRequestId?: string;
    reply?: string;
};

export type BridgeMessage =
    | { type: "auth.ok"; protocol: typeof protocol }
    | { type: "auth.error"; message: string }
    | ({ type: "snapshot"; seq: number; timestamp: number } & WorkspaceState)
    | ({ type: "alert"; seq: number } & AlertItem)
    | ({ type: "cmd.ack"; clientRequestId: string } & CommandResult);

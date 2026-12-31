import type {
  PluginHookAgent,
  PluginHookContext,
  PluginSettings,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { preferences, type NotifyPreferences } from "../shared/preferences";
import { paseoHome, previewText, readServerId, sendPhonePush, type PhonePushResult } from "./push";

type PaseoApi = PluginHookContext["paseo"];
type SettingsHandle = PluginSettings<typeof preferences.schema>;

interface TimelineEntry {
  turnId?: string | null;
  item?: { type?: string; text?: string };
}

export function createNotifier(settings: SettingsHandle) {
  const pendingPermission = new Set<string>();

  return {
    onTurn(event: {
      agent: PluginHookAgent;
      turnId: string | null;
      outcome: PluginTurnOutcome;
      paseo: PaseoApi;
    }) {
      return deliverTurn(settings, event);
    },
    onPermission(event: { agent: PluginHookAgent; request: AgentPermissionRequest }) {
      if (pendingPermission.has(event.agent.id)) return Promise.resolve();
      pendingPermission.add(event.agent.id);
      return deliverPermission(settings, event).then((result) => {
        if (result.detail === "skipped" || result.status !== "sent") {
          pendingPermission.delete(event.agent.id);
        }
      });
    },
    onPermissionResolved(agentId: string) {
      pendingPermission.delete(agentId);
    },
    test(): Promise<PhonePushResult> {
      return sendPhonePush({
        title: "Phone notify",
        body: "Test notification. Finished turns, failures, and requests that need you will also be sent to this phone.",
      });
    },
  };
}

async function deliverTurn(
  settings: SettingsHandle,
  event: {
    agent: PluginHookAgent;
    turnId: string | null;
    outcome: PluginTurnOutcome;
    paseo: PaseoApi;
  },
): Promise<void> {
  const prefs = await readPreferences(settings);
  if (!prefs.enabled || !shouldNotifyAgent(event.agent, prefs)) return;
  if (event.outcome.kind === "completed" && !prefs.onCompleted) return;
  if (event.outcome.kind === "failed" && !prefs.onFailed) return;
  if (event.outcome.kind === "canceled" && !prefs.onCanceled) return;

  const titleName = agentName(event.agent);
  const reason = event.outcome.kind === "failed" ? "error" : "finished";
  const title =
    event.outcome.kind === "failed"
      ? `${titleName} failed`
      : event.outcome.kind === "canceled"
        ? `${titleName} canceled`
        : `${titleName} finished`;
  const body = await turnBody(event);
  const result = await sendPhonePush({
    title,
    body,
    data: attentionData(event.agent, reason),
  });
  logResult(event.agent.id, reason, result);
}

async function deliverPermission(
  settings: SettingsHandle,
  event: { agent: PluginHookAgent; request: AgentPermissionRequest },
): Promise<PhonePushResult> {
  const prefs = await readPreferences(settings);
  if (!prefs.enabled || !prefs.onPermission || !shouldNotifyAgent(event.agent, prefs)) {
    return { devices: 0, status: "sent", detail: "skipped" };
  }
  const result = await sendPhonePush({
    title: `${agentName(event.agent)} needs you`,
    body: permissionBody(event.request),
    data: attentionData(event.agent, "permission"),
  });
  logResult(event.agent.id, "permission", result);
  return result;
}

async function readPreferences(settings: SettingsHandle): Promise<NotifyPreferences> {
  try {
    const state = await settings.read();
    if (state.status === "ready") return state.values;
  } catch (error) {
    console.error(
      "phone-notify: settings read failed",
      error instanceof Error ? error.message : "unknown",
    );
  }
  return preferences.schema.parse({});
}

function shouldNotifyAgent(agent: PluginHookAgent, prefs: NotifyPreferences): boolean {
  if (agent.background) return false;
  if (agent.parentAgentId && !prefs.includeSubagents) return false;
  return true;
}

function agentName(agent: PluginHookAgent): string {
  const title = agent.title?.trim();
  return title && title.length > 0 ? title : "Agent";
}

async function turnBody(event: {
  agent: PluginHookAgent;
  turnId: string | null;
  outcome: PluginTurnOutcome;
  paseo: PaseoApi;
}): Promise<string> {
  if (event.outcome.kind === "failed") {
    return previewText(event.outcome.error.message) ?? "The turn failed.";
  }
  if (event.outcome.kind === "canceled") return "The turn was canceled.";
  const preview = await latestAssistantPreview(event.paseo, event.agent.id, event.turnId);
  return preview ?? "The turn finished.";
}

async function latestAssistantPreview(
  paseo: PaseoApi,
  agentId: string,
  turnId: string | null,
): Promise<string | null> {
  if (!turnId) return null;
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({
      direction: "tail",
      limit: 1,
      wholeTurns: true,
    });
    const entries = (page.entries ?? []) as TimelineEntry[];
    const chunks: string[] = [];
    for (const entry of entries) {
      if (entry.turnId !== turnId) continue;
      if (entry.item?.type === "assistant_message" && typeof entry.item.text === "string") {
        chunks.push(entry.item.text);
      }
    }
    return previewText(chunks.join(""));
  } catch (error) {
    console.error(
      "phone-notify: timeline read failed",
      error instanceof Error ? error.message : "unknown",
    );
    return null;
  }
}

function permissionBody(request: AgentPermissionRequest): string {
  const title = request.title?.trim();
  const description = request.description?.trim();
  const parts = [title, description && description !== title ? description : null].filter(
    (part): part is string => !!part,
  );
  if (parts.length > 0) return previewText(parts.join(" ")) ?? "A request needs you.";
  const name = request.name?.trim();
  return name && name.length > 0 ? name : "A request needs you.";
}

function attentionData(
  agent: PluginHookAgent,
  reason: "finished" | "error" | "permission",
): Record<string, unknown> {
  const serverId = readServerId(paseoHome());
  return {
    ...(serverId ? { serverId } : {}),
    ...(agent.workspaceId ? { workspaceId: agent.workspaceId } : {}),
    agentId: agent.id,
    reason,
  };
}

function logResult(agentId: string, reason: string, result: PhonePushResult): void {
  if (result.detail === "skipped") return;
  const line = `phone-notify: ${reason} agent=${agentId} devices=${result.devices} status=${result.status}`;
  if (result.status === "sent") console.log(line);
  else console.error(line, result.detail);
}

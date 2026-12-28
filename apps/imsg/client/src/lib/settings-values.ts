import type { AgentEffort } from "./agent-api";
import { agentModelChoice, DEFAULT_AGENT_CHOICE, type AgentModel } from "./agent-models";

export type { AgentModel } from "./agent-models";

/** How the Contacts list orders and labels a person's name. "first-last" is
 * the default — today's untouched behavior ("First Last", sorted by first
 * name's section letter). "last-first" sorts/labels by last name instead
 * ("Last, First") — see lib/contact-order.ts for the pure derivation. */
export type NameOrder = "first-last" | "last-first";

/** "system" follows the OS appearance; the others pin it. */
export type ThemePreference = "system" | "light" | "dark";

/** How every lens sections its conversations. */
export type GroupConversationsBy = "last-message" | "person" | "none";

export interface Settings {
  /** Contacts list name ordering — see NameOrder above. */
  nameOrder: NameOrder;
  theme: ThemePreference;
  groupBy: GroupConversationsBy;
  /** The Agent tab in the utility pane, and ⌘J. Shown only while the Mini's agent runner is up. */
  agentPane: boolean;
  /** Fixed into a chat when it starts; a change applies to the next chat. */
  agentModel: AgentModel;
  agentEffort: AgentEffort;
}

export const DEFAULT: Settings = {
  nameOrder: "first-last",
  theme: "system",
  groupBy: "last-message",
  agentPane: true,
  agentModel: DEFAULT_AGENT_CHOICE.model,
  agentEffort: DEFAULT_AGENT_CHOICE.effort,
};

function isNameOrder(value: unknown): value is NameOrder {
  return value === "first-last" || value === "last-first";
}

function isTheme(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

function isGroupBy(value: unknown): value is GroupConversationsBy {
  return value === "last-message" || value === "person" || value === "none";
}

function agentChoiceSettings(model: unknown, effort: unknown): Pick<Settings, "agentModel" | "agentEffort"> {
  const choice = agentModelChoice(model, effort);
  return { agentModel: choice.model, agentEffort: choice.effort };
}

export function parseSettings(raw: string): Settings {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object") return { ...DEFAULT };
  const parsed = value as Partial<Settings>;
  return {
    nameOrder: isNameOrder(parsed.nameOrder) ? parsed.nameOrder : DEFAULT.nameOrder,
    theme: isTheme(parsed.theme) ? parsed.theme : DEFAULT.theme,
    groupBy: isGroupBy(parsed.groupBy) ? parsed.groupBy : DEFAULT.groupBy,
    agentPane: typeof parsed.agentPane === "boolean" ? parsed.agentPane : DEFAULT.agentPane,
    ...agentChoiceSettings(parsed.agentModel, parsed.agentEffort),
  };
}

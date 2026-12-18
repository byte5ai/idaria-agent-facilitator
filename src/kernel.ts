// The kernel services the engine consumes, behind one accessor.
//
// Every service is resolved PER CALL, never cached: an optional dependency
// contributes no activation edge, so a service may be published after this
// plugin activated. A missing service is a supported state; each caller
// carries its own degradation message.
//
// The database is not among them. It is `ctx.sql`: the plugin's own schema,
// reached as the plugin's own database role (kernel #2088). The shared pool
// (`graphPool`) is never asked for; the kernel refuses it to a blueprint
// plugin.

import {
  AGENT_TURN_V2_SERVICE_NAME,
  CHANNEL_READINESS_SERVICE_NAME,
  CHAT_MESSAGES_V2_SERVICE_NAME,
  CHAT_SEND_V2_SERVICE_NAME,
  EXECUTION_AUTHORIZATION_SERVICE_NAME,
  EXECUTION_GRANTS_SERVICE_NAME,
  MODERATION_FOLLOWUP_SERVICE_NAME,
  SESSION_CAPABILITIES_SERVICE_NAME,
} from '@idaria/plugin-api';
import type {
  ChannelReadinessService,
  ChatMessagesService,
  ExecutionAuthorizationService,
  ExecutionGrantsService,
  ModerationFollowupService,
  ProcessChatMessagesService,
  ScopedAgentTurnService,
  ScopedChatSendService,
  SessionCapabilitiesService,
} from '@idaria/plugin-api';

import { dbOf } from './db/pool.js';
import type { Db, KernelSql } from './db/pool.js';

/** The first major of the message service (plugin-api 2.0.0 exports no
 *  constant for it): only asked to give back a subscription from before 1.4.0. */
export const CHAT_MESSAGES_V1_SERVICE_NAME = 'chatMessages';
export const CHAT_EVENTS_SERVICE_NAME = 'chatEvents';
export const CHAT_ROSTERS_SERVICE_NAME = 'chatRosters';

export interface ChannelUserRef {
  kind: string;
  id: string;
  displayName?: string;
  email?: string;
  principalId?: string;
  /** Set by channels that can tell: this member is a bot, not a person. */
  isBot?: boolean;
}

/**
 * The key a person has in the engine: the canonical principal.
 *
 * The kernel fills `record.author.principalId` as `user:<channel user id,
 * lower-cased>` and states the caller of a tool call in the same form. Roster
 * and membership events carry the channel-native id; the same rule turns it
 * into the same key, so one person is one participant whichever way the
 * kernel named them.
 */
export function principalKey(ref: { id: string; principalId?: string | undefined }): string {
  if (ref.principalId) return ref.principalId;
  return ref.id.includes(':') ? ref.id : `user:${ref.id.toLowerCase()}`;
}

/** Kernel `chatEvents` (#330 B1): membership changes. Subscribe-only;
 *  emitting stays a channel-adapter privilege. */
export interface ChatMembershipEvent {
  kind: 'bot_added' | 'members_added' | 'members_removed' | 'bot_present';
  channelId: string;
  channelType?: string;
  chatId: string;
  chatType?: 'direct' | 'group';
  members: readonly ChannelUserRef[];
  addedBy?: ChannelUserRef;
  occurredAt: string;
}

export interface ChatEventsService {
  subscribe(fn: (event: ChatMembershipEvent) => void): () => void;
}

export interface RosterParticipant {
  userRef: ChannelUserRef;
  isBot?: boolean;
  externalId?: string | null;
  userPrincipalName?: string | null;
}

/** How much of a chat's membership the channel could read (#2091). */
export type RosterStatus = 'complete' | 'partial' | 'unknown';

export interface ChatRoster {
  chatType: 'direct' | 'group';
  participants: readonly RosterParticipant[];
  /** The channel could only list a lower bound of the members. Kept for a
   *  kernel that predates `status`; read through {@link rosterStatusOf}. */
  partial: boolean;
  /** `complete`, `partial` or `unknown` (#2091). Absent on an older kernel. */
  status?: RosterStatus;
  /** When the platform answered (ISO 8601); a cached answer keeps its time. */
  readAt?: string;
}

/** The status of a roster: the kernel's statement, else derived from
 *  `partial`. No answer at all is `unknown`. */
export function rosterStatusOf(roster: Pick<ChatRoster, 'status' | 'partial'> | undefined): RosterStatus {
  if (!roster) return 'unknown';
  return roster.status ?? (roster.partial ? 'partial' : 'complete');
}

/** Kernel `chatRosters` (#330 B1): who is in a chat. */
export interface ChatRostersService {
  /**
   * With `agentSlug` the kernel asks the channel as that agent's own bot (an
   * agent without an identity yields `undefined`). Without it the instance's
   * default bot is asked, which is often not a member of a chat a
   * moderator moderates. A kernel that predates the option ignores it.
   * `fresh: true` (#2091) bypasses the channel's cache.
   */
  getRoster(channelType: string, chatId: string, opts?: { agentSlug?: string; fresh?: boolean }): Promise<ChatRoster | undefined>;
}

export interface Kernel {
  /** The engine's own database (`ctx.sql`), absent without the administrator's grant. */
  db(): Db | undefined;
  /** Execution scopes, reservations and the kill switch (kernel #2090). */
  execution(): ExecutionAuthorizationService | undefined;
  /** Kernel-issued grants for mail and calendar (kernel #2078). */
  grants(): ExecutionGrantsService | undefined;
  /** `chatMessages@2`: subscriptions and reads bound to a process. */
  messages(): ProcessChatMessagesService | undefined;
  /** `agentTurn@2`: a model turn drawn from an execution scope. */
  agentTurn(): ScopedAgentTurnService | undefined;
  /** `chatSend@2`: posts, direct messages, card updates and the
   *  readiness check of one chat, each drawn from a scope. */
  chatSend(): ScopedChatSendService | undefined;
  /** The first major of the message service. Only asked to give back the
   *  subscription of a moderation that began before execution scopes. */
  legacyMessages(): Pick<ChatMessagesService, 'unsubscribe'> | undefined;
  /** Only its consent repair is used; the check itself is a scoped action. */
  readiness(): ChannelReadinessService | undefined;
  sessionCapabilities(): SessionCapabilitiesService | undefined;
  chatEvents(): ChatEventsService | undefined;
  rosters(): ChatRostersService | undefined;
  followup(): ModerationFollowupService | undefined;
}

/** The names behind {@link Kernel}, in the order the manifest declares them. */
export const KERNEL_SERVICE_NAMES = [
  EXECUTION_AUTHORIZATION_SERVICE_NAME,
  EXECUTION_GRANTS_SERVICE_NAME,
  CHAT_MESSAGES_V2_SERVICE_NAME,
  AGENT_TURN_V2_SERVICE_NAME,
  CHAT_SEND_V2_SERVICE_NAME,
  CHAT_MESSAGES_V1_SERVICE_NAME,
  CHANNEL_READINESS_SERVICE_NAME,
  SESSION_CAPABILITIES_SERVICE_NAME,
  CHAT_EVENTS_SERVICE_NAME,
  CHAT_ROSTERS_SERVICE_NAME,
  MODERATION_FOLLOWUP_SERVICE_NAME,
] as const;

export interface ServiceLookup {
  get<T>(name: string): T | undefined;
  getOptional?<T>(name: string): T | undefined;
}

/** Resolve one optional service. A kernel without the grant for a name throws
 *  from `get`; to the engine that is the same as "not there". */
export function resolveService<T>(services: ServiceLookup, name: string): T | undefined {
  try {
    return typeof services.getOptional === 'function' ? services.getOptional<T>(name) : services.get<T>(name);
  } catch {
    return undefined;
  }
}

/**
 * The kernel as the engine uses it. Services are looked up on every call.
 * The database is not a service: it is the plugin's own accessor, which the
 * kernel builds before activation and which does not change afterwards.
 */
export function createKernel(services: ServiceLookup, sql?: KernelSql): Kernel {
  const db = dbOf(sql);
  const lookup = <T>(name: string) => (): T | undefined => resolveService<T>(services, name);
  return {
    db: () => db,
    execution: lookup<ExecutionAuthorizationService>(EXECUTION_AUTHORIZATION_SERVICE_NAME),
    grants: lookup<ExecutionGrantsService>(EXECUTION_GRANTS_SERVICE_NAME),
    messages: lookup<ProcessChatMessagesService>(CHAT_MESSAGES_V2_SERVICE_NAME),
    agentTurn: lookup<ScopedAgentTurnService>(AGENT_TURN_V2_SERVICE_NAME),
    chatSend: lookup<ScopedChatSendService>(CHAT_SEND_V2_SERVICE_NAME),
    legacyMessages: lookup<Pick<ChatMessagesService, 'unsubscribe'>>(CHAT_MESSAGES_V1_SERVICE_NAME),
    readiness: lookup<ChannelReadinessService>(CHANNEL_READINESS_SERVICE_NAME),
    sessionCapabilities: lookup<SessionCapabilitiesService>(SESSION_CAPABILITIES_SERVICE_NAME),
    chatEvents: lookup<ChatEventsService>(CHAT_EVENTS_SERVICE_NAME),
    rosters: lookup<ChatRostersService>(CHAT_ROSTERS_SERVICE_NAME),
    followup: lookup<ModerationFollowupService>(MODERATION_FOLLOWUP_SERVICE_NAME),
  };
}

/** The kernel services a moderation cannot run without, as an administrator
 *  reads them. */
const REQUIRED_SERVICES: readonly (readonly [keyof Kernel, string])[] = [
  ['execution', EXECUTION_AUTHORIZATION_SERVICE_NAME],
  ['agentTurn', AGENT_TURN_V2_SERVICE_NAME],
  ['messages', CHAT_MESSAGES_V2_SERVICE_NAME],
  ['chatSend', CHAT_SEND_V2_SERVICE_NAME],
];

/**
 * Which of the services a moderation needs the kernel does not offer.
 * Empty: everything is there. A moderation needs all of them: without
 * execution scopes nothing it does would be authorized, so nothing starts
 * rather than something that half works.
 */
export function missingServices(kernel: Kernel): string[] {
  return REQUIRED_SERVICES.filter(([accessor]) => kernel[accessor]() === undefined).map(([, name]) => name);
}

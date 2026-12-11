// The engine's vocabulary. Row shapes mirror migrations/0001 with camelCase
// keys; `db/sql.ts` does the mapping.

import type { CardUpdate, QuestionCard } from './cards/types.js';

export type Phase = 'configuring' | 'active' | 'concluding' | 'closed' | 'aborted';
export const LIVE_PHASES: readonly Phase[] = ['configuring', 'active', 'concluding'];
export const TERMINAL_PHASES: readonly Phase[] = ['closed', 'aborted'];

/**
 * The lifecycle of the specification (5.2):
 *
 *   invited -> configuring -> active -> concluding -> closed -> following_up -> ended
 *                                    \-> aborted
 *
 * `invited` is not stored: before somebody asks the moderator to start there
 * is nothing to keep. `phase` holds the stored part up to `closed`; what comes
 * after the close follows from the follow-up of the action items.
 */
export type LifecycleState = Phase | 'following_up' | 'ended';

/** Where a moderation is in the lifecycle of the specification. A closed
 *  moderation follows up its action items, or it has ended. */
export function lifecycleOf(f: Pick<Facilitation, 'phase' | 'followupState'>): LifecycleState {
  if (f.phase !== 'closed') return f.phase;
  return f.followupState === 'active' ? 'following_up' : 'ended';
}

export type CloseRule = 'all_contributed' | 'at_deadline';
export type FormatId = 'decision' | 'prioritisation' | 'assignment' | 'ideas' | 'retrospective' | 'alignment' | 'custom';
export type StepKind = 'open' | 'collect' | 'discuss' | 'cluster' | 'prioritise' | 'decide' | 'assign' | 'close';
export type StepStatus = 'pending' | 'open' | 'closed';
export type MethodId = 'ranked' | 'single' | 'approval' | 'consent' | 'assignment';
export type ContributionKind =
  | 'idea'
  | 'position'
  | 'concern'
  | 'question'
  | 'proposal'
  | 'vote'
  | 'confirmation'
  | 'objection'
  | 'abstention'
  | 'commitment';
/** `pending_import`: recorded on somebody's behalf, waits for that person. */
export type ContributionStatus = 'valid' | 'unconfirmed' | 'ambiguous' | 'pending_import' | 'superseded' | 'withdrawn';
export type ContributionSource = 'message' | 'card' | 'speech';
export type DeliveryClass = 'essential' | 'droppable';
export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'dropped' | 'failed';
export type JobStatus = 'pending' | 'done' | 'cancelled' | 'failed';
export type ProposalStatus = 'open' | 'accepted' | 'rejected' | 'withdrawn';
export type AckKind = 'contribution' | 'nomination' | 'action_item' | 'import';
export type AckStatus = 'pending' | 'confirmed' | 'declined' | 'cancelled';
export type ActionItemStatus = 'proposed' | 'confirmed' | 'done' | 'declined' | 'void';
/** `pending_repeat`: its step is being repeated (spec 5.7); `replaced` by the
 *  repeat's outcome; `void`: it followed from a result that no longer holds. */
export type DecisionStatus = 'valid' | 'pending_repeat' | 'replaced' | 'void';
export type SessionKind = 'async' | 'live';
export type Modality = 'chat' | 'online' | 'hybrid';
export type MediaConsent = 'not_needed' | 'pending' | 'granted' | 'refused' | 'withdrawn';
/** The session states of the specification (5.2). `confirming` is reserved
 *  for a session whose summary waits for the group's consent. */
export type SessionStatus = 'scheduled' | 'live' | 'confirming' | 'closed' | 'cancelled';
export type StakeholderRole = 'receives_protocol' | 'invited_to_followups';
/** How much a stakeholder may know of what their protocol leaves out (spec
 *  5.8, AVE 5.11): `full` every part it may know, `existence` a note that
 *  something was left out, `none` neither content nor a hint. */
export type Disclosure = 'full' | 'existence' | 'none';

// ── closing events, result status and delivery status (spec 5.2, 5.11) ─────

/**
 * The result status of a final document (session protocol or moderation
 * protocol): `published` needed no confirmation, `confirmed` passed its
 * consent window without a standing objection and with a verified
 * electorate, `not_confirmed` carries its reason, `aborted` is an abort
 * report. Nothing is ever marked confirmed that was not.
 */
export type ResultStatus = 'published' | 'confirmed' | 'not_confirmed' | 'aborted';
export type NotConfirmedReason = 'objection' | 'electorate_unverified' | 'not_delivered' | 'stopped';
/** Separate from the result status, per document. */
export type DeliveryStatus = 'pending' | 'delivered' | 'not_delivered';
/** What closed: the result of `concluding`, an abort, or one session. */
export type ClosingKind = 'result' | 'abort' | 'session';
/** The parts of the closing procedure, in order (spec 5.2). */
export type ClosingPart = 'waiting' | 'delivery' | 'confirmation' | 'dispatch' | 'done';
export const CLOSING_PARTS: readonly ClosingPart[] = ['waiting', 'delivery', 'confirmation', 'dispatch', 'done'];

/** A result status as one value, with its reason where it has one. */
export type ResultMark =
  | { status: 'published' | 'confirmed' | 'aborted' }
  | { status: 'not_confirmed'; reason: NotConfirmedReason };

/** One closing event and its frozen closing document (spec 5.2, 5.6). */
export interface Closing {
  id: string;
  facilitationId: string;
  kind: ClosingKind;
  sessionId: string | null;
  /** The event id of its `closing` scope at the kernel. */
  eventId: string;
  document: string;
  documentVersion: number;
  requiresConfirmation: boolean;
  part: ClosingPart;
  partStartedAt: Date;
  resultStatus: ResultStatus | null;
  resultReason: NotConfirmedReason | null;
  objections: ProposalObjection[];
  deliveryStatus: DeliveryStatus;
  deliveredAt: Date | null;
  windowEndsAt: Date | null;
  verifyUntil: Date | null;
  finalAt: Date | null;
  dispatchUntil: Date | null;
  absoluteUntil: Date;
  startedAt: Date;
  endedAt: Date | null;
  /** The message the document went out as (a reply to it answers it). */
  messageId: string | null;
}

export interface StepOption {
  /** Short handle a ballot can use ('A', 'B', ...). */
  key: string;
  label: string;
}

export interface ReminderPolicy {
  offsetsHours: number[];
  /** The group asked for these; otherwise they follow from the deadline. */
  asked?: boolean;
  /** The offsets the derived ones come from: the moderator's own default,
   *  else the instance setting, as at the start. A deadline change derives
   *  from them again. Absent before 1.6: the instance setting. */
  baseHours?: number[];
}

export interface FollowupPolicy {
  /** Owners are reminded of their action items before the due date. */
  actionItems: boolean;
  leadHours: number;
  /** ISO time at which the status of the action items is posted to the group. */
  statusAt?: string;
  /** The moderation was set up so that the closing protocol also goes out
   *  by mail (the request asked for it). */
  protocolMail?: boolean;
  /** A follow-up meeting the group agreed on; scheduled after the close. */
  meeting?: FollowupMeetingPlan;
}

export interface FollowupMeetingPlan {
  subject: string;
  durationMinutes: number;
  /** ISO: the earliest start and the latest end the group agreed on. */
  from: string;
  to: string;
  online: boolean;
}

export interface FacilitationSettings {
  /** The questionnaire card the moderation is for: once everybody answered
   *  it, the engine closes the moderation with the answers as its result. */
  questionnaireCloses?: string;
  changeWindowHours: number;
  runoffWindowHours: number;
  confirmWindowMinutes: number;
  /** The window of a proposal while a live session runs (spec 5.7). Absent
   *  in moderations started before 1.8.0: the default applies. */
  liveConfirmWindowMinutes?: number;
  /** Points per rank for a ranked vote set later, as at the start (the
   *  moderator's default, else the instance setting). */
  rankedPoints?: number[];
  /** The moderator's default method for a vote that names none. */
  defaultDecisionMethod?: MethodId;
  /** The moderator's display name, from the kernel's profile at start. */
  facilitatorName?: string;
  /** The initiator's name as the kernel stated it with the starting call,
   *  for as long as they are not a participant with a name. */
  initiatorName?: string;
  /** The channel could not list every member and nobody named the
   *  participants: whoever writes joins, and there is no "everybody". */
  openRoster?: boolean;
  /** The request named the participants. */
  participantsNamed?: boolean;
  /** Named participants nobody was matched to yet. They are waited for and
   *  matched by the name on their first message. */
  expected?: string[];
  /** Of `expected`: the names a participant (not the initiator's request)
   *  put forward. Matched like the others; the row's source is `named`. */
  namedByOthers?: string[];
  /** ISO time since which the fresh member list is not `complete`: no
   *  automatic decision is taken, and the group was told so once. */
  electorateUnverifiedSince?: string;
  /** The group was told that not everybody can be reached privately. */
  directNoticeSent?: boolean;
  /** People a private message could not reach; not tried again. */
  unreachable?: string[];
  /** The moderation-scoped grant for protocol dispatch and scheduling. */
  followupGrant?: 'active' | 'revoked';
  /** This moderation no longer needs the chat to be read. */
  released?: boolean;
  /** The group was told that a message could not be processed. */
  unprocessedNoticeSent?: boolean;
  /** A post was refused because the kernel holds no subscription (any more). */
  subscriptionLost?: boolean;
  /** ISO time the engine took the subscription again after it was lost. */
  subscribedAt?: string;
  /** ISO time since which the kernel refuses the subscription. */
  refusedSince?: string;
  /** The moderation runs under execution scopes of the kernel. Absent for
   *  one that began before 1.4.0 and was not taken over yet. */
  scoped?: boolean;
  /** How the kernel was last told to deliver the chat's messages. */
  readMode?: 'all' | 'addressed' | 'none';
  /** The deadline passed and the evaluation waits for session closings that
   *  require confirmation (spec 5.6). */
  deadlineWait?: boolean;
  /** Refusals of the execution authorization the group or the administrator was
   *  told about, by code: each is said once. */
  refusalsSaid?: string[];
}

export interface Facilitation {
  id: string;
  facilitatorAgent: string;
  channelType: string;
  conversationId: string;
  tenantId: string | null;
  initiatorPrincipal: string;
  initiatorParticipant: string | null;
  goal: string;
  format: FormatId;
  phase: Phase;
  stateVersion: number;
  language: 'de' | 'en';
  deadline: Date | null;
  timezone: string;
  closeRule: CloseRule;
  /** Fixed at start (spec 5.5). */
  electorateSource: ElectorateSource;
  reminderPolicy: ReminderPolicy;
  followupPolicy: FollowupPolicy;
  settings: FacilitationSettings;
  inboundCursor: string | null;
  messagesSent: number;
  quotaNoticeSent: boolean;
  result: Record<string, unknown> | null;
  followupState: 'none' | 'active' | 'ended';
  followupEndsAt: Date | null;
  createdAt: Date;
  activatedAt: Date | null;
  concludedAt: Date | null;
  closedAt: Date | null;
  closeReason: string | null;
  purgeAfter: Date | null;
  /** When it reached `ended` or `aborted`; retention counts from here. */
  endedAt: Date | null;
}

export interface Session {
  id: string;
  facilitationId: string;
  kind: SessionKind;
  title: string | null;
  scheduledStart: Date | null;
  scheduledEnd: Date | null;
  meetingRef: string | null;
  modality: Modality;
  capabilitySnapshot: Record<string, unknown> | null;
  mediaConsent: MediaConsent;
  status: SessionStatus;
  agendaSentAt: Date | null;
  startedAt: Date | null;
  endedAt: Date | null;
  createdAt: Date;
  /** A linked session chat (5.3); null: the session runs in the
   *  home chat. */
  conversationId: string | null;
  linkedBy: string | null;
  linkedAt: Date | null;
  /** Where the reading of the session chat stands. */
  inboundCursor: string | null;
  /** The last readiness check of the session chat (criterion 60). */
  readiness: 'ready' | 'not_ready' | null;
  readinessDetail: string | null;
  /** Where the session's member list comes from, fixed when it is linked
   *  (spec 5.5); null for a session in the home chat. */
  electorateSource: 'platform_roster' | 'declared_list' | null;
}

/** A person of a session chat who is not a home participant (5.3). */
export interface SessionParticipant {
  facilitationId: string;
  sessionId: string;
  principalId: string;
  displayName: string;
  status: 'active' | 'left';
  joinedAt: Date;
  leftAt: Date | null;
  /** A home participant who is also in the session chat. */
  home: boolean;
}

/** One revision of a transcript segment of a live session (5.3). */
export interface TranscriptSegment {
  facilitationId: string;
  sessionId: string | null;
  segmentId: string;
  revision: number;
  eventId: string;
  source: 'participant' | 'shared';
  /** Only for a participant-bound source; never from speaker recognition. */
  authorPrincipal: string | null;
  speakerHint: string | null;
  text: string;
  postMessageId: string | null;
  receivedAt: Date;
}

export interface Stakeholder {
  id: string;
  facilitationId: string;
  principal: string | null;
  address: string | null;
  displayName: string | null;
  role: StakeholderRole;
  addedBy: string;
  confirmed: boolean;
  confirmedAt: Date | null;
  disclosure: Disclosure;
  createdAt: Date;
}

export interface Step {
  id: string;
  facilitationId: string;
  position: number;
  kind: StepKind;
  title: string;
  timeboxMinutes: number | null;
  method: MethodId | null;
  options: StepOption[];
  methodConfig: Record<string, unknown>;
  status: StepStatus;
  round: number;
  roundOptions: StepOption[] | null;
  roundDeadline: Date | null;
  openedAt: Date | null;
  timeboxEndsAt: Date | null;
  closedAt: Date | null;
  /** A repeat of this closed step after a rule change (spec 5.7). */
  repeatsStepId: string | null;
  /** The session whose participants are this step's electorate instead of
   *  the home participants (spec 5.5); null: the home participants. */
  electorateSessionId: string | null;
}

/** Where the list of participants comes from (spec 5.5), fixed at start. */
export type ElectorateSource = 'platform_roster' | 'declared_list';

/** How a person came on the list of participants (spec 5.1). */
export type ParticipantSource = 'roster' | 'declared' | 'named' | 'posted' | 'joined';

export interface Participant {
  /** Not a stored home participant: a session participant counted for a
   *  step run inside their session (spec 5.5). Never written back. */
  scope?: 'session';
  facilitationId: string;
  principalId: string;
  canonicalPrincipal: string | null;
  displayName: string;
  email: string | null;
  source: ParticipantSource;
  status: 'active' | 'left';
  joinedAt: Date;
  leftAt: Date | null;
  changedAt: Date;
  changedByEvent: string | null;
}

export interface DodVersion {
  id: string;
  facilitationId: string;
  version: number;
  text: string;
  criteria: DodCriteria | null;
  proposedBy: string;
  proposalMessageId: string | null;
  consentState: 'initial' | 'proposed' | 'accepted' | 'rejected';
  effectiveAt: Date | null;
  createdAt: Date;
}

/** Machine-checkable definition of done. Absent criteria mean free text. */
export type DodCriteria =
  | { type: 'decisions_reached' }
  | { type: 'all_steps_closed' }
  | { type: 'action_items_confirmed'; min: number };

export interface Contribution {
  id: string;
  facilitationId: string;
  stepId: string;
  round: number;
  participantPrincipal: string;
  kind: ContributionKind;
  payload: Record<string, unknown>;
  source: ContributionSource;
  sourceMessageId: string | null;
  sourceRevision: number | null;
  sourceEventId: string | null;
  sourceOccurredAt: Date | null;
  /** Several contributions of one message are its parts 0, 1, 2, ... */
  partIndex: number;
  status: ContributionStatus;
  interpreted: boolean;
  recordedAt: Date;
}

export interface Cluster {
  id: string;
  facilitationId: string;
  stepId: string;
  label: string;
  memberContributionIds: string[];
  proposedByFacilitator: boolean;
  confirmed: boolean;
  createdAt: Date;
}

export interface Decision {
  id: string;
  facilitationId: string;
  stepId: string | null;
  statement: string;
  method: string;
  result: Record<string, unknown>;
  rationale: string | null;
  decidedAt: Date;
  status: DecisionStatus;
  replacedBy: string | null;
}

export interface ActionItem {
  id: string;
  facilitationId: string;
  decisionId: string | null;
  number: number;
  description: string;
  ownerPrincipal: string;
  ownerConfirmed: boolean;
  dueDate: Date;
  status: ActionItemStatus;
  remindersSent: number;
  createdAt: Date;
  confirmedAt: Date | null;
  doneAt: Date | null;
  /** Its decision's step is being repeated. */
  pendingRepeat: boolean;
}

export interface ProtocolEvent {
  id: string;
  facilitationId: string;
  kind: string;
  actor: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

/** A question card the engine posted, as it was sent. */
export interface CardRow {
  cardId: string;
  facilitationId: string;
  stepId: string | null;
  round: number;
  purpose: 'vote' | 'ideas' | 'questionnaire';
  proposalId: string;
  proposalVersion: number;
  card: QuestionCard;
  state: 'open' | 'closed' | 'superseded';
  messageId: string | null;
  createdAt: Date;
  closedAt: Date | null;
}

export interface OutboxPayload {
  text: string;
  /** A linked session chat the post goes to (5.3); absent: the home
   *  chat. */
  conversationId?: string;
  /** The closing event whose `closing` scope authorizes the post (a session
   *  protocol: `session:<id>`); absent: the scope of the moment. */
  closingEvent?: string;
  mentions?: { user: string; text: string }[];
  /** A poll the channel renders as a card; answers come back as card_answer
   *  events with `cardId` = `pollId`. A channel without polls posts the text. */
  poll?: { pollId: string; question: string; options: { id: string; label: string }[]; hint?: string };
  /** A question card. `text` goes with it; `cardFallbackText` is what is
   *  posted alone when the channel refuses the card. */
  card?: QuestionCard;
  cardFallbackText?: string;
  /** Not a post: an update of a card that was posted before. */
  cardUpdate?: { cardId: string; update: CardUpdate };
  /** Not a post: a reaction on a person's message (spec 5.14), named by the
   *  kernel's id of its stored inbound event. */
  reaction?: { messageEventId: string };
}

export interface OutboxRow {
  id: string;
  seq: string;
  facilitationId: string;
  idempotencyKey: string;
  purpose: string;
  targetKind: 'group' | 'direct';
  targetPrincipal: string | null;
  payload: OutboxPayload;
  deliveryClass: DeliveryClass;
  requiredPhases: Phase[] | null;
  requiredStateVersion: number | null;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAt: Date | null;
  owner: string;
  lastError: string | null;
  dropReason: string | null;
  channelMessageId: string | null;
  /** A closing document: its closing event and document version. */
  closingId: string | null;
  documentVersion: number | null;
  createdAt: Date;
  sentAt: Date | null;
}

export interface InboundRow {
  facilitationId: string;
  eventId: string;
  messageId: string;
  revision: number;
  kind: string;
  authorPrincipal: string;
  occurredAt: Date;
  outcome: string;
  attempts?: number;
  lastError?: string | null;
  processedAt: Date;
}

export interface Job {
  id: string;
  seq: string;
  facilitationId: string;
  kind: string;
  dedupeKey: string;
  dueAt: Date;
  payload: Record<string, unknown>;
  status: JobStatus;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  attempts: number;
  lastError: string | null;
  createdAt: Date;
  finishedAt: Date | null;
}

export interface ProposalObjection {
  principal: string;
  reason: string;
  messageId: string;
}

export interface Proposal {
  id: string;
  facilitationId: string;
  kind: string;
  summary: string;
  payload: Record<string, unknown>;
  proposedBy: string;
  proposalMessageId: string | null;
  announceMessageId: string | null;
  status: ProposalStatus;
  windowEndsAt: Date;
  consents: string[];
  objections: ProposalObjection[];
  openedAt: Date;
  decidedAt: Date | null;
}

export interface Ack {
  id: string;
  facilitationId: string;
  principal: string;
  kind: AckKind;
  refId: string;
  detail: Record<string, unknown>;
  promptMessageId: string | null;
  status: AckStatus;
  createdAt: Date;
  resolvedAt: Date | null;
  resolvedByMessageId: string | null;
}

export interface AccessAudit {
  id: string;
  facilitationId: string;
  action: 'content_read' | 'terminate';
  actor: string;
  reason: string;
  occurredAt: Date;
}

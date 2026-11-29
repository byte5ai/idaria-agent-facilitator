// Question cards (1.1.0): a step is put to the group as a card where the
// channel declares the kind of question, and in the chat otherwise.
//
// A card is another way to say the same thing as a chat ballot. Both stay
// valid in one step and the newest answer of a person wins (spec B 5.3). What
// counts is decided here and nowhere else:
//
//   - the engine keeps every card it sent (`cards` table) and checks each
//     answer against it: the card, its proposal and version, the question,
//     its kind, its options. Everything in an answer except its author came
//     back through a client and may be forged; what does not fit is dropped
//     and put on record;
//   - an answer counts at once only when the platform verified who gave it.
//     One it did not verify is recorded as unconfirmed and its owner is asked
//     to confirm in the group, like a ballot read from free text;
//   - when a step is over its card is updated to the result; a new version of
//     the question (a runoff, a method changed by consent) is a new card and
//     the old one is marked as replaced.
//
// Nothing here is required of the kernel: without `capabilities` or without
// the kind, no card is posted and the chat ballots work as before.

import type { ConversationMessageRecord } from '@idaria/plugin-api';

import type { CardAnswerValue, CardOption, CardQuestion, CardQuestionKind, ExpectedAnswer, CardSendMembers, CardSupport, QuestionCard, TypedCardAnswer } from '../cards/types.js';
import { CARD_ID_PATTERN } from '../cards/types.js';
import type { Queryable } from '../db/pool.js';
import * as store from '../db/store.js';
import { principalKey } from '../kernel.js';
import { toOptions } from '../methods/ballot.js';
import type { Ballot } from '../methods/ballot.js';
import type { CardRow, Facilitation, MethodId, Participant, Step } from '../model.js';
import { formatWhen, texts } from '../texts/index.js';
import { recordContribution } from './contributions.js';
import type { EngineCore, Work } from './core.js';
import { Refusal } from './core.js';
import { conclude, recordBallot, roundOptions, setResultAnswers, withoutTakenItems } from './decide.js';
import type { InboundHandler, InboundResult } from './inbound.js';
import { DONE_WHEN_ALL, rulesOf } from './lifecycle.js';
import { onHeldDecisionRetry, verifyElectorate } from './electorate.js';
import { everybodyKnown, expectedNames } from './roll.js';
import { registerContextSection } from './turn.js';
import { namingPeople } from './sessionElectorate.js';

/** The one question of a card that puts a step to the vote. */
export const VOTE_QUESTION = 'vote';
/** The one question of a card that collects ideas. */
export const IDEA_QUESTION = 'idea';
/** Abstaining on a choice card. Never an option key (those are A, B, ...). */
export const ABSTAIN = 'abstain';
const IDEA_MAX_LENGTH = 2000;
const REASON_MAX_LENGTH = 1000;
/** The kernel's bounds of a card. What does not fit stays a chat ballot or
 *  is shortened; a card is never sent that the kernel would refuse. */
const MAX_OPTIONS = 25;
const MAX_CANDIDATES = MAX_OPTIONS;
const MAX_TITLE = 300;
const MAX_LABEL = 500;
const MAX_RESULT_LINES = 40;

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);

const KIND_OF_METHOD: Record<MethodId, CardQuestionKind> = { ranked: 'ranking', single: 'single_choice', approval: 'multiple_choice', consent: 'consent', assignment: 'assignment' };

/** What the channel of a facilitation declares about cards, if anything. */
export function cardSupport(engine: EngineCore, channelType: string): CardSupport | undefined {
  const service = engine.deps.kernel.conversationSend() as (CardSendMembers & object) | undefined;
  try {
    const card = typeof service?.capabilities === 'function' ? service.capabilities(channelType)?.card : undefined;
    return card && Array.isArray(card.kinds) && card.maxQuestions >= 1 ? card : undefined;
  } catch {
    return undefined;
  }
}

const pointsOf = (step: Step): number[] => (Array.isArray(step.methodConfig['points']) ? (step.methodConfig['points'] as number[]) : []);

/** A participant as a candidate on a card: the channel's own id of the person. */
const candidateId = (p: Participant): string => p.principalId.replace(/^user:/, '');

/** The question that puts a step to the vote, or undefined when a card cannot
 *  carry it (too many items, people a card cannot list). */
function voteQuestions(f: Facilitation, step: Step, participants: readonly Participant[], support: CardSupport): CardQuestion[] | undefined {
  if (!step.method || !support.kinds.includes(KIND_OF_METHOD[step.method])) return undefined;
  const t = texts(f.language);
  const options: CardOption[] = roundOptions(step).map((o) => ({ id: o.key, label: clip(o.label, MAX_LABEL) }));
  // One more than fits (the abstention): too many for a card.
  if (options.length >= MAX_OPTIONS || options.some((o) => !CARD_ID_PATTERN.test(o.id))) return undefined;
  const abstain: CardOption = { id: ABSTAIN, label: t.words.abstention };
  const base = { id: VOTE_QUESTION, required: true };
  switch (step.method) {
    case 'ranked': {
      const points = pointsOf(step);
      const ranks = Math.min(options.length, points.length > 0 ? points.length : options.length);
      return [{ ...base, kind: 'ranking', label: t.card.rank, options, ranks, rankLabels: Array.from({ length: ranks }, (_v, i) => t.card.rankLabel(i + 1, points[i])) }];
    }
    case 'single':
      return [{ ...base, kind: 'single_choice', label: t.card.single, options: [...options, abstain] }];
    case 'approval':
      return [{ ...base, kind: 'multiple_choice', label: t.card.approval, options: [...options, abstain], min: 1 }];
    case 'consent':
      return [{ ...base, kind: 'consent', label: clip(String(step.methodConfig['statement'] ?? step.title), MAX_LABEL), agreeLabel: t.words.consent, objectLabel: t.words.objection, reasonRequiredOnObject: true }];
    case 'assignment': {
      if (options.length === 0 || options.length > support.maxQuestions) return undefined;
      const people = participants.filter((p) => p.status === 'active');
      const listable = people.length > 0 && people.length <= MAX_CANDIDATES && people.every((p) => CARD_ID_PATTERN.test(candidateId(p)));
      const candidates = listable ? people.map((p) => ({ id: candidateId(p), label: p.displayName })) : ('conversation_members' as const);
      // A channel shows "I'll take it" only on a card whose single question
      // is the assignment. One candidate is enough next to that button and
      // too few without it, so one candidate for several items stays in the
      // chat rather than on a card the channel has to refuse.
      const alone = options.length === 1;
      if (candidates !== 'conversation_members' && candidates.length < (alone ? 1 : 2)) return undefined;
      // One question per item; nobody has to answer all of them.
      return options.map((o) => ({ id: o.id, kind: 'assignment' as const, label: o.label, candidates, allowVolunteer: alone, required: false }));
    }
  }
}

const cardIdOf = (step: Step, version: number): string => `${step.id}-v${String(version)}`;

async function nextVersion(w: Work, stepId: string): Promise<number> {
  const of = (await store.listCards(w.tx, w.f.id)).filter((c) => c.stepId === stepId);
  return of.reduce((max, c) => Math.max(max, c.proposalVersion), 0) + 1;
}

interface NewCard {
  cardId: string;
  stepId: string | null;
  round: number;
  purpose: CardRow['purpose'];
  proposalId: string;
  version: number;
  title: string;
  intro?: string;
  questions: CardQuestion[];
  closesAt: Date | null;
  /** What is posted alone when the channel refuses the card. */
  fallbackText: string;
  phases: Facilitation['phase'][];
}

function withoutExpectation(question: CardQuestion): CardQuestion {
  if (question.kind !== 'text' || question.expects === undefined) return question;
  const { expects: _expects, ...sent } = question;
  return sent;
}

async function sendCard(w: Work, input: NewCard): Promise<QuestionCard> {
  const card: QuestionCard = {
    cardId: input.cardId,
    proposalId: input.proposalId,
    proposalVersion: input.version,
    title: clip(input.title, MAX_TITLE),
    ...(input.intro ? { intro: input.intro } : {}),
    questions: input.questions,
    ...(input.closesAt ? { closesAt: input.closesAt.toISOString() } : {}),
    changeable: true,
    locale: w.f.language,
  };
  await store.addCard(w.tx, { cardId: card.cardId, facilitationId: w.f.id, stepId: input.stepId, round: input.round, purpose: input.purpose, proposalId: input.proposalId, proposalVersion: input.version, card, createdAt: w.now });
  // What the channel gets: the card without the engine's own notes.
  const sent: QuestionCard = { ...card, questions: card.questions.map((q) => withoutExpectation(q)) };
  w.post({
    purpose: 'card',
    key: card.cardId,
    to: 'group',
    deliveryClass: 'essential',
    requiredPhases: input.phases,
    // A text next to a card is a second message on a channel: the card says
    // everything itself (title, intro, questions, until when), so no text.
    text: '',
    card: sent,
    cardFallbackText: input.fallbackText,
    link: { kind: 'card', id: card.cardId },
  });
  // Queued, not posted: whether the channel took the card is recorded when it
  // answered (`card_posted` or `card_refused`, written at delivery).
  await w.event('card_queued', 'engine', { cardId: card.cardId, stepId: input.stepId, round: input.round, version: input.version, purpose: input.purpose, kinds: input.questions.map((q) => q.kind) });
  return sent;
}

async function postCard(w: Work, step: Step, purpose: CardRow['purpose'], questions: CardQuestion[], fallbackText: string): Promise<void> {
  const version = await nextVersion(w, step.id);
  const t = texts(w.f.language);
  const total = (await store.listSteps(w.tx, w.f.id)).length;
  await sendCard(w, {
    cardId: cardIdOf(step, version),
    stepId: step.id,
    round: step.round,
    purpose,
    proposalId: step.id,
    version,
    title: step.title,
    // The card stands for the step's announcement: where it is, and that the chat counts too.
    intro: [...(total > 1 ? [t.card.stepOf(step.position, total)] : []), t.card.chatToo].join(' '),
    questions,
    closesAt: step.roundDeadline ?? w.f.deadline,
    fallbackText,
    phases: ['active'],
  });
}

/** What closes with a card: the lines it shows instead of its inputs. */
async function closeCards(w: Work, cards: readonly CardRow[], state: 'closed' | 'superseded', lines: readonly string[]): Promise<void> {
  const support = cardSupport(w.engine, w.f.channelType);
  for (const card of cards) {
    if (card.state !== 'open') continue;
    await store.patchCard(w.tx, card.cardId, { state, closedAt: w.now });
    await w.event('card_closed', 'engine', { cardId: card.cardId, state });
    if (!support?.update) continue;
    // The update follows the card's own post through the outbox, in order.
    // Essential: a card that stays open in the channel can still be clicked,
    // so a refused or failed update is tried again until it is applied. One
    // row per card (a card closes once), so only its final state is sent.
    w.post({
      purpose: 'card_update',
      key: `${card.cardId}:${state}`,
      to: 'group',
      deliveryClass: 'essential',
      versionBound: false,
      text: lines.join('\n'),
      cardUpdate: { cardId: card.cardId, update: { state: 'closed', title: card.card.title, resultLines: lines.slice(0, MAX_RESULT_LINES).map((l) => clip(l, MAX_LABEL)), closedAt: w.now.toISOString() } },
    });
  }
}

const openCardsOf = async (w: Work, stepId?: string): Promise<CardRow[]> =>
  (await store.listCards(w.tx, w.f.id)).filter((c) => c.state === 'open' && (stepId === undefined || c.stepId === stepId));

/**
 * Put a deciding step to the group as a card. False when it stays a chat
 * ballot (no cards here, not this kind, too much for a card). A card that is
 * already open for the step is replaced: this is a new version of the question.
 */
export async function postStepCard(w: Work, step: Step): Promise<boolean> {
  const t = texts(w.f.language);
  await closeCards(w, await openCardsOf(w, step.id), 'superseded', [t.card.superseded]);
  const support = cardSupport(w.engine, w.f.channelType);
  if (!support || !step.method) return false;
  const questions = voteQuestions(w.f, step, await namingPeople(w.tx, w.f, step), support);
  if (!questions) return false;
  // What the group reads when the channel refuses the card after all: the
  // whole announcement the card stands for.
  const total = (await store.listSteps(w.tx, w.f.id)).length;
  const rules = rulesOf(w.f, step);
  const fallback = total > 1 ? t.stepOpened(step.position, total, step.title, rules.join(' '), undefined) : [step.title, ...rules].join('\n');
  await postCard(w, step, 'vote', questions, fallback);
  return true;
}

/**
 * Will this deciding step be put to the group as a card? Then the card is the
 * announcement, and the chat does not explain the vote a second time.
 */
/** How to answer a vote card: on the card, or in the chat when the channel
 *  shows the card as numbered text (`CardSupport.asText`, plugin-api 1.88.0;
 *  live run on Slack 2026-11-23). */
export function voteCardLine(w: Pick<Work, 'f' | 'engine'>): string {
  const t = texts(w.f.language);
  return (cardSupport(w.engine, w.f.channelType) as { asText?: boolean } | undefined)?.asText === true ? t.card.voteAsText : t.card.voteOnCard;
}

export async function voteCardFits(w: Pick<Work, 'tx' | 'f' | 'engine'>, step: Step): Promise<boolean> {
  const support = cardSupport(w.engine, w.f.channelType);
  if (!support || !step.method) return false;
  return voteQuestions(w.f, step, await namingPeople(w.tx, w.f, step), support) !== undefined;
}

/** A collecting step: ideas can be sent through a text field as well. */
export async function postIdeaCard(w: Work, step: Step): Promise<void> {
  if (step.kind !== 'collect' || step.method !== null) return;
  const support = cardSupport(w.engine, w.f.channelType);
  if (!support?.kinds.includes('text')) return;
  const t = texts(w.f.language);
  await postCard(w, step, 'ideas', [{ id: IDEA_QUESTION, kind: 'text', label: t.card.idea, multiline: true, maxLength: IDEA_MAX_LENGTH, mode: 'append', required: true }], step.title);
}

/** A step is over: its card shows what came of it. */
export async function closeStepCards(w: Work, step: Step): Promise<void> {
  const cards = await openCardsOf(w, step.id);
  if (cards.length === 0) return;
  const t = texts(w.f.language);
  const decisions = (await store.listDecisions(w.tx, w.f.id)).filter((d) => d.stepId === step.id).map((d) => d.statement);
  await closeCards(w, cards, 'closed', decisions.length > 0 ? decisions : [t.card.closed(formatWhen(w.now, w.f.timezone, w.f.language))]);
}

/** The facilitation ended: no card stays open. */
export async function closeAllCards(w: Work): Promise<void> {
  const t = texts(w.f.language);
  await closeCards(w, await openCardsOf(w), 'closed', [t.card.closed(formatWhen(w.now, w.f.timezone, w.f.language))]);
}

// ── answers ─────────────────────────────────────────────────────────────────

const isText = (v: unknown): v is string => typeof v === 'string';
const distinct = (values: readonly string[]): boolean => new Set(values).size === values.length;

/** One answer against the question it claims to answer. */
function fits(question: CardQuestion, answer: CardAnswerValue): boolean {
  if (answer.kind !== question.kind) return false;
  const ids = 'options' in question ? question.options.map((o) => o.id) : [];
  switch (answer.kind) {
    case 'single_choice':
      return isText(answer.optionId) && ids.includes(answer.optionId);
    case 'multiple_choice': {
      const chosen = answer.optionIds;
      if (!Array.isArray(chosen) || !chosen.every(isText) || !distinct(chosen) || !chosen.every((id) => ids.includes(id))) return false;
      const q = question as Extract<CardQuestion, { kind: 'multiple_choice' }>;
      return chosen.length >= (q.min ?? 0) && chosen.length <= (q.max ?? ids.length);
    }
    case 'ranking': {
      const ranking = answer.ranking;
      const q = question as Extract<CardQuestion, { kind: 'ranking' }>;
      return Array.isArray(ranking) && ranking.length >= 1 && ranking.length <= (q.ranks ?? ids.length) && ranking.every(isText) && distinct(ranking) && ranking.every((id) => ids.includes(id));
    }
    case 'consent': {
      if (answer.decision === 'agree') return true;
      if (answer.decision !== 'object') return false;
      const q = question as Extract<CardQuestion, { kind: 'consent' }>;
      const reason = isText(answer.reason) ? answer.reason.trim() : '';
      return reason.length <= REASON_MAX_LENGTH && (q.reasonRequiredOnObject !== true || reason !== '');
    }
    case 'assignment': {
      const q = question as Extract<CardQuestion, { kind: 'assignment' }>;
      if (answer.assignee === 'self') return q.allowVolunteer !== false;
      const assignee = answer.assignee as { id?: unknown } | null;
      if (assignee === null || typeof assignee !== 'object' || !isText(assignee.id) || assignee.id === '') return false;
      // Channel ids come back in the channel's own case.
      const id = assignee.id.toLowerCase();
      return q.candidates === 'conversation_members' || q.candidates.some((c) => c.id.toLowerCase() === id);
    }
    case 'text': {
      const q = question as Extract<CardQuestion, { kind: 'text' }>;
      return isText(answer.text) && answer.text.trim() !== '' && answer.text.length <= (q.maxLength ?? Number.MAX_SAFE_INTEGER);
    }
    case 'number': {
      const q = question as Extract<CardQuestion, { kind: 'number' }>;
      return typeof answer.value === 'number' && Number.isFinite(answer.value) && answer.value >= (q.min ?? -Infinity) && answer.value <= (q.max ?? Infinity);
    }
    case 'date':
      return isText(answer.value) && /^\d{4}-\d{2}-\d{2}$/.test(answer.value) && !Number.isNaN(Date.parse(answer.value));
    default:
      return false;
  }
}

/** Room for a number with its unit, or a date. */
const EXPECTED_MAX_LENGTH = 40;
const ONE_NUMBER = /-?\d+(?:[.,]\d+)?/g;

/**
 * What somebody typed where a number or a date was asked for, in the one form
 * the engine keeps: "15min" is 15, "24.11.2026" is 2026-11-24. Undefined when
 * it cannot be read as exactly one such value or is out of range.
 */
export function readExpected(expects: ExpectedAnswer, typed: string): string | undefined {
  const text = typed.trim();
  if (expects.kind === 'number') {
    // A range, a date or a version is not one number.
    const found = text.replace(/(\d)\s*-\s*(?=\d)/g, '$1 ').match(ONE_NUMBER) ?? [];
    if (found.length !== 1 || /\d[.,]\d+[.,]\d/.test(text)) return undefined;
    const value = Number((found[0] ?? '').replace(',', '.'));
    if (!Number.isFinite(value) || value < (expects.min ?? -Infinity) || value > (expects.max ?? Infinity)) return undefined;
    return String(value);
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  const german = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text);
  const [year, month, day] = iso ? [iso[1], iso[2], iso[3]] : german ? [german[3], german[2], german[1]] : [];
  if (year === undefined || month === undefined || day === undefined) return undefined;
  const value = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const date = new Date(`${value}T00:00:00Z`);
  // 31.02. parses as a date in March: only what reads back the same is real.
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : undefined;
}

/** What a text field that stands in for a number or date field says it wants. */
function expectationHelp(language: Facilitation['language'], expects: ExpectedAnswer): string {
  const t = texts(language);
  return expects.kind === 'number' ? t.card.numberExpected(expects.min, expects.max) : t.card.dateExpected;
}

/**
 * The typed answers to questions that expect a number or a date, brought into
 * the form the engine keeps. `refused` names the first question whose answer
 * cannot be read.
 */
function normaliseExpected(card: QuestionCard, answers: readonly CardAnswerValue[] | undefined): { answers: readonly CardAnswerValue[] | undefined; refused?: Extract<CardQuestion, { kind: 'text' }> & { expects: ExpectedAnswer } } {
  if (!Array.isArray(answers)) return { answers };
  const normalised: CardAnswerValue[] = [];
  for (const answer of answers as readonly CardAnswerValue[]) {
    const question = answer !== null && typeof answer === 'object' ? card.questions.find((q) => q.id === answer.questionId) : undefined;
    if (!question || question.kind !== 'text' || question.expects === undefined || answer.kind !== 'text' || !isText(answer.text)) {
      normalised.push(answer);
      continue;
    }
    // An optional field left empty is no answer, not a wrong one.
    if (answer.text.trim() === '' && question.required === false) continue;
    const value = readExpected(question.expects, answer.text);
    if (value === undefined) return { answers, refused: { ...question, expects: question.expects } };
    normalised.push({ ...answer, text: value });
  }
  return { answers: normalised };
}

/** The answers of a submission, checked against the card that was sent.
 *  Undefined when anything does not fit: nothing of a forged or broken
 *  submission is used. */
export function checkedAnswers(card: QuestionCard, answers: readonly CardAnswerValue[] | undefined): Map<string, CardAnswerValue> | undefined {
  if (!Array.isArray(answers) || answers.length === 0) return undefined;
  const byQuestion = new Map<string, CardAnswerValue>();
  for (const answer of answers as readonly CardAnswerValue[]) {
    if (answer === null || typeof answer !== 'object' || !isText(answer.questionId) || byQuestion.has(answer.questionId)) return undefined;
    const question = card.questions.find((q) => q.id === answer.questionId);
    if (!question || !fits(question, answer)) return undefined;
    byQuestion.set(answer.questionId, answer);
  }
  if (card.questions.some((q) => q.required !== false && !byQuestion.has(q.id))) return undefined;
  return byQuestion;
}

/** The ballot a checked submission of a vote card stands for. */
function ballotOf(step: Step, answers: Map<string, CardAnswerValue>, author: Participant, participants: readonly Participant[]): Ballot | undefined {
  if (step.method === 'assignment') {
    const active = participants.filter((p) => p.status === 'active');
    const nominations: { item: string; nominee: string }[] = [];
    for (const [item, answer] of answers) {
      if (answer.kind !== 'assignment') return undefined;
      const nominee = answer.assignee === 'self' ? author.principalId : principalKey({ id: answer.assignee.id });
      // Only somebody who takes part can be named.
      if (!active.some((p) => p.principalId === nominee)) return undefined;
      nominations.push({ item, nominee });
    }
    return nominations.length > 0 ? { type: 'assignment', nominations, declines: [] } : undefined;
  }
  const answer = answers.get(VOTE_QUESTION);
  switch (answer?.kind) {
    case 'ranking':
      return { type: 'ranked', ranking: [...answer.ranking] };
    case 'single_choice':
      return answer.optionId === ABSTAIN ? { type: 'abstention' } : { type: 'single', choice: answer.optionId };
    case 'multiple_choice': {
      const chosen = [...answer.optionIds];
      if (!chosen.includes(ABSTAIN)) return { type: 'approval', choices: chosen };
      // Abstaining and choosing at once says nothing.
      return chosen.length === 1 ? { type: 'abstention' } : undefined;
    }
    case 'consent':
      return answer.decision === 'agree' ? { type: 'consent', consent: true } : { type: 'consent', consent: false, reason: (answer.reason ?? '').trim() };
    default:
      return undefined;
  }
}

export type CardAnswerReader = (w: Work, input: { card: CardRow; answers: Map<string, CardAnswerValue>; record: ConversationMessageRecord; author: Participant; verified: boolean }) => Promise<InboundResult>;
const readers = new Map<CardRow['purpose'], CardAnswerReader>();
/** Who reads the checked answers of a card of one purpose. */
export function registerCardReader(purpose: CardRow['purpose'], reader: CardAnswerReader): void {
  readers.set(purpose, reader);
}

/**
 * A submitted card. Poll answers of the older form (no typed answers) are
 * not for this handler.
 */
export const cardAnswers: InboundHandler = async ({ w, record, author }) => {
  const submitted = record.cardAnswer as TypedCardAnswer | undefined;
  if (record.kind !== 'card_answer' || !submitted || submitted.answers === undefined) return undefined;
  const card = await store.getCard(w.tx, String(submitted.cardId));
  // A card of another facilitation is not looked at any further.
  if (!card || card.facilitationId !== w.f.id) return { outcome: 'card_answer_foreign' };
  if (!author) return { outcome: 'card_answer_not_participant' };
  if (card.state !== 'open' || (w.f.phase !== 'active' && w.f.phase !== 'configuring')) return { outcome: 'card_answer_closed' };
  // An answer to another proposal or version never counts.
  if (submitted.proposalId !== card.proposalId || submitted.proposalVersion !== card.proposalVersion) return { outcome: 'card_answer_stale' };
  const typed = normaliseExpected(card.card, submitted.answers);
  if (typed.refused) {
    // The channel took the text; the person is told what is needed, in private.
    const t = texts(w.f.language);
    const hint = t.card.notAsExpected(typed.refused.label, expectationHelp(w.f.language, typed.refused.expects));
    await w.event('card_answer_refused', principalKey(record.author), { cardId: card.cardId, questionId: typed.refused.id, reason: `not a ${typed.refused.expects.kind}` });
    w.post({ purpose: 'card_answer_hint', key: record.eventId, to: { principalId: author.principalId }, deliveryClass: 'droppable', versionBound: false, text: hint, fallback: { purpose: 'card_answer_hint', text: `${author.displayName}: ${hint}` } });
    return { outcome: 'card_answer_invalid' };
  }
  const answers = checkedAnswers(card.card, typed.answers);
  if (!answers) {
    await w.event('card_answer_refused', principalKey(record.author), { cardId: card.cardId, reason: 'does not fit the card that was sent' });
    return { outcome: 'card_answer_invalid' };
  }
  const reader = readers.get(card.purpose);
  if (!reader) return { outcome: 'card_answer_ignored' };
  // Counted at once only when the platform said who answered.
  return reader(w, { card, answers, record, author, verified: submitted.answererVerified === true });
};

/** Every answer to one card carries the card's message id: key it by person
 *  (and by event, where each submission is a contribution of its own). */
const ownRecord = (record: ConversationMessageRecord, perEvent: boolean): ConversationMessageRecord => ({
  ...record,
  messageId: `${record.messageId}#${principalKey(record.author)}${perEvent ? `#${record.eventId}` : ''}`,
});

const readVote: CardAnswerReader = async (w, { card, answers, record, author, verified }) => {
  const step = await store.openStepOf(w.tx, w.f.id);
  if (w.f.phase !== 'active' || !step || step.id !== card.stepId || step.round !== card.round) return { outcome: 'card_answer_stale' };
  const parsed = ballotOf(step, answers, author, await namingPeople(w.tx, w.f, step));
  if (!parsed) return { outcome: 'card_answer_invalid' };
  const ballot = await withoutTakenItems(w, step, author, parsed, record.eventId);
  if (!ballot) return { outcome: 'ballot_item_taken' };
  await recordBallot(w, { record: ownRecord(record, ballot.type === 'assignment'), author, step, ballot, interpreted: !verified, source: 'card' });
  return { outcome: 'card_answer' };
};

const readIdea: CardAnswerReader = async (w, { card, answers, record, author, verified }) => {
  const step = await store.openStepOf(w.tx, w.f.id);
  const answer = answers.get(IDEA_QUESTION);
  if (w.f.phase !== 'active' || !step || step.id !== card.stepId || answer?.kind !== 'text') return { outcome: 'card_answer_stale' };
  const text = answer.text.trim();
  await recordContribution(w, { record: ownRecord(record, true), author, step, kind: 'idea', payload: { text }, summary: text, interpreted: !verified, source: 'card' });
  return { outcome: 'card_answer' };
};

// ── questionnaire ───────────────────────────────────────────────────────────

/** What a facilitator may ask on a questionnaire card. */
export const QUESTIONNAIRE_KINDS: readonly CardQuestionKind[] = ['single_choice', 'multiple_choice', 'text', 'number', 'date'];
export const QUESTIONNAIRE_MAX_QUESTIONS = 5;
const QUESTIONNAIRE = 'questionnaire';

export interface QuestionnaireQuestion {
  id?: string;
  label: string;
  kind: CardQuestionKind;
  options?: string[];
  min?: number;
  max?: number;
  required?: boolean;
}

/**
 * Put up to five structured questions to the group on one card. For what a
 * set-up needs to know from everybody (which day, how many, anything to
 * note): one submission per person, the newest one counts. Refused where the
 * channel has no cards or not the kind; the question belongs in the chat then.
 */
export async function postQuestionnaire(w: Work, input: { title: string; intro?: string; questions: QuestionnaireQuestion[]; closesWhenAllAnswered?: boolean }): Promise<QuestionCard> {
  if (w.f.phase !== 'configuring' && w.f.phase !== 'active') throw new Refusal('not_active', `The facilitation is ${w.f.phase}.`);
  const support = cardSupport(w.engine, w.f.channelType);
  if (!support) throw new Refusal('no_cards', 'This channel has no question cards. Ask the question in the chat instead. Nothing was posted.');
  const limit = Math.min(QUESTIONNAIRE_MAX_QUESTIONS, support.maxQuestions);
  if (input.questions.length === 0 || input.questions.length > limit) throw new Refusal('bad_input', `A questionnaire has 1 to ${String(limit)} questions.`);
  // A number or a date on a channel without such a field is asked as a text
  // field that says what is expected; the engine checks what comes back.
  const asText = (kind: CardQuestionKind): boolean => (kind === 'number' || kind === 'date') && !support.kinds.includes(kind) && support.kinds.includes('text');
  const unsupported = [...new Set(input.questions.map((q) => q.kind).filter((k) => !QUESTIONNAIRE_KINDS.includes(k) || (!support.kinds.includes(k) && !asText(k))))];
  if (unsupported.length > 0) {
    throw new Refusal('kind_not_supported', `This channel cannot show ${unsupported.join(', ')} questions on a card. Ask those in the chat, or word them as single_choice or text. Nothing was posted.`);
  }
  const questions = input.questions.map((q, index): CardQuestion => {
    const id = q.id && CARD_ID_PATTERN.test(q.id) ? q.id : `q${String(index + 1)}`;
    const base = { id, label: clip(q.label, MAX_LABEL), required: q.required !== false };
    if (q.kind === 'single_choice' || q.kind === 'multiple_choice') {
      const labels = (q.options ?? []).map((o) => o.trim()).filter((o) => o !== '');
      if (labels.length < 2 || labels.length > MAX_OPTIONS) throw new Refusal('bad_input', `Question "${q.label}" needs 2 to ${String(MAX_OPTIONS)} options.`);
      return { ...base, kind: q.kind, options: toOptions(labels).map((o) => ({ id: o.key, label: o.label })) };
    }
    if (asText(q.kind)) {
      const expects: ExpectedAnswer = q.kind === 'number' ? { kind: 'number', ...(q.min !== undefined ? { min: q.min } : {}), ...(q.max !== undefined ? { max: q.max } : {}) } : { kind: 'date' };
      return { ...base, kind: 'text', help: expectationHelp(w.f.language, expects), maxLength: EXPECTED_MAX_LENGTH, mode: 'replace', expects };
    }
    if (q.kind === 'number') return { ...base, kind: 'number', ...(q.min !== undefined ? { min: q.min } : {}), ...(q.max !== undefined ? { max: q.max } : {}) };
    if (q.kind === 'date') return { ...base, kind: 'date' };
    return { ...base, kind: 'text', multiline: true, maxLength: IDEA_MAX_LENGTH, mode: 'replace' };
  });
  if (!distinct(questions.map((q) => q.id))) throw new Refusal('bad_input', 'The ids of the questions must differ.');
  const t = texts(w.f.language);
  const earlier = (await store.listCards(w.tx, w.f.id)).filter((c) => c.purpose === QUESTIONNAIRE);
  // One questionnaire at a time: asking again replaces the one that is open.
  await closeCards(w, earlier, 'superseded', [t.card.supersededQuestionnaire]);
  const version = earlier.reduce((max, c) => Math.max(max, c.proposalVersion), 0) + 1;
  const cardId = `q-${w.f.id}-v${String(version)}`;
  // Whether the facilitation ends with this card is said for each card anew.
  const { questionnaireCloses: _before, ...settings } = w.f.settings;
  if (input.closesWhenAllAnswered === true || _before !== undefined) await w.patch({ settings: input.closesWhenAllAnswered === true ? { ...settings, questionnaireCloses: cardId } : settings });
  return sendCard(w, {
    cardId,
    stepId: null,
    round: 1,
    purpose: QUESTIONNAIRE,
    proposalId: QUESTIONNAIRE,
    version,
    title: input.title,
    ...(input.intro ? { intro: input.intro } : {}),
    questions,
    closesAt: null,
    fallbackText: [input.title, ...questions.map((q) => `- ${q.label}${'options' in q ? `: ${q.options.map((o) => o.label).join(' / ')}` : ''}`)].join('\n'),
    phases: ['configuring', 'active'],
  });
}

/** One answer in words: the label of what was chosen, the text, the value. */
function answerInWords(question: CardQuestion, answer: CardAnswerValue): string {
  const label = (id: string): string => ('options' in question ? question.options.find((o) => o.id === id)?.label : undefined) ?? id;
  if (answer.kind === 'single_choice') return label(answer.optionId);
  if (answer.kind === 'multiple_choice') return answer.optionIds.map(label).join(', ');
  if (answer.kind === 'text') return answer.text.trim();
  return answer.kind === 'number' || answer.kind === 'date' ? String(answer.value) : '';
}

interface QuestionnaireState {
  card: CardRow;
  active: Participant[];
  /** The newest verified submission per person. */
  latest: Map<string, CardAnswerValue[]>;
  /** One line per question: the count per option, or what each person gave. */
  lines: string[];
}

/** The latest questionnaire of a facilitation and what was answered on it. */
async function questionnaireState(q: Queryable, f: Facilitation, none = 'no answer yet'): Promise<QuestionnaireState | undefined> {
  const card = (await store.listCards(q, f.id)).filter((c) => c.purpose === QUESTIONNAIRE).at(-1);
  if (!card) return undefined;
  const active = (await store.listParticipants(q, f.id)).filter((p) => p.status === 'active');
  const latest = new Map<string, CardAnswerValue[]>();
  for (const event of await store.listEvents(q, f.id, ['questionnaire_answer'])) {
    if (event.payload['cardId'] !== card.cardId || event.payload['verified'] !== true) continue;
    // The newest submission of a person replaces the earlier one.
    latest.set(event.actor, event.payload['answers'] as CardAnswerValue[]);
  }
  const name = (principal: string): string => active.find((p) => p.principalId === principal)?.displayName ?? texts(f.language).unnamedPerson;
  const lines = card.card.questions.map((question) => {
    const given = [...latest].flatMap(([principal, answers]) => answers.filter((a) => a.questionId === question.id).map((a) => ({ principal, a })));
    if ('options' in question && (question.kind === 'single_choice' || question.kind === 'multiple_choice')) {
      const chosen = given.flatMap(({ a }) => (a.kind === 'single_choice' ? [a.optionId] : a.kind === 'multiple_choice' ? [...a.optionIds] : []));
      return `${question.label}: ${question.options.map((o) => `${o.label} ${String(chosen.filter((id) => id === o.id).length)}`).join(', ')}`;
    }
    const said = given.map(({ principal, a }) => `${name(principal)}: ${answerInWords(question, a)}`);
    return `${question.label}: ${said.length > 0 ? said.join('; ') : none}`;
  });
  return { card, active, latest, lines };
}

/**
 * Whether the facilitation is over once everybody answered this card: the
 * facilitator said so when it posted the card, or the facilitation is one
 * open step without a vote whose definition of done says "everybody answered".
 */
async function endsWithQuestionnaire(w: Work, card: CardRow): Promise<boolean> {
  if (w.f.settings.questionnaireCloses === card.cardId) return true;
  const dod = await store.currentDod(w.tx, w.f.id);
  if (!dod || dod.criteria !== null || !DONE_WHEN_ALL.test(dod.text)) return false;
  const steps = await store.listSteps(w.tx, w.f.id);
  return steps.length === 1 && steps[0]?.method === null;
}

/** Everybody answered the card the facilitation is for: it closes with the
 *  answers as its result, without a turn of the facilitator. */
async function concludeWhenAllAnswered(w: Work, card: CardRow): Promise<void> {
  if (w.f.phase !== 'active' || !everybodyKnown(w.f) || !(await endsWithQuestionnaire(w, card))) return;
  const state = await questionnaireState(w.tx, w.f);
  if (!state || state.card.cardId !== card.cardId || state.active.length === 0 || !state.active.every((p) => state.latest.has(p.principalId))) return;
  // "Everybody answered" is decided on a verified list (spec 5.5); one that
  // the fresh member list changes is looked at again with the next answer.
  if (!(await verifyElectorate(w)).verified) return;
  const fresh = await questionnaireState(w.tx, w.f);
  if (!fresh || !fresh.active.every((p) => fresh.latest.has(p.principalId))) return;
  await w.event('questionnaire_complete', 'engine', { cardId: card.cardId, answered: state.latest.size });
  await closeCards(w, [card], 'closed', state.lines);
  await w.tx.query(`UPDATE plg_idaria_agent_facilitator_steps SET status = 'closed', closed_at = $2 WHERE facilitation_id = $1 AND status <> 'closed'`, [w.f.id, w.now]);
  w.bump();
  await conclude(w, { atDeadline: false });
}

const readQuestionnaire: CardAnswerReader = async (w, { card, answers, record, author, verified }) => {
  // On record either way; only a verified submission is read back.
  await w.event('questionnaire_answer', principalKey(record.author), { cardId: card.cardId, verified, answers: [...answers.values()] });
  // In a step without a vote the answer is that person's contribution: the
  // status counts it, nobody is invited who already answered, and the person
  // reads what was taken over ("15min" is 15). Next to a vote it is not: who
  // answered a questionnaire has not voted.
  const step = w.f.phase === 'active' ? await store.openStepOf(w.tx, w.f.id) : undefined;
  if (step && step.method === null) {
    const summary = card.card.questions.flatMap((q) => { const a = answers.get(q.id); return a ? [`${q.label}: ${answerInWords(q, a)}`] : []; }).join('; ');
    const before = await store.findLiveBySourceMessage(w.tx, w.f.id, ownRecord(record, false).messageId);
    // A verified answer is acknowledged in the group without its content: who
    // answered and how many have. What was answered is on the card's receipt
    // and in the result. An unverified one still asks its author to confirm
    // what was read, so that goes out with the reading.
    const contribution = await recordContribution(w, { record: ownRecord(record, false), author, step, kind: 'position', payload: { questionnaire: card.cardId }, summary, interpreted: !verified, source: 'card', quiet: verified });
    if (verified) {
      const state = await questionnaireState(w.tx, w.f);
      w.post({
        purpose: 'echo',
        key: contribution.id,
        to: 'group',
        deliveryClass: 'droppable',
        versionBound: false,
        requiredPhases: ['active', 'concluding'],
        text: texts(w.f.language).questionnaireAnswered(author.displayName, state?.latest.size ?? 1, (state?.active.length ?? 1) + expectedNames(w.f).length, before !== undefined),
      });
      await concludeWhenAllAnswered(w, card);
    }
  }
  return { outcome: verified ? 'card_answer' : 'card_answer_unverified' };
};

/** What the group answered on the latest questionnaire, for the facilitator. */
export async function questionnaireAnswers(q: Queryable, f: Facilitation): Promise<string> {
  const state = await questionnaireState(q, f);
  if (!state) throw new Refusal('no_questionnaire', 'No questionnaire was posted in this facilitation.');
  return [`"${state.card.card.title}": ${String(state.latest.size)} of ${String(state.active.length)} participants answered${state.card.state === 'open' ? '' : ' (the card is closed)'}.`, ...state.lines].join('\n');
}

export function installCardReaders(): void {
  registerCardReader('vote', readVote);
  registerCardReader('ideas', readIdea);
  registerCardReader(QUESTIONNAIRE, readQuestionnaire);
  // A questionnaire everybody answered while the list could not be verified
  // is looked at again at the next reminder (nobody has anything to answer).
  onHeldDecisionRetry(async (w) => {
    const state = await questionnaireState(w.tx, w.f);
    if (state && state.card.state === 'open') await concludeWhenAllAnswered(w, state.card);
  });
  // The answers are part of the result, and of what a turn knows.
  setResultAnswers(async (w) => {
    const state = await questionnaireState(w.tx, w.f, texts(w.f.language).questionnaireNoAnswer);
    if (!state || state.card.state === 'superseded') return { answers: [] };
    // A questionnaire nobody answered is said as that, not passed over.
    return state.latest.size > 0 ? { answers: state.lines } : { answers: [], unanswered: state.card.card.title };
  });
  registerContextSection(async (q, f) => {
    const state = await questionnaireState(q, f);
    if (!state || state.card.state === 'superseded') return undefined;
    return [
      '# Questionnaire (the latest card and its answers, as the engine holds them; you need no tool call to read them)',
      await questionnaireAnswers(q, f),
      ...(f.settings.questionnaireCloses === state.card.cardId ? ['The engine closes the facilitation by itself, with these answers as the result, as soon as every participant has answered.'] : []),
    ].join('\n');
  });
}

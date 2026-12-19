# idaria Moderator (`@idaria/agent-facilitator`)

The blueprint plugin for moderators
([byte5ai/idaria#2043](https://github.com/byte5ai/idaria/issues/2043),
blueprint plugins [#2088](https://github.com/byte5ai/idaria/issues/2088)).

The manifest is of kind `blueprint` (`archetype` from 1.2.0 to 1.10.0): its `blueprint:` block is the
descriptor of the blueprint `moderator` (`facilitator` up to 1.10.0) that the kernel enforces (what a
moderator never gets, which kernel services the plugin may use for it, what
it requires, and the neutrality contract that closes its identity). Installing
it needs the administrator's explicit confirmation.

A moderator is a kind of agent the kernel owns: its identity, the neutrality
block in its prompt, its own bot, the stored inbound messages and
the model turn. Everything a moderation is made of lives in this plugin:

- the data model and its migrations (`migrations/`), the lifecycle, and
  contributions whose authorship is copied from the kernel's stored message;
- decision methods that are counted without a model: ranked vote, single
  choice, approval, consent, assignment, with runoff after a tie;
- a scheduler that runs from the deadline, an outbox with delivery classes,
  and one advisory lock per moderation;
- the process: agenda templates, steps and timeboxes, silent voices, clusters
  and summaries by consent, action items with follow-up, the protocol;
- transparency: handshake, status, result to the group first, rule changes by
  consent of the group;
- visibility, retention, quotas per moderator, an audited administrator API and
  the moderations view;
- sessions (meetings) and media-adaptive moderation;
- moderation-scoped capabilities for protocol dispatch and follow-up
  scheduling.

## Requirements

| What | Version |
|---|---|
| idaria kernel | with execution scopes and scoped sends (#2089, #2090, #2091, #2078) and access scopes (ADR 0424), `@idaria/plugin-api` >= 2.6.0, the kernel whose code names follow the glossary (byte5ai/idaria#2978: `kind: blueprint`, `chatMessages`, `chatSend`, `chatId`). The manifest says so (`compat.core: >=2.6.0 <3.0`); the versions up to 1.10.0 of this plugin run on 1.x kernels only, so the Hub does not offer the package to an older kernel. On a kernel that lacks one of the services a moderation needs, nothing starts and the moderator says what is missing |
| Model of the moderator | Sonnet-class or stronger (see "Which model") |
| Postgres | required. The plugin declares `permissions.sql`; an administrator grants it. The kernel then creates the schema `plg_idaria_agent_facilitator` and two roles for it (one that runs the migrations, one the engine works as) and hands the engine `ctx.sql`. The shared pool (`graphPool`) is not used |
| Channel | one that gives each moderator its own bot and delivers every message of a moderated chat. Teams: `@idaria/channel-teams` >= 0.59.0, the first release for a 2.x kernel (it delivers what is addressed to a moderator during a follow-up, and private messages of participants) |
| Follow-up (optional) | an integration that provides `moderation.followup`. Microsoft 365: `@idaria/integration-microsoft365` (repository idaria-m365-connector) >= 0.16.0, the first release that provides `moderation.followup` and runs on a 2.x kernel; it asks the kernel before every mail and calendar operation |

## Set-up

1. Install the plugin and **grant its SQL permission**. It owns the tables
   `plg_idaria_agent_facilitator_*` (the kernel-reserved namespace of this
   plugin) and records its migrations in
   `plg_idaria_agent_facilitator_migrations`. Without the grant the engine
   activates, reports itself unavailable, and every moderator says that
   moderation is not available.
2. Create a moderator under "Moderators" and give it a **bot of its
   own**. A moderator never speaks through another agent's bot; without
   a bot of its own it does not start and says so.
3. Give the moderator a **Sonnet-class model or stronger**.
4. Add the moderator to a group chat and ask it there to start.

### Which model

A moderator needs a Sonnet-class model. The engine does what must not
depend on a model: it records ballots, counts, keeps time, never names in the
group who has not contributed, does not let a turn call something closed that
is open, and posts the reason when a tool refused. What is left to the model
is understanding free text, choosing the right tool and wording.

In the integration runs a small model (Haiku class) did that unreliably: it
described a setup without storing it, picked a close rule that contradicted
its own definition of done, and ignored a participant's proposal. The engine
now refuses or repairs what it can see, but it cannot see a turn that the
channel started (the kernel posts that answer). Use a small model only for
trying things out. The engine cannot read which model a moderator runs on,
so the moderations view shows no warning: the choice is the administrator's.

The kernel attaches this engine to every moderator. It is the one provider
of `moderationEngine@1` on the instance; its tools cannot be granted to a
standard agent.

## How a moderation runs

`configuring -> active -> concluding -> closed`, or `aborted` (stop, a deadline
without a result, an error). Nothing ends silently: every way out posts a
report in the group.

- **Deterministic first.** A message is a command (`status`, `stop`), a
  confirmation, an answer to a proposal, or a ballot in the announced format
  (`A > C > B`). Those are read without a model. Only free text reaches the
  moderator's turn, which the kernel runs; what the model reads from it
  counts only after its author confirmed.
- **Authorship** comes from the kernel's stored message, never from a tool
  argument. A quoted or forwarded ballot, a message from another chat
  or from before the start, and a non-participant's message record nothing.
- **Time** runs from the deadline: reminders 24 h and 2 h before it (neutral in
  the group, private to the people concerned where the channel can reach
  them), then a close with the state at that moment.
- **Every send** is written to the outbox first. Reminders and echoes are
  at-most-once and bound to the state they were computed from; handshake,
  result and abort report are retried until delivered.
- **Rules change by consent**: anyone proposes, it holds when nobody objects
  within the window (12 h by default, never past the deadline). While a
  consent vote is open, and always for consent to processing speech, only a
  reply to the proposal's own message answers the proposal.
- **In its own schema, without a connection of its own.** The engine reaches
  the database through one statement or one transaction at a time
  (`ctx.sql.query`, `ctx.sql.transaction`), as a role that can read and write
  the tables of its schema and nothing else. It relies on no state of a
  database session, so it works behind a pooler in transaction mode. A
  moderation's lock is a row with a lease, taken, renewed and released by
  single statements and with a deadline. At most two units of locked work run
  at the same time, and no transaction is open across a call into the channel
  or an integration. Mail and calendar calls run after the close is
  committed, at most once.
- **Every outgoing text** passes one guard: no tool fragments, no raw JSON, no
  unrestored privacy placeholders.

Contributions count only from the group chat. A private message to a
moderator is not a turn, so private reminders ask to answer in the group.

## Question cards

Where the channel declares question cards (Teams from 0.38.0, kernel with
plugin-api 1.59.0), a vote, a consent, an assignment and a collecting step are
posted as a card, and `facilitation_questionnaire` asks up to five structured
questions on one. A chat ballot stays valid next to a card and the newest
answer of a person wins. Without cards everything is a chat ballot as before.
Every answer is checked against the card the engine sent; only participants
can answer, and an answer the platform did not verify waits for its owner's
confirmation in the group.

## Configuration

All fields are optional; defaults in brackets.

| Field | Meaning |
|---|---|
| `language` [de], `timezone` [Europe/Berlin] | used when the moderator's profile or the moderation states none |
| `reminder_offsets_hours` [24,2] | reminders before the deadline |
| `change_window_hours` [12] | consent window for rule changes |
| `runoff_window_hours` [12] | runoff after a tie |
| `confirm_window_minutes` [30] | clusters, summaries, closing a step |
| `live_confirm_window_minutes` [5] | the same while a meeting runs (spec 5.7) |
| `ranked_points` [3,2,1] | points per rank |
| `action_reminder_lead_hours` [24] | reminder before an action item is due |
| `retention_days` [90] | records are deleted this long after the close |
| `max_lifetime_days` [30] | a moderation still open then ends with an abort report |
| `max_active_per_facilitator` [10], `max_active_instance` [50], `starts_per_hour_per_facilitator` [20], `max_messages_per_facilitation` [500] | quotas; reaching one produces a system notice |
| `session_agenda_lead_minutes` [60] | agenda before a meeting |
| `media_consent_explicit` [false] | speech of a call needs a yes from every participant |
| `followup_grant_days` [14] | how long the scoped grant lasts without action items |
| `final_confirm_window_hours` [24] | consent window of a final summary that needs confirmation, from its confirmed delivery; at most 72 |
| `followup_grace_days` [7] | follow-up ends this long after the last due date |
| `facilitator_limits` [empty] | own limits per moderator: `mira: active=5, starts=10; rita: messages=200` (keys `active`, `starts` per hour, `messages` per moderation); the instance limit applies to all together |
| `followup_horizon_days` [90] | no follow-up runs longer than this after the close; later due dates are refused when agreed |
| `protocol_mail_enabled` [false] | mail the protocol of EVERY moderation through the follow-up integration. Without it a moderation mails its protocol only when the request asked for it (`protocolByMail` at the start) |

### Per moderator

On the moderator's page ("Moderators", section of this blueprint) an
administrator sets defaults for that moderator alone. The kernel stores them per
agent (blueprint agent settings, declared under `blueprint.agent_settings` in
`manifest.yaml`) and hands them to the engine with the moderator's profile.
Every one is optional: unset, the instance field of the same name applies. A
value that is not valid is ignored and logged; the instance field applies.

| Field | Meaning |
|---|---|
| `default_decision_method` | `ranked`, `single`, `approval` or `consent`: the method of a template's deciding step and of a vote that names only its options. A consent step (format alignment) stays consent |
| `default_prioritisation_method` | `ranked` or `approval`: the method of a template's prioritising step |
| `ranked_points` | points per rank for this moderator's ranked votes |
| `reminder_offsets_hours` | this moderator's reminders before the deadline; announced in the handshake, and derived again from them when the group moves the deadline |

A moderation can still state its own reminders, points and method; the group
decides. A kernel without blueprint agent settings (plugin-api older than the
version that adds blueprint agent settings, `AgentProfile.blueprintSettings`) hands over none, and the
instance fields apply.

### Working modes

A moderator can have working modes that add moderation methods (spec 2043
§2.3), for example a retrospective or a dot-voting technique. The kernel
refuses a mode that would replace the moderator's identity, composes every
mode beneath the identity and the neutrality contract, and never lets a mode
change who speaks. Earlier versions of this manifest omitted working modes
altogether (`persona_skill`, now `working_mode`); that omission is gone.

### Privacy mode

The kernel adds a privacy mode to every plugin with tools (`_privacy_mode`,
administrator-owned). It decides what the model sees of a tool's **answer**:

- **Set it to `bypass` for this plugin** (the manifest recommends it and the
  settings form shows the reason). The engine's tools answer the moderator
  itself: what was recorded, what was refused and why, what to tell the group.
  Under `shielded` the kernel replaces each answer by an identity-free digest
  and the moderator moderates blind. The engine states the mode in force at
  every activation and logs a warning when it is not `bypass`.
- What the answers carry: names and words of the participants of the
  chat the moderator moderates. Nothing from other systems.
- Tool **inputs** do not depend on the mode: the kernel restores the real
  values before a tool runs, so names and message texts reach the engine's
  tables and the chat as people wrote them. A privacy placeholder that was not
  restored is refused by the engine's text guard and never posted.
- An organisation that forces `shielded` for every plugin
  (`IDARIA_PRIVACY_FORCE_SHIELDED`) cannot run moderators reliably until the
  kernel exempts the moderation tools.

### Upgrading from 0.7.x

The settings of 0.7.x (`facilitator_agent_slug`, `initiator_role_key`,
`reporting_mode`, `moderation_style`, `auto_setup`, `disclose_report_target`)
are dropped on upgrade; nothing reads them. The privacy mode the administrator had
set is kept and stated in the log.

## Administrators

- **Moderations view** in the navigation ("Moderations" / "Moderationen"):
  which moderator runs which moderation, phase, counts and dates. No
  contents.
- **API** under `/api/v1/facilitation` (administrator session):
  `GET /facilitations`, `GET /facilitations/:id`,
  `POST /facilitations/:id/content` and `POST /facilitations/:id/terminate`
  (both need `{ "reason": "..." }` and are audited),
  `GET /facilitations/:id/audit`.
- **Access to contents** (ADR 0424): reading contents also needs the access
  scope `facilitation.content` ("Moderation contents" / "Inhalte von
  Moderationen"), which the administrator binds to people and groups on the
  plugin page. Administrators hold every scope, so today every signed-in
  administrator still reads contents with a reason; the scope starts to separate
  once accounts without administrator rights exist. Without it the request is
  refused with `403 access.scope_required` before anything is read or
  audited. Metadata, the audit list and ending a moderation are not
  covered.

- **After a restart or a grant change** the engine comes up by itself and
  resumes what was running. A moderation whose chat the kernel no
  longer lets it read (grant revoked, engine reinstalled, moderator
  disabled) is taken up again with a line to the group, or, when the kernel
  keeps refusing for two minutes, ended as aborted with the reason in its
  protocol. It is never left active.

## Personal data and the user purge (1.10.0)

The kernel's user purge (byte5ai/idaria ADR 0426) reaches the moderation
tables through `permissions.sql.tables` in the manifest. The kernel stores that
declaration when the plugin activates and executes it itself, also after an
uninstall; no plugin code runs. Every table of the plugin's schema is listed.

A moderation belongs to the whole group, so its records lose the person and
keep their rows: the kernel writes one pseudonym per purge run
(`purged:<random>`) into the person's key columns, the same in every table, so
the votes, contributions and protocol lines of that person still belong
together and every count and result stays as it was.

| Table | Person key (form) | Action |
|---|---|---|
| `acks` | `principal` (principal) | delete: a confirmation the person was asked for |
| `outbox` | `target_principal` (principal) | delete: messages to the person alone |
| `stakeholders` | `principal` (principal), `address` (email) | delete: the person's own protocol subscription |
| `transcript_segments` | `author_principal` (principal) | delete: what the person said into their own microphone |
| `session_participants` | `principal_id` (principal) | anonymize: pseudonym, name replaced, `left` |
| `participants` | `principal_id`, `canonical_principal` (principal), `email` (email) | anonymize: pseudonym, name replaced, e-mail removed, `left` |
| `contributions` | `participant_principal` (principal) | anonymize: the vote or idea stays and counts |
| `action_items` | `owner_principal` (principal) | anonymize |
| `proposals`, `dod_versions` | `proposed_by` (principal) | anonymize |
| `events` | `actor` (principal) | anonymize; migration 0012 lets exactly this change through the append-only rule |
| `inbound` | `author_principal` (principal) | anonymize: the ledger keeps an event from being processed twice |
| `access_audit` | `actor` (email of the administrator) | anonymize: the access stays on record |
| `sessions` | `linked_by` (principal) | anonymize |
| `facilitations` | `initiator_principal`, `initiator_participant` (principal) | anonymize |
| `cards`, `closings`, `clusters`, `decisions`, `jobs`, `locks`, `scopes`, `steps`, the ledger | none | untouched |

Each principal column is declared twice, as `principal` (`user:<channel user
id>`, what the kernel states for authors, tool callers and roster members) and
as `channel_user_id` (the raw id a membership event may carry when it already
contains a colon). A removed participant is set to `left`, so nobody waits for
them; a person who is still a member of the chat is a participant
again, under their own key, the next time the engine reads the member list.

What the purge does not reach, by design of ADR 0426:

- **Lists of several people in jsonb**: `proposals.consents` and
  `proposals.objections`, `closings.objections`, the assignments in
  `decisions.result`, and `facilitations.settings` (expected names, people the
  moderator could not reach). The kernel matches inside jsonb but replaces
  only whole columns, which would erase the other people's entries.
- **Prose**: the frozen closing document and the decision statements name
  participants; contributions, proposals, action items, the protocol's
  payloads and administrator reasons may too. The kernel does not search free text;
  the declared prose columns are named in the purge preview.
- **Who added a stakeholder** (`stakeholders.added_by`): the row belongs to
  the stakeholder, whose entry would go with a match.
- `scopes.people_key` is a cache of everybody registered on a kernel scope,
  rewritten when the people change.

## Execution scopes (1.4.0)

Everything a moderation does is an action the kernel authorizes: a model
turn, a post, a private message, a card update, a readiness check. Each is
drawn from an **execution scope** the kernel keeps for the moderation, with
a deadline, a budget and the targets it may address (specification 2043 §0).

| Scope | Opened | Ends |
|---|---|---|
| `configuring` | with the start request; it takes the chat's reservation | when the handshake is posted, or after the kernel's limit (72 hours): then the moderation ends with a short note |
| `active` | with the handshake | at the moderation's deadline (one hour of room for the evaluation at that time; a runoff moves it), or when the moderation concludes |
| `closing` | one per closing event: the result, an end without a result | when its documents are out (result, report, protocol, protocol mail) |
| `scheduling` | when the group agreed a follow-up meeting | when the invitation is settled, or at once on a stop |
| `follow_up` | when a moderation closes with action items | on the scheduler pass after the follow-up ended |

What follows from it:

- **One moderation or discussion per chat.** The reservation is the
  kernel's; a chat another moderation or an agent discussion holds
  is not taken. It is released at `closed` or `aborted`, so a new moderation
  can start while documents still go out and action items are followed up.
- **Reading is bound to the moderation.** While it runs it reads every
  message. In follow-up the mention gate is back on: the moderator hears a
  mention, a reply to one of its messages and a card button. After the end it
  reads nothing.
- **An administrator's stop holds everything**, the scheduler included: no turn,
  no post, no reminder, no evaluation of a deadline. What was refused is in
  the protocol (`execution_refused`) and in the log, once per kind. Essential
  messages go out when the stop is lifted.
- **A turn has a hard cap** of model calls. A turn that would need more
  returns no text, and the group is told; a used-up budget is said once.
  Votes, "status" and "stop" need no model and keep working.
- **Mail and calendar need a kernel grant** next to the list of people the
  group confirmed: `protocol_dispatch` under the closing scope,
  `followup_scheduling` under the scheduling scope. A grant is issued with the
  current recipients before each use and revoked when its work is done.
- **One mention, one reply.** While a moderation runs the engine answers
  and the kernel suppresses the turn a mention would start. In follow-up the
  kernel asks the engine who answers a mention (plugin-api 1.73.0): the
  engine takes "done 2" and "status" and answers them without a model, and
  declines everything else, which the moderator's ordinary turn answers
  (it can close an item through `facilitation_action_done`). On a kernel
  that does not ask, every mention in follow-up is the ordinary turn's. A
  reply to one of the moderation's messages, a card button and a private
  message are always the engine's.
- **A participant can ask for the status privately.** "status" in a private
  chat with the moderator answers with the status of their moderation and
  nothing else; with several, the moderator asks which. An owner can report
  an action item as done there ("done", or "done 2"). Everything else gets the
  moderator's ordinary answer to private requests.

The budgets per scope are fixed in `src/engine/scopes.ts` (`SCOPE_BUDGETS`,
`TURN_MODEL_CALLS`).

### Upgrading to 1.4.0

- Needs a kernel with `@idaria/plugin-api` >= 1.69.0 and, for Teams,
  `@idaria/channel-teams` >= 0.39.0.
- Migration `0006` adds the table of scopes and renames the session states to
  the names of the specification (`running` to `live`, `ended` to `closed`).
- A moderation that is running or in follow-up when 1.4.0 activates is
  taken over on the first pass: its scopes are opened in the kernel's order,
  it subscribes as itself, and the subscription of the first major is given
  back. The log says `taken over under execution scopes`.
- In follow-up a plain "done 2" in the group is no longer heard. Reminders
  say how to answer: privately, by a reply, or with a mention.

## Upgrading to the version for kernel 2.x (the kernel's glossary names)

Version 2.0.0 follows the kernel release that renamed its code names to the product glossary
(byte5ai/idaria#2978); it is built against `@idaria/plugin-api` 2.6.0, the API of the first kernel release with those names. That kernel keeps no alias, so there is
no version of this plugin that runs on both: up to 1.10.0 needs a 1.x kernel, 2.0.0 and later need a 2.x kernel.

- **Order.** Update the kernel (with its pinned idaria Admin), then install the new version of this
  plugin right away. In between the kernel lists the installed older version as not started
  (`kind_retired`), moderators answer that they are out of service, and running moderations
  wait. Nothing is lost: plugin id, schema, roles, configuration, secrets and grants are the
  same.
- **What changed in the manifest.** `kind: blueprint`, the block `blueprint:` with the id
  `moderator`, the omissions `fast_lane` and `helper`, the additions `chat_messages` and
  `own_bot_send`, the requirement `own_bot`, the capability `moderationEngine@1`, and the
  services `chatMessages`, `chatSend`, `chatEvents`, `chatRosters` and `moderation.followup`.
  A follow-up integration has to provide `moderation.followup` (its own 2.x-ready release).
- **Database.** Migration `0013_chat_names.sql` moves what earlier versions stored under the
  old names and a later one reads back: the target chat of a queued post, the capability
  snapshot of a session and the `chat_members` candidates of an open card. The columns
  `conversation_id` keep their name; the tables, the schema and the roles are unchanged.
- **Unchanged names.** The plugin id `@idaria/agent-facilitator`, the tables
  (`plg_idaria_agent_facilitator_*`, `facilitation_id`), the tools (`facilitation_*`), the
  setup keys, the access scope `facilitation.content`, the routes under
  `/api/v1/facilitation` and the session key `facilitation:<id>` of a moderator turn.
- **The moderations API.** Its entries carry `chatId` (was `conversationId`); the refusal
  for an administrator who cannot be named is `unknown_admin` (was `unknown_operator`). The
  shipped view reads both new names.
- **Session history of a running moderation.** The kernel now keeps a moderator's turn
  history under `moderation:<agent>:facilitation:<id>` (was `facilitation:<agent>:…`) and
  does not move the old rows. A moderation that was running during the update goes on with
  its records (they are in the plugin's tables); only the model's memory of earlier turns of
  that moderation starts empty.

## Upgrading to 1.9.0 (rename to idaria)

The plugin id is `@idaria/agent-facilitator`, and with it every database name: schema
`plg_idaria_agent_facilitator`, tables `plg_idaria_agent_facilitator_*`, ledger
`plg_idaria_agent_facilitator_migrations`. The migration files keep their names; only the
object names inside changed. An instance that ran an earlier version runs the kernel's
one-time instance migration (`scripts/rebrand/migrate-instance.mjs --plugin-package
<this zip>`, runbook `docs/rebrand-instance-migration.md` in byte5ai/idaria) before the
first boot of the idaria kernel: it renames the live objects and rewrites the ledger
checksums from this package. See CHANGELOG 1.9.0.

## Upgrading to 1.3.0 (own database)

Up to 1.2.0 the tables lived in the shared schema `public` and the engine used
the kernel's pool. From 1.3.0 the plugin has its own schema.

- The kernel decides from the manifest: a blueprint plugin that does not
  require `graphPool` gets its own database. At the first activation of 1.3.0
  it moves the `plg_idaria_agent_facilitator_*` tables (the migration ledger
  included) out of `public` into the schema `plg_idaria_agent_facilitator`.
  Functions, types, sequences and views under the same prefix move with
  them. Rows are not touched.
- Migration `0005` is the safety net for the trigger function of the event
  log: it makes sure the function the append-only trigger calls is the one
  inside the schema.
- **There is no way back.** 1.2.0 and earlier look for the tables in `public`
  and would create empty ones there. Do not install an older version after
  1.3.0 was active.
- Needs a kernel with `@idaria/plugin-api` >= 1.62.0.

## Upgrading from 0.7.x

1.0.0 is a cut-over, not an upgrade in place. There is nothing to migrate.

- The plugin is now an `extension` that provides `facilitationEngine@1`. The
  ephemeral Conductor run, its state blob, the auto-provisioned "idaria
  Facilitator" agent and the scoped roles are gone.
- The old tools (`facilitation_progress`, `facilitation_nudge`,
  `facilitation_contribution`, `facilitation_update`, and the `query_facilitation`
  sub-agent) no longer exist. The default agent loses them when 1.0.0 is
  installed; moderators are created under "Moderators" instead.
- Install it together with the kernel release that has native moderators and
  with channel-teams 0.36.0. 0.7.x does not run on that kernel.

## What is verified, and how

| | |
|---|---|
| Verified by tests against Postgres | everything in this repository, on a fake kernel with a simulated channel and a fake clock (spec 9, criteria 1 to 64: `docs/acceptance-matrix.md`) |
| Verified in a browser | the moderations view, in Chrome, through `scripts/ui-preview.mjs` with a mock API |
| Not verified here | the kernel's implementation of the services, a real Teams tenant (criterion 13), the moderations view inside the frame of idaria Admin, a real `moderation.followup` integration |

## Development

```sh
npm ci             # @idaria/plugin-api comes from npm, exact version (ADR 0405)
npm run typecheck  # sources and tests
npm run build
npm test           # or: npm test -- scheduler
npm run package    # out/idaria-agent-facilitator-<version>.zip
```

`npm test` transpiles `tests/*.test.ts` with esbuild and runs them with
`node --test`. Tests that need Postgres run against
`FACILITATOR_TEST_DATABASE_URL`; without it the runner starts a throwaway
cluster when `initdb` and `pg_ctl` are on the PATH. With neither, those tests
are reported as skipped, and the runner says so in its last line.

No kernel checkout is needed to build, test or package. The exact
`@idaria/plugin-api` version in `devDependencies` is the lower bound of
`compat.core` in `manifest.yaml`; `npm run package` refuses to build when the
two differ. A kernel checkout at `../odoo-bot` is optional: with it, a test
compares the mirrored zip ingest rules with the kernel's, and
`scripts/ui-preview.mjs` takes the host stylesheet from it.

`node scripts/ui-preview.mjs [port] [path/to/plugin-ui.css]` serves the
moderations view with the host's content security policy and sample data.

The version lives in `package.json` and `manifest.yaml`; bump both.

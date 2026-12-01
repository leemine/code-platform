# SuperAgent Gateway application plugin

The opt-in plugin makes the original SuperAgent administration panel and Workbench available in the WorkSwarm sidebar. Gateway verifies identity and project scope. The platform declared-Agent Process CLI runs the Router with an empty tool list and validates its structured output. The standard Worker uses a platform Code session bound to the configured project and `opencode-direct` by default. SQLite persists tickets, execution intents and session bindings. The runtime requires the platform, Node.js, and OpenCode.

## Build and enable

Use Node.js 22.19 or newer and the platform's existing native and OpenCode installation. Install the normal WorkSwarm frontend dependencies with its locked `npm ci`. Run `sh gateway/extensions/superagent/build.sh` before building the platform wheel. Install in an isolated pilot instance and merge this configuration into the Gateway configuration.

```yaml
superagent:
  enabled: true
  public_origin: https://pilot.example.test
  project_id: existing-code-project-id
  members: [authenticated-project-user]
  router_model: configured-model-name
  execution_provider: opencode-direct
  model_selection: {type: model, id: configured-opencode-compatible-model-id}
```

`members` lists authenticated participants allowed to work in the configured pilot project. The Gateway account authority is required. Register the Code project and its isolated worktree using the platform's normal project tools. Start the Gateway and AgentServer as usual. Open **SuperAgent** for the administration panel or **Workbench** to submit text, cite an asset revision, and follow a topic. Select a topic to open the bound WorkSwarm conversation and respond using WorkSwarm's native authorization card. Workbench follow-ups and plain text from that conversation use the recorded Ticket and Worker Session. The original demonstration ticket page is available only with `superagent.acceptance_page: true`. Keep one Gateway writer per data directory.

The panel displays WorkSwarm data for Sources, Threads, Decisions and Tickets. Open Worker Session links navigate to WorkSwarm. Deployment configuration is read-only in the panel. The pilot runs the Router once per new request. Host-specific setup, editable policy and prompts, and the persistent Router management session are deferred. The Workbench catalog is a pinned prototype dataset. Workbench rulings address business questions from a Worker report. Provider interactions that request approval use the native WorkSwarm authorization card.

Router-managed legacy Worker turns use the provider's Full Access profile. Named expert and native Team turns use the ordinary platform permission flow. The Gateway signs each Worker turn for its session, owner, project, provider, request ID and input. WorkSwarm stores a separate verified session binding. Ordinary sessions use the existing WorkSwarm permission setting. The default execution provider is `opencode-direct`. Other providers must declare support for application Worker permission profiles. For split deployments with separate data directories, provision the same 32-byte private key in both services and set `JIUWENSWARM_APPLICATION_WORKER_KEY_FILE` to its absolute path on each host. Local processes sharing the data directory use a private key created by the Gateway.

The build verifies the original panel Git blobs and the original Workbench snapshot using `frontend/vendor/SOURCE.json`. The latter is the original prototype's local standalone build, with its own byte hashes. The generated package combines that HTML with a small transport adapter and includes the original license. The build and runtime need neither DSH nor Cordis packages.

A restart leaves an in-flight Worker request in **待核对** when the transport outcome is unavailable. Inspect the saved platform Session and its history before deciding the disposition. If a stop acknowledgement was lost, use **重试停止** to recheck the same Session. The pilot preserves the project execution slot while a previous Worker could still be active.

## Workbench collaboration pilot

In the Workbench composer, leave **专家协作** empty for standard routing. Select a historical topic and a configured expert to send scoped work into that Ticket. A new named expert uses a related execution Session, and its result appears in the original topic. The primary Session link and Ticket ID stay stable.

Configure `expert_skills` as a map from Workbench expert IDs to installed runtime Skill names. The loan exercise uses `w-usecase`, `w-proto`, `w-data`, and `w-review`. Enable `native_team: true` to show **指派 Team** for new topics. The Team execution provider defaults to `harness` and uses the registered project, Native Team task tools, and the WorkSwarm Session link. The endpoint `GET /api/superagent/v1/workbench/topics/{topic_id}/team` reads the bound native snapshot for the authenticated owner.

To expose **新建 Team 协作会话**, also configure `group_experts`. Keys are Workbench expert IDs. Values contain a native `kind` (`expert` or `expert_team`), installed `definition_id`, and public `member_name`. An optional `display_name` controls the label. This opens a new native group under the Ticket. Invitations use native GroupService registration and mentions address the returned `member_name`. **查看 Team 原生回执** reads that group's native history.

**创建联合贷协作室** starts the UC-LCP-037 exercise in the registered project. Add an existing authenticated participant as a member or decision maker. After recording the notification rule, the owner submits four linked Tickets. The use case must be accepted before prototype and technical design run. Both accepted versions are required before acceptance preparation runs. Accepting the last result pins all four versions in the room archive. The prototype under Watchdog runs the same callback scenario with synthetic inputs and the selected notification rule.

### Code projects and cloud containers

Workbench binds new Ticket sessions to the registered Code project in `superagent.project_id` and checks the project ID, absolute directory and Code mode in the platform response. On cloud deployments, the existing CloudWorkspace environment endpoint prepares or resumes the account container through AgentOS. The Workbench worker applies the authenticated account scope to background operations and rechecks it before dispatch. Account assertions stay in Gateway memory. Queued work can resume after the owner signs in again.

For formal Team reviews, enable `modes.team.jiuwen_team.enable_task_verification` on the pilot instance and set `superagent.team_dispatch_mode: scheduled` for new Workbench Team tickets. The dispatch mode is recorded at intake.

For targeted public-group work, Workbench correlates the expert's native `group_send_message` invocation with the persistent public-group message and the original mention. Its Ticket records the public reply and native message ID.

### Shared Workbench room chat

Open the rooms menu in a native single-agent or Team session and select a room to open the same Workbench conversation. The menu lists the rooms available to the signed-in project participant. Visiting a room, posting and mentioning another account do not dispatch work. Both clients use the Gateway coordinator's existing room and message records in its configured project. Each account has its own read position and unread mention count. An added member can read earlier messages. New unread counts start at admission. Removing the member revokes room access.

The room owner and designated decision makers can review deliveries. Other members can read accepted versions. A room link grants no access to the underlying Worker transcript.

### Opening a published Worker receipt

Set `superagent.worker_receipt_rooms` to the exact Workbench room IDs invited to the pilot. The default is an empty list. Copy the room ID from its Workbench URL. Apply the Gateway configuration through the deployment's usual reload or restart. The Worker instance and Gateway both need the observer-capable build.

In an enabled room, its owner chooses a completed Worker operation under **群回执**, publishes its receipt and grants read access to named room members. Choose the operation carefully when a ticket has a primary and an assisting Worker. A grant covers the selected Worker's conversation, including earlier and later visible turns in that session. Both the Workbench and native room entry open the same read-only view. Leaving the room or revoking the grant ends subsequent access, including through previously issued page cursors. Content already delivered to a viewer cannot be recalled.

The observer reads the owner's existing Code session in place. The group database keeps the published summary, its source binding and the grant. After a Gateway restart, an authorized member can read the original running instance while its owner is offline. Gateway verifies the physical instance against its durable binding and retrieves the page over a dedicated read-only RPC connection. If the source instance or authenticated history reader is unavailable, the view reports that failure. Older receipts with unverified provenance and native group acknowledgements without an identified Worker stay summary-only.

On a directly attached shared host, configure the existing `JIUWENSWARM_APPLICATION_WORKER_KEY_FILE` for both Gateway and AgentServer. Limit access to those services. Cloud instances use their existing per-instance service authentication.

In an enabled room, enter a task in the group composer and click **请 AI 办事**. The room Router can create a ticket, continue one of your existing tickets in that room, or skip dispatch. Expand your latest submission to see its ticket ID and the Worker result for that request, including after a page reload. Enter and Send still deliver ordinary group messages. Share a deliverable with other members through room receipts.

### Granting a pilot room access to a Gateway model

Configure an existing OpenAI-compatible HTTPS model on the dedicated Gateway. In `superagent.worker_model`, set `model_id` to its catalog ID, `rooms` to a subset of `scoped_trial_rooms`, and `grants_file` to an absolute, operator-controlled Gateway path. The file maps room IDs to authenticated account IDs.

```json
{"<room-id>": ["<actor-id>"]}
```

A room task or personal trial uses the account's session-owned `opencode-direct` service. Each upstream request checks the authenticated account, instance binding, claimed ticket operation, Worker session, room membership and operator grant. Only the Gateway holds the upstream credential. Replace the grant file atomically to revoke subsequent calls. A response already in progress may finish. Receipt history has its own read grant.

Workers need Linux x86-64 or arm64, Landlock ABI 3 or later, and the instance credential directory shared with the Gateway. The Code CLI and its children run with separate writable project and runtime directories and a read-only allowlist for system dependencies. Startup fails if confinement cannot be applied. New managed sessions retain their ticket and native session on continuation. For a member-by-member rollout, set `canary_actors` to the project account IDs whose Workers are ready. Omitting it enrolls every account in the configured rooms. The grant file still controls each model call. Historical Code sessions can move to the managed model only after the Gateway confirms the exact saved provider binding. A mismatch stops the turn before dispatch to OpenCode.

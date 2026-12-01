# Future implementation handoffs

Reviewed October 22, 2026. This folder holds proposed work and acceptance that remains open.
Use the linked entry page to identify the next task, its prerequisites, and its completion checks.
Shipped contracts belong in reference pages under `docs/`; those pages win if a plan disagrees.

A proposal is not a scheduled task. Recheck its dated starting point against the target checkout
before implementation. Keep scope, authority, stored data, and acceptance requirements explicit.
Dated delivery evidence belongs in `docs/testing/` or the dated security reviews.

## The programmes

| Folder | Developer handoff | Status |
| --- | --- | --- |
| [cloud/](./cloud/README.md) | Nine phases for hosted team Nodes, cloud task workers, archives, isolation, policy, teams, and billing. Depends on remote-access/. | Proposed. Enrollment and provider contracts are implemented foundations; hosted services remain unbuilt. Revised October 22, 2026, when accounts and the relay moved to remote-access/. |
| [mic/](./mic/README.md) | Six phases for voice input in the agent composer: measure local speech engines against Voice Type, let the desktop renderer use the mic, give loaded plugins a data folder, add a speech engine contribution, add the composer's mic button, shortcut, and pill, and build a `voice` plugin that downloads a model with consent and runs it on the Node. | Built November 19, 2026. Phase 1 is partly measured, the `voice` plugin in `~/Source/acorn-voice` isn't installed in the app, and no hand check has run with a real mic. |
| [node-tray/](./node-tray/README.md) | Eight phases to run a Node for clients on other machines: the device token out of logs, pairing and stopping from the terminal, choosing who can reach the Node, platform archives built by GitHub Actions, an installer and login service per operating system, desktop tray mode, keeping the machine awake, and acceptance on real machines. | Phases 1 to 7 landed October 18, 2026, on macOS. Plans for phases 1 to 3 removed October 20, 2026, and for phases 4 to 7 November 26, 2026. Phase 8, acceptance on real machines, remains open. |
| [remote-access/](./remote-access/README.md) | Five phases to reach your own Node from anywhere with no Tailscale: a relay anyone can run, accounts and sign-in, pairing a new device from a paired one, the phone app served from the account website with its own encrypted connection, and production. | Phases 1 to 4 built October 22, 2026, and their plans removed October 26, 2026. Phase 5, production for everyone, isn't started. |
| [security/](./security/README.md) | Findings from the November 20, 2026 review that still need `acorn-cloud` work, with evidence, fixes, and verification requirements. [The November 20 security review](../security/review-2026-11-20.md) records the 24 Acorn fixes. | Open in `acorn-cloud`. |
| [slack/](./slack/README.md) | Six phases to talk to your agents from Slack: one shared Acorn app whose hosted gateway reaches each person's Node through the relay, a task per thread in implementation channels and a session per thread in conversation channels and DMs, room for forks and several agents in one thread later, the owner's messages as turns and everyone else's as context, status reactions and a status line, approvals with Slack buttons, and turns typed in Acorn mirrored to the thread. | Phases 1 to 5 built November 19, 2026, against the stand-in. The hosted gateway, built in the hosted service's repository, and acceptance are left. |
| [tui-review/](./tui-review/README.md) | Finish terminal forms, feature journeys, host comparison, and packaged acceptance. | Startup, text controls, setup, Settings routing, files, promotion, and PTY paths implemented. Broader acceptance remains open. |

## The single files

| File | Developer handoff | Status |
| --- | --- | --- |
| [ai-types.md](./ai-types.md) | Short chips after a `Select` option's label and a detail card beside the open list that follows the active row. Agents fill cost chips from the price catalog, and the terminal draws chips only. | Built December 1, 2026, in the working tree. Not yet checked by eye in the app. |
| [bundle.md](./bundle.md) | Container coordination, desktop TUI embedding, and macOS signing. Platform archives, Windows operation support, and the installer belong to [node-tray/](./node-tray/README.md). | Standalone CLI/TUI staging and certificate generation implemented. Release delivery remains proposed. |
| [compiled-tier.md](./compiled-tier.md) | Assess plugin migration candidates, reproduce retained cleanup reports, and finish loaded-package acceptance. | Standing assessment refreshed October 8, 2026. No migration scheduled. |
| [integration-ideas.md](./integration-ideas.md) | Research catalogue for selecting integrations and checking contribution coverage. | Research, not an implementation specification. Recheck each candidate before assigning work. |
| [kimi.md](./kimi.md) | An external Kimi harness package and optional usage/auth probes. | Proposed. No Kimi implementation in this checkout. Other external harnesses already exercise the contribution contract. |
| [mobile.md](./mobile.md) | Run the mobile web app on real phones, fix what the phases saw at phone width, finish the hosted steps for plugins and Preview on the phone, and later work: Web Push, the narrow mode in the browser extension, a native wrapper, and a Phone page in Settings. | The app built October 21 to 22, 2026, and plugins, the terminal, and Preview on the phone October 23, 2026. Real-device acceptance and the hosted steps not run. |
| [opencode.md](./opencode.md) | An external OpenCode harness package beside Claude Code and Codex, through `opencode acp`. | Postponed October 19, 2026, until OpenCode is installed and signed in. The tool result cap, memory change notes, and `run_script` from the same review were implemented October 19, 2026. |
| [plugin-signing.md](./plugin-signing.md) | Design package signing, check signatures on install and update, then build discovery over signed packages. | Proposed. Authoring, reload, and worker isolation implemented. The ecosystem/ folder merged into this file October 26, 2026. |
| [review-guide.md](./review-guide.md) | What's left after review guide v2: walk the terminal client, land on the revealed line from the wide pane, show marks after a push, and decide on posting a note to the code host. | Built October 30 and 31, 2026. The items on the page are open. |
| [split.md](./split.md) | Extract loaded plugins and the authoring toolkit with packed-artifact compatibility and host seeding. | Published authoring packages implemented. Repository extraction remains proposed. |
| [trufflehog.md](./trufflehog.md) | A loaded plugin over the TruffleHog secret scanner: scan a task and list findings, triage each one with rotation and ignore steps, show findings in the diff, the editor, the push button, and the archive dialog, give agents masked findings, and scan across the Node on a schedule. Raw secret values are never stored. | Phases 1 to 4 built in `../acorn-trufflehog`. Phase 5 is partly built; its README lists what's left. |

## Choose the owning plan

Dashboard followups do not require rebuilding the studio. Node packaging and repository extraction
can proceed beside plugin signing; discovery depends on accepted package verification. Remote access
owns relay order and account identity, and cloud builds on it.

## Completed plans removed

These plans remain in Git history. Use their reference owners for implemented behavior:

| Removed plan | Owner or remaining handoff |
| --- | --- |
| `clone-with-workflow/`, removed November 26, 2026 | [Clone a Git URL](../workspaces-and-tasks/clone-runs.md), [untrusted projects](../workspaces-and-tasks/projects.md#untrusted-projects), [importer clones](../workspaces-and-tasks/clone-runs.md#importer-clones), and [starting a run after a clone](../workflows/starting-runs.md#after-a-clone). Open acceptance: no phase's hand checkpoint ran. Still to walk: a large clone from the CLI against `pnpm dev:remote`, a managed Claude session in an untrusted project in `pnpm dev:agent`, **Clone from URL** on the desktop and in the terminal client, three GitHub imports at once, and the hostile-fixture walk for a workflow after a clone. Still open: a clone has no progress percentage or cancel, and the site's terminal snapshots of the setup screen weren't recaptured. |
| `agent-command-checks.md`, removed November 26, 2026 | [Known key values](../security/known-key-values.md) and [where a command came from](../managed-agents/permission-policy.md#where-a-command-came-from). Open acceptance: the scenarios in `pnpm dev:agent` weren't walked: Claude Code and Codex sessions, a commit allowed once from Settings, and a search of `agent_events`, the audit table, and the Node log for the key. Still open: five site pages that cite the changed docs, which `pnpm --filter @acorn/site stale` lists. |
| `remote-node-imports.md`, removed November 26, 2026 | [Importing projects](../github-integration.md#importing-projects) and [projects](../workspaces-and-tasks/projects.md). Open acceptance: the GitHub, GitLab, and Bitbucket importers weren't walked against a remote Node. Still open: a private clone on a remote Node uses that machine's own Git login, not the importer's sign-in. |
| `apps-pane-layout.md`, removed November 26, 2026 | [The Apps pane](../agent-built-apps.md#the-apps-pane) and [the library](../agent-built-apps.md#the-library). Open acceptance: no record shows the plan's walk of the `runn` app's rows and cards in a real window. |
| `plugin-create/`, removed November 9, 2026 | [Agent installs § Teaching the agent](../plugins/agent-install.md#teaching-the-agent) for **Create a plugin** and [the scaffold route](../plugins/agent-install.md#the-scaffold-route), and [where a key lives](../plugins/collaboration.md#where-a-key-lives) for `AGENT_SESSION_STARTER`. Open acceptance: nobody walked the dialog against a remote Node, with the agents plugin off, or with no startable agent. Still open: the dialog remembers which folders it wrote only until a reload, and the scaffold route writes no audit row. |
| `review-guide/`, removed October 31, 2026 | [The review guide plugin](../first-party-plugins/review-guide.md) and [its pane](../first-party-plugins/review-guide/pane.md), with [frames](../plugins/frames.md), [shared review views](../plugins/change-request-ui.md), and [diff review threads and marks](../diff-rendering/review.md) for the parts outside the plugin. Still open: [review-guide.md](./review-guide.md). |
| `acorn-sentry/`, removed October 30, 2026 | [The Sentry connection](../integrations/sentry.md), [the acorn team's DSN](../integrations/sentry/the-acorn-teams-dsn.md), and [the Sentry sink](../telemetry/plugins-and-sinks.md#the-sentry-sink). Open acceptance: no tag build has uploaded source maps or sent a test error to the team's project. That needs the `SENTRY_AUTH_TOKEN` secret and the `SENTRY_ORG` and `SENTRY_PROJECT` variables. Still open: whether the CLI and the standalone Node archive carry the release DSN, whether 0.05 is the right trace rate, and reading more than one project from the environment. The events-per-issue source was skipped. |
| `mobile-plugin/`, removed October 30, 2026 | [Plugin custody](../mobile/plugin-custody.md), [the plugin sandbox](../mobile/plugin-sandbox.md), and [previews on a phone](../relay/phone-channel.md#previews). The real-device checks, the hosted steps, the staging certificate check, and Runn's opt-in moved to [mobile.md](./mobile.md). |
| `split/`, removed October 30, 2026 | [A remote Node's preview](../shell/webviews.md#a-remote-nodes-preview), [previews in the broker](../shell/bridge-and-broker.md#previews), and [loopback routes](../plugins/plugin-api.md#loopback-routes). Open acceptance: the checks in the real desktop webview, which a locked screen blocked on October 27, 2026. With the screen unlocked, in the `remote-preview` view, check that the app loads in the pane, that a probe page reaches nothing on the Mac's network, WebRTC, `window.open`, and top-level navigation included, that `typeof RTCPeerConnection` is `undefined`, that a refused navigation shows its address with a copy button, and that the pane's two blocked messages read correctly. |
| `btw/`, removed October 28, 2026 | [Side questions](../managed-agents/sessions.md#side-questions) in managed sessions and [in the clients](../managed-agents/client-surfaces.md#side-questions). |
| `node-scoped-pickers.md`, removed October 28, 2026 | [The selected Node](../architecture/fleet.md#the-selected-node) and [Settings](../frontend/settings.md). The palette's workspace finder stays fleet-wide. |
| `palette-usage-ranking.md`, removed October 28, 2026 | [Ranking by use](../command-palette-and-shortcuts/palette.md#ranking-by-use) in the palette session. Open acceptance: the live checks in `pnpm dev:agent` and the terminal client weren't run, and five recent rows weren't checked on the terminal's 24-row screen. Still open: a way to clear recent commands or turn the recent rows off, and remembering which command was picked for which query. |
| `mobile/`, removed October 28, 2026 | [The mobile web app](../mobile.md) and the pages under `docs/mobile/`. Still open: the real-device acceptance and the rest of [mobile.md](./mobile.md). |
| `security/`, removed October 22, 2026 | [The October 21 security review](../security/review-2026-10-21.md) for each finding, its change, the checks, and the regression tests. Still open: `pnpm pack:node` fails on `ci-info` in the terminal client bundle, on main too. A path a source names in an answer stays open to internal callers until its handler checks the caller ([routes and task tokens](../security/plugin-secrets-and-routes.md#routes-and-task-tokens)). A loop of pairing asks can keep the owner's approval path busy for up to a minute. No starter trigger on Tasks leaves out agent-made tasks. A refused agent step in a child workflow doesn't move the trigger to **Needs review**. R13 and R21 stay owner decisions. |
| `security/` (October 22 findings), removed October 22, 2026 | [The October 22 security review](../security/review-2026-10-22.md) for each finding, its change, the checks and walks, and the regression tests. Still open: with **Keep agents out of Acorn's data folder** on, a Claude Code session's shell can't reach the Node, so the task CLI fails there. A cancelled turn left `GET /v1/p/agents/sessions` answering `500` in the walk. No real phone ran the gateway checks. Keychain sealing for client tokens is the follow-up. R13 and R21 stay owner decisions. |
| `ext-ui/`, removed October 21, 2026 | [The conversation view](../browser-extension/transcript.md) for the named lines, [panel cards](../browser-extension/transcript.md#panel-cards), [app cards](../browser-extension/transcript.md#app-cards), and row actions in the sidebar, and [native messaging](../browser-extension/native-messaging.md#panel-cards) for the bridge operations behind them. Open acceptance: no live agent drew a card in the sidebar, and the desktop's Apps pane wasn't opened to see a tick made in the sidebar. Still open: a row's own unnamed `action` with `runNodeAction`, and a risky `openUrl` one, run only in the desktop, and the native host's bundle size wasn't measured. |
| `supplied-data/`, removed October 21, 2026 | [Supplied rows](../dashboards/supplied-rows.md) for a plan that carries its own rows and for keeping such a panel up to date, and [Find in files](../editor/find-in-files.md#code-matches-data-source) for the **Code matches** source. Open acceptance: no real agent charted data it gathered itself in the app. **Create** from **Add to dashboard** failed in `pnpm dev:agent` because the panel card sent an empty workspace ID. A kept panel on Home, a real agent's refresh, and a scheduled refresh weren't checked. HTTP JSON sources stay listed for later. |
| `triggers/`, removed October 21, 2026 | [Triggers](../workflows/triggers.md), [say when records changed](../data-sources/changes.md), [plugin triggers](../plugin-authoring/triggers.md), [event feeds](../data-sources/event-feeds.md), and [schedules § Policies](../schedules.md#policies) for `wake`. The walks are in [the October 21 walk](../testing/triggers-2026-10-21.md). Still open: the four real-account walks (a review request, a new pull request, a labeled Linear issue, and a Rollbar error seen twice), each needing a change on a real service; **A session needs you** wasn't walked; a source with no display title leaves a trigger's `issue` input empty, and the Node could fill it from `titlePointer`; a derived source's fields take no query operators, so it can't carry a threshold suggestion; and the old `/workflows/schedules` path answers until January 19, 2027. |
| `agent-analytics/`, removed October 20, 2026 | [Turn facts](../managed-agents/turn-facts.md) for the facts and the **Agent turns** and **Agent session totals** sources, [data sources](../data-sources.md), [views and trends](../dashboards/views.md) for heatmaps, stacked bars, and hour and weekday buckets, [placements](../dashboards/placements.md) for workspace-keyed plugin regions and **Add to dashboard**, [descriptors](../plugins/descriptors.md#rail-sources) for `workspaceScoped` and a rail row's `taskId`, [session annotations](../plugins/rows-and-annotations.md#session-annotations), and [links to a message](../managed-agents/transcript.md#links-to-a-message). The `acorn-analytics` plugin lives in its own repository at `../acorn-analytics`, unpublished, and installs the SDK from local tarballs until the SDK is on npm. Still open: the trust prompt words the plugin's `core:task` extension as adding rows, not marks; no live agent has run the `turn-facts` refresh or a `panel_show` heatmap in the app; a workflow step's usage sums Claude's per-turn costs, so a step with continuation turns overcounts; the editor's line marks drop `acorn:` links; the `sessions` source still reads unarchived sessions in memory; and the agents plugin's major is still 1, so `requires` can't name the build with the analytics sources. |
| `extension-docker-panel.md` and `extension-github-panel.md`, removed October 20, 2026 | [The Docker browser panel](../docker.md#browser-panel) and [plugin panels in the browser extension](../browser-extension/plugin-panels.md). Open acceptance: the Docker panel against a Compose project, and the pull request panel against a dev Node, each in a real browser. |
| `mcp-sign-in.md`, removed October 20, 2026 | [Signing in to a server](../mcp/sign-in.md). Open acceptance: the checks against real servers, Sentry, Codex, and a `pnpm dev:remote` Node, which need a browser sign-in and would also settle how long each server's tokens last. |
| `performance-spans.md`, removed October 20, 2026 | [Node seams](../telemetry/runtimes.md#node-seams). Open acceptance: the day of Sentry acceptance queries, whose list is in the plan in Git history. |
| `rail-palette-openers.md`, removed October 20, 2026 | [Rail source openers](../command-palette-and-shortcuts/commands.md#rail-source-openers). Open acceptance: the check on a second Node without Docker. |
| `github/`, removed October 20, 2026 | [Code hosts](../plugins/code-hosts.md), [self-hosted code hosts](../plugins/self-hosted-code-hosts.md), [GitHub](../github-integration.md), [GitLab](../gitlab-integration.md), and [Bitbucket](../bitbucket-integration.md). Open acceptance: GitLab and Bitbucket were checked against fake APIs only, and fork checkout against local repositories over file URLs only. A check with real accounts remains. |
| `context-references.md`, removed October 20, 2026 | [The composer § Reference Acorn context](../managed-agents/composer.md#reference-acorn-context) and [agent contexts](../plugins/more-descriptors.md#agent-contexts). Open checks are in [the October 19 walk](../testing/context-references-2026-10-19.md#not-checked-here): `#http` and `#db` in the terminal client, and **Done** returning focus there. |
| `extension-ux/`, removed October 19, 2026 | [The browser extension](../browser-extension.md) and its pages, such as [navigation](../browser-extension/navigation.md), [task pages](../browser-extension/task-pages.md), [the Needs you list](../browser-extension/notifications.md#the-needs-you-list), and [plugin panels](../browser-extension/plugin-panels.md). Phase 13, a **Context** picker in the composer, was skipped. Never done: a shared panel renderer for the desktop or terminal, the agents plugin's own parts in the sidebar, the kit's `StatusDot` and fields for the sidebar's last plain ones, and a severity per line on a panel's `status` block. A later commit brought back the bottom rail for a task's panes. |
| `perf/` for cold launches, removed October 19, 2026 | [Node boot](../telemetry/node-boot.md), [profiling](../local-development/profiling.md), [boot order](../node-distribution.md#boot-order), [managed sessions](../managed-agents/sessions.md), and [worktrees](../workspaces-and-tasks/worktrees.md). Never done: the release-build baseline and its comparison, and the keychain, first-launch scan, and renderer fetch checks the shell's `[shell:boot]` lines exist for. |
| `usage-ui.md`, removed October 16, 2026 | [Harness accounts § Plan usage](../managed-agents/accounts.md#plan-usage) and [providers § Plan usage](../managed-agents/providers.md#plan-usage). Open acceptance: a real-window check with two signed-in Claude Code accounts. The small bars on account rows follow the account name, because a fold's `meta` slot sits right after its label, so they line up across rows only when the names are the same length. |
| `element-picker/`, removed October 14, 2026 | [Ask Acorn about an element](../browser-extension/element-picker.md), which lists what wasn't checked in a browser. |
| `ui-performance/`, phases 01 to 05 removed October 13, 2026, and the rest October 14, 2026 | [Streaming replay](../local-development/streaming-replay.md), [Markdown renders block by block](../ui-design/kit-internals.md#markdown-renders-block-by-block), [idle stop](../managed-agents/operations.md#idle-stop), and [diagnosis](../telemetry/diagnosis.md). Open acceptance: the [checks still to run](../testing/ui-performance-open-checks-2026-10-14.md). |
| `steering.md`, removed October 13, 2026 | [Steer a running turn](../managed-agents/steering.md). Open acceptance: a real-window Node kill between the harness taking a steer and the Node recording it. |
| `agent-search-startup.md`, removed October 13, 2026 | [Transcript search](../managed-agents/transcript-search.md). |
| `editor-line-blame.md`, removed October 13, 2026 | [Line annotations](../editor/line-annotations.md), which lists the open questions. |
| `spawned-agent-notes.md`, removed October 13, 2026 | [Notes in delegated agents](../notes-and-memory.md#notes-in-delegated-agents). [Managed delegation](../managed-agents/delegation.md#notes-in-delegated-agents) notes the open acceptance. |
| `multi-account.md`, removed October 12, 2026 | [Harness accounts](../managed-agents/accounts.md), which lists what didn't ship. |
| `lazy-plugin-code.md`, removed October 12, 2026 | [Load a route on first use](../plugin-authoring/the-node-half.md#load-a-route-on-first-use). |
| `task-deletion.md`, removed October 12, 2026 | [Deleting a task](../workspaces-and-tasks/archive.md#deleting-a-task). |
| `workflow-agent-goals.md`, removed October 12, 2026 | [Completion conditions](../workflows/agent-steps.md#completion-conditions). |
| `workflow-agent-tools.md`, removed October 12, 2026 | [Workflow tools](../agent-tools/workflow-tools.md). Its open acceptance, dedicated agent control tools, went with `workflows-gaps.md`. |
| `group-projects-later.md`, removed October 8, 2026 | [Workspaces and tasks](../workspaces-and-tasks.md#workspace-and-project). |
| `find-in-file.md`, removed October 8, 2026 | [Find in a file](../editor.md#find-in-a-file). |
| `editor-files.md`, removed October 8, 2026 | [File renderers](../editor/file-renderers.md). The renderer catalogue and the rectangle design remain in Git history. |
| `workspace-icons.md`, removed October 8, 2026 | [Workspace icons](../workspaces-and-tasks/workspace-icons.md). |
| `test-feedback.md`, removed October 8, 2026 | [Testing](../testing.md). Broader excluded performance ideas remain in Git history, not assigned requirements. |
| `dashboards/`, removed October 8, 2026 | [Dashboard reference](../dashboards.md) and [derived sources](../data-sources/derived-sources.md). |
| `dashboards-gaps.md`, removed October 26, 2026 | [The panel editor](../dashboards/mapping-and-editor.md) and [derived sources](../data-sources/derived-sources.md#limits-and-known-gaps). Its unassigned leftovers, a relations inspector review and a Workflows dock, remain in Git history. |
| `workflows-gaps.md`, removed October 26, 2026 | [Workflows](../workflows.md). Its unassigned gaps remain in Git history: navigating large definitions, showing the prompt a step got, retries for uncertain outcomes, dedicated agent control tools, and consent for file-owned triggers. |
| Six Editor phase plans, removed October 8, 2026 | [Editor reference](../editor.md), [dated completion records](../testing/editor-delivery-2026-10-08.md), and [checks still to run](../testing/editor-phase06-follow-up-2026-10-08.md). |

## Retired folders

`cleanup/` shipped all seventeen proposals and was deleted on October 12, 2026. The reference
pages each proposal touched own the result: [mixed builds](../api-reference/versioning.md#mixed-builds) for the
version policy, [formatting](../local-development/formatting.md) for the formatter, and
[conventions](../conventions.md) for the comment and staleness rules. Each proposal's completion
note remains in Git history.

`deerflow/` shipped all five phases and was deleted on October 8, 2026.
[Composer](../managed-agents/composer.md), [turn operations](../managed-agents/operations.md),
[transcript search](../managed-agents/transcript-search.md),
[delegation](../managed-agents/delegation.md), and [workflow execution](../workflows/execution.md)
own the shipped behavior. The review, completed plans, deferred smaller ideas, and refused
alternatives remain in Git history.

`url/` was implemented, merged into main, and deleted on October 8, 2026.
[Acorn links](../frontend/acorn-links.md) owns the address forms, Copy link, task promotion,
desktop and terminal behavior, and the remaining installed-release verification gap. The phase
plans and verification records remain in Git history.

`project-workspace/` was implemented and deleted on October 8, 2026. [Workspaces and tasks](../workspaces-and-tasks.md)
owns the `core.workspaces` mode, and [projects and workspaces](../workspaces-and-tasks/projects.md)
owns the one-project rule and the first-run **Layout** step. Its refused alternatives and deferred
list remain in Git history. Later grouping is implemented; [workspaces and tasks](../workspaces-and-tasks.md#workspace-and-project) owns it.

`outdated-review-comments.md` was implemented and deleted on October 7, 2026.
[Review locations](../github-integration/mirror.md#review-locations) owns provider status, historical
locations, legacy handling, and revision compatibility. [Conversation](../github-integration/surfaces.md#conversation)
owns historical presentation. The proposal remains in Git history.

`sandbox/` was deleted on 2026-10-03. The local task-isolation proposal did not establish how to
preserve normal Git and host development workflows. The API gates, project configuration trust,
and loaded-plugin containment it recorded remain in [Security](../security.md). Cloud worker
isolation and team policy remain proposed in [cloud isolation](./cloud/isolation.md). The local
design and research remain in Git history.

`memory/` phases 1–3 were implemented on 2026-10-02, and the folder was deleted on 2026-10-03.
[Notes and memory](../notes-and-memory.md) owns direct writes, standing context, history, Undo, the
Memory page, and import. [Testing](../testing/memory.md#open-acceptance) retains the open harness
and usage checks. The proposed fourth phase moved to [cloud team memory](./cloud/memory.md). The
design, research, refused alternatives, and delivery records remain in Git history.

`client-plugins/` shipped its five phases in 2026-09 and was deleted on 2026-09-27.
[Plugins](../plugins.md), [security](../security.md), [frontend composition](../frontend.md),
[pane layout](../panes.md), [appearance](../ui-design/appearance.md), and
[terminal chrome](../tui/chrome.md) own the behavior. [Plugin custody on the phone](../mobile/plugin-custody.md)
owns browser custody. The parked icon-pack proposal and the refused alternatives remain in git history.

`cli/` shipped on 2026-09-27 and was deleted after final review. [CLI](../cli.md) owns command
grammar, output schemas, service lifecycle, and examples; [Node distribution](../node-distribution.md)
owns packaging; [API reference](../api-reference.md) owns the invocation route; and
[CLI command authoring](../plugin-authoring/cli-commands.md) owns the loaded-plugin descriptor.
The five-phase proposal and its refused alternatives remain in git history.

`rail-source-visibility.md` shipped on 2026-09-30 and was deleted. [Frontend](../frontend/rail-and-routing.md#rail-source-visibility)
owns the preference, the rail projection, and the palette opener; [the manifest](../plugin-authoring/the-manifest.md)
owns `showInRailByDefault` and `railSourceVisibility`; [activation](../plugins/activation.md#the-plugin-strip)
owns the plugin strip; and [testing](../testing.md) holds the manual checks.

`approval.md` shipped on 2026-09-29 and was deleted. [Workflow
execution](../workflows/execution.md#human-gates) owns the gate form's contract,
[workflows](../workflows.md) owns the run pane, [authoring](../workflows/authoring.md) owns the
inspector and generation, [security](../security.md) records that a gate answer is device-only, and
[API reference](../api-reference.md) owns the gate route. The manual check is part of item 52 in
[testing](../testing.md). The deferred rejection branch, rejection note, and tool-call gates remain
in git history.

`ui-consistency/` shipped its 20 fix batches by 2026-10-02 and was deleted. [UI design](../ui-design.md)
owns the help mark, tooltips, dialogs, states, and the heading levels; [the closed kit](../ui-design/closed-kit.md)
owns the `description` against `help` rule; and [frontend](../frontend.md) owns the page forms. The
house patterns, the deferred findings, and the open product decisions remain in git history.

`pi/` shipped its eleven phases on 2026-10-07 and was deleted. [Permission policy](../managed-agents/permission-policy.md),
[session messages](../managed-agents/session-messages.md),
[unattended follow-ups](../managed-agents/unattended-follow-ups.md), [skills](../managed-agents/skills.md),
[session control](../managed-agents/session-control.md), [loop hooks](../managed-agents/loop-hooks.md), and
[plugin model grants](../integrations/model-providers.md#plugin-model-grants) own its contracts. Its
consumer plugins moved to their own repositories: `acorn-permission-policy`, `acorn-advisor`,
`acorn-session-meter`, `acorn-skills`, and `acorn-omp-harness`. The phase records, including the dropped
resource-read experiment, remain in git history.

`phased-review-steps/`, `user-extensions/`, `node-first/`, `node/`, `acp/`, `tauri/`, `events/` and the later
`events.md` follow-up (shipped on 2026-09-11), `layout/`, `structure/`,
`structure-followup/`, `before-terminal-ui/`, `terminal/`, `terminal-updates/`, `terminal-rewrite/`,
`notifications/`, `git-inspired/`, and
the single files `live-qa.md`, `dx.md`, `web_search_run.md`, and `rail-tab.md` are in git history. The
rail component and compiled marker contract live in [ui-design.md](../ui-design.md), and loaded task
annotations live in
[Cooperative extension points](../plugins/rows-and-annotations.md#task-annotations). Each ended by saying
where its behaviour moved.

`node/` shipped on 2026-09-26. [Architecture overview](../architecture-overview.md) owns the
runtime-to-client data flow; [plugin activation](../plugins/activation.md) owns active versus installed
identity, per-Node selection, trust transitions, and availability; [descriptors](../plugins/descriptors.md)
and [shell](../shell.md) own per-tree bridge authority; [security](../security.md) and
[caching](../caching.md) own exact-hash custody; [testing](../testing.md) retains the multi-node and
multi-tree manual checks. The proposal's global winner terminology was replaced with selection from
each Node's running identity. No persisted trust, cache, layout, or plugin state was cleared.

`git-inspired/` was six phases of bounded large-surface rendering, after GitHub's 2026 account of
rendering a 2,200-file, million-line pull request: complete GitHub topology, segmented diff
documents, dynamic-block geometry, a resident segment cache, and bounded timelines. Shipped and
deleted 2026-09-27 on branch `large-render`. [diff-rendering.md](../diff-rendering.md) owns the
viewer: § The document, § The source port, § Data flow, § Parsing and highlighting, § Resident
segments, § Row geometry, and § What large-surface rendering refuses, which holds the eighteen
decisions. [github-integration.md](../github-integration.md) § Pull request detail and files has the
full walk, the stage-then-swap, the 3,000-file and 300-file ceilings, and the unconfirmed 250-commit
cap; § Diff documents has the descriptor blobs, the two repository routes, and the node-wide digest
limit; § Conversation has turn identity, near-viewport bodies, and snippets.
[client-surfaces.md](../managed-agents/client-surfaces.md) has the transcript's fixed window, why it
shipped, its three refusals including `content-visibility`, and its known limits.
[caching.md](../caching.md) has the digest-keyed blobs, the unpruned cache, and the resident cache;
[telemetry.md](../telemetry.md) § Rendered-surface health has the probes;
[state-ownership.md](../state-ownership.md) has the reading places and the per-node cache;
[api-reference.md](../api-reference.md) and [data-layer.md](../data-layer.md) have the routes and the
mirror columns; [package-shape.md](../plugins/package-shape.md) § The plugin API and
[plugin-authoring.md](../plugin-authoring.md) § Drawing a diff have plugin API major 2; and
[tui/scrolling.md](../tui/scrolling.md#the-diff-window) has the terminal's diff pane. The fixture and the flow are
[testing.md](../testing.md) § Large-surface fixture and
[local-development.md](../local-development.md) § Large-surface flow. Smoke items 81 to 85 in
[changes-and-large-surfaces.md](../testing/changes-and-large-surfaces.md) are the real-window acceptance it still owes: none has run on a visible
WebKit window.

`web_search_run.md` made a managed transcript show what an agent searched for, which pages it opened,
and which sources came back, the same way whichever harness ran it. Shipped and deleted 2026-09-15.
[managed-agents.md](../managed-agents.md) § Web activity owns the behaviour: the optional `web` payload
on a tool call and why it is not an event kind of its own, the per-driver mapping and the rule against
reading ACP's `kind`, the shared action-to-title table, the two live captures and the two things in
them that contradicted the proposal, the two layers of bounds and why overflow drops sources instead of
becoming an artifact, the `http`-and-`https`-only link rule, and what happens to rows recorded before
it. [testing.md](../testing.md) has the captures under managed-agent coverage and the manual pass as
item 70.

`ai-harness/` was six phases that gave acorn one "generate with" list over stored API keys and the
agent CLIs already on the machine, so someone holding `claude` or `codex` and no key stops seeing a
Generate control that is not there. Shipped and deleted 2026-09-09.
[integrations.md](../integrations.md) § Model providers owns the seam: what a backend is and why a CLI
is not a synthesized connection, the two required id prefixes,
the connections-first ordering the palette fast path and the silent fallback depend on, the probe on
every read with no cache, the dispatch on the prefix, the containment of a CLI generate, and the one
core read route beside the generate endpoint that is still refused.
[managed-agents.md](../managed-agents.md) § Harnesses has `aiArgv` as the whole code-tier opt-in,
`HeadlessOpts.system` and who joins it to the prompt, the catalog each profile declares or refuses,
and the two stream shapes, including the standing bug the programme found: Codex's stream was being
read with Claude's parser, so no Codex headless or `decide` turn had ever succeeded.
[plugin-authoring.md](../plugin-authoring.md) § Harnesses has the manifest `oneShot` block, the
OpenCode example and the two things to check before choosing `output`; § Permissions has what the one
`models` token does and does not decide; and [plugins.md](../plugins.md) § Harnesses has the second
trust line. [security.md](../security.md) § Credential handling has the rule that a harness spends the
CLI's own login and never a key acorn holds. [state-ownership.md](../state-ownership.md) § Scope rules
has the one `models.generatePick` default and the SQL dialog's known limit, which is the programme's
one unclosed deviation: that dialog is a remote tree in a worker and cannot read a device preference,
so it opens on the first backend and remembers nothing. [ui-design.md](../ui-design/closed-kit.md) § The closed
kit has the renamed picker, [features.md](../features.md) and
[first-party-plugins.md](../first-party-plugins.md) have the Settings section and the wizard step,
[api-reference.md](../api-reference.md) has the route, and
[workflows.md](../workflows.md) § What an agent step sees has `decide` on Codex and why a manifest
harness passes that check and then fails at run time. [agents-and-providers.md](../testing/agents-and-providers.md) holds everything the
programme owes: five manual checks, items 58 to 62, including the acceptance test that someone writes
the OpenCode plugin from the authoring doc alone. Its refusals are in git history, and the two worth
not re-arguing are a CLI as a synthesized connection row and a second `models:harness` permission
token.

`workflows/` was seven phases that turned a workflow engine nobody could see into one a person
authors and watches: steps that wait on named steps and run in parallel, declared inputs, step kinds
that describe their own form, definitions typed in the app, an editor, a run pane, and a start from a
tracker row. Shipped and deleted 2026-09-08.
[workflows.md](../workflows.md) owns most of it. § Execution model has the graph and its one
readiness rule, `decide` in a graph, inputs, isolation, what an agent step sees, and retry;
§ Database definitions has the two stores read as one list, the two trust stories, save to repo and
what a row may name; § Authoring has the rail source, the editor's three kinds of row, the draft
rules, the graph view, the JSON tab and where positions live; § Contributed step kinds has `describe`,
the closed field vocabulary and the catalog route; § Routes and UI has the pane, the per-kind detail
and the three frames it listens to; § Starting a run from an item has the flow and the prefill rule;
and § What workflows refuses has the twenty-two decisions, from a separate `edges` list to a second
run list.

The rest went to the contract's owner. [plugins.md](../plugins.md) § Node-side extension points has a
point's value carrying a description the host draws, and § Context menus has `item.row` beside
`task.row`, with [contribution-kinds.md](../contribution-kinds.md) naming both locations on one row.
[panes.md](../panes.md) has the `workflows` pane, `list-detail` and gated by `when`;
[notifications.md](../notifications.md) has the `workflow-run` target, the gate as an attention row
and the `run-failed` notice; [managed-agents.md](../managed-agents.md) § Sessions has the config
options a workflow turn carries and the chip a workflow session draws.
[terminal.md](../terminal.md) and [database.md](../database.md) each have their two step kinds and
[http-client.md](../http-client.md) has its one, each beside the safety check that admitted it.
[api-reference.md](../api-reference.md) has the routes, [data-layer.md](../data-layer.md) has
`workflow_defs`, [security.md](../security.md) § Process, path, and configuration controls has the
owner-typed row and the save that re-enters the snapshot, and
[state-ownership.md](../state-ownership.md) § Device has `plugin:workflows:layout:<defId>`.
[command-palette-and-shortcuts.md](../command-palette-and-shortcuts.md) and
[first-party-plugins.md](../first-party-plugins.md) have the three palette rows and the plugin's
grown row, [integrations.md](../integrations.md) has **Start workflow…** as a registry contribution
rather than three menus, and [ui-design.md](../ui-design/closed-kit.md) § The closed kit and
[tui.md](../tui/plugin-losses.md) § What a plugin loses here have the kit's `Graph` node and its two projections.
[workflows.md](../testing/workflows.md) holds what the programme owes: nine manual checks, items 48 to 56, six
for the editor and the run pane, two for the start-from-an-item flow and one for the graph view. None
of them has been run.

`changes/` was six phases that turned the Changes pane's list column into a working git panel: checkbox
staging over three groups, a list-or-tree view, a multi-line commit editor with amend and sign-off, a
branch bar with fetch, pull and push, a model-written commit message, and a point another plugin fills
once a branch is pushed. Shipped and deleted 2026-09-08.
[diff-rendering.md](../diff-rendering/changes-pane.md) owns the panel: § One status read has the one `LocalStatus`
read behind every region and why the two signatures are separate, § Data flow has the navigator, the
checkbox, the three groups, the footer's order, the primary button's verb and the three refresh signals,
and § What the Changes panel refuses has the ten decisions — a branch picker, hunk staging, other
remotes, chords on the remote verbs, a split button, a separate pane, a rail surface, git write tools
for agents, a commit history, and a warning on archive about unpushed commits.
[panes.md](../panes/models.md) § Pane models has the commit draft outliving its region, and
[state-ownership.md](../state-ownership.md) § Scope rules has where the draft, the view preference and
the model pick live. [plugins.md](../plugins.md) § Hooks has `amend` and `force` on the two payloads,
and § Cooperative extension points has `git:push-actions` with its props beside the other
first-party remote points. [security.md](../security.md) § Process, path, and configuration controls has
the lease and the abort verb; [integrations.md](../integrations.md) § Model providers has the commit
message beside the database plugin's SQL as the two `generateText` consumers;
[command-palette-and-shortcuts.md](../command-palette-and-shortcuts/shortcuts.md) § Plugin shortcuts has the two
commit chords and the palette rows; [first-party-plugins.md](../first-party-plugins.md) and
[api-reference.md](../api-reference.md) have the plugin's row and its route surface; and
[changes-and-large-surfaces.md](../testing/changes-and-large-surfaces.md) has smoke items 43 to 47.

`command-palette/` was seven phases that gave acorn one command graph and one host-neutral palette
session. Shipped and deleted 2026-09-03.
[command-palette-and-shortcuts.md](../command-palette-and-shortcuts.md) owns the whole of it: the
five command kinds and the graph's validation rules, the frame stack and what Enter and Escape do,
the search and input and setting semantics with their generation check, scope and the one opt-in
fan-out, the outcome contract, the shared setting accessor, core's own catalogue, and the nine
refusals — a plugin-rendered frame, a second registry, an executable search response, result action
panels, fleet by default, a model called as you type, reflected Settings pages, free-form secrets,
and cross-owner parenting. [plugins.md](../plugins.md) § Command kinds is the manifest half, with the
bounds the host enforces on a loaded search, input and setting;
[plugin-authoring.md](../plugin-authoring.md) and `packages/plugin-types/README.md` are the
third-party halves of the same. Each plugin's own document has its share under "From the command
palette": [database.md](../database.md), [http-client.md](../http-client.md),
[integrations.md](../integrations.md) for Linear and Rollbar, [terminal.md](../terminal.md),
[workflows.md](../workflows.md), [editor.md](../editor.md),
[github-integration.md](../github-integration.md), [managed-agents.md](../managed-agents.md),
[docker.md](../docker.md) and [notes-and-memory.md](../notes-and-memory.md).
[api-reference.md](../api-reference.md) § Command palette routes has the six plugin routes, and
[testing.md](../testing.md) has the fixture suites and the twelve manual checks the programme owes.

Five invariants outlived the folder, and each is a test rather than a paragraph. There is one
`createCommandSession`, and both hosts build theirs from it. Neither host's palette files compose,
fetch, rank or invoke. No manifest frame target and no slot id is the palette. No search response
carries a field that could name an action, a route, a URL or a verb. And there is no palette-row
registry beside the command one — `ctx.paletteRows` and its two published types came off the plugin
API on the same day, which is what moved `PLUGIN_API_MAJOR` to `10`. All five are in
`tools/arch/boundaries.test.ts`.

`performance/` was deleted on 2026-09-03 when its eleventh phase closed it. Its behaviour moved into
the owning docs, and its decisions, refusals and numbers became a dated record. That record,
`docs/performance.md` and `docs/performance/`, was deleted on 2026-09-26 with the second plan,
`legacy/performance/`, which covered desktop startup, task switching, streaming work and memory. What
that plan built is in the owning docs, and each change's before-and-after numbers are in its commit
message. All three are in git history.

The third `performance/` folder was deleted on 2026-10-09. Its phases 01 to 06 shipped that day:
startup and feature measurements with Sentry export, the installed Claude Code, production
minification, startup messages, and loading renderer and server code on first use. The owning docs
describe the result, and each phase's dated evidence is under `docs/testing/` with a 2026-10-09 date.
Phase 07, combined acceptance with packaged-host checks and live Sentry evidence, didn't ship. Its
plan is in git history.

`legacy/` was the architecture review and version-1 reset: thirteen tickets that gave each contract
one owner and one representation, removed compatibility adoption, and reset every database to one
initial migration. Tickets 01 to 12 shipped and ticket 13 recorded acceptance on 2026-09-23; the
folder was deleted on 2026-09-26. The owning docs hold the contracts. What ticket 13 could not prove
on a real host is recorded where it applies: the terminal client has no Terminal drawer receiver
([tui.md](../tui/plugin-losses.md) § What a plugin loses here), agent automation stages the built renderer because
Vite's development proxy drops a cold module ([local-development.md](../local-development.md)), and
the real-window checks the driver cannot reach (a Memory proposal approval, plugin trust, workflow
promotion, native menus, dialogs and keychain prompts) stay manual.

`unarchive.md` recorded the archive page: search, a read-only preview, and restore. Shipped
2026-09-24 and deleted 2026-09-26. [workspaces-and-tasks.md](../workspaces-and-tasks.md) § Restoring
a task owns the behaviour, [plugins.md](../plugins.md) § Search providers owns `ctx.search`, and
[changes-and-large-surfaces.md](../testing/changes-and-large-surfaces.md) item 79 is the manual smoke it owed. Left out on purpose: more search
providers than core tasks and the agents plugin, a loaded-tier search route (loaded task panes can
still opt into the preview with `readsArchived: true` on their `frames` entry), search across active
tasks, external-content FTS (it needs stable rowids and `agent_events` has a text key), opening an
individually archived session in the preview, and bringing back containers, terminal sessions or
scrollback.

`data-capability.md` was the landing page for the host-owned `ctx.core.data` facet, shipped
2026-09-16 and deleted 2026-09-26. [database.md](../database.md), [data-layer.md](../data-layer.md)
and [the-manifest.md](../plugin-authoring/the-manifest.md) § Permissions own it.

`notifications/` was six phases that stopped acorn notifying on every agent step. Shipped and deleted
2026-09-02. [notifications.md](../notifications.md) owns all of it: the five states and the two
adapters, the three edges, the one-second hold and the seen rule, acknowledge on view, the four
channels and the `notify` seam group, the settings schema, the two chimes, and the terminal's OSC
recipe. Its eight invariants are properties in
`packages/client-core/src/features/notifications/invariants.test.ts`. Where a phase's behaviour
belongs to somebody else's contract, that owner took it: [shell.md](../shell/bridge-and-broker.md) § The renderer
bridge has the desktop's two Tauri commands and the focus approximation that stands in for a click
callback, [tui.md](../tui/chrome.md) § What is drawn bespoke has the topbar count, the inbox overlay and the
DEC 1004 focus rule, [plugin-map.md](../plugin-map.md) § Notifications still answers which call a
plugin makes, and [contribution-kinds.md](../contribution-kinds.md) has what an attention
row's severity decides.

`terminal-rewrite/` took the terminal client off OpenTUI and gave it a painter of its own, in five
phases on 2026-09-03 and 2026-09-04. Shipped and deleted 2026-09-04. It had a sixth, a list of
conventions the reference terminal apps have and we lack; it was independent of the rest, it was
never started, and it is in git with the others. [tui.md](../tui.md) owns all of it. § How a frame is
drawn is a new section and the architecture file's four layers landed in it: the plain node tree
Solid mutates, the Yoga pass through the WebAssembly build, the cell buffer with its diff and its
synchronized flush, the byte parser, and the invariant that holds at each boundary. § The runtime
floor is two sentences, because the floor is the repo's — the phases took out the Node 26.4
requirement and the `--experimental-ffi` flag and gave `apps/tui` the `engines` every other package
here has. § The host switch lost the `@opentui/solid` alias and gained the three throwing stubs that
now stand in front of the packages the last phase dropped. § Rendering carries the layout read-back's
clamp where the render guard's paragraph was, plus one sentence each for the two crashes the rewrite
ended, so a reviewer meeting `<Stack>{count()}</Stack>` knows it used to be one. § Rectangles and
§ The Rectangle contract name `@xterm/headless` and the key encoder in front of it. § The adapter
says the `KeymapHost` is ours, all thirteen members of it, and § Focus regions says the store owns
focus with nothing left to disagree with — which is what took the second reveal out of § Scrolling
viewports. § Tests has the harness, which is the real renderer with stdout as a buffer.

Three other docs took a share. [testing.md](../testing.md) § Test layers lost the FFI skip, because
nothing in that suite skips any more. [bundle.md](./bundle.md) § Shipping `acorn` lost the second
native module and the flag in `bin/acorn`, and its open question about which packages the tarball has
to carry is answered. And `apps/tui/scripts/check-startup-graph.mjs` holds the eager closure's honest
number — the painter is about 98 KB inside the bundle where a 6 MB library sat outside it, so the
ceiling went up rather than down.
Two refusals are worth not re-arguing: a Rust or Go painter behind a wire, rejected because
client-core is TypeScript whatever paints the cells, and a constraint layout instead of flex, parked
rather than rejected. Both are in the folder's `refused.md`.

`terminal-updates/` was seven phases that finished the terminal's keyboard, shipped and deleted
2026-09-02. [tui.md](../tui/keys.md) § Keys and focus owns all of it. Phase 0 wired every asking node so it
focuses, shows focus and acts, which is § The adapter and the pressable contract under it. Phase 1
rewrote the region store into five levels with one settle pass and a shell-installed topology, and
phase 4 moved the shell's own arrangement into `chrome/topology.ts`; both are § Focus regions and
§ Navigation. Phase 2 gave the arrows the stops of a panel and Escape the climb to its parent, and
phase 3 made a `Tabs` strip with `TabPanel`s a parent stop without a prop, paired by `idPrefix`; both
are § Focus regions. Phase 5 took the `ExtendedPane` seam, `rows` as a collection and the diff
annotation marks into cells, and § What a plugin loses here is the table it produced. Phase 6 turned
the eight invariants into properties over the pane roster and gave the footer a word per kind of
focused thing: § The invariants and § The footer, with the suites in
[testing.md](../testing.md) § Test layers. The focus model that every phase pointed at is § The five
key groups and § The invariants; the two invariants that changed on contact with the build say so
there.

`terminal-keyboard/` was seven phases that re-founded the terminal client's focus and keys after the
model under them had been rewritten ten times in three days, each time correctly, for a bug somebody
saw. Shipped 2026-09-02. [tui.md](../tui/keys.md) § Keys and focus owns all of
it, and the review's finding was that five reports came from four structural faults and one scrolling
fault, so
each of its five rules went to the subsection that owns the mechanism. Rule 1, the renderer is the
only truth about focus, is § Focus regions: one listener on the renderer's focus event writes the
store, one function moves focus and reports what the renderer did, and the mouse arrives through the
same door as a key. Rule 2, a trap is a scope rather than a swallow, is § Traps, with the leak it
removed named there: a swallow has to list the keys it eats, and the list it read was not the list
`install.ts` binds, so Tab walked out of every dialog. Rule 3, one landing rule in place of a
seven-step pass over four global flags, is § Focus regions again: one question about the renderable
that has the keys, then four steps, and the one deferred decision the invariants hold the folder to.
Rule 4, named tiers and honest claims, is § The five key groups and the tier table in
`apps/tui/src/keys/tiers.ts`, which is the only file under `apps/tui/src` that spells a priority; it
is also where the reversal lives that made a tab-strip edge bubble instead of walling, so Left means
one thing everywhere. Rule 5, anything that can exceed its box is a viewport, is § Scrolling
viewports, with the page-key clamp in the shared
`packages/client-core/src/kit/keys/collectionIntents.ts` so the desktop keeps the same rule. The
rectangle that closed the programme is § The Rectangle contract: being entered is derived from the
box rather than remembered in a flag. The three invariants the programme added are rows 9 to 11 of
§ The invariants, and the trace flag a developer turns on first is § Seeing what the keys did. What
it refused is recorded where the refusal binds: no column wrap and an arrow edge as a wall in
§ Focus regions, no second keymap in § What must never happen, and the four manual checks it still
owed are items 27 to 30 of [terminal-and-palette.md](../testing/terminal-and-palette.md).

`structure/` was eight phases that made the folder names say what the architecture doc says: `main/`
retired everywhere, client-core regrouped into `kit/`, `host/`, `infra/`, and `features/`, one shape
for every plugin, and a front door for the docs. Shipped and deleted 2026-08-30. Its rules live in
[conventions.md](../conventions.md), the plugin shape in [plugins.md](../plugins.md) § Package shape,
the package boundaries in [architecture-overview.md](../architecture-overview.md) § Package
boundaries, the index in [README.md](../README.md), and the CI that runs the arch suite in
[testing.md](../testing.md).

`terminal/` was nine phases that built a second host for the whole workspace: `acorn`, client-core
booted under Node, drawing the same panes in cells. Phases 0 to 6 shipped on 2026-08-31 and the folder
was deleted the same day. [tui.md](../tui.md) owns the client — the process model, the config
directory, the host switch, the chrome, the keys, the sandbox and the doors it left open — and the
behaviour that belongs to a shared contract went to that contract's owner instead:
[ui-design.md](../ui-design/closed-kit.md) §§ The closed kit, What a terminal renderer needs from this and Every
node at 80 by 24 for the kit and the role tokens, [panes.md](../panes/layout.md) § Layout model for the
projections, [command-palette-and-shortcuts.md](../command-palette-and-shortcuts/focus-and-typing.md) § Focus and
typing for the intents and the layers, [security.md](../security.md) §§ Trust boundaries, Transport
and auth, Third-party plugin bundles and The containment ladder for the worker-thread sandbox,
[plugins.md](../plugins.md) § The tree contract for the shared batch rules,
[first-party plugins in the terminal](../first-party-plugins/terminal.md) for the
plugin-by-plugin table, [terminal.md](../terminal.md) § Client and [editor.md](../editor.md) for
`attachPty` and the `$EDITOR` handoff, [node-distribution.md](../node-distribution.md) § Reaching a
node with `acorn`, and [testing.md](../testing.md) § Test layers for the six suites. Phase 7's tarball
half shipped with the headless CLI on 2026-09-27: `scripts/pack-node.mjs` stages the shared launcher
and both client bundles. Embedding that launcher in the desktop app and the platform release pipeline
remain in [bundle.md](./bundle.md) § Shipping `acorn`.

`before-terminal-ui/` was eight phases that emptied the plugin client tier of the raw DOM a second
host cannot draw, shipped and deleted 2026-08-31. The kit grew four nodes and
[ui-design.md](../ui-design/closed-kit.md) §§ The closed kit and Every node at 80 by 24 owns them; the file
dialogs are two verbs on the platform seam in [frontend.md](../frontend.md), which also owns the
`{ seam: … }` host requirement that replaced the preview pane's desktop gate; the editor is
CodeMirror with an `$EDITOR`-in-a-PTY mode and [editor.md](../editor.md) owns both, with
[first-party-plugins.md](../first-party-plugins.md) carrying the row. The survey that started it
lives on in the corrected plugin table in [first-party-plugins.md](../first-party-plugins.md) § What
each of these loses in a terminal and in the baseline comment on the client-tier purity rule in
`tools/arch/boundaries.test.ts`, which is the programme's last deliverable and the reason none of it
can leak back.

`structure-followup/` was the three places the whiteboard drawing still lied once `structure/` had
moved the folders, in three phases and a sweep, shipped and deleted 2026-08-31. The custody package is
named for what it holds rather than for the desktop that spawns it, and
[architecture-overview.md](../architecture-overview.md) § Package boundaries owns the paragraph, with
[shell.md](../shell.md) owning the desktop process that kept the word "helper". Core no longer names a
plugin: a task's origin is a source id its plugin declared
([architecture-overview.md](../architecture-overview.md) § Product model,
[workspaces-and-tasks.md](../workspaces-and-tasks.md)), a section is shaped by the package that owns
its rows ([agent-tools.md](../agent-tools.md) § Context sections), a harness declares the MCP command
lines its CLI wants ([mcp.md](../mcp.md) § Configuration), and `core never names a plugin` in
`tools/arch/boundaries.test.ts` holds the rest as an allowlist with a reason per file. And the plugin
context type says which tier each member belongs to, so reaching across the line is a `tsc` error
instead of a runtime "not a function" ([plugins.md](../plugins.md) §§ The two contexts, one per tier
and One vocabulary across the registries). The four facts it named to keep a cloud control plane
possible sit with their owners: the dial in [plugins.md](../plugins.md) § Node providers, the two node
ids in `packages/protocol/src/device/nodeProviders.ts`, `ACORN_BUNDLED_PLUGINS_DIR` as a developer path in
[node-distribution.md](../node-distribution.md) § Plugins, and the opaque `options` bag beside its
schema.

`layout/` was the largest of them: eleven phases that made every pane a host-owned layout filled with
a tree of closed-kit components, shipped and deleted 2026-08-30. Its behaviour lives in
[ui-design.md](../ui-design/closed-kit.md) § The closed kit and § Every node at 80 by 24,
[panes.md](../panes/layout.md) § Layout model, [plugins.md](../plugins.md) §§ The tree contract and
Cooperative extension points and Hooks,
[command-palette-and-shortcuts.md](../command-palette-and-shortcuts/focus-and-typing.md) § Focus and typing,
[shell.md](../shell/origins.md) § The plugin worker, and [security.md](../security.md) § Rung 0.


`telemetry/` shipped all six phases and was reviewed and deleted on 2026-09-11.
[telemetry.md](../telemetry.md) owns the collector, runtime seams, consent, exporter, deliberate
limits and verification gap for a live Sentry project. [plugin-authoring.md](../plugin-authoring.md)
owns the author API and [integrations.md](../integrations.md) the DSN connection. Runtime-specific
details live in [frontend.md](../frontend.md), [tui.md](../tui.md) and [shell.md](../shell.md).

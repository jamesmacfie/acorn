# Projects and workspaces

This page covers how projects get onto a Node, how you arrange them into workspaces, and how
provider projects from Linear and Rollbar map onto them. The data model is in
[workspaces and tasks](../workspaces-and-tasks.md).

## Add a project

You add folders from Settings → Projects, import repositories through the GitHub plugin, clone a Git
URL with [Clone from URL](./clone-runs.md#clone-from-url), or add them in the first-run wizard. When the active Node is local and the host has a folder picker,
**Add project…** at the foot of the topbar's workspace switcher and **Add project** in the palette
pick a folder and add it to the active workspace (`addProjectFromFolder`). The topbar reaches it
through the `addProject` verb, gated by `canAddProject`, so a replacement topbar can offer the same
thing. If the folder belongs to a project in another workspace, the action names that workspace
and directs you to Settings → Overview to move it. Changing Nodes while the picker is open cancels
the add. With workspaces on, `createProject` and `createProjectRef` use `Default` when no workspace
is named. With workspaces off, the Node creates a workspace named after each project in the same
transaction and publishes `workspace:changed` after commit. An explicit workspace returns 409
`workspaces_off`.

When a Node has no projects and the first-run wizard is closed, the desktop shows **Add a project**
under the topbar. Settings remains available. This screen and Settings → Overview share the same
folder and importer controls. They omit `workspaceId` in both modes, so the Node applies its mode
rule. After an add from the empty screen, the desktop opens the returned project ID. An importer
reports its project IDs to the host; the host selects a reported ID present in the refreshed list.
The desktop keeps the pending navigation alive if that refresh removes the empty screen, and drops
it if the active Node or route changes before completion.
For a remote Node, enter an absolute folder path on that Node. A leading `~` means that Node's home
folder, for a project folder, a linked folder, or a clone's parent folder. The native folder picker selects a
path on the desktop machine and is unavailable for remote project creation. The GitHub, GitLab, and
Bitbucket importers follow the same rule. On a Node the picker can't browse, **Clone** and **Link
folder** open a folder field in the repository's row instead of the dialog, so no desktop path
reaches the Node. **Clone** starts with the last folder typed for it, and runs in the background
([importer clones](./clone-runs.md#importer-clones)). Changing the active Node closes the field.

The Node detects a checkout's GitHub identity from its `origin` remote. It accepts HTTPS, SSH,
and scp forms, including `git@github.com:Owner/repo` and `git@github.com:/Owner/repo`, with an
optional `.git` suffix. HTTPS and SSH URLs require a single slash after the host.

The CLI registers a local folder with an absolute path on the Node's
machine. Core compares the resolved path with registered project paths, so a symlink or `..` alias
reuses the project ID it finds. The row keeps the path as first registered.
[Command-line client](../cli.md) has the commands.

The Node can also clone a Git URL into a new folder and add that folder as a project. [Clone a Git URL](./clone-runs.md)
covers the checks and the background run, and [Starting runs](../workflows/starting-runs.md#after-a-clone) a workflow after one.

`path` is nullable, and the model reads a project with no path, but nothing creates one. Give an old
path-less row a folder in Settings → Overview to repair it.

## Untrusted projects

Each project is trusted or untrusted (`projects.trusted`). A URL clone you paste starts untrusted,
and so does any project a plugin adds or clones: `projects:write` never runs code, and the bridge
sends a frame's `POST /v1/core/projects` with `trusted: false`. Folder adds, `acorn project add`,
built-in importer clones and fills, and older projects stay trusted. Other folder changes, even a
placeholder's first, untrust it. Until trusted, nothing its repository ships runs. Agents can read it.

| Path | In an untrusted project |
| --- | --- |
| Task setup | Never runs. The Node records it as `skipped` with the reason `disabled`, because an older client's parse refuses a reason it doesn't know. A run by hand is refused with `untrusted`. The task's rail row shows a shield. |
| Committed `.acorn/config.toml` | Left out of the merge, so its run targets, layouts, `copy` list, preview, and database script don't exist for this project. The project row and `~/.acorn/config.toml` still apply ([project configuration](./project-config.md#trust)). |
| Committed workflows | Refused with `WorkflowAuthorityError('untrusted')` at every start. The task's workflow list leaves them out and shows one row saying why. |
| Agents | Start locked down, or are refused. See below. |
| Terminal shells | Unchanged. A shell, or a command line you type, is your own. |

The Node reads trust each time a session or terminal starts. Claude Code is the only harness that
can lock down. A locked-down Claude session loads only your user settings and the MCP servers Acorn
passes it: `settingSources: ['user']` and `strictMcpConfig` for a managed session, and
`--setting-sources user --strict-mcp-config` for a terminal, a headless step, a one-shot step, and a
terminal handoff. The checkout's `.claude/` settings and hooks, its `.mcp.json`, and its `CLAUDE.md`
don't load. Every locked-down managed session is also kept out of Acorn's data folder
([read block](../managed-agents/read-block.md)), and its instructions start with a line telling it
to treat the repository's files as data. That line helps against prompt injection. It doesn't
prevent it. Codex and contributed harnesses are refused with "This harness can't ignore a
repository's own settings, so it can't run in an untrusted project."

The project table in Settings → Overview and the header of the project's settings page mark an
untrusted project **Untrusted**. To trust it, open its settings page and choose **Trust this
project** under **Untrusted**. That calls `POST /v1/core/projects/:id/trust`, which only a device can
call. Trust lasts until the folder changes. Sessions and tasks that started before keep how they
started, and the next ones load the repository's settings and run setup.

## Arrange projects

Settings → Overview is one table of projects grouped under their workspaces. Select rows to open a
bar that moves them to a workspace, hides or shows them, or sets their color. The last workspace
option creates a workspace. A row opens its project's settings page, which holds the name, folder,
color, [Keep in rail](./task-creation.md#keep-in-rail), workspace, visibility, and [project configuration](./project-config.md).

A workspace's own page edits its [icon](./workspace-icons.md), renames it, and deletes it. The default workspace can't be renamed or deleted,
because a deleted workspace's projects move there. A project whose workspace has vanished shows under
`Unassigned`, so you can rescue it. [Frontend](../frontend/settings-groups.md) § Workspaces and
projects has the pages.

With workspaces off, the Node refuses workspace create, rename, and delete, and project moves to
another workspace with 409 `workspaces_off`. Renaming a project renames its workspace. Bootstrap
lists workspaces without creating `Default`.

Appearance-only updates to a paired workspace remain available in separate mode. They preserve its
name and project membership. Deleting the project also removes image bytes that no other workspace
references.

Drag a project's grip in Settings → Overview or a workspace's Projects table to reorder it within
that workspace. The insertion line shows where it will land. You can also open the grip's menu and
choose **Move up** or **Move down**, or focus the grip and press Alt+Up or Alt+Down. Escape cancels a
drag. Moving projects between workspaces uses the selection bar.

The Node saves the complete workspace order in one transaction. The topbar's project dropdown uses
that order, and selecting a workspace opens its first project. Added or imported projects and
projects moved into a workspace go at the end. A failed save restores the table from the Node and
shows an error. A workspace whose membership changed since the table loaded refuses the reorder
until the client refreshes.

`PUT /v1/core/workspaces/:id/project-order` accepts `{ projectIds: string[] }`, with every project in
the workspace exactly once, including hidden projects. It stores ascending sort positions and
publishes `project:changed` for changed rows after commit. Duplicate or malformed IDs return 400;
missing, unknown, or foreign projects return 409 without writes; an unknown workspace returns 404.
The success response is `{ ok: true }`.

The project color is a machine-local accent. Every task in that project draws it as the strip down
the left of its rail tab. With no color there's no strip, and an active tab uses the theme's accent.

## Delete a project

Deleting a project deletes its tasks and task links, because `tasks.project_id` has no foreign key,
and leftover rows would be invisible in every rail and impossible to remove. The confirmation names
the task count first. acorn doesn't touch the disk: the folder and any task worktrees stay. Moving or
hiding a project changes only its core row. With workspaces off, deletion also removes the project's
workspace, its external project links, and its datasets. Other workspace-scoped records remain,
as with workspace deletion while workspaces are on.

## The first-run wizard

A Node with no projects opens the first-run wizard in `plugins/onboarding`. After the welcome step,
the **Layout** step asks whether to keep projects separate or group them into workspaces when
`core.workspaces` is unset. Each choice shows a small picture of example projects arranged that
way. Separate projects is the default choice. **Continue** saves the answer before the wizard adds a
project. The step says, "Pick how acorn organizes your projects. You can group projects into
workspaces later, but you can't separate them again." If the mode is already set when the wizard
opens, it leaves the **Layout** step out. Going back to the step after answering shows the saved
answer without offering another choice. The following steps add projects by folder or from GitHub,
name them, pick a model for text generation, and finish.

The saved separate answer says, "Your projects stay separate. You can group them into workspaces
later in Settings." The grouped answer says, "Your projects are grouped into workspaces. You can't
switch back to separate projects."

On a separate-projects Node, open desktop **Settings** → **Projects** → **Overview**, then press
**Group projects** twice to confirm. The control states that grouping can't be undone, disables
while saving, and shows the Node's message if it fails. After success, the page and every open
client use workspace wording. The section is absent on grouped Nodes. No project or workspace data
moves. The terminal client follows the change but offers no grouping control.

`shouldShowOnboarding` opens it when there are no projects and no `onboarded` preference. Finishing
and skipping both write the preference, so the wizard opens once. Skipping before answering leaves
`core.workspaces` unset; the Node chooses the mode when the first project is created. Once open, `onboardingVisible`
keeps it open until it closes itself. The wizard's first step creates a project, so re-checking "no
projects yet" on every render would unmount it mid-flow.

The GitHub step takes a batch. The repository list stays put with a running tally of what you added,
until you press **Done adding**. The naming step shows a name field for each project. With
workspaces on, it also shows a workspace picker. The picker's last option creates a workspace, and
a workspace you create appears in the next row's list. With workspaces off, the Node pairs each
project with its own workspace and keeps its name in sync.

The batch is the list of project IDs that `ProjectImporterProps.onImported` reports. An import can
repair a path-less project instead of creating one, so diffing the project list would miss it.

## External projects

Linear and Rollbar projects are external references in `workspace_external_projects`, keyed by the
exact integration connection. They don't become local projects and don't change project identity.

A link names a workspace, and can also name one project in it. That lets two repositories in one
workspace show different Linear issues or different Rollbar errors. The routed project keeps the
links that name it or name no project.

You edit the map in Settings → Services, on the connection's own page. One connection usually serves
every workspace on the machine, so its whole map reads better in one place. Core owns the table and
both routes:

- `PUT /v1/core/integrations/:id/mappings` replaces every row one connection owns.
- `PUT /v1/core/workspaces/:id/external-projects` writes the same table from the workspace's side.

A plugin can't write the map. Both routes are unmappable on the frame bridge, and
`CoreServices.projects` gives a plugin a provider-scoped read with no write.

The providers decide which of them appear. A provider declares a `projects` source on its
contribution, and one that declares none is absent ([integrations](../integrations.md)). The page
adds and removes one link at a time against the rows the server holds, so a connection whose project
list fails to load still shows its links by external ID.

A rail scoped to an unmapped workspace isn't always empty. Rollbar has no linked-project concept and
reads every connection unscoped. Linear declares its own `emptyState` for "no followed projects"
([integrations](../integrations/linear.md)).

The Node batches mapping changes into one event, `workspace-projects:changed { providerId,
workspaceIds }`, whose IDs are the union of the old and new scopes. Deleting a connection sends the
same event after its cascade. Plugins re-read the owner-filtered `projects.externalProjects`
capability.

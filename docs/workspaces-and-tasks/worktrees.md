# Worktrees and setup

A task with a branch runs in its own Git worktree. This page covers how the Node creates and
revalidates that worktree, the setup script, the files it copies in, and the shared `git status`
reads behind the rail markers. The code is in `packages/node-core/src/server/worktrees/`.

## Create a worktree

The Node creates a worktree the first time the editor, changes, terminal, preview, or an agent needs
files. A task with no branch uses the project folder directly.

The Node derives the path, and a client can't choose it. The directory is
`<owner>-<repo>-<branch slug>` under the worktrees root, from `worktreeBranchDirName` in
`pathGuards.ts`, and `isContainedPath` guards the result. A client can name a path in one case: an
**Existing worktree** at task creation. The Node accepts it only when Git lists it for that project
and no active task uses it.

A task can name a local branch as its base. acorn creates the task branch from that base's last
commit when it saves the task, then creates the worktree on first use. Uncommitted changes in the
base's checkout don't carry over, and remote-only branches aren't accepted. Without a base,
`git worktree add -b` starts from the project folder's `HEAD`. A remote-tracking ref such as
`origin/main` doesn't take precedence over local commits.

A Git history row can seed a task with a full commit ID, including a historical or root commit.
The form shows the pinned ID and creates a branch from that object, even if the source branch moves
while the form is open. Git verifies the object is a commit before reservation. An attachment must
still be a registered, unclaimed worktree when the Node saves the task. Ownership includes tasks
reached through another project mapping of the same checkout.

If another worktree or the project checkout has the task's branch checked out, Git refuses. acorn
reports the occupied branch and path from Git's worktree roster and leaves that checkout alone.
Release the branch there, then reopen the task to retry. Setup runs only after creation succeeds.

Each repository has one admission queue, keyed by its shared Git folder
([Admit work and writes](../git-client/stashes.md#admit-work-and-writes)). Creation enters it only
around `git worktree add` and its branch check, the one step that changes the shared folder. The
fetch, the file copy, and the `core:worktree-created` hooks run outside it, and a second caller for
the same task joins the creation in flight. That includes a read that comes after the folder and
`worktreePath` exist but before the copy and hooks finish, so nothing starts in a tree that setup
hasn't claimed. The Node marks setup as starting before it writes `worktreePath`, so a checkout write
admitted on the new worktree sees setup as activity. Archive's claim doesn't wait for a creation. It
waits for the creation afterwards, as it did before, and removes the finished worktree.
A read of a worktree that already exists doesn't enter
the queue at all. `tasks.root`, `requireRoot`, `resolveCwd`, and `runConfig` read files and, when
HEAD has moved, update `tasks.branch`. They don't change Git state. So the editor, the Git pane,
and a prompt's tool list answer while another task creates a worktree. A read of a task with no
worktree yet waits its turn at `git worktree add`.

Archive sets a worktree aside by renaming it before it marks the task archived. A read that lands in
between finds the task claimed by archive or the folder gone, and answers with no root. It doesn't
build the worktree again, which is the answer it would get a moment later.

## Revalidate a worktree

The directory is keyed by owner, repository, and branch, so revalidation checks the branch as well
as the path. For a worktree the task already owns, the branch checked out on disk wins. If you check
out another branch in that worktree, the Node updates `tasks.branch` to match. Work that needs a
second pull request switches branch inside the one worktree. The directory keeps its first name,
because the stored path is derived again only when the task has no worktree.

A worktree the task owns that sits on a detached HEAD keeps running, and `tasks.branch` stays as it
was. An agent leaves it that way when it runs `git checkout <sha>` to test older code, and its chat
has to stay open to switch back.

The Node refuses a directory with no branch to adopt with a `worktree-stale` 409. That covers a
worktree that was pruned or moved, and one on a detached HEAD or another branch while the task
doesn't own it yet. For a detached worktree the message says to run `git switch`, since the folder
itself is fine. It refuses a worktree it can't create with `worktree-unavailable`. It
doesn't fall back to the main checkout, because the fallback would hand the agent another branch's
files.

Attaching an existing checkout requires an unlocked, present Git worktree registration on the
mapped repository. The task reservation repeats that check and looks for tasks still archiving,
including tasks reached through project aliases, before claiming the path. This prevents a delayed
archive teardown from removing a checkout just attached to a new task.

Read-only panes can treat a missing worktree as an empty root. Execution surfaces, managed agents
included, call the core task service's `requireRoot`, so a missing project mapping and a Git failure
stay separate errors.

On macOS, `packages/node-core/src/server/core/git.ts` retries with
`/Library/Developer/CommandLineTools/usr/bin/git` when Xcode's Git refuses because its license isn't
accepted.

## Run the setup script

The project's setup script runs in the new worktree as a terminal session titled "Setup", so you can
read its output. The task's rail row shows a pulsing dot under the task glyph until that session
exits ([rail controls](../ui-design/shell-hierarchy.md#rail-controls)).

The **New task** dialog offers **Skip setup script** for a Git worktree task. So does the box that
makes a task from an integration's item, **Start workflow…** included. The task stores the choice,
so setup stays skipped if another surface creates the worktree later or you restore the task.

To run setup by hand, open the command palette on the task and choose **Run setup script**. It
starts the same "Setup" session in the task's worktree and records a normal attempt. The command
appears when all of these hold:

- The project has a setup script.
- The task has a Git worktree of its own and isn't being archived.
- The last setup attempt was skipped by the user, by an **Off** trigger, or for lack of a script,
  or it failed or was interrupted.

The **Off** trigger only stops automatic runs, so the command still appears under it. It doesn't
appear before the worktree exists, while setup runs, or after setup succeeds. The Node makes this
decision and returns it as `setupRunnable` in task script status. The route is
`POST /v1/p/terminal/tasks/:taskId/setup`, and a refusal answers 409 with the reason.

[Task script results](./task-scripts.md) covers how the Node records each setup attempt.

## Copy files into a worktree

A project's `.acorn/config.toml`, committed or personal, can list `copy` paths. These are
repo-relative files, usually ignored by Git, such as `.env.local`, that the Node copies into a fresh
worktree so it works without a setup script. The repository's list replaces a personal list. It
doesn't merge with it.

The copy follows these rules:

- A missing source warns and doesn't fail worktree creation.
- The Node doesn't replace a destination that exists, link or file.
- Sources must be regular files. Both ends go through the task-root path guard, so a link outside
  either root or a dangling link is rejected with a warning.

## Worktree status reads

The rail and footer show a dirty marker and a changed-file count for each task. Both come from
`git status --porcelain=v2 --branch` in each active worktree. Every client asks for that sweep, and
the Changes tab asks the same question for its list. Two clients over four worktrees would cost 16
processes for each poll.

The desktop names the tasks it draws, the rail's rows and the open task, in `?ids=`, so a task off the
rail costs no process (`taskStatusScheduleContribution` in
`packages/client-core/src/features/tasks/taskStatus.ts`). It asks every 10 seconds, every 30 while the
window has no focus, on `worktree:status-changed`, and when the rail's rows change. An agent's turn
doesn't trigger a sweep, because an agent that writes files raises `worktree:status-changed` already.
The terminal client names no tasks and sweeps every active worktree.

`worktreeStatus.ts` runs one process per worktree per two seconds (`WORKTREE_STATUS_TTL_MS`).
Concurrent callers join the run in flight, and a caller inside the window gets that run's output.
The Changes tab reads the same output, which is why the command carries `--branch`. The pane's two
`git diff --numstat -z` counts and its `rev-parse --git-dir` go through the same window by argument
list, in `worktreeGitText`.

Every read sets `GIT_CEILING_DIRECTORIES` to the worktrees folder. Without it, git climbs out of a
task folder that has lost its `.git` link and reports whichever repository holds the worktrees
folder. In development that's the acorn checkout, whose changes then showed on the task's rail icon.

These rules keep the cache honest:

- The Node drops every entry under a path when it writes there, runs in flight included. That covers
  a stage, a commit, a discard, a push, an editor save, a new worktree, and a terminal command going
  quiet. A change made outside acorn shows on the next poll past the window.
- One shared timer expires completed output when its window ends. A failed read leaves no entry.
- A retired entry keeps its admitted callers, and a late result can't refill it.
- A fresh read skips the window and the run in flight, then publishes its answer for later reads.

The sweep also observes each task's HEAD. Only the newest observation for a task can publish
`head:changed`. The first observation seeds silently, and an unknown HEAD keeps the last good one.
Four workers run the sweep's Git reads, and the client drives its clock. A task no client asks about
isn't observed, so its `head:changed` waits until a client asks again. Boot doesn't run the sweep.
It only checks that each active task's folder exists and warns about the missing ones, so a commit
made before a client's first status read raises no `head:changed`.

**The cache serves reads, not refusals.** `setWorktreeAside` refuses to remove a worktree with
uncommitted changes unless forced, and a stale "clean" there would destroy work. So `worktreeDirty`
passes `fresh: true`, and a failure is never cached as clean. A test in `worktreeStatus.test.ts`
writes a file, waits 100 milliseconds, and expects the removal to be refused.

## Why there's no file watcher

A watcher would need a handle per directory where recursive `fs.watch` is missing. It would be a
second source of truth beside Git's, and its events would still feed this same coalesced read. Build
one only if a change made outside acorn has to show in under two seconds with no client asking.

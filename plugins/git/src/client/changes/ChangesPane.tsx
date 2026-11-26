import { createEffect, createSignal, For, Show } from 'solid-js'
import { featureUsable, fileStatusMeta, type Task } from '@acorn/plugin-api/client'
import {
  Alert,
  Badge,
  Button,
  Checkbox,
  DiffPane,
  EmptyState,
  Fold,
  Icon,
  IconButton,
  Inline,
  Menu,
  paneCollapseKey,
  Row,
  Rows,
  SectionHeader,
  sidebarCollapsed,
  Stack,
  Text,
  Toolbar,
  TreeRow,
} from '@acorn/plugin-api/ui'
import type { LocalChange } from '@acorn/protocol/localGit.ts'
import type { SecretCheckReport, SecretFinding } from '@acorn/protocol/secretChecks.ts'
import type { GitSecretCheckResult } from '../../shared/changes/api'
import { type ChangesModel } from './changesModel'
import { CommitField, CommitOptionsMenu, commitButtonLabel, commitButtonTip, gitCommitLine } from './commitEditor'
import { CommitModal } from './CommitModal'
import { FileTools } from './fileTools'
import { GenerateButton } from './GenerateButton'
import { RemoteBar } from './RemoteBar'
import {
  filesUnder,
  folderState,
  stagedState,
  unstagedPathsOf,
  visibleNodes,
  type ChangeView,
  type FileRow,
  type TreeNode,
} from './model'
import { DIFF_LINE_POINT } from './extensionPoints'
import { GIT_PANE } from '../gitPane'

// The four regions of the Git pane's Changes tab: a PR-style "Files changed" view over the task worktree's
// uncommitted changes (docs/diff-rendering.md). The host draws the split, the divider and the drag
// handle; everything the regions share is in the model.
//
// The list is a navigator, not a selector: every file's hunks are stacked in one scroller and clicking
// a row scrolls to it, the way the pull-request pane's file list works. Staging is a checkbox per row
// and per group, the whole-tree button is in the header, and the branch bar, the commit editor and
// the commit button are the footer.

// The badge on a row. `fileStatusMeta` is the host's vocabulary for a diff status and knows nothing
// about a working tree, so the two states only git has get their letters here: `U` is what git itself
// prints for an unmerged file.
const statusMeta = (status: LocalChange['status']) => {
  if (status === 'conflicted') return { letter: 'U', label: 'Conflicted', tone: 'danger' as const }
  const meta = fileStatusMeta(status === 'untracked' ? 'added' : status)
  // `muted` is the file-status vocabulary's word for "nothing special"; the badge's is `neutral`.
  return { ...meta, tone: meta.tone === 'muted' ? ('neutral' as const) : meta.tone }
}

const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const directory = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '')

// How many files the header counts. Conflicts are among them, and their own group says how many.
const changedCount = (model: ChangesModel): number => {
  const groups = model.groups()
  return groups.conflicted.length + groups.tracked.length + groups.untracked.length
}

// Every section the list can draw, in the order it draws them. Conflicts first because a conflict
// blocks everything; then whichever pair or single run the grouping asks for, of which only one set
// is ever present at a time (`groupSections`).
//
// A static list rather than a loop over the sections the model returns: the components below stay
// mounted across a refetch, so roving focus and an open row menu survive one, where a `<For>` over
// freshly built section objects would remount every row on every poll.
const SECTIONS: { key: string; title: string | null }[] = [
  { key: 'conflicted', title: 'Conflicts' },
  { key: 'tracked', title: 'Tracked' },
  { key: 'untracked', title: 'Untracked' },
  { key: 'staged', title: 'Staged' },
  { key: 'unstaged', title: 'Unstaged' },
  { key: 'all', title: null },
]

// The menu's own context, as its children are handed it. Read off `Menu` rather than restated,
// because the type is not on the plugin surface and a copy here would be a second one to keep.
type MenuContext = Parameters<Parameters<typeof Menu>[0]['children']>[0]

// The view menu: the three choices in `ChangeView`, as three runs of radio items.
//
// No heading above a run and no rule between them. Each label carries its own section instead, and
// the check mark says which of a run is chosen.
function ViewMenu(props: { model: ChangesModel }) {
  const view = () => props.model.view()
  const Choice = (own: { menu: MenuContext; chosen: boolean; patch: Partial<ChangeView>; children: string }) => (
    <Menu.Item context={own.menu} kind="radio" checked={own.chosen} onSelect={() => props.model.setView(own.patch)}>
      {own.children}
    </Menu.Item>
  )
  return (
    <Menu
      ariaLabel="Changes view"
      placement="bottom-end"
      trigger={({ open, toggle }) => (
        <IconButton icon="sliders-horizontal" label="View options" opens="menu" expanded={open()} onPress={toggle} />
      )}
    >
      {(menu) => (
        <>
          <Choice menu={menu} chosen={view().mode === 'list'} patch={{ mode: 'list' }}>
            List
          </Choice>
          <Choice menu={menu} chosen={view().mode === 'tree'} patch={{ mode: 'tree' }}>
            Tree
          </Choice>
          {/* Absent in tree view, as it is in Zed's: a tree is ordered by its folders, and inside one
              folder sorting by name and sorting by path are the same order. */}
          <Show when={view().mode === 'list'}>
            <Choice menu={menu} chosen={view().sort === 'path'} patch={{ sort: 'path' }}>
              Sort by path
            </Choice>
            <Choice menu={menu} chosen={view().sort === 'name'} patch={{ sort: 'name' }}>
              Sort by name
            </Choice>
          </Show>
          <Choice menu={menu} chosen={view().groupBy === 'none'} patch={{ groupBy: 'none' }}>
            No groups
          </Choice>
          <Choice menu={menu} chosen={view().groupBy === 'tracked'} patch={{ groupBy: 'tracked' }}>
            Group tracked and untracked
          </Choice>
          <Choice menu={menu} chosen={view().groupBy === 'staged'} patch={{ groupBy: 'staged' }}>
            Group staged and unstaged
          </Choice>
        </>
      )}
    </Menu>
  )
}

// The verbs over the whole worktree that are too rare, or too dangerous, to earn a button in the
// header. Discard all arms on the first press, like the row's Discard, because it can't be undone.
function ChangesMenu(props: { model: ChangesModel }) {
  return (
    <Menu
      ariaLabel="Changes actions"
      placement="bottom-end"
      trigger={({ open, toggle }) => (
        <IconButton icon="ellipsis" label="Changes actions" opens="menu" expanded={open()} onPress={toggle} />
      )}
    >
      {(menu) => (
        <Menu.Item
          context={menu}
          tone="danger"
          confirm="Discard all changes?"
          title="git reset --hard && git clean -fd. Throws away every change, new files included. You can't undo this."
          onSelect={() => void props.model.discardAll()}
        >
          Discard all changes
        </Menu.Item>
      )}
    </Menu>
  )
}

// The house list header: the label and its count, then the list's own controls. No line totals,
// because every row carries its own. Send is a banner at the top of the list, where it has room to
// say whether the send worked.
export function ChangesHeader(props: { task: Task; model: ChangesModel }) {
  const model = () => props.model
  return (
    <SectionHeader
      count={model().isGit() ? changedCount(model()) : undefined}
      actions={
        <Show when={model().isGit()}>
          <IconButton
            icon="shield-check"
            label="Check next commit for secrets"
            disabled={model().checkingSecrets()}
            onPress={() => void model().checkSecrets('commit')}
          />
          <IconButton
            icon="scan-search"
            label="Check outgoing commits"
            tip="Check outgoing commits for secrets"
            disabled={model().checkingSecrets()}
            onPress={() => void model().checkSecrets('push')}
          />
          <ViewMenu model={model()} />
          <IconButton
            icon="refresh-cw"
            label="Refresh changes"
            spin={model().status.loading}
            disabled={model().status.loading}
            onPress={() => void model().refresh()}
          />
          {/* One button, not two: there is nothing to stage once everything is staged, and nothing to
              do either way on a clean tree. */}
          <Show when={model().headerStage() === 'stage'}>
            <Button
              variant="ghost"
              size="sm"
              tip="Stage every change"
              tipSub="git add -A"
              onPress={() => void model().stageAll()}
            >
              Stage all
            </Button>
          </Show>
          <Show when={model().headerStage() === 'unstage'}>
            <Button
              variant="ghost"
              size="sm"
              tip="Unstage everything"
              tipSub="git reset"
              onPress={() => void model().unstageAll()}
            >
              Unstage all
            </Button>
          </Show>
          <Show when={changedCount(model())}>
            <ChangesMenu model={model()} />
          </Show>
        </Show>
      }
    >
      Changes
    </SectionHeader>
  )
}

// The review notes waiting for the agent, and what the last send did. One banner for both, so the
// result of a press lands where the press was.
function NotesBanner(props: { model: ChangesModel }) {
  const model = () => props.model
  const count = () => model().unsent().length
  return (
    <Show when={count() || model().sendMsg()}>
      <Alert
        variant="banner"
        tone={count() ? 'warn' : 'ok'}
        actions={
          <Show when={count()}>
            <Button
              size="sm"
              tip="Sends your unsent notes to this task's agent. If it's busy, they wait until it's free."
              onPress={() => void model().sendNotes()}
            >
              Send to agent
            </Button>
          </Show>
        }
        onDismiss={count() ? undefined : () => model().clearSendMsg()}
      >
        {count() ? `${count()} note${count() === 1 ? '' : 's'} not sent` : ''}
        {count() && model().sendMsg() ? ' ' : ''}
        {model().sendMsg()}
      </Alert>
    </Show>
  )
}

// What the staged or unstaged dependency files change, as one fold drawn like the secret check's.
// Silent when the review read everything and found nothing: a reformatted package.json is not news.
function DependencySummary(props: { model: ChangesModel; taskId: string }) {
  const review = () =>
    !props.model.dependencies || props.model.dependencies.loading || props.model.dependencies.error
      ? undefined
      : props.model.dependencies()
  const worthShowing = () => {
    const answer = review()
    return answer && (answer.findings.length || answer.coverage !== 'complete') ? answer : undefined
  }
  return (
    <>
      <Show when={props.model.dependencies?.error}>
        <Alert variant="banner" tone="warn">
          Dependency review failed. Refresh Changes to retry.
        </Alert>
      </Show>
      <Show when={worthShowing()}>
        {(answer) => (
          <Fold
            label="Dependencies"
            count={answer().findings.length}
            meta={
              <Show when={answer().coverage !== 'complete'}>
                <Text emphasis="muted">{answer().coverage === 'partial' ? 'partly checked' : 'not supported'}</Text>
              </Show>
            }
            contentIndent="none"
            persistKey="changes.dependencies"
          >
            <Rows
              id={`changes.${props.taskId}.dependencies`}
              ariaLabel="Dependency changes"
              items={answer().findings.map((finding, index) => ({ key: String(index), label: finding.name, finding }))}
            >
              {(entry, item) => (
                <Row
                  item={item}
                  variant="stacked"
                  label={`Show ${entry.finding.path}`}
                  onPress={() => props.model.select({ path: entry.finding.path, staged: answer().scope === 'staged' })}
                >
                  <Text emphasis="mono">
                    {entry.finding.name} {entry.finding.before ?? 'absent'} → {entry.finding.after ?? 'absent'}
                  </Text>
                  <Text emphasis="muted">
                    {entry.finding.warning ? 'Warning · ' : ''}
                    {entry.finding.kind} · {entry.finding.path}
                  </Text>
                  <Show when={entry.finding.detail}>
                    <Text emphasis="muted" wrap>
                      {entry.finding.detail}
                    </Text>
                  </Show>
                </Row>
              )}
            </Rows>
            <Stack gap="none">
              <Text emphasis="muted" wrap>
                Checked with {answer().manager}
                {answer().managerVersion ? ` ${answer().managerVersion}` : ''}. Advisory only.
              </Text>
              <For each={answer().limits}>
                {(limit) => (
                  <Text emphasis="muted" wrap>
                    {limit}
                  </Text>
                )}
              </For>
            </Stack>
          </Fold>
        )}
      </Show>
    </>
  )
}

// Check for secrets in what the next commit takes, or in what a push would send. Rule ids and
// positions only; the node never returns a matched value.
//
// The answer is a banner that says what was checked and what turned up, then one fold per kind of
// finding, drawn the way the change rows below are drawn. A finding row opens its file in the
// editor at the line and column the check reported.
function SecretCheckSummary(props: { model: ChangesModel; taskId: string }) {
  const result = () => props.model.secretCheck()
  const failure = () => {
    const value = result()
    return value && 'error' in value ? value.error : null
  }
  const check = () => {
    const value = result()
    return value && !('error' in value) ? value : null
  }
  const dismiss = () => props.model.clearSecretCheck()
  return (
    <>
      <Show when={props.model.checkingSecrets()}>
        <Alert variant="banner" tone="muted">
          Checking for secrets…
        </Alert>
      </Show>
      <Show when={!props.model.checkingSecrets() && failure()}>
        {(message) => (
          <Alert variant="banner" tone="warn" onDismiss={dismiss}>
            {message()}
          </Alert>
        )}
      </Show>
      <Show when={!props.model.checkingSecrets() && check()}>
        {(answer) => {
          const report = () => answer().report
          const high = () => report().findings.filter((finding) => finding.confidence === 'high')
          const review = () => report().findings.filter((finding) => finding.confidence === 'heuristic')
          return (
            <>
              <Alert variant="banner" tone={secretTone(report())} title={secretHeadline(report())} onDismiss={dismiss}>
                {secretScope(answer())}
              </Alert>
              <SecretFindings
                taskId={props.taskId}
                kind="high"
                title="Likely secrets"
                findings={high()}
                model={props.model}
              />
              <SecretFindings
                taskId={props.taskId}
                kind="review"
                title="To review"
                findings={review()}
                model={props.model}
              />
              <Show when={report().unscanned.length}>
                <Fold
                  label="Not checked"
                  count={report().unscanned.length}
                  contentIndent="none"
                  persistKey="changes.secrets.unscanned"
                  defaultOpen
                >
                  <Rows
                    id={`changes.${props.taskId}.secrets.unscanned`}
                    ariaLabel="Not checked"
                    items={report().unscanned.map((item, index) => ({
                      key: String(index),
                      label: item.location,
                      item,
                    }))}
                  >
                    {(entry, item) => (
                      <Row
                        item={item}
                        density="compact"
                        label={entry.label}
                        title={`${entry.item.location}: ${entry.item.reason}`}
                        meta={<Text emphasis="muted">{entry.item.reason}</Text>}
                      >
                        <Text emphasis="mono">{entry.item.location}</Text>
                      </Row>
                    )}
                  </Rows>
                </Fold>
              </Show>
              {/* The fine print, folded away so the banner stays one glance: where a push check
              looked, and what any check cannot see. */}
              <Fold label="About this check" persistKey="changes.secrets.about">
                <Stack gap="none">
                  <Show when={answer().operation === 'push'}>
                    <Text emphasis="muted" wrap>
                      Destination: {answer().destination}
                    </Text>
                  </Show>
                  <For each={report().limits}>
                    {(limit) => (
                      <Text emphasis="muted" wrap>
                        {limit}
                      </Text>
                    )}
                  </For>
                </Stack>
              </Fold>
            </>
          )
        }}
      </Show>
    </>
  )
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

// Red for a likely secret, amber for anything a person should still look at, including a check that
// could not read everything, and green only when the check read it all and found nothing.
const secretTone = (report: SecretCheckReport) =>
  report.counts.high
    ? ('danger' as const)
    : report.counts.heuristic || !report.complete
      ? ('warn' as const)
      : ('ok' as const)

const secretHeadline = (report: SecretCheckReport) => {
  if (!report.counts.high && !report.counts.heuristic)
    return report.complete ? 'No secrets found' : 'No secrets found so far'
  const parts = [
    report.counts.high ? plural(report.counts.high, 'likely secret') : '',
    report.counts.heuristic ? `${report.counts.heuristic} to review` : '',
  ]
  return parts.filter(Boolean).join(', ')
}

const secretScope = (answer: GitSecretCheckResult) =>
  [
    answer.operation === 'commit' ? 'Checked the next commit.' : 'Checked the outgoing commits.',
    answer.report.complete ? '' : "Some files weren't checked.",
    answer.report.truncated ? `Showing the first ${answer.report.findings.length} findings.` : '',
  ]
    .filter(Boolean)
    .join(' ')

// One kind of finding as a fold of two-line rows: the file name and line on top, where a narrow
// column cannot cut the line off, and the rule and folder under it.
function SecretFindings(props: {
  taskId: string
  kind: 'high' | 'review'
  title: string
  findings: SecretFinding[]
  model: ChangesModel
}) {
  return (
    <Show when={props.findings.length}>
      <Fold
        label={props.title}
        count={props.findings.length}
        contentIndent="none"
        persistKey={`changes.secrets.${props.kind}`}
        defaultOpen={props.kind === 'high'}
      >
        <Rows
          id={`changes.${props.taskId}.secrets.${props.kind}`}
          ariaLabel={props.title}
          // Keyed by position: a push check can report the same place twice, once for each commit
          // that holds the file.
          items={props.findings.map((finding, index) => ({
            key: String(index),
            label: `${finding.location}:${finding.line}`,
            finding,
          }))}
        >
          {(entry, item) => (
            <Row
              item={item}
              variant="stacked"
              label={`Open ${entry.label}`}
              title={`${entry.finding.location}:${entry.finding.line}:${entry.finding.column} · ${ruleLabel(entry.finding)}`}
              onPress={() => props.model.openFinding(entry.finding)}
            >
              <Text emphasis="mono">
                {fileName(entry.finding.location)}:{entry.finding.line}
              </Text>
              <Text emphasis="muted">
                {ruleLabel(entry.finding)}
                {directory(entry.finding.location) ? ` · ${directory(entry.finding.location)}` : ''}
              </Text>
            </Row>
          )}
        </Rows>
      </Fold>
    </Show>
  )
}

/** A finding's rule, with the key's name for a `known-value` finding, since the rule alone doesn't
 *  say which key to rotate. */
const ruleLabel = (finding: SecretFinding) => (finding.name ? `${finding.rule} · ${finding.name}` : finding.rule)

/** What `Rows` hands a row of its collection: the roving tabindex, the id, and the focus callback. */
type RowItem = Parameters<Parameters<typeof Rows>[0]['children']>[1]

/** One section as the model built it, rows and nodes together. */
type Section = ReturnType<ChangesModel['sections']>[number]

export function ChangesList(props: { task: Task; model: ChangesModel }) {
  // Collapsed, the row is the git status letter it already leads with. That badge is the fastest
  // read in this list, so the rail loses the least of any sidebar in the app: M, A, D, and the path
  // in the tooltip.
  const collapsed = sidebarCollapsed(paneCollapseKey(GIT_PANE))
  const model = () => props.model
  // Usable once the first status read has answered, with changes or a clean tree, or once it is
  // clear there is nothing to read (docs/telemetry/renderer.md § Feature openings).
  createEffect(() => {
    const project = model().project()
    if (project && project.vcs !== 'git') return featureUsable(GIT_PANE, 'empty')
    if (model().status.error) return featureUsable(GIT_PANE, 'error')
    if (model().loaded()) featureUsable(GIT_PANE, model().sections().length ? 'content' : 'empty')
  })

  // One call for a group's checkbox and a folder's, which want the same two things: stage what is not
  // staged yet, or unstage the lot. Unstaging a path that was never staged is a no-op in git, so the
  // second half does not have to filter.
  const setStaged = (rows: readonly FileRow[], staged: boolean) =>
    void (staged ? model().stage(unstagedPathsOf(rows)) : model().unstage(rows.map((row) => row.path)))

  // `depth` is passed straight to the kit row, which is how the tree view nests the same row rather
  // than shipping a second one.
  //
  // No `reveal` on the row: it hides the whole trailing slot until the pointer is over the row, and a
  // checkbox that only appears on hover cannot say whether the file is staged. `RowActions` brings its
  // own reveal for the verbs.
  const FileEntry = (rowProps: {
    row: FileRow
    item: RowItem
    depth?: number
    /** False under a folder row, which already says where the file is. */
    showDirectory?: boolean
  }) => {
    const row = () => rowProps.row
    const meta = () => statusMeta(row().status)
    const conflicted = () => row().group === 'conflicted'
    // The name stays put and the tooltip moves: a checkbox announces its own checked state, and a name
    // that flips to "Unstage" while the box reads checked says the opposite thing twice.
    const stageHint = () =>
      row().partial ? 'Partly staged. Tick to stage the rest.' : row().staged ? 'Unstage this file' : 'Stage this file'
    return (
      <Row
        item={rowProps.item}
        depth={rowProps.depth}
        density="compact"
        selected={model().isSelected(row().change)}
        onPress={() => model().select(row().change)}
        title={
          conflicted()
            ? `${row().path} has conflicts. Staging it marks them resolved.`
            : row().oldPath
              ? `${row().oldPath} → ${row().path}`
              : row().path
        }
        label={row().path}
        collapsed={
          collapsed() ? (
            <Badge size="xs" tone={meta().tone}>
              {meta().letter}
            </Badge>
          ) : undefined
        }
        leading={
          <Badge size="xs" tone={meta().tone}>
            {meta().letter}
          </Badge>
        }
        meta={
          <Show when={row().additions != null}>
            <Text emphasis="muted">
              +{row().additions} −{row().deletions ?? 0}
            </Text>
          </Show>
        }
        trailing={
          <>
            <FileTools row={row()} model={model()} />
            {/* Last, so it lines up with the group's box above it. No checkbox on a conflict: there is
                no half of it that can sit in the index while the rest does not, so a tri-state control
                would suggest a state git cannot hold. Marking it resolved is in the overflow menu. */}
            <Show when={!conflicted()}>
              <Checkbox
                size="sm"
                ariaLabel={`Stage ${row().path}`}
                title={stageHint()}
                checked={row().staged}
                indeterminate={row().partial}
                onChange={(checked) => void (checked ? model().stage([row().path]) : model().unstage([row().path]))}
              />
            </Show>
          </>
        }
      >
        <Inline gap="inline">
          <Text emphasis="mono">{fileName(row().path)}</Text>
          <Show when={rowProps.showDirectory !== false && directory(row().path)}>
            {(dir) => <Text emphasis="muted">{dir()}</Text>}
          </Show>
        </Inline>
      </Row>
    )
  }

  // A folder row in tree view. Its checkbox is the group checkbox one level down: checked when
  // everything under it is in the index, indeterminate when some of it is, and toggling it is one
  // call over the descendants that need it.
  const FolderEntry = (rowProps: { node: TreeNode; item: RowItem; staging: boolean }) => {
    const files = () => filesUnder(rowProps.node)
    const state = () => folderState(rowProps.node)
    const expanded = () => model().expanded(rowProps.node.key)
    // The twist and the row itself do the same thing, as they do in Zed: a folder row has nothing to
    // open but itself, so a click anywhere on it that is not the checkbox folds it.
    const toggle = () => void model().foldFolder(rowProps.node.key, !expanded())
    return (
      <TreeRow
        item={rowProps.item}
        depth={rowProps.node.depth}
        expandable
        expanded={expanded()}
        onToggle={toggle}
        onPress={toggle}
        title={rowProps.node.path}
        collapsed={collapsed() ? <Icon name="folder" /> : undefined}
        leading={<Icon name="folder" />}
        trailing={
          <Show when={rowProps.staging}>
            <Checkbox
              size="sm"
              ariaLabel={`Stage all ${rowProps.node.path} files`}
              title={
                state() === 'all' ? `Unstage all ${rowProps.node.path} files` : `Stage all ${rowProps.node.path} files`
              }
              checked={state() === 'all'}
              indeterminate={state() === 'some'}
              onChange={(checked) => setStaged(files(), checked)}
            />
          </Show>
        }
      >
        <Text emphasis="mono">{rowProps.node.label}</Text>
      </TreeRow>
    )
  }

  // The rows of one section, flat or nested. Keyed on the mode, because `Rows` reads `tree` once: it
  // decides the container's role and what its left and right arrows mean when the collection is
  // built, so a switch between the two shapes has to build a new one.
  const SectionRows = (own: { section: Section; staging: boolean }) => (
    <Show when={model().view().mode} keyed>
      {(mode) => (
        <Rows
          id={`changes.${props.task.id}.${own.section.key}`}
          ariaLabel={own.section.title ?? 'Changes'}
          tree={mode === 'tree'}
          items={visibleNodes(own.section.nodes, model().closedFolders()).map((node) => ({
            key: node.key,
            label: node.label,
            node,
          }))}
          onExpand={(key, expand) => model().foldFolder(key, expand)}
        >
          {(entry, item) =>
            entry.node.kind === 'folder' ? (
              <FolderEntry node={entry.node} item={item} staging={own.staging} />
            ) : (
              <FileEntry row={entry.node.row!} item={item} depth={entry.node.depth} showDirectory={mode === 'list'} />
            )
          }
        </Rows>
      )}
    </Show>
  )

  const sectionOf = (key: string): Section | undefined =>
    model()
      .sections()
      .find((section) => section.key === key)

  return (
    // Nothing in the list when the folder is not Git: the detail column says so, once.
    <Show when={model().isGit()}>
      <Stack gap="none">
        <NotesBanner model={model()} />
        <DependencySummary model={model()} taskId={props.task.id} />
        <SecretCheckSummary model={model()} taskId={props.task.id} />
        {SECTIONS.map(({ key, title }) => (
          <Show when={sectionOf(key)}>
            {(section) => {
              // Conflicts have no group control, for the reason the row has no checkbox: unticking it
              // would have to mean "un-resolve", which git does not offer.
              const staging = key !== 'conflicted'
              const state = () => stagedState(section().rows)
              // No fold when the grouping is none. One run of rows needs no header to tell it from
              // the run above, and the control over all of it is the header's Stage all button.
              return title === null ? (
                <SectionRows section={section()} staging={staging} />
              ) : (
                <Fold
                  label={title}
                  count={section().rows.length}
                  contentIndent="none"
                  persistKey={`changes.${key}`}
                  defaultOpen
                  actions={
                    <Show when={staging}>
                      <Checkbox
                        size="sm"
                        ariaLabel={`Stage all ${title.toLowerCase()} files`}
                        title={
                          state() === 'all'
                            ? `Unstage all ${title.toLowerCase()} files`
                            : `Stage all ${title.toLowerCase()} files`
                        }
                        checked={state() === 'all'}
                        indeterminate={state() === 'some'}
                        onChange={(checked) => setStaged(section().rows, checked)}
                      />
                    </Show>
                  }
                >
                  <SectionRows section={section()} staging={staging} />
                </Fold>
              )
            }}
          </Show>
        ))}
        <Show when={model().loaded() && !model().sections().length}>
          <EmptyState align="start" size="sm">
            No changes
          </EmptyState>
        </Show>
      </Stack>
    </Show>
  )
}

// The footer, top to bottom: the operation banner, the branch bar, the refusal, the commit editor,
// and the row of buttons under it. That is the order things happen in — see where you are, read what
// went wrong, land the commit — and the reason the bar is drawn above the editor rather than beside
// the commit button.
//
// The editor is always drawn on a git tree: with nothing staged the button reads Commit tracked and
// commits every tracked change, which is the rule Zed follows.
export function ChangesFooter(props: { task: Task; model: ChangesModel }) {
  const model = () => props.model
  const [expanded, setExpanded] = createSignal(false)
  return (
    <Show when={model().isGit()}>
      <Stack gap="row">
        <RemoteBar model={model()} />
        <Show when={model().actionError()}>{(error) => <Alert>{error()}</Alert>}</Show>
        {/* Three rows, and no `grow`: the footer sizes to its contents, so a field asking to fill
            the space left over would be a field with none and collapse to nothing. The button beside
            it is how a long message gets room. */}
        <CommitField model={model()} rows={3} />
        <Toolbar variant="actions" size="sm">
          {/* At the left of the row, where Zed's is. Draws nothing until a model provider is
              connected. */}
          <GenerateButton model={model()} />
          <IconButton
            icon="square-pen"
            label="Expand the message"
            tip="Open a bigger editor"
            onPress={() => setExpanded(true)}
          />
          <Toolbar.Spacer />
          <Toolbar.Group joined>
            <Button
              size="sm"
              busy={model().committing()}
              disabled={!model().canCommit()}
              tip={commitButtonTip(model())}
              tipSub={gitCommitLine(model())}
              onPress={() => void model().commit()}
            >
              {commitButtonLabel(model())}
            </Button>
            <CommitOptionsMenu model={model()} />
          </Toolbar.Group>
        </Toolbar>
      </Stack>
      <Show when={expanded()}>
        <CommitModal model={model()} onDismiss={() => setExpanded(false)} />
      </Show>
    </Show>
  )
}

// The detail is never blank: a folder that is not Git and a clean tree each get the centred state.
// The clean check waits for the first status read, so a task that is loading does not flash it.
export function ChangesDiff(props: { task: Task; model: ChangesModel }) {
  const model = () => props.model
  return (
    <Show
      when={model().isGit()}
      fallback={
        <EmptyState title="Not a Git project">
          This folder isn't a Git repository, so there are no changes to show.
        </EmptyState>
      }
    >
      <Show
        when={!model().loaded() || model().sections().length}
        fallback={<EmptyState title="No changes">Everything is committed.</EmptyState>}
      >
        {/* Marks from other plugins land under the same lines this pane's own review notes do
            (docs/plugins/cooperative-extension-points.md § Cooperative extension points, the
            `annotation` kind). */}
        <DiffPane source={model().source} annotations={DIFF_LINE_POINT} />
      </Show>
    </Show>
  )
}

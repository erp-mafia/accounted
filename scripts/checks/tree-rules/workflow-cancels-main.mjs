import yaml from 'js-yaml'

/**
 * A workflow on main that a newer push cuts off half way.
 *
 * On a pull request only the newest commit counts, so cancelling the run
 * before it saves time. On main every commit is one that shipped: a run cut
 * off there leaves that commit unscanned, unpublished or half written.
 */

export default {
  rule: 'workflow-cancels-main',
  says: 'A workflow that runs on a push to main is never cancelled by the next push.',
  why: 'A push to main cancelled the security scan of the push before it, and the scan cut off half way switched its faster mode off for good.',
  fix: "Cancel on pull requests only: cancel-in-progress: ${{ github.event_name == 'pull_request' }}.",
  wants: (file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file),
  load(file, text) {
    const workflow = yaml.load(text)
    if (!onMain(workflow?.on)) return null
    const groups = [['the workflow', workflow.concurrency], ...Object.entries(workflow.jobs ?? {}).map(([name, job]) => [`job ${name}`, job?.concurrency])]
    const found = groups.filter(([, group]) => cancels(group)).map(([what]) => ({ what }))
    return found.length ? found : null
  },
  find: (files) => [...files].flatMap(([file, found]) => found.map((one) => ({ file, ...one }))),
}

/** Whether a run stops the one before it, always. A group of one run or one commit has none before it. */
function cancels(group) {
  if (!/^(?:\$\{\{\s*)?true(?:\s*\}\})?$/.test(String(group?.['cancel-in-progress']))) return false
  return !/github\.(?:run_id|run_number|sha)\b/.test(String(group.group))
}

/** Whether a push to main starts it: on push with no branches named, unless it is for tags alone. */
function onMain(on) {
  if (typeof on === 'string') return on === 'push'
  if (Array.isArray(on)) return on.includes('push')
  if (!on || !('push' in on)) return false
  const { branches, tags, 'branches-ignore': ignored } = on.push ?? {}
  const main = (list) => [list].flat().some((branch) => ['main', '*', '**'].includes(branch))
  if (ignored) return !main(ignored)
  return branches ? main(branches) : !tags
}

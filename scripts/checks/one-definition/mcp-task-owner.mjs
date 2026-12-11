const rule = {
  rule: 'mcp-task-owner',
  says: 'An MCP task is read or cancelled only by the connection that created it, while that connection still reaches the task\'s company: the person and the key that started it, within its pin or allowlist and a live membership there whose role may use the task\'s tool, and never once the task has expired.',
  home: 'src/extensions/general/mcp-server/tasks.ts: readOwnMcpTask, cancelOwnMcpTask',
  why: 'tasks/get and tasks/cancel looked a task up by its id and the person only, so another connection of the same person, one pinned to another company included, read or cancelled it, and a person who had left the company or a row past its expiry was still served.',
  match: [
    // A door reading or writing mcp_tasks itself: that is where a lookup by
    // id left out the key and the company. The home holds every task query.
    /\.from\(\s*['"`]mcp_tasks['"`]\s*\)/,
  ],
  sanctioned: ['extensions/general/mcp-server/tasks.ts'],
}

export default rule

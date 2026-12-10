const rule = {
  rule: 'mcp-task-owner',
  says: 'An MCP task is read or cancelled only by the connection that created it: the person and the key that started it, and under a pin or an allowlist only in a company the connection reaches.',
  home: 'src/extensions/general/mcp-server/tasks.ts: readOwnMcpTask, cancelOwnMcpTask',
  why: 'tasks/get and tasks/cancel looked a task up by its id and the person only, so another connection of the same person, one pinned to another company included, read or cancelled it.',
  match: [
    // A door reading or writing mcp_tasks itself: that is where a lookup by
    // id left out the key and the company. The home holds every task query.
    /\.from\(\s*['"`]mcp_tasks['"`]\s*\)/,
  ],
  sanctioned: ['extensions/general/mcp-server/tasks.ts'],
}

export default rule

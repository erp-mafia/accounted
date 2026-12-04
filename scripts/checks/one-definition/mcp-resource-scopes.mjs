export default {
  rule: 'mcp-resource-scopes',
  says: 'An MCP data resource is read only with the scope of every tool that reads what it shows, refused as that tool would be.',
  home: 'src/extensions/general/mcp-server/resources/index.ts: assertResourceScopes, over McpResource.tools through TOOL_SCOPE_MAP',
  why: 'resources/read checked no scope, so a key with only the invoice scopes read the verifikat and bank rows of Accounted://recent-activity.',
  match: [
    // A resource deciding by the key's scopes itself.
    /\bhasScope\(/,
    /\bscopes\.includes\(/,
  ],
  sanctioned: ['extensions/general/mcp-server/resources/index.ts'],
  allowed: {
    'extensions/general/mcp-server/resources/capabilities.ts': 'reports which tools the key may call; it refuses nothing.',
  },
  scan: ['extensions/general/mcp-server/resources/'],
}

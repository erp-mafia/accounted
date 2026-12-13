import type { ComponentType } from 'react'
import { WORKSPACES } from './_generated/workspace-map'

export interface WorkspaceComponentProps {
  userId: string
}

/**
 * The component of an extension's workspace page. Client code only: a server
 * module that reaches WORKSPACES makes every workspace part of its page's
 * first load, however lazily the map imports them (workspace-map.test.ts).
 * Whether an extension has a workspace is ExtensionDefinition.hasWorkspace.
 */
export function getWorkspaceComponent(
  sector: string,
  slug: string
): ComponentType<WorkspaceComponentProps> | null {
  return WORKSPACES[`${sector}/${slug}`] ?? null
}

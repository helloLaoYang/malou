/** Documented `turn/start` sandboxPolicy. `networkAccess` stays a boolean for workspaceWrite. */
export interface WorkspaceWritePolicy {
  type: "workspaceWrite";
  writableRoots: string[];
  networkAccess: true;
}

export function workspaceWritePolicy(allowedRoot: string): WorkspaceWritePolicy {
  return {
    type: "workspaceWrite",
    writableRoots: [allowedRoot],
    networkAccess: true,
  };
}

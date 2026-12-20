import { IRemoteConnector, RemoteNode } from "../types";
import {
  dirname,
  isPermissionDeniedError,
  joinPath,
  resolveTrashPath,
} from "../utils";

export interface TrashMovedItem {
  connector: IRemoteConnector;
  node: RemoteNode;
  trashPath: string;
}

export interface TrashMoveResult {
  movedItems: TrashMovedItem[];
  permanentlyDeletedNodes: RemoteNode[];
  cancelled: boolean;
}

export class TrashManager {
  private lastTrashTimestamp = 0;
  private lastDeleteAt: number | undefined;
  private readonly trashRoots = new Map<
    string,
    { connector: IRemoteConnector; roots: Set<string> }
  >();

  async moveItemsToTrash(
    nodes: RemoteNode[],
    resolveConnector: (node: RemoteNode) => Promise<IRemoteConnector>,
    confirmPermanentDelete?: (nodes: RemoteNode[]) => Promise<boolean>,
  ): Promise<TrashMoveResult> {
    const items = nodes.filter((node) =>
      ["file", "directory"].includes(node.type),
    );
    if (items.length === 0) {
      return {
        movedItems: [],
        permanentlyDeletedNodes: [],
        cancelled: false,
      };
    }

    const currentDeleteAt = Date.now();
    if (this.shouldCleanupTrash(currentDeleteAt)) {
      await this.cleanupTrashRoots();
    }
    this.lastDeleteAt = currentDeleteAt;

    const roots = items.filter(
      (node) =>
        !items.some(
          (parent) =>
            parent !== node &&
            parent.connectionId === node.connectionId &&
            node.path.startsWith(
              parent.path.endsWith("/") ? parent.path : `${parent.path}/`,
            ),
        ),
    );

    const connectors = new Map<string, IRemoteConnector>();
    const trashRoots = new Map<string, string>();
    for (const node of roots) {
      const connector = await resolveConnector(node);
      connectors.set(node.connectionId, connector);
      if (!trashRoots.has(node.connectionId)) {
        const temporaryDirectory = await connector.getTemporaryDirectory();
        if (!temporaryDirectory) {
          throw new Error(
            `The temporary directory for connection "${node.connectionId}" is unavailable.`,
          );
        }
        trashRoots.set(
          node.connectionId,
          joinPath(temporaryDirectory, "remote-file-manager-trash"),
        );
      }
    }

    const movedItems: TrashMovedItem[] = [];
    const permissionDeniedItems: {
      connector: IRemoteConnector;
      node: RemoteNode;
      error: unknown;
    }[] = [];
    for (const node of roots) {
      const connector = connectors.get(node.connectionId);
      if (!connector) {
        continue;
      }

      this.lastTrashTimestamp = Math.max(
        Date.now(),
        this.lastTrashTimestamp + 1,
      );
      const trashRoot = trashRoots.get(node.connectionId);
      if (!trashRoot) {
        continue;
      }
      const trashPath = resolveTrashPath(
        node.path,
        this.lastTrashTimestamp,
        trashRoot,
      );
      try {
        await connector.movePath(node.path, trashPath);
        movedItems.push({ connector, node, trashPath });
        this.recordTrashRoot(node.connectionId, connector, trashRoot);
      } catch (error) {
        if (!isPermissionDeniedError(error)) {
          throw error;
        }
        permissionDeniedItems.push({ connector, node, error });
      }
    }

    const permanentlyDeletedNodes: RemoteNode[] = [];
    let cancelled = false;
    if (permissionDeniedItems.length > 0) {
      if (!confirmPermanentDelete) {
        throw permissionDeniedItems[0].error;
      }
      if (
        await confirmPermanentDelete(
          permissionDeniedItems.map(({ node }) => node),
        )
      ) {
        for (const { connector, node } of permissionDeniedItems) {
          await connector.deletePath(node.path);
          permanentlyDeletedNodes.push(node);
        }
      } else {
        cancelled = true;
      }
    }

    return { movedItems, permanentlyDeletedNodes, cancelled };
  }

  async restoreItems(items: TrashMovedItem[]): Promise<void> {
    for (const item of items) {
      await item.connector.movePath(item.trashPath, item.node.path);
      await item.connector.deletePath(dirname(item.trashPath));
    }
  }

  async purgeItems(items: TrashMovedItem[]): Promise<void> {
    for (const item of items) {
      await item.connector.deletePath(dirname(item.trashPath));
    }
  }

  private shouldCleanupTrash(currentDeleteAt: number): boolean {
    return (
      this.lastDeleteAt !== undefined &&
      currentDeleteAt - this.lastDeleteAt > 180_000
    );
  }

  private async cleanupTrashRoots(): Promise<void> {
    for (const { connector, roots } of this.trashRoots.values()) {
      for (const root of roots) {
        await connector.deletePath(root);
      }
    }
    this.trashRoots.clear();
  }

  private recordTrashRoot(
    connectionId: string,
    connector: IRemoteConnector,
    root: string,
  ): void {
    let entry = this.trashRoots.get(connectionId);
    if (!entry) {
      entry = { connector, roots: new Set() };
      this.trashRoots.set(connectionId, entry);
    }
    entry.roots.add(root);
  }
}

import { useState, useCallback } from "react";
import { FolderOpen, RefreshCw, File, FolderPlus, Pencil, Trash2, Copy, Plus } from "lucide-react";
import { createLogger } from "../../../shared/lib/logger";
import type { TreeNode, EditingNode } from "../../types";
import type { DropEntry } from "../../utils/drop-handler";
import { readDropItems } from "../../utils/drop-handler";
import { TreeNodeItem } from "./TreeNodeItem";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import { ConfirmDialog } from "./ConfirmDialog";
import { InlineInput } from "./InlineInput";
import { useCopyFeedback } from "../primitives";

interface ExplorerSidebarProps {
  treeNodes: TreeNode[];
  currentPath: string;
  selectedPath: string | null;
  editingNode: EditingNode | null;
  onRefresh: () => void;
  onToggle: (path: string) => void;
  onOpenFile: (node: TreeNode) => void;
  onCreateFile: (dirPath: string, name: string) => Promise<string | null>;
  onCreateDir: (dirPath: string, name: string) => Promise<void>;
  onRenameNode: (oldPath: string, newName: string) => Promise<void>;
  onDeleteNode: (path: string) => Promise<void>;
  onStartEditing: (path: string, type: EditingNode["type"]) => void;
  onCancelEditing: () => void;
  onImportFiles: (entries: DropEntry[], destDir: string) => Promise<number>;
  hideOuterShell?: boolean;
}

interface ContextMenuState {
  x: number;
  y: number;
  node: TreeNode | null;
}

const logger = createLogger("file");

export function ExplorerSidebar({
  treeNodes,
  currentPath,
  selectedPath,
  editingNode,
  onRefresh,
  onToggle,
  onOpenFile,
  onCreateFile,
  onCreateDir,
  onRenameNode,
  onDeleteNode,
  onStartEditing,
  onCancelEditing,
  onImportFiles,
  hideOuterShell,
}: ExplorerSidebarProps) {
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [pendingDelete, setPendingDelete] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const copyWithFeedback = useCopyFeedback();

  const handleContextMenu = useCallback((e: React.MouseEvent, node: TreeNode | null) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, node });
  }, []);

  const handleBlankContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setContextMenu({ x: e.clientX, y: e.clientY, node: null });
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOver(true);
  }, []);

  const handleDragLeave = useCallback(() => {
    setIsDragOver(false);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragOver(false);
      const entries = await readDropItems(e.dataTransfer);
      if (entries.length > 0) {
        try {
          await onImportFiles(entries, currentPath);
        } catch (e) {
          logger.warn("Failed to import dropped files", { error: String(e) });
        }
      }
    },
    [onImportFiles, currentPath],
  );

  const buildMenuItems = useCallback((): MenuItem[] => {
    if (!contextMenu) return [];
    const node = contextMenu.node;

    if (!node) {
      // Blank area — root context menu
      return [
        {
          label: "New File",
          icon: <File className="w-3 h-3" />,
          onClick: () => onStartEditing(currentPath, "newFile"),
        },
        {
          label: "New Folder",
          icon: <FolderPlus className="w-3 h-3" />,
          onClick: () => onStartEditing(currentPath, "newDir"),
        },
        {
          label: "Refresh",
          icon: <RefreshCw className="w-3 h-3" />,
          onClick: onRefresh,
          divider: true,
        },
      ];
    }

    const items: MenuItem[] = [];
    if (node.type === "directory") {
      items.push(
        {
          label: "New File",
          icon: <File className="w-3 h-3" />,
          onClick: () => {
            if (!node.expanded) onToggle(node.path);
            onStartEditing(node.path, "newFile");
          },
        },
        {
          label: "New Folder",
          icon: <FolderPlus className="w-3 h-3" />,
          onClick: () => {
            if (!node.expanded) onToggle(node.path);
            onStartEditing(node.path, "newDir");
          },
        },
      );
    }
    items.push(
      {
        label: "Rename",
        icon: <Pencil className="w-3 h-3" />,
        onClick: () => onStartEditing(node.path, "rename"),
        divider: items.length > 0,
      },
      {
        label: "Delete",
        icon: <Trash2 className="w-3 h-3" />,
        onClick: () => setPendingDelete(node.path),
        danger: true,
      },
      {
        label: "Copy Path",
        icon: <Copy className="w-3 h-3" />,
        onClick: () => copyWithFeedback(node.path),
      },
    );
    return items;
  }, [contextMenu, copyWithFeedback, currentPath, onRefresh, onStartEditing, onToggle]);

  const handleSubmitEdit = useCallback(
    async (value: string) => {
      if (!editingNode) return;
      if (editingNode.type === "rename") {
        onRenameNode(editingNode.path, value);
      } else if (editingNode.type === "newFile") {
        await onCreateFile(editingNode.path, value);
      } else if (editingNode.type === "newDir") {
        onCreateDir(editingNode.path, value);
      }
    },
    [editingNode, onRenameNode, onCreateFile, onCreateDir],
  );

  // Is root-level editing?
  const isRootEditing =
    editingNode &&
    editingNode.path === currentPath &&
    (editingNode.type === "newFile" || editingNode.type === "newDir");

  // 原型 v7 的 .note 行：文件夹图标 + 项目名（全路径放 title），右边新建 / 刷新；没有大写的 EXPLORER 标签和分割线（第 4 期 K5）
  const projectLabel = currentPath ? currentPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || currentPath : "";
  const header = (
    <div className="flex items-center gap-1.5 px-1.5 pb-1 pt-0.5 text-xs text-text-tertiary">
      <FolderOpen className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1 truncate" title={currentPath}>
        {projectLabel || "Explorer"}
      </span>
      <div className="flex shrink-0 items-center gap-0.5">
        <button
          onClick={() => onStartEditing(currentPath, "newFile")}
          className="p-0.5 rounded hover:bg-surface-hover dark:hover:bg-surface-hover text-text-tertiary hover:text-text-primary dark:hover:text-text-primary transition-colors"
          title="New File"
        >
          <Plus className="w-3.5 h-3.5" />
        </button>
        <button
          onClick={onRefresh}
          className="p-0.5 rounded hover:bg-surface-hover dark:hover:bg-surface-hover text-text-tertiary hover:text-text-primary dark:hover:text-text-primary transition-colors"
          title="Refresh"
        >
          <RefreshCw className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );

  const content = (
    <>
      {header}
      <div className="flex-1 overflow-hidden flex flex-col">
        <div
          className={`flex-1 overflow-y-auto p-1 transition-colors ${
            isDragOver
              ? "bg-accent/10 ring-1 ring-inset ring-accent/50"
              : ""
          }`}
          onContextMenu={handleBlankContextMenu}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          {treeNodes.length === 0 ? (
            <div className="text-text-tertiary text-xs text-center py-4">
              Enter path and click refresh
            </div>
          ) : (
            <ul className="space-y-0.5">
              {treeNodes.map((node) => (
                <TreeNodeItem
                  key={node.path}
                  node={node}
                  depth={0}
                  selectedPath={selectedPath}
                  editingNode={editingNode}
                  onToggle={onToggle}
                  onOpenFile={onOpenFile}
                  onContextMenu={handleContextMenu}
                  onSubmitEdit={handleSubmitEdit}
                  onCancelEdit={onCancelEditing}
                />
              ))}
              {isRootEditing && (
                <InlineInput depth={0} onSubmit={handleSubmitEdit} onCancel={onCancelEditing} />
              )}
            </ul>
          )}
        </div>
      </div>

      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={buildMenuItems()}
          onClose={() => setContextMenu(null)}
        />
      )}

      {pendingDelete && (
        <ConfirmDialog
          title="Confirm Delete"
          message={`Are you sure you want to delete "${pendingDelete.split("/").pop()}"? This action cannot be undone.`}
          onConfirm={() => {
            onDeleteNode(pendingDelete);
            setPendingDelete(null);
          }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </>
  );

  if (hideOuterShell) {
    return <div className="flex flex-col flex-1 overflow-hidden">{content}</div>;
  }

  return (
    <div data-testid="explorer-sidebar" className="flex h-full min-h-0 w-full flex-col">
      {content}
    </div>
  );
}

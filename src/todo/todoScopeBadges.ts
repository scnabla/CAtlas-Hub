import * as vscode from 'vscode';
import { getUriComparisonKey } from '../shared/uri';
import { TodoIndex } from './todoIndex';
import { TodoIndexScope } from './todoIndexScope';

export class TodoScopeBadges implements vscode.FileDecorationProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri | vscode.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.changed.event;
  private readonly tags = new Map<string, Set<string>>();
  private version = -1;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly scope: TodoIndexScope, private readonly index: TodoIndex,
    private readonly workspaceView: () => boolean) {}

  refresh(): void {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tags.clear();
      this.version = -1;
      this.changed.fire(undefined);
    }, 120);
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    const membership = this.scope.describe(uri);
    if (!membership) return undefined;
    if (this.workspaceView() && this.version !== this.index.version) {
      this.tags.clear();
      for (const entry of this.index.values()) {
        let item = vscode.Uri.parse(entry.uri);
        const root = vscode.workspace.getWorkspaceFolder(item)?.uri;
        if (!root || !this.scope.isConfigured(item) || !this.scope.includes(item)) continue;
        const types = new Set(entry.matches.map(match => match.tag));
        const rootKey = getUriComparisonKey(root);
        for (;;) {
          const id = getUriComparisonKey(item);
          const tags = this.tags.get(id) ?? new Set<string>();
          for (const type of types) tags.add(type);
          this.tags.set(id, tags);
          if (id === rootKey) break;
          const parent = vscode.Uri.joinPath(item, '..');
          if (parent.path === item.path) break;
          item = parent;
        }
      }
      this.version = this.index.version;
    }
    const types = this.workspaceView() ? this.tags.get(getUriComparisonKey(uri)) : undefined;
    return new vscode.FileDecoration('T', types?.size ? membership + ' · ' + [...types].sort().join('、') : membership);
  }

  dispose(): void { clearTimeout(this.timer); this.tags.clear(); this.changed.dispose(); }
}

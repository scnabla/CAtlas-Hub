import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { getUriComparisonKey, getWorkspaceRelativePath } from '../shared/uri';

export const TODO_SCOPE_NAME = 'catlas-todo-scope.json';
const configPath = '.vscode/' + TODO_SCOPE_NAME;
type Paths = { folders: string[]; files: string[] };
const emptyPaths = (): Paths => ({ folders: [], files: [] });

function key(root: vscode.Uri, path: string): string {
  return root.scheme === 'file' && process.platform === 'win32' ? path.toLowerCase() : path;
}

function validPath(path: unknown, folder: boolean): path is string {
  return typeof path === 'string' && ((folder && path === '.') ||
    (!/^[a-z]:/i.test(path) && !/[\\\0]/.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')));
}

async function readPaths(root: vscode.Uri): Promise<Paths | undefined> {
  let bytes: Uint8Array;
  try { bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, configPath)); }
  catch (error) {
    if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') return undefined;
    throw error;
  }
  const paths: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!paths || typeof paths !== 'object' || !('files' in paths) || !('folders' in paths)
      || !Array.isArray(paths.files) || !Array.isArray(paths.folders)
      || !paths.files.every(p => validPath(p, false)) || !paths.folders.every(p => validPath(p, true))) {
    throw new Error('files 和 folders 必须是项目相对路径数组。');
  }
  return { folders: paths.folders, files: paths.files };
}

function hasParentFolder(path: string, folders: ReadonlyMap<string, string>): boolean {
  for (const parent of ancestors(path)) if (folders.has(parent)) return true;
  return false;
}

function pathUnion(root: vscode.Uri, paths: Paths): Paths {
  const folders = new Map(paths.folders.map(p => [key(root, p), p]));
  const files = new Map(paths.files.map(p => [key(root, p), p]));
  for (const name of files.keys()) {
    if (folders.has(name) || hasParentFolder(name, folders)) files.delete(name);
  }
  for (const name of folders.keys()) {
    if (hasParentFolder(name, folders)) folders.delete(name);
  }
  return { folders: [...folders.values()].sort(), files: [...files.values()].sort() };
}

class RootScope {
  readonly files: Set<string>;
  readonly folders: Map<string, string>;
  readonly parents = new Set<string>();

  constructor(readonly root: vscode.Uri, readonly paths: Paths) {
    this.files = new Set(paths.files.map(p => key(root, p)));
    this.folders = new Map(paths.folders.map(p => [key(root, p), p]));
    for (const path of [...this.files, ...this.folders.keys()]) {
      for (const parent of ancestors(path)) this.parents.add(parent);
    }
  }

  source(path: string): string | undefined {
    const name = key(this.root, path);
    if (this.files.has(name) || this.folders.has(name)) return path;
    for (const parent of ancestors(name)) {
      const folder = this.folders.get(parent);
      if (folder !== undefined) return folder;
    }
    return undefined;
  }
}

function* ancestors(path: string): Generator<string> {
  while (path !== '.') {
    const slash = path.lastIndexOf('/');
    path = slash < 0 ? '.' : path.slice(0, slash);
    yield path;
  }
}

export class TodoIndexScope implements vscode.Disposable {
  private readonly roots = new Map<string, RootScope>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly watcher = vscode.workspace.createFileSystemWatcher('**/' + configPath);
  private readonly listeners: vscode.Disposable[];
  private queue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly output: vscode.OutputChannel) {
    const reload = () => { void this.reload().catch(e => this.output.appendLine(String(e))); };
    const configChanged = (uri: vscode.Uri) => {
      const folder = vscode.workspace.getWorkspaceFolder(uri);
      if (folder && getUriComparisonKey(uri) === getUriComparisonKey(vscode.Uri.joinPath(folder.uri, configPath))) reload();
    };
    this.listeners = [this.watcher.onDidCreate(configChanged), this.watcher.onDidChange(configChanged),
      this.watcher.onDidDelete(configChanged), vscode.workspace.onDidChangeWorkspaceFolders(reload),
      vscode.workspace.onDidSaveTextDocument(document => {
        if (document.uri.path.endsWith('/' + TODO_SCOPE_NAME)) configChanged(document.uri);
      })];
  }

  private serial<T>(action: () => Promise<T>): Promise<T> {
    const result = this.queue.then(action);
    this.queue = result.then(() => {}, () => {});
    return result;
  }

  reload(): Promise<void> {
    return this.serial(async () => {
      if (this.disposed) return;
      const next = new Map<string, RootScope>();
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const id = folder.uri.toString();
        try {
          const paths = await readPaths(folder.uri);
          if (paths) next.set(id, new RootScope(folder.uri, pathUnion(folder.uri, paths)));
        } catch (error) {
          this.output.appendLine('无法读取 ' + vscode.Uri.joinPath(folder.uri, configPath).fsPath + '：' + String(error));
          next.set(id, this.roots.get(id) ?? new RootScope(folder.uri, emptyPaths()));
        }
      }
      if (this.disposed || (this.roots.size === next.size && [...next].every(([id, scope]) =>
        JSON.stringify(scope.paths) === JSON.stringify(this.roots.get(id)?.paths)))) return;
      this.roots.clear();
      for (const [id, scope] of next) this.roots.set(id, scope);
      this.changed.fire();
    });
  }

  private location(uri: vscode.Uri) {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    if (!folder) return undefined;
    const path = getUriComparisonKey(uri) === getUriComparisonKey(folder.uri) ? '.' : getWorkspaceRelativePath(folder, uri);
    return path === undefined ? undefined : { folder, path, scope: this.roots.get(folder.uri.toString()) };
  }

  includes(uri: vscode.Uri): boolean {
    const loc = this.location(uri);
    return loc?.scope?.source(loc.path) !== undefined;
  }

  describe(uri: vscode.Uri): string | undefined {
    const loc = this.location(uri);
    if (!loc?.scope) return undefined;
    const source = loc.scope.source(loc.path);
    if (source === loc.path) return '已加入 TODO 索引范围';
    if (source !== undefined) return 'TODO 索引范围来自 ' + source + '/';
    if (loc.scope.parents.has(key(loc.folder.uri, loc.path))) return '包含已加入 TODO 索引的路径';
    return undefined;
  }

  get configured(): boolean { return this.roots.size > 0; }

  isConfigured(uri: vscode.Uri): boolean {
    const folder = vscode.workspace.getWorkspaceFolder(uri);
    return !!folder && this.roots.has(folder.uri.toString());
  }

  explicitFiles(): string[] {
    return [...this.roots.values()].flatMap(({ root, paths }) =>
      paths.files.map(path => vscode.Uri.joinPath(root, path).toString()));
  }

  async edit(uris: readonly vscode.Uri[], action: 'add' | 'remove' | 'includeMarkedFile'): Promise<vscode.Uri[]> {
    const coveredFiles: vscode.Uri[] = [];
    try {
      await this.serial(async () => {
        const groups = new Map<vscode.WorkspaceFolder, { uri: vscode.Uri; path: string }[]>();
        for (const uri of uris) {
          const loc = this.location(uri);
          if (!loc || !validPath(loc.path, true)) throw new Error('请选择工作区内的文件或文件夹。');
          const items = groups.get(loc.folder) ?? [];
          items.push({ uri, path: loc.path });
          groups.set(loc.folder, items);
        }
        for (const [folder, items] of groups) {
          const root = folder.uri;
          const config = vscode.Uri.joinPath(root, configPath);
          const previous = await readPaths(root);
          const paths = previous ? pathUnion(root, previous) : emptyPaths();
          const files = new Map(paths.files.map(p => [key(root, p), p]));
          const folders = new Map(paths.folders.map(p => [key(root, p), p]));
          const selectedFiles: typeof items = [];
          for (const item of items) {
            const name = key(root, item.path);
            if (action === 'remove') { files.delete(name); folders.delete(name); continue; }
            if (action === 'includeMarkedFile') {
              if (!files.has(name)) files.set(name, item.path);
              continue;
            }
            const stat = await vscode.workspace.fs.stat(item.uri);
            const isFolder = (stat.type & vscode.FileType.Directory) !== 0;
            if (!isFolder) selectedFiles.push(item);
            (isFolder ? files : folders).delete(name);
            (isFolder ? folders : files).set(name, item.path);
          }
          const next = pathUnion(root, { folders: [...folders.values()], files: [...files.values()] });
          for (const item of selectedFiles) {
            if (hasParentFolder(key(root, item.path), folders)) coveredFiles.push(item.uri);
          }
          if (JSON.stringify(previous ?? emptyPaths()) === JSON.stringify(next)) continue;
          if (vscode.workspace.textDocuments.some(d => d.isDirty && getUriComparisonKey(d.uri) === getUriComparisonKey(config))) {
            throw new Error('请先保存范围文件中的修改。');
          }
          await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(root, '.vscode'));
          const temp = vscode.Uri.joinPath(root, '.vscode', TODO_SCOPE_NAME + '.' + randomUUID() + '.tmp');
          try {
            await vscode.workspace.fs.writeFile(temp, Buffer.from(JSON.stringify(next, null, 2) + '\n'));
            if (JSON.stringify(await readPaths(root)) !== JSON.stringify(previous)) throw new Error('范围文件已变更，请重试。');
            await vscode.workspace.fs.rename(temp, config, { overwrite: previous !== undefined });
          } finally {
            await vscode.workspace.fs.delete(temp).then(undefined, () => {});
          }
        }
      });
    } finally { await this.reload(); }
    return coveredFiles;
  }

  dispose(): void {
    this.disposed = true;
    for (const listener of this.listeners) listener.dispose();
    this.watcher.dispose();
    this.changed.dispose();
  }
}

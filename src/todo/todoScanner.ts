import { getPersonalConfiguration } from '../configuration/personalConfiguration';
import * as vscode from 'vscode';
import type { TodoIndexScope } from './todoIndexScope';
import { TodoIndex } from './todoIndex';
import { parseTodoText } from './todoParser';
import { inferTodoLanguageId } from './todoCommentSyntax';
import { isTodoMetadataPath } from './todoScanPlan';
import { TodoScanBackend } from './todoSearchBackend';
import { createTodoParseOptionsForPath, getTodoSettings } from './todoSettings';
import { runTodoScanEngine, TODO_SCAN_CONCURRENCY, TODO_SCAN_MAX_RESULTS } from './todoScanEngine';
import { isMyTodoOwner } from './todoOwner';
import { TodoMatch } from './todoTypes';
import { todoCacheSignature } from './todoCacheInventory';
import { decodeTodoCache, encodeTodoCache, sameTodoFileStamp, TODO_CACHE_KEY, TODO_CACHE_MAX_AGE, TODO_CACHE_MAX_FILES, TodoCachedFile, TodoDiskCache } from './todoPersistentCache';

import { MAX_TODO_FILE_BYTES as MAX_FILE_BYTES, todoDocumentText } from './todoDocumentText';
const PROGRESS_INTERVAL_MS = 150;
const TRACKED_FILES_KEY = 'projectManager.todo.trackedFiles.v1';

export interface TodoScanSummary {
  readonly files: number;
  readonly candidateFiles: number;
  readonly discoveredFiles: number;
  readonly skippedFiles: number;
  readonly results: number;
  readonly truncated: boolean;
  readonly cancelled: boolean;
  readonly phase: 'openFiles' | 'discovering' | 'scanning' | 'complete' | 'failed';
  readonly backend: TodoScanBackend;
  readonly limit?: 'results';
  readonly error?: string;
  readonly stale?: boolean;
  readonly updateKind?: 'full' | 'incremental';
  readonly reusedFiles?: number;
  readonly readFiles?: number;
  /** 按单文件大小策略跳过，不等同于读取失败。 */
  readonly oversizedFiles?: number;
}

interface TodoTextDecodeResult {
  readonly text: string;
  readonly encoding: string;
  readonly fallback: boolean;
}

export class TodoScanner {
  private revision = 0;
  private diskCache: TodoDiskCache | undefined;
  private readonly invalidatedFiles = new Set<string>();

  private readonly tracked = new Map<string, string>();
  private saveTimer: ReturnType<typeof setTimeout> | undefined;

  public constructor(
    public readonly index: TodoIndex,
    private readonly output: vscode.OutputChannel,
    private readonly storage?: vscode.Memento,
    private readonly filesApi: Pick<vscode.FileSystem, 'stat' | 'readFile'> = vscode.workspace.fs,
    private readonly scope?: TodoIndexScope,
  ) {}

  private allowedUri(value: string): boolean {
    try {
      const uri = vscode.Uri.parse(value, true);
      return !uri.query && !uri.fragment && !uri.path.split('/').some(part => part === '..' || part === '.')
        && !isTodoMetadataPath(uri.path) && vscode.workspace.getWorkspaceFolder(uri) !== undefined;
    } catch { return false; }
  }

  public accepts(uri: vscode.Uri, languageId?: string): boolean {
    return this.language(uri, languageId) !== undefined || this.probeScript(uri);
  }

  private probeScript(uri: vscode.Uri): boolean {
    return !!this.scope?.isConfigured(uri) && this.scope.includes(uri)
      && !isTodoMetadataPath(uri.path) && /^[^.]+$/.test(uri.path.split('/').pop() ?? '');
  }

  private scriptLanguage(text: string | undefined): string | undefined {
    const first = text?.slice(0, 256).split(/[\r\n]/, 1)[0];
    const match = first && /^#!\s*(?:\S*\/env\s+(?:-S\s+)?)?(?:[^\s]*\/)?(bash|sh|dash|ksh|zsh|python(?:[23](?:\.\d+)?)?|ruby)(?:\s|$)/.exec(first);
    if (!match) return undefined;
    return match[1]!.startsWith('python') ? 'python' : match[1] === 'ruby' ? 'ruby' : 'shellscript';
  }

  private language(uri: vscode.Uri, languageId?: string): string | undefined {
    return inferTodoLanguageId(uri.path, languageId ?? this.tracked.get(uri.toString()));
  }

  private remember(uri: vscode.Uri, languageId: string | undefined, marked: boolean): void {
    if (!languageId || !this.allowedUri(uri.toString())) return;
    if (!marked && inferTodoLanguageId(uri.path) !== undefined) return;
    const key = uri.toString();
    if (this.tracked.get(key) === languageId || (!this.tracked.has(key) && this.tracked.size >= TODO_CACHE_MAX_FILES)) return;
    this.tracked.set(key, languageId);
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (!this.storage || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => { void this.flushTrackedFiles(); }, 120);
  }

  public async flushTrackedFiles(): Promise<void> {
    if (this.saveTimer === undefined) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    try { await this.storage?.update(TRACKED_FILES_KEY, [...this.tracked]); }
    catch { this.output.appendLine('TODO 文件路径保存失败。'); }
  }

  public restoreCache(): boolean {
    const rows: unknown = this.storage?.get(TRACKED_FILES_KEY);
    if (Array.isArray(rows) && rows.length <= TODO_CACHE_MAX_FILES) {
      for (const row of rows) {
        if (!Array.isArray(row) || row.length !== 2) continue;
        const [key, language] = row;
        if (typeof key === 'string' && key.length <= 8192 && typeof language === 'string'
          && this.allowedUri(key) && this.accepts(vscode.Uri.parse(key), language) && !this.tracked.has(key)) {
          this.tracked.set(key, language);
        }
      }
    }
    const settings = getTodoSettings();
    if (!settings.enabled || (!settings.showProjectMarkers && settings.ownerIdentities.length === 0)) return false;
    const signature = todoCacheSignature();
    this.diskCache = decodeTodoCache(this.storage?.get(TODO_CACHE_KEY), signature, key => this.allowedUri(key));
    if (this.diskCache === undefined) return false;
    const restored = new TodoIndex();
    for (const file of this.diskCache.files) {
      const uri = vscode.Uri.parse(file.uri);
      if (this.scope && !this.scope.includes(uri)) continue;
      if (!file.matches.length || !this.accepts(uri) || (Array.isArray(rows) && !this.tracked.has(file.uri))) continue;
      this.remember(uri, this.language(uri), true);
      restored.replace(file.uri, file.matches, 0, vscode.workspace.asRelativePath(uri, false),
        vscode.workspace.getWorkspaceFolder(uri)?.uri.toString());
    }
    // 跨启动修订号归零；此前已收到的实时编辑保持优先，不能直接 restore 清空它们。
    this.index.reconcile(restored.snapshot(), 0);
    this.index.limitResults(settings.ownerIdentities);
    return true;
  }

  public invalidateCache(): void { this.diskCache = undefined; }

  private invalidateUri(uri: vscode.Uri): void {
    this.invalidatedFiles.add(uri.toString());
    if (this.invalidatedFiles.size > TODO_CACHE_MAX_FILES) {
      this.invalidatedFiles.clear();
      this.diskCache = undefined;
    }
  }

  private readonly pendingRevisions = new Set<number>();

  private async withRevision<T>(run: (revision: number) => Promise<T>): Promise<T> {
    const revision = ++this.revision;
    this.pendingRevisions.add(revision);
    try { return await run(revision); }
    finally {
      this.pendingRevisions.delete(revision);
      this.index.pruneEmptyRevisions(this.pendingRevisions.values().next().value ?? this.revision);
    }
  }

  public async updateWorkspace(token: vscode.CancellationToken, onProgress?: (summary: TodoScanSummary) => void): Promise<TodoScanSummary> {
    return this.withRevision(revision => this.refreshKnownFiles(revision, token, false, onProgress));
  }

  public scanWorkspace(token: vscode.CancellationToken, onProgress?: (summary: TodoScanSummary) => void): Promise<TodoScanSummary> {
    return this.withRevision(revision => this.refreshKnownFiles(revision, token, true, onProgress));
  }

  private async refreshKnownFiles(revision: number, token: vscode.CancellationToken, force: boolean,
    onProgress?: (summary: TodoScanSummary) => void): Promise<TodoScanSummary> {
    const signature = todoCacheSignature();
    const cache = this.diskCache;
    const reuse = !force && cache?.signature === signature && Date.now() - cache.fullAt <= TODO_CACHE_MAX_AGE;
    const invalidated = new Set(this.invalidatedFiles);
    this.invalidatedFiles.clear();
    const settings = getTodoSettings();
    const base = { files: 0, candidateFiles: 0, discoveredFiles: 0, skippedFiles: 0,
      results: this.index.total, truncated: false, cancelled: false, backend: 'vscode' as const,
      updateKind: reuse ? 'incremental' as const : 'full' as const };
    const previous = new Map((reuse ? cache.files : []).map(file => [file.uri, file]));
    const next = new Map<string, TodoCachedFile>();
    const staging = new TodoIndex();
    let reusedFiles = 0;
    let readFiles = 0;
    let oversizedFiles = 0;
    let personal = 0;
    let project = 0;
    let limited = false;
    let incomplete = false;
    let lastProgress = 0;
    const openDocuments = this.openTabbedDocuments();
    const known = new Set([...(this.scope?.explicitFiles() ?? []), ...openDocuments.keys(),
      ...this.tracked.keys(), ...this.index.values().map(entry => entry.uri)]);
    const candidates = settings.enabled && (settings.showProjectMarkers || settings.ownerIdentities.length)
      ? [...known].filter(key => {
        if (!this.allowedUri(key)) return false;
        const uri = vscode.Uri.parse(key);
        return (!this.scope || this.scope.includes(uri)) && this.accepts(uri, openDocuments.get(key)?.languageId);
      })
      : [];
    const missing = new Set<string>();
    onProgress?.({ ...base, candidateFiles: candidates.length, phase: 'openFiles' });
    const progress = await runTodoScanEngine({
      items: candidates, concurrency: TODO_SCAN_CONCURRENCY, maxResults: TODO_SCAN_MAX_RESULTS * 2,
      isCancelled: () => token.isCancellationRequested,
      load: async (key) => {
        const uri = vscode.Uri.parse(key);
        const document = openDocuments.get(key);
        let stamp: vscode.FileStat | undefined;
        if (!document) {
          try { stamp = await this.filesApi.stat(uri); }
          catch (error) {
            if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error;
            missing.add(key);
            return [];
          }
          if ((stamp.type & vscode.FileType.File) === 0) { missing.add(key); return []; }
        }
        const old = previous.get(key);
        let matches: readonly TodoMatch[];
        // size 随缓存保存：这是按策略跳过，不是假定文件没有标记；缩小后会走正常读取。
        const liveText = document && todoDocumentText(document);
        if (document ? liveText === undefined : stamp && stamp.size > MAX_FILE_BYTES) {
          oversizedFiles += 1;
          if (stamp && !document) next.set(key, { uri: key, ...stamp, matches: [] });
          this.reportOversized(uri);
          if (oversizedFiles % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
          return [];
        } else if (!document && stamp && old && !invalidated.has(key) && !this.invalidatedFiles.has(key) && sameTodoFileStamp(old, stamp)) {
          matches = old.matches; reusedFiles += 1;
          next.set(key, old);
        } else {
          const text = document ? liveText : await this.readText(uri, stamp);
          const language = this.language(uri, document?.languageId) ?? (this.probeScript(uri) ? this.scriptLanguage(text) : undefined);
          const options = createTodoParseOptionsForPath(uri.path, settings, language);
          readFiles += 1;
          if (!options && this.probeScript(uri)) return [];
          if (text === undefined || !options) { incomplete = true; return undefined; }
          matches = parseTodoText(text, options, () => { limited = true; });
          if (!document && stamp) {
            const after = await this.filesApi.stat(uri);
            if (sameTodoFileStamp(stamp, after)) next.set(key, { uri: key, ...stamp, matches });
            else incomplete = true;
          }
        }
        if ((reusedFiles + readFiles) % 64 === 0) await new Promise((resolve) => setTimeout(resolve, 0));
        const accepted = matches.filter((match) => {
          const mine = isMyTodoOwner(match.owner, settings.ownerIdentities);
          if ((mine ? personal : project) >= TODO_SCAN_MAX_RESULTS) { limited = true; return false; }
          if (mine) personal += 1; else project += 1;
          return true;
        });
        const cached = next.get(key);
        if (cached && accepted.length !== matches.length) next.set(key, { ...cached, matches: accepted });
        return accepted;
      },
      commit: (key, matches) => {
        const uri = vscode.Uri.parse(key);
        staging.replace(key, matches, revision, vscode.workspace.asRelativePath(uri, false),
          vscode.workspace.getWorkspaceFolder(uri)?.uri.toString());
      },
      onSkipped: () => { incomplete = true; },
      onProgress: (p) => {
        if (Date.now() - lastProgress < PROGRESS_INTERVAL_MS) return;
        lastProgress = Date.now();
        onProgress?.({ ...base, ...p, candidateFiles: candidates.length, discoveredFiles: candidates.length,
          files: Math.max(0, p.files - oversizedFiles), skippedFiles: p.skippedFiles + oversizedFiles,
          phase: 'scanning', reusedFiles, readFiles, oversizedFiles });
      },
    });
    const cancelled = token.isCancellationRequested || progress.cancelled;
    const stale = incomplete || cancelled || signature !== todoCacheSignature();
    if (stale) this.diskCache = undefined;
    if (!stale) {
      this.index.reconcile(staging.snapshot(), revision);
      limited = this.index.limitResults(settings.ownerIdentities) || limited;
      for (const key of missing) {
        if (!this.invalidatedFiles.has(key) && this.tracked.delete(key)) this.scheduleSave();
      }
      for (const [key, doc] of openDocuments) {
        if ((!this.scope || this.scope.includes(doc.uri)) && !this.invalidatedFiles.has(key) && this.accepts(doc.uri, doc.languageId)) {
          this.remember(doc.uri, this.language(doc.uri, doc.languageId), !!this.index.get(key));
        }
      }
      await this.flushTrackedFiles();
      if (!limited && !progress.truncated) {
        const now = Date.now();
        await this.saveCache({ version: 1, signature, fullAt: reuse ? cache.fullAt : now, savedAt: now, files: [...next.values()] }, token);
      }
    }
    return { ...base, ...progress, phase: incomplete ? 'failed' : 'complete',
      files: Math.max(0, progress.files - oversizedFiles), skippedFiles: progress.skippedFiles + oversizedFiles, oversizedFiles,
      candidateFiles: candidates.length, discoveredFiles: candidates.length,
      results: this.countResults(), cancelled, stale, reusedFiles, readFiles,
      truncated: limited || progress.truncated,
      ...(limited || progress.truncated ? { limit: 'results' as const } : {}),
      ...(incomplete ? { error: '部分文件未能校验，已保留历史结果' } : {}) };
  }

  private async saveCache(cache: TodoDiskCache, token: vscode.CancellationToken): Promise<void> {
    if (token.isCancellationRequested || cache.signature !== todoCacheSignature()) return;
    // 打开的文件包括未保存内容，不作为下一次启动的磁盘依据。
    const open = new Set(vscode.workspace.textDocuments.filter((doc) => !doc.isClosed).map((doc) => doc.uri.toString()));
    const clean = { ...cache, files: cache.files.filter((file) => !open.has(file.uri) && !this.invalidatedFiles.has(file.uri)) };
    const encoded = encodeTodoCache(clean);
    if (!encoded || !decodeTodoCache(encoded, cache.signature, (value) => vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(value)) !== undefined)) {
      this.diskCache = undefined;
      this.output.appendLine('TODO 缓存超出安全范围，本次不持久化。');
      return;
    }
    this.diskCache = clean;
    try { await this.storage?.update(TODO_CACHE_KEY, encoded); }
    catch { this.output.appendLine('TODO 缓存保存失败，下次启动将重新校验。'); }
  }

  public scanDocument(document: vscode.TextDocument): boolean {
    this.invalidateUri(document.uri);
    const settings = getTodoSettings();
    if (!settings.enabled) {
      return this.index.removeAtRevision(document.uri.toString(), ++this.revision);
    }
    return this.replaceDocument(document, settings, ++this.revision);
  }

  public removeUri(uri: vscode.Uri): boolean {
    this.invalidateUri(uri);
    if (this.tracked.delete(uri.toString())) this.scheduleSave();
    const changed = this.index.removeAtRevision(uri.toString(), ++this.revision);
    this.index.pruneEmptyRevisions(this.pendingRevisions.values().next().value ?? this.revision);
    return changed;
  }

  public documentLanguage(document: vscode.TextDocument): string | undefined {
    return this.language(document.uri, document.languageId) ??
      (this.probeScript(document.uri) ? this.scriptLanguage(document.getText(new vscode.Range(0, 0, 0, 256))) : undefined);
  }

  private replaceDocument(
    document: vscode.TextDocument,
    settings: ReturnType<typeof getTodoSettings>,
    revision: number,
  ): boolean {
    const language = this.documentLanguage(document);
    const options = createTodoParseOptionsForPath(document.uri.path, settings, language);
    if (options === undefined) return this.index.removeAtRevision(document.uri.toString(), revision);
    const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
    const text = todoDocumentText(document);
    if (text === undefined) return this.index.removeAtRevision(document.uri.toString(), revision);
    const changed = this.index.replace(
      document.uri.toString(),
      parseTodoText(text, options),
      revision,
      workspace === undefined ? document.uri.path.split('/').pop() ?? document.uri.toString() : vscode.workspace.asRelativePath(document.uri, false),
      workspace?.uri.toString(),
    );
    this.remember(document.uri, language, !!this.index.get(document.uri.toString()));
    this.index.limitResults(settings.ownerIdentities);
    return changed;
  }

  public async scanCurrentFile(token: vscode.CancellationToken): Promise<TodoScanSummary> {
    const scanRevision = ++this.revision;
    const document = vscode.window.activeTextEditor?.document;
    if (document === undefined || token.isCancellationRequested) {
      if (!token.isCancellationRequested) this.index.reconcile({ entries: [], revisions: [] }, scanRevision);
      return {
        files: 0, candidateFiles: 0, discoveredFiles: 0, skippedFiles: 0, results: 0,
        truncated: false, cancelled: token.isCancellationRequested, phase: 'complete', backend: 'currentFile',
      };
    }
    const staging = new TodoIndex();
    const language = this.documentLanguage(document);
    const options = createTodoParseOptionsForPath(document.uri.path, undefined, language);
    const text = options && todoDocumentText(document);
    const oversized = !!options && text === undefined;
    let truncated = false;
    if (options && text !== undefined) {
      const workspace = vscode.workspace.getWorkspaceFolder(document.uri);
      staging.replace(
        document.uri.toString(), parseTodoText(text, options, () => { truncated = true; }), scanRevision,
        workspace === undefined
          ? document.uri.path.split('/').pop() ?? document.uri.toString()
          : vscode.workspace.asRelativePath(document.uri, false),
        workspace?.uri.toString(),
      );
    }
    if (!token.isCancellationRequested) {
      this.index.reconcile(staging.snapshot(), scanRevision);
      this.remember(document.uri, language, !!this.index.get(document.uri.toString()));
    }
    return {
      files: oversized ? 0 : 1,
      candidateFiles: 1,
      discoveredFiles: 1,
      skippedFiles: Number(oversized),
      oversizedFiles: Number(oversized),
      results: token.isCancellationRequested ? this.countResults() : this.index.get(document.uri.toString())?.matches.length ?? 0,
      truncated,
      ...(truncated ? { limit: 'results' as const } : {}),
      cancelled: token.isCancellationRequested,
      phase: 'complete',
      backend: 'currentFile',
    };
  }

  public async scanUri(uri: vscode.Uri, live?: vscode.TextDocument, stillRelevant = () => true): Promise<boolean> {
    return this.withRevision(revision => this.scanUriAtRevision(uri, live, stillRelevant, revision));
  }

  private async scanUriAtRevision(uri: vscode.Uri, live: vscode.TextDocument | undefined,
    stillRelevant: () => boolean, scanRevision: number): Promise<boolean> {
    this.invalidateUri(uri);
    const settings = getTodoSettings();
    const workspace = vscode.workspace.getWorkspaceFolder(uri);
    const editing = live?.isDirty && vscode.window.visibleTextEditors.some(editor => editor.document === live);
    const openDocument = editing || this.isOpenTextDocumentUri(uri)
      ? live ?? vscode.workspace.textDocuments.find((document) => document.uri.toString() === uri.toString())
      : undefined;
    if ((this.scope && !this.scope.includes(uri)) || !this.accepts(uri, openDocument?.languageId)) {
      return stillRelevant() && this.index.removeAtRevision(uri.toString(), scanRevision);
    }
    if (!stillRelevant()) return false;
    const language = this.language(uri, openDocument?.languageId);
    if (!settings.enabled) return this.index.removeAtRevision(uri.toString(), scanRevision);
    try {
      if (openDocument) return this.replaceDocument(openDocument, settings, scanRevision);
      const text = await this.readText(uri);
      if (!stillRelevant() || (this.scope && !this.scope.includes(uri))) return false;
      const effectiveLanguage = language ?? (this.probeScript(uri) ? this.scriptLanguage(text) : undefined);
      const options = createTodoParseOptionsForPath(uri.path, settings, effectiveLanguage);
      if (text === undefined || !options) return this.index.removeAtRevision(uri.toString(), scanRevision);
      const changed = this.index.replace(
        uri.toString(), parseTodoText(text, options), scanRevision,
        workspace === undefined ? uri.path.split('/').pop() ?? uri.toString() : vscode.workspace.asRelativePath(uri, false),
        workspace?.uri.toString(),
      );
      if (this.index.get(uri.toString())?.revision === scanRevision) this.remember(uri, effectiveLanguage, true);
      this.index.limitResults(settings.ownerIdentities);
      return changed;
    } catch (error) {
      if (error instanceof vscode.FileSystemError && error.code === 'FileNotFound') {
        return stillRelevant() && this.index.removeAtRevision(uri.toString(), scanRevision);
      }
      this.output.appendLine(`TODO 增量扫描跳过 ${uri.path.split('/').pop() ?? '未知文件'}：${error instanceof Error ? error.name : '读取失败'}`);
      return false;
    }
  }

  private openTabbedDocuments(): Map<string, vscode.TextDocument> {
    const open = new Set(vscode.window.tabGroups.all.flatMap(group => group.tabs
      .flatMap(tab => tab.input instanceof vscode.TabInputText ? [tab.input.uri.toString()] : [])));
    return new Map(vscode.workspace.textDocuments.filter(doc => open.has(doc.uri.toString()) && !doc.isClosed)
      .map(doc => [doc.uri.toString(), doc]));
  }

  private isOpenTextDocumentUri(uri: vscode.Uri): boolean {
    const key = uri.toString();
    return vscode.window.tabGroups.all.some((group) => group.tabs.some((tab) => {
      const input = tab.input;
      return input instanceof vscode.TabInputText && input.uri.toString() === key;
    }));
  }

  private countResults(): number {
    return this.index.total;
  }

  private reportOversized(uri: vscode.Uri): void {
    this.output.appendLine(`TODO 已跳过超过 2 MiB 的文件：${vscode.workspace.asRelativePath(uri, true)}`);
  }

  private async readText(uri: vscode.Uri, before?: vscode.FileStat): Promise<string | undefined> {
    const stat = before ?? await this.filesApi.stat(uri);
    if ((stat.type & vscode.FileType.File) === 0 || stat.size > MAX_FILE_BYTES) return undefined;
    const bytes = await this.filesApi.readFile(uri);
    if (bytes.byteLength > MAX_FILE_BYTES) return undefined;
    const configuredEncoding = getPersonalConfiguration('files', uri).get<string>('encoding', 'utf8');
    const decoded = decodeTodoText(bytes, configuredEncoding, vscode.env.language);
    if (decoded === undefined) return undefined;
    if (decoded.fallback) {
      const workspace = vscode.workspace.getWorkspaceFolder(uri);
      const resource = workspace === undefined
        ? uri.path.split('/').pop() ?? uri.toString()
        : vscode.workspace.asRelativePath(uri, false);
      this.output.appendLine(`TODO 使用 ${decoded.encoding} 兼容读取 ${resource}。`);
    }
    return decoded.text;
  }
}

/**
 * r10 编码修复：未打开文件不能假定为 UTF-8，否则含中文注释的旧编码源码可能被跳过。
 * 依次尝试 BOM、配置编码、UTF-8、界面语言对应编码，最后以容错 UTF-8 读取。
 * 语言对应编码仅是兜底推测，不是准确检测；容错读取可能影响文字和列位置。
 */
function decodeTodoText(
  bytes: Uint8Array,
  configuredEncoding: string,
  locale: string,
): TodoTextDecodeResult | undefined {
  const bom = detectBom(bytes);
  if (bom !== undefined) {
    const text = decodeStrict(bytes.subarray(bom.offset), bom.encoding);
    return text === undefined ? undefined : { text, encoding: bom.encoding, fallback: false };
  }
  if (bytes.includes(0)) return undefined;

  const configured = normalizeEncodingLabel(configuredEncoding) ?? 'utf-8';
  const configuredText = decodeStrict(bytes, configured);
  if (configuredText !== undefined) {
    return { text: configuredText, encoding: configured, fallback: false };
  }

  const utf8Text = configured === 'utf-8' ? undefined : decodeStrict(bytes, 'utf-8');
  if (utf8Text !== undefined) {
    return { text: utf8Text, encoding: 'utf-8', fallback: true };
  }

  const localeEncoding = encodingForLocale(locale);
  if (localeEncoding !== undefined && localeEncoding !== configured) {
    const localeText = decodeStrict(bytes, localeEncoding);
    if (localeText !== undefined) {
      return { text: localeText, encoding: localeEncoding, fallback: true };
    }
  }

  return {
    text: new TextDecoder('utf-8').decode(bytes),
    encoding: 'UTF-8 容错模式',
    fallback: true,
  };
}

function detectBom(bytes: Uint8Array): { readonly encoding: string; readonly offset: number } | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { encoding: 'utf-8', offset: 3 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { encoding: 'utf-16le', offset: 2 };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { encoding: 'utf-16be', offset: 2 };
  }
  return undefined;
}

function decodeStrict(bytes: Uint8Array, encoding: string): string | undefined {
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function normalizeEncodingLabel(value: string): string | undefined {
  const key = value.trim().toLocaleLowerCase().replaceAll('-', '').replaceAll('_', '');
  const labels: Readonly<Record<string, string>> = {
    utf8: 'utf-8',
    utf8bom: 'utf-8',
    utf16le: 'utf-16le',
    utf16be: 'utf-16be',
    windows1252: 'windows-1252',
    iso88591: 'windows-1252',
    windows1251: 'windows-1251',
    cp866: 'ibm866',
    koi8r: 'koi8-r',
    gbk: 'gbk',
    gb2312: 'gbk',
    gb18030: 'gb18030',
    cp950: 'big5',
    big5: 'big5',
    shiftjis: 'shift_jis',
    sjis: 'shift_jis',
    eucjp: 'euc-jp',
    euckr: 'euc-kr',
  };
  return labels[key];
}

function encodingForLocale(locale: string): string | undefined {
  const normalized = locale.trim().toLocaleLowerCase();
  if (normalized.startsWith('zh-tw') || normalized.startsWith('zh-hk') || normalized.startsWith('zh-mo')) return 'big5';
  if (normalized.startsWith('zh')) return 'gb18030';
  if (normalized.startsWith('ja')) return 'shift_jis';
  if (normalized.startsWith('ko')) return 'euc-kr';
  if (normalized.startsWith('ru')) return 'windows-1251';
  return undefined;
}

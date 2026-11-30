import { getPersonalConfiguration } from '../configuration/personalConfiguration';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { ConfigurationTreeNode } from '../configuration/configurationTreeProvider';
import { TodoIndex } from '../todo/todoIndex';
import { LocalTodoCandidateSearch } from '../todo/todoLocalSearch';
import { TodoScanner } from '../todo/todoScanner';
import { TODO_SCOPE_NAME, TodoIndexScope } from '../todo/todoIndexScope';
import { TodoScopeBadges } from '../todo/todoScopeBadges';
import { TODO_CACHE_KEY } from '../todo/todoPersistentCache';
import { todoCacheSignature } from '../todo/todoCacheInventory';
import { flattenTodoNodes } from './todoTestSupport';
import { closeAllEditors, createCatalogForWorkspace, currentWorkspaceUri, delay, getApi, openText, projectUri, resetCatalogs, seedCatalogs, setGlobalSetting, setWorkspaceSetting, stubInputBox, stubQuickPick, waitUntil } from './helpers';

suite('代码 TODO 聚合、导航与快速标记', () => {
  const sandbox = sinon.createSandbox();

  let fixtureScope: vscode.Uri | undefined;

  async function selectFixturePath(uri: vscode.Uri): Promise<void> {
    const config = vscode.Uri.joinPath(currentWorkspaceUri(), '.vscode', TODO_SCOPE_NAME);
    await assert.rejects(async () => vscode.workspace.fs.stat(config),
      (error: unknown) => error instanceof vscode.FileSystemError && error.code === 'FileNotFound');
    fixtureScope = config;
    await vscode.commands.executeCommand('projectManager.todo.addToIndexScope', uri);
  }

  setup(async () => {
    await setGlobalSetting('projectManager.todo', 'enabled', true);
    await setGlobalSetting('projectManager.todo', 'tags', ['TODO', 'FIXME', 'BUG', 'HACK', 'XXX']);
    await setGlobalSetting('projectManager.todo', 'markdownTasks', true);
    await setGlobalSetting('projectManager.todo', 'highlight', true);
    await setGlobalSetting('projectManager.todo', 'owner', 'scnable-test');
    await setGlobalSetting('projectManager.todo', 'ownerAliases', []);
    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', true);
  });

  teardown(async () => {
    sandbox.restore();
    if (fixtureScope) {
      await vscode.workspace.fs.delete(fixtureScope);
      fixtureScope = undefined;
    }
    await closeAllEditors();
    await setGlobalSetting('projectManager.todo', 'enabled', undefined);
    await setGlobalSetting('projectManager.todo', 'tags', undefined);
    await setGlobalSetting('projectManager.todo', 'markdownTasks', undefined);
    await setGlobalSetting('projectManager.todo', 'highlight', undefined);
    await setGlobalSetting('projectManager.todo', 'owner', undefined);
    await setGlobalSetting('projectManager.todo', 'ownerAliases', undefined);
    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', undefined);
  });

  test('TODO 路径范围支持文件与目录并集、手动索引及外部修改', async function () {
    const api = await getApi();
    const todo = api.todo;
    const root = currentWorkspaceUri();
    const config = vscode.Uri.joinPath(root, '.vscode', TODO_SCOPE_NAME);
    try { await vscode.workspace.fs.stat(config); this.skip(); }
    catch (error) {
      if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error;
    }
    const name = 'todo-scope-' + randomUUID();
    const folder = vscode.Uri.joinPath(root, name);
    const scripts = vscode.Uri.joinPath(folder, 'scripts');
    const script = vscode.Uri.joinPath(scripts, 'build');
    const existing = vscode.Uri.joinPath(scripts, 'existing.c');
    const outside = vscode.Uri.joinPath(folder, 'outside.c');
    const output = vscode.window.createOutputChannel('测试 TODO 范围');
    const membership = new TodoIndexScope(output);
    const badges = new TodoScopeBadges(membership, todo.index, () => true);
    const command = (id: string, uri: vscode.Uri, selected?: vscode.Uri[]) =>
      vscode.commands.executeCommand('projectManager.todo.' + id, uri, selected);
    const write = (uri: vscode.Uri, content: string) => vscode.workspace.fs.writeFile(uri, Buffer.from(content));
    const tags = (uri: vscode.Uri) => todo.index.get(uri.toString())?.matches.map(m => m.tag);
    const previousScope = todo.provider.scope;
    try {
      todo.provider.scope = 'workspace';
      await todo.waitForIdleForIntegrationTest();
      await vscode.workspace.fs.createDirectory(scripts);
      await write(script, '#!/bin/sh\n# TODO: build\n# FIXME: check\n');
      await command('addToIndexScope', script);
      assert.deepEqual(tags(script), ['TODO', 'FIXME']);
      await write(existing, '// BUG: existing\n');
      await write(outside, '// TODO: outside\n');
      await delay(1400);
      await command('addToIndexScope', scripts, [script, scripts]);
      assert.equal(tags(existing), undefined);
      assert.equal(tags(outside), undefined);
      assert.deepEqual(JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(config)).toString()), {
        folders: [name + '/scripts'], files: [],
      });
      const scanUri = sandbox.spy(todo.scanner, 'scanUri');
      const scansOfExisting = () => scanUri.getCalls().filter(call => call.args[0].toString() === existing.toString()).length;
      await Promise.all(Array.from({ length: 8 }, () => command('indexFolder', scripts)));
      assert.equal(scansOfExisting(), 1, '连续点击同一目录应共用一轮索引');
      assert.deepEqual(tags(existing), ['BUG']);
      await command('indexFolder', scripts);
      assert.equal(scansOfExisting(), 2, '索引完成后应可再次执行');
      scanUri.restore();
      await membership.reload();
      assert.match(badges.provideFileDecoration(folder)?.tooltip ?? '', /BUG、FIXME、TODO/);
      await command('removeFromIndexScope', scripts);
      assert.equal(Buffer.from(await vscode.workspace.fs.readFile(existing)).toString(), '// BUG: existing\n');
      assert.equal(tags(existing), undefined);
      assert.equal(tags(script), undefined);
      await write(config, JSON.stringify({ folders: [], files: [name + '/outside.c'] }));
      await waitUntil(() => !!tags(outside) && !tags(script), '外部修改范围后未更新结果');
      await command('removeFromIndexScope', outside);
      assert.equal(Buffer.from(await vscode.workspace.fs.readFile(outside)).toString(), '// TODO: outside\n');
      assert.equal(tags(outside), undefined);
      await write(outside, '// FIXME: excluded\n');
      await todo.refresh();
      assert.equal(tags(outside), undefined);
      const siblingFile = vscode.Uri.joinPath(folder, 'scripts-extra', 'test.c');
      const subdir = vscode.Uri.joinPath(scripts, 'sub');
      await vscode.workspace.fs.createDirectory(subdir);
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder, 'scripts-extra'));
      await write(siblingFile, '// FIXME: sibling\n');
      const readScope = async () => JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(config)).toString());
      await command('addToIndexScope', script, [script, existing]);
      assert.deepEqual(await readScope(), { folders: [], files: [name + '/scripts/build', name + '/scripts/existing.c'] });
      await command('addToIndexScope', subdir, [subdir, siblingFile]);
      await command('addToIndexScope', scripts);
      const union = { folders: [name + '/scripts'], files: [name + '/scripts-extra/test.c'] };
      assert.deepEqual(await readScope(), union);
      await command('addToIndexScope', script, [subdir, script, existing]);
      assert.deepEqual(await readScope(), union);
      assert.deepEqual(tags(existing), ['BUG']);
      await write(config, JSON.stringify({ folders: [name + '/scripts/sub', name + '/scripts'],
        files: [...union.files, name + '/scripts/build', name + '/scripts/build'] }));
      await command('removeFromIndexScope', scripts);
      assert.deepEqual(await readScope(), { folders: [], files: union.files });
      assert.deepEqual(tags(siblingFile), ['FIXME']);
      await command('addToIndexScope', root, [root, subdir, script]);
      assert.deepEqual(await readScope(), { folders: ['.'], files: [] });
      await vscode.workspace.fs.delete(config);
      await waitUntil(async () => { await membership.reload(); return !membership.isConfigured(outside); }, '删除范围文件后未恢复默认范围');
      await delay(300);
      await write(outside, '// BUG: outside scope\n');
      await openText(outside);
      await todo.refresh();
      assert.equal(tags(outside), undefined, '删除清单后打开和修改文件仍应保持空索引');
    } finally {
      badges.dispose(); membership.dispose(); output.dispose();
      await vscode.workspace.fs.delete(config).then(undefined, () => {});
      await vscode.workspace.fs.delete(folder, { recursive: true }).then(undefined, () => {});
      todo.provider.scope = previousScope;
    }
  });

  test('标记成功后合并文件路径，复用上级目录，取消操作保留原范围', async function () {
    const { todo } = await getApi();
    const root = currentWorkspaceUri();
    const config = vscode.Uri.joinPath(root, '.vscode', TODO_SCOPE_NAME);
    try { await vscode.workspace.fs.stat(config); this.skip(); }
    catch (error) {
      if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error;
    }
    const prefix = 'todo-mark-' + randomUUID();
    const folder = vscode.Uri.joinPath(root, prefix);
    const covered = vscode.Uri.joinPath(folder, 'lib');
    const child = vscode.Uri.joinPath(covered, 'a.c');
    const single = vscode.Uri.joinPath(folder, 'main.c');
    const previous = todo.provider.scope;
    const readPaths = async () => JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(config)).toString());
    const mark = (command: string) => vscode.commands.executeCommand<boolean>('projectManager.todo.' + command);
    const firstChoice = (items: readonly unknown[]) => items[0];
    stubQuickPick(sandbox, [undefined, 'TODO', firstChoice, firstChoice, firstChoice]);
    stubInputBox(sandbox, ['检查入口', '检查初始化', '检查返回值']);
    try {
      todo.provider.scope = 'workspace';
      await todo.waitForIdleForIntegrationTest();
      await vscode.workspace.fs.createDirectory(covered);
      for (const file of [child, single]) await vscode.workspace.fs.writeFile(file, Buffer.from('int value;\n'));
      const editor = await openText(single);
      assert.equal(await mark('quickMark'), false);
      await assert.rejects(readPaths, (e: unknown) => e instanceof vscode.FileSystemError && e.code === 'FileNotFound');
      assert.equal(await mark('quickMark'), true);
      const files = [prefix + '/main.c'];
      assert.deepEqual(await readPaths(), { folders: [], files });
      await vscode.commands.executeCommand('projectManager.todo.addToIndexScope', covered);
      const merged = { folders: [prefix + '/lib'], files };
      assert.equal(todo.index.get(single.toString())?.matches.length, 1);
      editor.selection = new vscode.Selection(1, 0, 1, 0);
      assert.equal(await mark('repeatLastMark'), true);
      assert.deepEqual(await readPaths(), merged);
      assert.equal(todo.index.get(single.toString())?.matches.length, 2);
      assert.equal(await editor.document.save(), true);
      await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      const open = (uri: vscode.Uri) => vscode.window.tabGroups.all.some(group =>
        group.tabs.some(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === uri.toString()));
      assert.equal(open(single), false);
      await todo.waitForIdleForIntegrationTest();
      assert.equal(todo.index.get(single.toString())?.matches.length, 2);
      await openText(child);
      assert.equal(await mark('repeatLastMark'), true);
      assert.deepEqual(await readPaths(), merged);
      assert.equal(todo.index.get(child.toString())?.matches.length, 1);
      await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      assert.equal(open(child), false);
      await waitUntil(() => !todo.index.get(child.toString()), '放弃未保存标记后应恢复磁盘内容');
      await todo.refresh();
      assert.equal(todo.index.get(single.toString())?.matches.length, 2);
      assert.equal(todo.index.get(child.toString()), undefined);
      assert.deepEqual(await readPaths(), merged);
    } finally {
      await vscode.workspace.fs.delete(config).then(undefined, () => {});
      await vscode.workspace.fs.delete(folder, { recursive: true }).then(undefined, () => {});
      todo.provider.scope = previous;
    }
  });

  test('INT-196 注册 TODO 视图、命令和配置分组', async () => {
    const api = await getApi();
    await api.todo.waitForIdleForIntegrationTest();
    const extension = vscode.extensions.getExtension('scnabla.catlas-hub-tools');
    assert.ok(extension);
    const views = extension.packageJSON.contributes?.views as Record<string, Array<{ id?: string; visibility?: string }>>;
    const todoInExplorer = views.explorer?.filter((view) => view.id === 'projectManager.todoView') ?? [];
    const todoInPluginContainer = views.projectManager?.filter((view) => view.id === 'projectManager.todoView') ?? [];
    assert.deepEqual(todoInExplorer, [{
      id: 'projectManager.todoView',
      name: '代码 TODO',
      contextualTitle: '代码浏览',
      visibility: 'collapsed',
    }]);
    assert.equal(todoInPluginContainer.length, 0);
    assert.equal(extension.packageJSON.contributes?.configuration?.properties?.['projectManager.todo.showProjectMarkers']?.default, false);
    const quickMarkCommand = extension.packageJSON.contributes?.commands?.find(
      (command: { command?: string }) => command.command === 'projectManager.todo.quickMark',
    );
    assert.equal(quickMarkCommand?.icon, '$(add)');
    const viewTitleMenus = extension.packageJSON.contributes?.menus?.['view/title'] as Array<{ command?: string; when?: string }>;
    assert.ok(viewTitleMenus.some((menu) => menu.command === 'projectManager.todo.quickMark'
      && menu.when === 'view == projectManager.todoView'));
    const commands = await vscode.commands.getCommands(true);
    for (const command of [
      'projectManager.todo.refresh', 'projectManager.todo.quickMark',
      'projectManager.todo.repeatLastMark', 'projectManager.todo.manageTags',
      'projectManager.todo.configureOwner', 'projectManager.todo.assignToMe',
      'projectManager.todo.unassignMine', 'projectManager.todo.clearFilter',
      'projectManager.configureCatalogTodoSetting',
    ]) assert.ok(commands.includes(command), `缺少命令 ${command}`);
    const groups = api.catalogs.configurationProvider.getChildren()
      .filter((node): node is Extract<ConfigurationTreeNode, { kind: 'group' }> => node.kind === 'group');
    assert.ok(groups.some((group) => group.id === 'todo'));
    assert.equal(api.todo.isScanning(), false);
  });

  test('INT-197 当前文件扫描识别 TODO/FIXME 且不误匹配 DEBUG 标识符', async () => {
    const api = await getApi();
    const uri = projectUri(api, 'test-fixtures/workspace-one/src/todo-sample.ts');
    await openText(uri);
    api.todo.provider.scope = 'currentFile';
    const summary = await api.todo.refresh();
    const entry = api.todo.index.get(uri.toString());
    assert.equal(summary.results, 2);
    assert.deepEqual(entry?.matches.map((match) => match.tag), ['TODO', 'FIXME']);
  });

  test('INT-198 启用 DEBUG 后只增加真实注释标记', async () => {
    const api = await getApi();
    const document = await vscode.workspace.openTextDocument({
      language: 'typescript',
      content: '// DEBUG: inspect this\nconst DEBUG_MODE = true;\nconsole.log("DEBUG");',
    });
    await vscode.window.showTextDocument(document);
    await setGlobalSetting('projectManager.todo', 'tags', ['TODO', 'DEBUG']);
    api.todo.provider.scope = 'currentFile';
    await api.todo.refresh();
    assert.deepEqual(api.todo.index.get(document.uri.toString())?.matches.map((match) => match.tag), ['DEBUG']);
  });

  test('INT-199 TODO 树支持按标签分组和筛选', async () => {
    const api = await getApi();
    await openText(projectUri(api, 'test-fixtures/workspace-one/src/todo-sample.ts'));
    api.todo.provider.scope = 'currentFile';
    await api.todo.refresh();
    api.todo.provider.grouping = 'tag';
    api.todo.provider.filter = 'placeholder';
    const nodes = flattenTodoNodes(api.todo.provider);
    assert.ok(nodes.some((node) => node.kind === 'tag' && node.tag === 'FIXME'));
    assert.ok(!nodes.some((node) => node.kind === 'tag' && node.tag === 'TODO'));
  });

  test('INT-200 快速标记和重复上次类型编辑当前文档', async () => {
    const api = await getApi();
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content: 'const value = 1;\n' });
    const editor = await vscode.window.showTextDocument(document);
    api.todo.provider.scope = 'currentFile';
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    const tags = ['FIXME', 'BUG', 'TODO'];
    let tagChoice = 0;
    const chooseTagOrDescription = (items: readonly unknown[]): unknown => {
      if (typeof items[0] === 'string') return tags[tagChoice++];
      if (tagChoice < 3) return items[0];
      return items.find((item: unknown) => typeof item === 'object' && item !== null && 'label' in item
        && (item as { label: string }).label === '优化重复标记');
    };
    stubQuickPick(sandbox, Array.from({ length: 6 }, () => chooseTagOrDescription));
    stubInputBox(sandbox, ['添加数值初始化', '优化重复标记', '修改数值初始化问题']);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.quickMark'), true);
    assert.match(document.getText(), /^\/\/ FIXME\(scnable-test\): 添加数值初始化/);
    assert.equal(api.todo.index.get(document.uri.toString())?.matches[0]?.tag, 'FIXME');
    editor.selection = new vscode.Selection(1, 0, 1, 0);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.repeatLastMark'), true);
    assert.equal(document.getText().match(/\/\/ FIXME\(scnable-test\):/g)?.length, 2);
    assert.equal(api.todo.index.get(document.uri.toString())?.matches.length, 2);
    editor.selection = new vscode.Selection(0, 0, 0, 0);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.quickMark'), true);
    assert.match(document.getText(), /^\/\/ BUG\(scnable-test\): 修改数值初始化问题/);
    assert.equal(api.todo.index.get(document.uri.toString())?.matches[0]?.text, '修改数值初始化问题');
    editor.selection = new vscode.Selection(2, 0, 2, 0);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.quickMark'), true);
    assert.match(document.getText(), /\/\/ TODO\(scnable-test\): 优化重复标记\r?\nconst value/);
    assert.equal(api.todo.index.get(document.uri.toString())?.matches.length, 3);
  });

  test('INT-201 工作区扫描按完整任务描述分组且不重复磁盘与打开文档', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    await openText(uri);
    api.todo.provider.scope = 'workspace';
    api.todo.provider.grouping = 'category';
    api.todo.provider.filter = '';
    const summary = await api.todo.refresh();
    const nodes = flattenTodoNodes(api.todo.provider);
    assert.ok(summary.results >= 2);
    assert.equal(api.todo.index.values().filter((entry) => entry.uri === uri.toString()).length, 1);
    assert.ok(nodes.some((node) => node.kind === 'result' && node.resource.uri === uri.toString()));
    const ownerGroups = api.todo.provider.getChildren().filter((node) => node.kind === 'ownerGroup');
    const descriptionGroups = ownerGroups.flatMap((owner) => api.todo.provider.getChildren(owner));
    assert.ok(descriptionGroups.length > 0);
    assert.ok(descriptionGroups.every((node) => node.kind === 'category'));
    assert.ok(descriptionGroups.some((node) => node.kind === 'category'
      && node.descriptionKey === 'complete the sample workflow'));
    assert.ok(descriptionGroups.some((node) => node.kind === 'category'
      && node.descriptionKey === 'replace the placeholder implementation'));
    assert.ok(!descriptionGroups.some((node) => node.kind === 'category' && node.label === '其他任务'));
    assert.ok(descriptionGroups.every((node) => api.todo.provider.getTreeItem(node).collapsibleState === vscode.TreeItemCollapsibleState.Expanded));
    assert.ok(descriptionGroups.every((node) => api.todo.provider.getTreeItem(node).id?.startsWith('projectManager.todo.description.')));
    const firstDescription = descriptionGroups.find((node) => node.kind === 'category');
    assert.ok(firstDescription);
    const groupedResult = api.todo.provider.getChildren(firstDescription).find((node) => node.kind === 'result');
    assert.ok(groupedResult);
    assert.match(String(api.todo.provider.getTreeItem(groupedResult).label), /\.ts:\d+$/);
    assert.ok(nodes.every((node) => node.kind !== 'result' || node.resource.relativePath.length > 0));
  });

  test('INT-202 树节点编辑先定位目标并只修改该标记', async () => {
    const api = await getApi();
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content: '// TODO: keep this text\n' });
    await vscode.window.showTextDocument(document);
    api.todo.provider.scope = 'currentFile';
    api.todo.provider.grouping = 'category';
    api.todo.provider.filter = '';
    await api.todo.refresh();
    const result = flattenTodoNodes(api.todo.provider).find((node) => node.kind === 'result');
    assert.ok(result);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.toggleCompleted', result), true);
    assert.equal(document.getText(), '// TODO [x]: keep this text\n');
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.removeMark', result), true);
    assert.equal(document.getText(), '// keep this text\n');
  });

  test('INT-203 当前文件范围切换编辑器后不残留旧文件', async () => {
    const api = await getApi();
    await vscode.commands.executeCommand('projectManager.todoView.focus');
    api.todo.provider.scope = 'currentFile';
    api.todo.provider.filter = '';
    const first = await vscode.workspace.openTextDocument({ language: 'typescript', content: '// TODO: first\n' });
    await vscode.window.showTextDocument(first);
    await api.todo.refresh();
    const second = await vscode.workspace.openTextDocument({ language: 'typescript', content: '// FIXME: second\n' });
    await vscode.window.showTextDocument(second);
    await delay(350);
    assert.equal(api.todo.index.size, 1);
    assert.equal(api.todo.index.get(first.uri.toString()), undefined);
    assert.deepEqual(api.todo.index.get(second.uri.toString())?.matches.map((match) => match.tag), ['FIXME']);
  });

  test('INT-204 工作区范围使用未保存文档增量覆盖扫描结果', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    await vscode.commands.executeCommand('projectManager.todoView.focus');
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    const editor = await openText(uri);
    api.todo.provider.scope = 'workspace';
    api.todo.provider.filter = '';
    await api.todo.refresh();
    const source = editor.document.getText();
    const start = source.indexOf('TODO');
    assert.ok(start >= 0);
    await editor.edit((edit) => edit.replace(new vscode.Range(editor.document.positionAt(start), editor.document.positionAt(start + 4)), 'BUG'));
    await waitUntil(
      () => api.todo.index.get(uri.toString())?.matches.some((match) => match.tag === 'BUG') === true,
      '未保存文档的 BUG 标记未进入工作区索引',
    );
    assert.equal(api.todo.index.get(uri.toString())?.matches.some((match) => match.tag === 'TODO'), false);
  });

  test('INT-205 工作区扫描先筛选可解析源码且不再报告文件数量截断', async () => {
    const api = await getApi();
    api.todo.provider.scope = 'workspace';
    api.todo.provider.filter = '';
    const summary = await api.todo.refresh();
    assert.equal(summary.truncated, false);
    assert.equal(summary.limit, undefined);
    assert.ok(summary.candidateFiles >= summary.files);
    assert.equal(summary.files + summary.skippedFiles, summary.candidateFiles);
    assert.ok(api.todo.index.values().every((entry) => !entry.relativePath.endsWith('.json')));
  });

  test('INT-206 工作区扫描包含单独屏蔽的未打开源码', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    await closeAllEditors();
    const configuration = getPersonalConfiguration('files');
    const original = configuration.inspect<Record<string, unknown>>('exclude')?.workspaceValue;
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    try {
      await setWorkspaceSetting('files', 'exclude', { ...(original ?? {}), 'src/todo-sample.ts': true });
      api.todo.provider.scope = 'workspace';
      await api.todo.scanner.scanUri(uri);
      const summary = await api.todo.refresh();
      assert.equal(summary.truncated, false);
      assert.equal(api.todo.index.get(uri.toString())?.matches.length, 2);
    } finally {
      await setWorkspaceSetting('files', 'exclude', original);
    }
  });

  test('文件夹屏蔽后仍处理源码变动', async () => {
    const api = await getApi();
    await closeAllEditors();
    const config = getPersonalConfiguration('files');
    const original = config.inspect<Record<string, unknown>>('exclude')?.workspaceValue;
    const source = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    const scanner = new TodoScanner(new TodoIndex(), api.output);
    const token = new vscode.CancellationTokenSource();
    try {
      await setWorkspaceSetting('files', 'exclude', { ...original, src: true });
      await scanner.scanUri(source);
      const summary = await scanner.scanWorkspace(token.token);
      assert.equal(summary.backend, 'vscode');
      assert.equal(scanner.index.get(source.toString())?.matches.length, 2);
    } finally {
      token.dispose();
      await setWorkspaceSetting('files', 'exclude', original);
    }
  });

  test('INT-207 工作区刷新只检查已知源码', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    api.todo.provider.scope = 'workspace';
    await api.todo.scanner.scanUri(uri);
    const summary = await api.todo.refresh();
    assert.equal(summary.backend, 'vscode');
    assert.ok(summary.discoveredFiles >= summary.candidateFiles);
    assert.ok(api.todo.index.get(uri.toString())?.matches.length === 2, '遗漏已记录的源码');
  });

  test('INT-208 完整扫描只绘制开始、打开文件首屏和最终结果', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    await openText(vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts'));
    await delay(220);
    await api.todo.waitForIdleForIntegrationTest();
    api.todo.provider.scope = 'workspace';
    const before = api.todo.getTreeRefreshCount();
    const summary = await api.todo.refresh();
    const refreshes = api.todo.getTreeRefreshCount() - before;
    assert.ok(refreshes >= 2 && refreshes <= 3, `完整扫描触发了 ${refreshes} 次树绘制`);
    assert.equal(api.todo.getLastSummary(), summary);
    assert.match(api.todo.view.message ?? '', /条标记 · (刚刚更新|上次完整更新)/);
    assert.ok(api.todo.index.values().every((entry) => entry.matches.length > 0), '零结果文件进入了可绘制索引');
  });

  test('INT-209 首次刷新不搜索工作区', async () => {
    const api = await getApi();
    await closeAllEditors();
    const find = sandbox.stub(vscode.workspace, 'findFiles').rejects(new Error('禁止遍历'));
    const scanner = new TodoScanner(new TodoIndex(), api.output);
    const source = new vscode.CancellationTokenSource();
    try {
      const summary = await scanner.scanWorkspace(source.token);
      assert.equal(summary.backend, 'vscode');
      assert.equal(summary.files + summary.skippedFiles, summary.candidateFiles);
      assert.equal(summary.candidateFiles, 0);
      assert.equal(find.callCount, 0);
    } finally {
      source.dispose();
    }
  });

  test('INT-210 默认个人模式隐藏项目已有标记，开启后才恢复显示', async () => {
    const api = await getApi();
    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', false);
    const document = await vscode.workspace.openTextDocument({
      language: 'typescript',
      content: '// TODO(scnable-test): mine\n// FIXME: shared\n',
    });
    await vscode.window.showTextDocument(document);
    api.todo.provider.scope = 'currentFile';
    api.todo.provider.grouping = 'category';
    api.todo.provider.filter = '';
    await api.todo.refresh();
    const roots = api.todo.provider.getChildren();
    assert.deepEqual(roots.map((node) => node.kind === 'ownerGroup' ? node.ownership : node.kind), ['mine']);
    const nodes = flattenTodoNodes(api.todo.provider);
    const results = nodes.filter((node) => node.kind === 'result');
    assert.equal(results.length, 1);
    assert.ok(results.some((node) => node.kind === 'result' && node.match.owner === 'scnable-test'));
    assert.ok(!results.some((node) => node.kind === 'result' && node.match.owner === undefined));

    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', true);
    await api.todo.refresh();
    const expanded = flattenTodoNodes(api.todo.provider).filter((node) => node.kind === 'result');
    assert.equal(expanded.length, 2);
    assert.ok(expanded.some((node) => node.kind === 'result' && node.match.owner === undefined));
  });

  test('INT-226 未设置个人标识且项目标记关闭时不启动候选文件搜索', async () => {
    const api = await getApi();
    await setGlobalSetting('projectManager.todo', 'owner', '');
    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', false);
    const searches = sandbox.stub(vscode.workspace, 'findFiles');
    const scanner = new TodoScanner(new TodoIndex(), api.output);
    const source = new vscode.CancellationTokenSource();
    try {
      const summary = await scanner.scanWorkspace(source.token);
      assert.equal(searches.callCount, 0);
      assert.equal(summary.candidateFiles, 0);
      assert.equal(summary.results, 0);
    } finally {
      source.dispose();
    }
  });

  test('INT-211 同描述保持独立来源且已有标记可以认领和取消归属', async () => {
    const api = await getApi();
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content: '// TODO: shared\n' });
    await vscode.window.showTextDocument(document);
    api.todo.provider.scope = 'currentFile';
    api.todo.provider.grouping = 'category';
    api.todo.provider.filter = '';
    await api.todo.refresh();
    let result = flattenTodoNodes(api.todo.provider).find((node) => node.kind === 'result');
    assert.ok(result);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.assignToMe', result), true);
    assert.equal(document.getText(), '// TODO(scnable-test): shared\n');
    await api.todo.refresh();
    result = flattenTodoNodes(api.todo.provider).find((node) => node.kind === 'result');
    assert.ok(result);
    assert.equal(await vscode.commands.executeCommand<boolean>('projectManager.todo.unassignMine', result), true);
    assert.equal(document.getText(), '// TODO: shared\n');

    api.todo.index.clear();
    const match = {
      tag: 'TODO', rawTag: 'TODO', owner: 'scnable-test', text: 'sample', line: 0,
      startCharacter: 3, endCharacter: 7, completed: false, source: 'comment' as const,
    };
    const workspaceUri = currentWorkspaceUri().toString();
    api.todo.index.replace('file:///account.ts', [match], 100, 'src/pages/user/profile/settings/AccountSettings.ts', workspaceUri);
    api.todo.index.replace('file:///overview.ts', [match], 100, 'src/pages/admin/dashboard/Overview.ts', workspaceUri);
    const mine = api.todo.provider.getChildren().find((node) => node.kind === 'ownerGroup' && node.ownership === 'mine');
    assert.ok(mine);
    const taskNodes = flattenTodoNodes(api.todo.provider).filter((node) => node.kind === 'result'
      && (node.resource.uri === 'file:///account.ts' || node.resource.uri === 'file:///overview.ts'));
    assert.equal(taskNodes.length, 2);
    assert.deepEqual(taskNodes.map((node) => node.kind === 'result' ? node.resource.relativePath : ''), [
      'src/pages/user/profile/settings/AccountSettings.ts',
      'src/pages/admin/dashboard/Overview.ts',
    ].sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true })));
  });

  test('INT-214 修改集合关键词后可见 TODO 视图立即使用新配置重扫', async () => {
    const api = await getApi();
    const catalog = createCatalogForWorkspace('TODO 实时配置', { todo: { tags: ['FIXME'] } });
    await seedCatalogs(api, [catalog], catalog.id);
    const uri = projectUri(api, 'test-fixtures/workspace-one/src/todo-sample.ts');
    await openText(uri);
    api.todo.provider.scope = 'currentFile';
    await api.todo.refresh();
    assert.deepEqual(api.todo.index.get(uri.toString())?.matches.map((match) => match.tag), ['FIXME']);

    await api.catalogs.service.updateCurrentTodoTags(['TODO'], false);
    await waitUntil(
      () => api.todo.index.get(uri.toString())?.matches.map((match) => match.tag).join(',') === 'TODO',
      '集合关键词变更后 TODO 视图没有立即重扫',
    );
    await resetCatalogs(api);
  });

  test('INT-215 工作区扫描失败时恢复旧快照并只暴露安全错误类别', async () => {
    const api = await getApi();
    const index = new TodoIndex();
    const retained = vscode.Uri.joinPath(currentWorkspaceUri(), 'retained.ts').toString();
    index.replace(retained, [{
      tag: 'TODO', rawTag: 'TODO', text: 'retained', line: 0,
      startCharacter: 3, endCharacter: 7, completed: false, source: 'comment',
    }], 1, 'src/retained.ts', currentWorkspaceUri().toString());
    const scanner = new TodoScanner(index, api.output, undefined, { stat: async () => { throw new TypeError('private path'); }, readFile: async () => new Uint8Array() });
    const source = new vscode.CancellationTokenSource();
    try {
      const summary = await scanner.scanWorkspace(source.token);
      assert.equal(summary.phase, 'failed');
      assert.ok(!summary.error?.includes('private path'));
      assert.equal(summary.stale, true);
      assert.ok(summary.results >= 1);
      assert.equal(index.get(retained)?.matches[0]?.text, 'retained');
    } finally {
      source.dispose();
    }
  });

  test('INT-216 当前范围无结果时使用精简明确文案', async () => {
    const api = await getApi();
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content: 'const clean = true;\n' });
    await vscode.window.showTextDocument(document);
    api.todo.provider.scope = 'currentFile';
    api.todo.provider.filter = '';
    await api.todo.refresh();
    assert.match(api.todo.view.message ?? '', /未发现标记/);
  });

  test('INT-217 筛选无结果时明确原因且可一键清除恢复结果', async () => {
    const api = await getApi();
    const document = await vscode.workspace.openTextDocument({ language: 'typescript', content: '// TODO: visible\n' });
    await vscode.window.showTextDocument(document);
    api.todo.provider.scope = 'currentFile';
    api.todo.provider.filter = '';
    await api.todo.refresh();

    stubInputBox(sandbox, ['does-not-exist']);
    await vscode.commands.executeCommand('projectManager.todo.filter');
    assert.match(api.todo.view.message ?? '', /筛选“does-not-exist”没有匹配结果/);
    assert.equal(api.todo.provider.visibleResultCount, 0);

    await vscode.commands.executeCommand('projectManager.todo.clearFilter');
    assert.equal(api.todo.provider.filter, '');
    assert.equal(api.todo.provider.visibleResultCount, 1);
    assert.doesNotMatch(api.todo.view.message ?? '', /没有匹配结果/);
  });

  test('INT-218 非 file URI 当前文件通过 VS Code 文档接口完成扫描', async () => {
    const api = await getApi();
    const cancellation = new vscode.CancellationTokenSource();
    const remoteFolder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.parse('vscode-remote://ssh-remote+test/workspace'),
      name: 'remote-workspace',
      index: 0,
    };
    assert.equal(await new LocalTodoCandidateSearch().search(
      remoteFolder, { mode: 'fixed', patterns: ['TODO'] }, [], cancellation.token,
    ), undefined);
    cancellation.dispose();
    const scheme = 'todo-remote-test';
    const content = new TextEncoder().encode('// TODO: remote source\n');
    const events = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    const provider: vscode.FileSystemProvider = {
      onDidChangeFile: events.event,
      watch: () => new vscode.Disposable(() => {}),
      stat: async () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: content.byteLength }),
      readDirectory: async () => [],
      createDirectory: async () => { throw vscode.FileSystemError.NoPermissions(); },
      readFile: async () => content,
      writeFile: async () => { throw vscode.FileSystemError.NoPermissions(); },
      delete: async () => { throw vscode.FileSystemError.NoPermissions(); },
      rename: async () => { throw vscode.FileSystemError.NoPermissions(); },
    };
    const registration = vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true, isReadonly: true });
    try {
      const uri = vscode.Uri.parse(`${scheme}://host/workspace/src/remote.ts`);
      const document = await vscode.workspace.openTextDocument(uri);
      await vscode.window.showTextDocument(document);
      api.todo.provider.scope = 'currentFile';
      api.todo.provider.filter = '';
      const summary = await api.todo.refresh();
      assert.equal(summary.backend, 'currentFile');
      assert.equal(summary.results, 1);
      assert.equal(api.todo.index.get(uri.toString())?.matches[0]?.text, 'remote source');
    } finally {
      registration.dispose();
      events.dispose();
    }
  });

  test('已删除文件的延迟文档事件不能恢复旧标记', async () => {
    const api = await getApi();
    const scanner = new TodoScanner(new TodoIndex(), api.output);
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), `deleted-${randomUUID()}.c`);
    try {
      await vscode.workspace.fs.writeFile(uri, Buffer.from('// TODO(scnable-test): before'));
      const document = await vscode.workspace.openTextDocument(uri);
      await scanner.scanUri(uri);
      assert.equal(scanner.index.get(uri.toString())?.matches[0]?.text, 'before');
      await vscode.workspace.fs.delete(uri);
      await scanner.scanUri(uri, document);
      assert.equal(scanner.index.get(uri.toString()), undefined);
    } finally {
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    }
  });

  test('INT-230 未打开的非 UTF-8 源文件仍能进入个人标记索引', async () => {
    const api = await getApi();
    const scheme = 'todo-gbk-test';
    const prefix = new TextEncoder().encode('// TODO(scnable-test): ');
    const gbkDescription = Uint8Array.from([0xb2, 0xe2, 0xca, 0xd4, 0xb1, 0xe0, 0xc2, 0xeb, 0x0a]);
    const content = new Uint8Array(prefix.byteLength + gbkDescription.byteLength);
    content.set(prefix, 0);
    content.set(gbkDescription, prefix.byteLength);
    const events = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    const provider: vscode.FileSystemProvider = {
      onDidChangeFile: events.event,
      watch: () => new vscode.Disposable(() => {}),
      stat: async () => ({ type: vscode.FileType.File, ctime: 0, mtime: 0, size: content.byteLength }),
      readDirectory: async () => [],
      createDirectory: async () => { throw vscode.FileSystemError.NoPermissions(); },
      readFile: async () => content,
      writeFile: async () => { throw vscode.FileSystemError.NoPermissions(); },
      delete: async () => { throw vscode.FileSystemError.NoPermissions(); },
      rename: async () => { throw vscode.FileSystemError.NoPermissions(); },
    };
    const registration = vscode.workspace.registerFileSystemProvider(scheme, provider, { isCaseSensitive: true, isReadonly: true });
    const scanner = new TodoScanner(new TodoIndex(), api.output);
    const uri = vscode.Uri.parse(`${scheme}://host/workspace/src/legacy.c`);
    try {
      assert.equal(await scanner.scanUri(uri), true);
      const matches = scanner.index.get(uri.toString())?.matches ?? [];
      assert.equal(matches.length, 1);
      assert.equal(matches[0]?.tag, 'TODO');
      assert.equal(matches[0]?.owner, 'scnable-test');
    } finally {
      registration.dispose();
      events.dispose();
    }
  });

  test('INT-228 打开的排除文件在完整更新结束后仍保留实时个人标记', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    const configuration = getPersonalConfiguration('files');
    const original = configuration.inspect<Record<string, unknown>>('exclude')?.workspaceValue;
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    try {
      await setGlobalSetting('projectManager.todo', 'showProjectMarkers', false);
      await setWorkspaceSetting('files', 'exclude', { ...(original ?? {}), 'src/todo-sample.ts': true });
      const editor = await openText(uri);
      const insertion = new vscode.Position(editor.document.lineCount - 1, 0);
      await editor.edit((edit) => edit.insert(insertion, '// TODO(scnable-test): unsaved live marker\n'));
      api.todo.provider.scope = 'workspace';
      const summary = await api.todo.refresh();

      assert.equal(summary.cancelled, false);
      assert.ok(api.todo.index.get(uri.toString())?.matches.some((match) => match.text === 'unsaved live marker'));
    } finally {
      await closeAllEditors();
      await setWorkspaceSetting('files', 'exclude', original);
    }
  });

  test('INT-231 持久缓存重启后复用未变文件并发现新增与删除', async () => {
    const api = await getApi();
    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', false);
    await api.todo.waitForIdleForIntegrationTest();
    await closeAllEditors();
    const root = currentWorkspaceUri();
    const a = vscode.Uri.joinPath(root, 'cache-fixture-a.ts');
    const b = vscode.Uri.joinPath(root, 'cache-fixture-b.ts');
    const c = vscode.Uri.joinPath(root, 'cache-fixture-c.ts');
    const texts = new Map([[a.toString(), '// TODO(scnable-test): first'], [b.toString(), '// TODO(other): foreign']]);
    const stamps = new Map([...texts.keys()].map((key) => [key, 1]));
    const find = sandbox.stub(vscode.workspace, 'findFiles').rejects(new Error('禁止遍历'));
    const fileAccess = {
      stat: async (uri: vscode.Uri) => {
        const key = uri.toString();
        if (!texts.has(key)) throw vscode.FileSystemError.FileNotFound(uri);
        return { type: vscode.FileType.File, mtime: stamps.get(key) ?? 1, ctime: 0, size: texts.get(key)!.length };
      },
      readFile: async (uri: vscode.Uri): Promise<Uint8Array> => Buffer.from(texts.get(uri.toString()) ?? ''),
    };
    const read = sandbox.stub(fileAccess, 'readFile').callsFake(async (uri) => Buffer.from(texts.get(uri.toString()) ?? ''));
    const state = new Map<string, unknown>();
    const storage = { get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => { state.set(key, value); } } as unknown as vscode.Memento;
    const first = new TodoScanner(new TodoIndex(), api.output, storage, fileAccess);
    const token = new vscode.CancellationTokenSource();
    try {
      await first.scanUri(a);
      await first.scanUri(b);
      await first.scanWorkspace(token.token);
      assert.equal(typeof state.get(TODO_CACHE_KEY), 'string');
      assert.equal(String(state.get(TODO_CACHE_KEY)).includes('foreign'), false, '默认个人范围不能缓存其他人的标记描述');
      const second = new TodoScanner(new TodoIndex(), api.output, storage, fileAccess);
      assert.equal(second.restoreCache(), true);
      read.resetHistory();
      const warm = await second.updateWorkspace(token.token);
      assert.equal(warm.updateKind, 'incremental');
      assert.equal(read.callCount, 0);
      assert.equal(warm.reusedFiles, 1);
      texts.delete(a.toString());
      texts.set(b.toString(), '// TODO(scnable-test): changed empty file');
      stamps.set(b.toString(), 2);
      texts.set(c.toString(), '// TODO(scnable-test): new file');
      await second.scanUri(b);
      await second.scanUri(c);
      const changed = await second.updateWorkspace(token.token);
      assert.equal(find.callCount, 0);
      assert.equal(changed.stale, false);
      assert.equal(second.index.get(a.toString()), undefined);
      assert.equal(second.index.get(b.toString())?.matches[0]?.text, 'changed empty file');
      assert.equal(second.index.get(c.toString())?.matches[0]?.text, 'new file');
      const beforeFailure = state.get(TODO_CACHE_KEY);
      stamps.set(c.toString(), 9);
      read.rejects(new Error('模拟读取失败'));
      assert.equal((await second.updateWorkspace(token.token)).phase, 'failed');
      assert.equal(state.get(TODO_CACHE_KEY), beforeFailure);
      assert.equal(second.index.size, 2);
      const beforeCancel = state.get(TODO_CACHE_KEY);
      token.cancel();
      assert.equal((await second.updateWorkspace(token.token)).cancelled, true);
      assert.equal(state.get(TODO_CACHE_KEY), beforeCancel);
      assert.equal(second.index.size, 2);
    } finally { token.dispose(); }
  });

  test('INT-233 超大文件默认跳过但不阻断缓存，缩小后恢复扫描', async () => {
    const api = await getApi();
    await setGlobalSetting('projectManager.todo', 'showProjectMarkers', false);
    await api.todo.waitForIdleForIntegrationTest();
    await closeAllEditors();
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'size-policy-fixture.ts');
    const limit = 2 * 1024 * 1024;
    let size = limit;
    let stamp = 1;
    sandbox.stub(vscode.workspace, 'findFiles').resolves([uri]);
    const readFile = sandbox.stub().callsFake(async () => {
      assert.ok(size <= limit, '超大文件不得读取正文');
      return Buffer.from('// TODO(scnable-test): boundary\n'.padEnd(size, ' '));
    });
    const access = { stat: async () => ({ type: vscode.FileType.File, mtime: stamp, ctime: stamp, size }), readFile };
    const state = new Map<string, unknown>();
    const storage = { get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => { state.set(key, value); } } as unknown as vscode.Memento;
    const token = new vscode.CancellationTokenSource();
    try {
      const first = new TodoScanner(new TodoIndex(), api.output, storage, access);
      await first.scanUri(uri);
      readFile.resetHistory();
      size = limit + 1;
      const full = await first.scanWorkspace(token.token);
      assert.equal(full.phase, 'complete');
      assert.equal(full.oversizedFiles, 1);
      assert.equal(full.files, 0);
      assert.equal(full.skippedFiles, 1);
      assert.equal(readFile.callCount, 0);
      assert.equal(typeof state.get(TODO_CACHE_KEY), 'string', '按大小跳过不能阻断正常缓存');
      const second = new TodoScanner(new TodoIndex(), api.output, storage, access);
      assert.equal(second.restoreCache(), true);
      const warm = await second.updateWorkspace(token.token);
      assert.equal(warm.updateKind, 'incremental');
      assert.equal(warm.stale, false);
      assert.equal(warm.oversizedFiles, 1);
      assert.equal(readFile.callCount, 0);
      size = limit; stamp += 1;
      const shrunk = await second.updateWorkspace(token.token);
      assert.equal(shrunk.stale, false);
      assert.equal(shrunk.oversizedFiles, 0);
      assert.equal(readFile.callCount, 1, '恰好 2 MiB 应正常读取');
      assert.equal(second.index.get(uri.toString())?.matches[0]?.text, 'boundary');
      size = limit + 1; stamp += 1;
      const grown = await second.updateWorkspace(token.token);
      assert.equal(grown.stale, false);
      assert.equal(grown.oversizedFiles, 1);
      assert.equal(readFile.callCount, 1);
      assert.equal(second.index.get(uri.toString()), undefined, '变大后不能残留旧磁盘标记');
    } finally { token.dispose(); }
  });

  test('INT-232 缓存恢复不覆盖当前编辑，损坏或越界缓存被拒绝', async () => {
    const api = await getApi();
    await api.todo.waitForIdleForIntegrationTest();
    let raw = '{broken';
    const scanner = new TodoScanner(new TodoIndex(), api.output,
      { get: () => raw, update: async () => undefined } as unknown as vscode.Memento);
    assert.equal(scanner.restoreCache(), false);
    const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts'));
    scanner.scanDocument(document);
    const before = scanner.index.snapshot();
    const now = Date.now();
    raw = JSON.stringify({ version: 1, signature: todoCacheSignature(), savedAt: now, fullAt: now,
      files: [{ uri: document.uri.toString(), mtime: 0, ctime: 0, size: 0, matches: [] }] });
    assert.equal(scanner.restoreCache(), true);
    assert.deepEqual(scanner.index.snapshot(), before, '旧缓存不能覆盖本会话已解析文档');
    raw = JSON.stringify({ version: 1, signature: todoCacheSignature(), savedAt: now, fullAt: now,
      files: [{ uri: 'file:///outside-workspace/todo.ts', mtime: 0, ctime: 0, size: 0, matches: [] }] });
    assert.equal(scanner.restoreCache(), false);
    assert.deepEqual(scanner.index.snapshot(), before);
    assert.equal(TODO_CACHE_KEY.startsWith('projectManager.todo.'), true);
  });

  test('工作区监听未打开源码的外部创建、修改和删除', async () => {
    const api = await getApi();
    await selectFixturePath(currentWorkspaceUri());
    api.todo.provider.scope = 'workspace';
    await api.todo.refresh(false);
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), `event-${randomUUID()}.rev2.c`);
    const change = async (value?: string) => {
      await promisify(execFile)(process.execPath, ['-e',
        'const fs = require("node:fs"); const [, path, value] = process.argv; if (value) fs.writeFileSync(path, value); else fs.unlinkSync(path);',
        uri.fsPath, ...(value ? [value] : [])], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    };
    try {
      await change('// TODO: first');
      await waitUntil(() => api.todo.index.get(uri.toString())?.matches[0]?.text === 'first', '遗漏外部创建');
      await change('// TODO: second');
      await waitUntil(() => api.todo.index.get(uri.toString())?.matches[0]?.text === 'second', '遗漏外部修改');
      await change();
      await waitUntil(() => !api.todo.index.get(uri.toString()), '遗漏外部删除');
    } finally {
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    }
  });

  test('构建产物不读盘或文档文本，无后缀文件在关闭和重启后保留语言', async () => {
    const api = await getApi();
    await closeAllEditors();
    const root = currentWorkspaceUri();
    const state = new Map<string, unknown>();
    const storage = { get: (key: string) => state.get(key),
      update: async (key: string, value: unknown) => { state.set(key, value); } } as unknown as vscode.Memento;
    const access = {
      stat: sandbox.stub().resolves({ type: vscode.FileType.File, size: 18, mtime: 3, ctime: 3 }),
      readFile: sandbox.stub().resolves(Buffer.from('# TODO: closed')),
    };
    const scanner = new TodoScanner(new TodoIndex(), api.output, storage, access);
    const source = new vscode.CancellationTokenSource();
    const uri = vscode.Uri.joinPath(root, `script-${randomUUID()}`);
    try {
      for (const name of ['driver.o.cmd', '.driver.o.cmd', 'driver.mod.c']) {
        const generated = vscode.Uri.joinPath(root, name);
        const getText = sandbox.stub().throws(new Error('禁止读取'));
        const live = { uri: generated, languageId: 'cpp', getText } as unknown as vscode.TextDocument;
        await scanner.scanUri(generated);
        await scanner.scanUri(generated, live);
        scanner.scanDocument(live);
        assert.equal(getText.callCount, 0);
      }
      await scanner.scanUri(uri);
      await scanner.scanWorkspace(source.token);
      assert.equal(access.stat.callCount, 0);
      assert.equal(access.readFile.callCount, 0);

      await vscode.workspace.fs.writeFile(uri, Buffer.from('# empty'));
      const document = await vscode.languages.setTextDocumentLanguage(await vscode.workspace.openTextDocument(uri), 'shellscript');
      scanner.scanDocument(document);
      await scanner.flushTrackedFiles();
      const restarted = new TodoScanner(new TodoIndex(), api.output, storage, access);
      restarted.restoreCache();
      await restarted.updateWorkspace(source.token);
      assert.equal(access.readFile.callCount, 1);
      assert.equal(restarted.index.get(uri.toString())?.matches[0]?.text, 'closed');
    } finally {
      source.dispose();
      await vscode.workspace.fs.delete(uri).then(undefined, () => undefined);
    }
  });

  test('INT-229 关闭已屏蔽文件后仍能从磁盘读取标记', async () => {
    const api = await getApi();
    await selectFixturePath(vscode.Uri.joinPath(currentWorkspaceUri(), 'src'));
    const configuration = getPersonalConfiguration('files');
    const original = configuration.inspect<Record<string, unknown>>('exclude')?.workspaceValue;
    const uri = vscode.Uri.joinPath(currentWorkspaceUri(), 'src', 'todo-sample.ts');
    try {
      await setGlobalSetting('projectManager.todo', 'showProjectMarkers', true);
      await setWorkspaceSetting('files', 'exclude', { ...(original ?? {}), 'src/todo-sample.ts': true });
      const editor = await openText(uri);
      api.todo.provider.scope = 'workspace';
      api.todo.scanner.scanDocument(editor.document);
      assert.ok(api.todo.index.get(uri.toString()));

      await closeAllEditors();
      await api.todo.waitForIdleForIntegrationTest();
      await waitUntil(() => api.todo.index.get(uri.toString())?.matches.length === 2, '关闭后未恢复磁盘标记');
      assert.deepEqual(api.todo.index.get(uri.toString())?.matches.map(match => match.tag), ['TODO', 'FIXME']);
    } finally {
      await setWorkspaceSetting('files', 'exclude', original);
    }
  });
});

import { getPersonalConfiguration } from '../configuration/personalConfiguration';
import * as vscode from 'vscode';
import { getTodoSettings } from './todoSettings';

export function todoCacheSignature(): string {
  const settings = getTodoSettings();
  return JSON.stringify({
    parserVersion: 3, enabled: settings.enabled, tags: settings.tagNames,
    markdownTasks: settings.markdownTasks, owners: settings.ownerIdentities,
    project: settings.showProjectMarkers, locale: vscode.env.language,
    roots: (vscode.workspace.workspaceFolders ?? []).map((folder) => ({
      uri: folder.uri.toString(),
      files: ['encoding', 'associations'].map((key) => getPersonalConfiguration('files', folder.uri).get(key)),
    })),
  });
}

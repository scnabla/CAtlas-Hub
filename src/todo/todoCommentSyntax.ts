import { isTodoMetadataPath } from './todoScanPlan';

export interface TodoCommentSyntax {
  readonly lineTokens: readonly string[];
  readonly blockTokens: readonly { readonly open: string; readonly close: string }[];
}

const C_STYLE: TodoCommentSyntax = {
  lineTokens: ['//'],
  blockTokens: [{ open: '/*', close: '*/' }],
};
const HASH_STYLE: TodoCommentSyntax = { lineTokens: ['#'], blockTokens: [] };

const LANGUAGE_SYNTAX: Readonly<Record<string, TodoCommentSyntax>> = {
  c: C_STYLE,
  cpp: C_STYLE,
  'cuda-cpp': C_STYLE,
  csharp: C_STYLE,
  java: C_STYLE,
  javascript: C_STYLE,
  javascriptreact: C_STYLE,
  typescript: C_STYLE,
  typescriptreact: C_STYLE,
  go: C_STYLE,
  rust: C_STYLE,
  swift: C_STYLE,
  kotlin: C_STYLE,
  php: { lineTokens: ['//', '#'], blockTokens: C_STYLE.blockTokens },
  python: HASH_STYLE,
  ruby: HASH_STYLE,
  shellscript: HASH_STYLE,
  makefile: HASH_STYLE,
  kconfig: HASH_STYLE,
  yaml: HASH_STYLE,
  dockerfile: HASH_STYLE,
  powershell: { lineTokens: ['#'], blockTokens: [{ open: '<#', close: '#>' }] },
  lua: { lineTokens: ['--'], blockTokens: [{ open: '--[[', close: ']]' }] },
  sql: { lineTokens: ['--'], blockTokens: C_STYLE.blockTokens },
  html: { lineTokens: [], blockTokens: [{ open: '<!--', close: '-->' }] },
  xml: { lineTokens: [], blockTokens: [{ open: '<!--', close: '-->' }] },
  css: { lineTokens: [], blockTokens: C_STYLE.blockTokens },
  scss: C_STYLE,
  less: C_STYLE,
  ini: { lineTokens: [';', '#'], blockTokens: [] },
  properties: { lineTokens: ['#', '!'], blockTokens: [] },
  bat: { lineTokens: ['REM ', '::'], blockTokens: [] },
};

const EXTENSION_LANGUAGE: Readonly<Record<string, string>> = {
  '.c': 'c', '.h': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.cxx': 'cpp', '.hpp': 'cpp',
  '.hh': 'cpp', '.hxx': 'cpp', '.cu': 'cuda-cpp', '.cuh': 'cuda-cpp',
  '.mk': 'makefile', '.bash': 'shellscript', '.zsh': 'shellscript',
  '.cs': 'csharp', '.java': 'java', '.js': 'javascript', '.jsx': 'javascriptreact',
  '.ts': 'typescript', '.tsx': 'typescriptreact', '.go': 'go', '.rs': 'rust', '.swift': 'swift',
  '.kt': 'kotlin', '.php': 'php', '.py': 'python', '.rb': 'ruby', '.sh': 'shellscript',
  '.ps1': 'powershell', '.lua': 'lua', '.sql': 'sql', '.html': 'html', '.htm': 'html',
  '.xml': 'xml', '.css': 'css', '.scss': 'scss', '.less': 'less', '.yml': 'yaml',
  '.yaml': 'yaml', '.ini': 'ini', '.properties': 'properties', '.bat': 'bat', '.cmd': 'bat',
  '.md': 'markdown', '.markdown': 'markdown',
};

export const TODO_SEARCH_GLOBS = [
  ...Object.keys(EXTENSION_LANGUAGE).map((extension) => `**/*${extension}`),
  '**/Dockerfile',
  '**/Makefile',
] as const;

export function getTodoCommentSyntax(languageId: string): TodoCommentSyntax | undefined {
  return LANGUAGE_SYNTAX[languageId];
}

const NAMED_FILES = new Map([
  ['dockerfile', 'dockerfile'], ['makefile', 'makefile'], ['gnumakefile', 'makefile'],
  ['kbuild', 'makefile'], ['kconfig', 'kconfig'],
]);

export function inferTodoLanguageId(path: string, documentLanguage?: string): string | undefined {
  if (isTodoMetadataPath(path.replaceAll('\\', '/'))) return undefined;
  const name = path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1).toLowerCase();
  if (!name || /(?:\.mod\.c|\.min\.(?:js|css))$/.test(name)) return undefined;
  const dot = name.lastIndexOf('.');
  if (name.endsWith('.cmd') && (dot === 0 || name.indexOf('.') !== dot)) return undefined;
  const named = NAMED_FILES.get(name);
  const inferred = named ?? (dot > 0 ? EXTENSION_LANGUAGE[name.slice(dot)] : undefined);
  if (!inferred && dot >= 0) return undefined;
  if (documentLanguage === 'markdown' || (documentLanguage && Object.hasOwn(LANGUAGE_SYNTAX, documentLanguage))) {
    return documentLanguage;
  }
  return inferred;
}

export function getTodoInsertionToken(languageId: string): { readonly open: string; readonly close: string } | undefined {
  const syntax = getTodoCommentSyntax(languageId);
  const line = syntax?.lineTokens[0];
  if (line !== undefined) return { open: line.trimEnd(), close: '' };
  const block = syntax?.blockTokens[0];
  return block === undefined ? undefined : { open: block.open, close: block.close };
}

export interface CodeToken {
  type: 'plain' | 'comment' | 'string' | 'keyword' | 'number' | 'fn' | 'prop' | 'flag';
  text: string;
}

const KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch',
  'case', 'break', 'continue', 'default', 'try', 'catch', 'finally', 'throw', 'new', 'class',
  'extends', 'implements', 'interface', 'type', 'enum', 'import', 'export', 'from', 'as',
  'async', 'await', 'yield', 'true', 'false', 'null', 'undefined', 'void', 'typeof', 'in', 'of',
  'fn', 'pub', 'struct', 'impl', 'trait', 'match', 'mod', 'use', 'mut', 'ref', 'self', 'Self',
  'where', 'crate', 'super', 'move', 'loop', 'Some', 'None', 'Ok', 'Err',
  'def', 'lambda', 'pass', 'with', 'elif', 'and', 'or', 'not', 'is', 'None', 'True', 'False',
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'AND', 'OR', 'NOT',
  'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'ALTER', 'DROP',
  'ORDER', 'BY', 'GROUP', 'LIMIT', 'AS', 'CASE', 'WHEN', 'THEN', 'END', 'NULL', 'EXISTS',
  'TASK', 'TABLE', 'LIST', 'CALENDAR', 'SORT', 'ASC', 'DESC', 'FLATTEN', 'WITHOUT', 'ID',
  'select', 'from', 'where', 'join', 'insert', 'into', 'values', 'update', 'set', 'delete',
  'create', 'table', 'order', 'group', 'limit', 'sudo', 'export', 'echo', 'cd', 'ls', 'curl',
  'git', 'docker', 'cargo', 'npm', 'npx', 'python3', 'systemctl', 'ssh', 'scp', 'fi', 'then',
  'done', 'esac',
]);

// Combined tokenizer regex (ordered by priority)
const TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|--[^\n]*|#(?![0-9a-fA-F]{3,8}\b)[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|(?:^|(?<=\s))--?[a-zA-Z0-9_-]+|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*\()|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*:)|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;

export function tokenizeCode(code: string, lang: string): CodeToken[] {
  const norm = lang.trim().toLowerCase();
  if (!code) return [];
  if (norm === 'text' || norm === 'plain' || norm === 'txt') {
    return [{ type: 'plain', text: code }];
  }

  const tokens: CodeToken[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;

  while ((m = TOKEN_RE.exec(code)) !== null) {
    if (m.index > last) {
      tokens.push({ type: 'plain', text: code.slice(last, m.index) });
    }
    const tok = m[0];
    let type: CodeToken['type'] = 'plain';

    if (
      tok.startsWith('//') ||
      tok.startsWith('/*') ||
      (tok.startsWith('--') && (norm === 'sql' || norm === 'lua' || norm === 'haskell')) ||
      (tok.startsWith('#') &&
        norm !== 'c' &&
        norm !== 'cpp' &&
        norm !== 'css' &&
        norm !== 'scss' &&
        norm !== 'html')
    ) {
      type = 'comment';
    } else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) {
      type = 'string';
    } else if (/^\d/.test(tok)) {
      type = 'number';
    } else if (tok.startsWith('-')) {
      type = 'flag';
    } else if (KEYWORDS.has(tok)) {
      type = 'keyword';
    } else {
      const after = code.slice(m.index + tok.length);
      if (/^\s*\(/.test(after)) {
        type = 'fn';
      } else if (/^\s*:/.test(after) && (norm === 'json' || norm === 'yaml' || norm === 'yml' || norm === 'ts' || norm === 'typescript' || norm === 'js' || norm === 'javascript' || norm === 'css')) {
        type = 'prop';
      }
    }

    tokens.push({ type, text: tok });
    last = m.index + tok.length;
  }

  if (last < code.length) {
    tokens.push({ type: 'plain', text: code.slice(last) });
  }
  return tokens;
}

export function appendHighlightedCode(container: HTMLElement, code: string, lang: string) {
  const tokens = tokenizeCode(code, lang);
  for (const t of tokens) {
    if (t.type === 'plain') {
      container.appendChild(document.createTextNode(t.text));
    } else {
      const span = document.createElement('span');
      span.className = `tok-${t.type}`;
      span.textContent = t.text;
      container.appendChild(span);
    }
  }
}

export function formatCodeLangLabel(lang: string): string {
  const clean = lang.trim().toLowerCase();
  if (!clean) return 'TEXT';
  const aliases: Record<string, string> = {
    ts: 'TypeScript',
    tsx: 'TSX',
    js: 'JavaScript',
    jsx: 'JSX',
    py: 'Python',
    rs: 'Rust',
    sh: 'Shell',
    bash: 'Bash',
    zsh: 'Zsh',
    yml: 'YAML',
    yaml: 'YAML',
    json: 'JSON',
    sql: 'SQL',
    md: 'Markdown',
    html: 'HTML',
    css: 'CSS',
    go: 'Go',
    dockerfile: 'Dockerfile',
    toml: 'TOML',
  };
  return aliases[clean] ?? clean.toUpperCase();
}

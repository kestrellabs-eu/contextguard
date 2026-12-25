import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { LicenseManager } from './license';

interface SecretRule {
  id: string;
  label: string;
  regex: RegExp;
}

interface SecurityFinding {
  line: number;
  startChar: number;
  endChar: number;
  severity: vscode.DiagnosticSeverity;
  code: string;
  message: string;
  kind: 'secret' | 'mcp-root';
}

const MAX_SCAN_FILE_BYTES = 1 * 1024 * 1024; // 1 MB cap for config/env files

const SECRET_RULES: SecretRule[] = [
  {
    id: 'anthropic-api-key',
    label: 'Anthropic API key',
    regex: /sk-ant-[a-zA-Z0-9_-]{20,}/g
  },
  {
    id: 'openai-api-key',
    label: 'OpenAI API key',
    regex: /sk-(?!ant-)(?:proj-|live-|svcacct-)?[a-zA-Z0-9_-]{20,}/g
  },
  {
    id: 'github-token',
    label: 'GitHub token',
    regex: /(?:ghp_[a-zA-Z0-9]{30,}|github_pat_[a-zA-Z0-9_]{30,})/g
  },
  {
    id: 'stripe-live-key',
    label: 'Stripe live key',
    regex: /(?:sk|rk)_live_[a-zA-Z0-9]{16,}/g
  },
  {
    id: 'aws-access-key',
    label: 'AWS Access Key ID',
    regex: /\bAKIA[0-9A-Z]{16}\b/g
  },
  {
    id: 'slack-token',
    label: 'Slack token',
    regex: /\bxox[baprs]-[a-zA-Z0-9-]{10,}\b/g
  }
];

const PLACEHOLDER_HINT = /(example|placeholder|your[_-]?key|changeme|dummy|test[_-]?key|xxxx|000000)/i;

const BROAD_ROOT_VALUES = new Set<string>([
  '/',
  '\\',
  'C:\\',
  'C:\\\\',
  'C:/',
  'D:\\',
  'D:/',
  '~',
  '~/',
  '~\\',
  '$HOME',
  '${HOME}',
  '%USERPROFILE%',
  '/Users',
  '/home'
]);

const SKIPPED_DIRS = new Set<string>(['node_modules', '.git']);
const SKIPPED_JSON_FILES = new Set<string>(['package-lock.json', 'npm-shrinkwrap.json']);

export class McpSecurityLinter implements vscode.Disposable {
  private readonly diagnostics: vscode.DiagnosticCollection;
  private readonly outputChannel: vscode.OutputChannel;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly licenseManager: LicenseManager) {
    this.diagnostics = vscode.languages.createDiagnosticCollection('contextguard-security');
    this.outputChannel = vscode.window.createOutputChannel('ContextGuard Security');

    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument((doc) => {
        void this.maybeAutoLintDocument(doc);
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        void this.maybeAutoLintDocument(doc);
      }),
      vscode.workspace.onDidCloseTextDocument((doc) => {
        this.diagnostics.delete(doc.uri);
      })
    );
  }

  private async maybeAutoLintDocument(doc: vscode.TextDocument): Promise<void> {
    if (doc.uri.scheme !== 'file') {
      return;
    }

    const config = vscode.workspace.getConfiguration('contextguard');
    const autoScan = config.get<boolean>('autoScanMcpAndSecrets', true);
    if (!autoScan) {
      return;
    }

    if (!(await this.licenseManager.isPro())) {
      return;
    }

    const fsPath = doc.uri.fsPath;
    if (!isTargetFilePath(fsPath)) {
      return;
    }

    const findings = analyzeText(fsPath, doc.getText());
    this.applyDiagnostics(doc.uri, findings);
  }

  public async scanWorkspaceCommand(): Promise<void> {
    const allowed = await this.licenseManager.requirePro('MCP & Secret-Leak Linter');
    if (!allowed) {
      return;
    }

    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
      vscode.window.showWarningMessage('ContextGuard Security: Open a workspace folder to scan.');
      return;
    }

    this.diagnostics.clear();
    this.outputChannel.clear();
    this.outputChannel.appendLine(
      `[ContextGuard Security] Workspace scan started at ${new Date().toISOString()}`
    );

    let filesScanned = 0;
    let secretCount = 0;
    let broadRootCount = 0;
    let affectedFiles = 0;

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: 'ContextGuard: Scanning MCP configs & secrets...',
        cancellable: true
      },
      async (progress, token) => {
        for (const folder of folders) {
          if (token.isCancellationRequested) {
            break;
          }
          const rootPath = folder.uri.fsPath;
          const candidatePaths = await collectTargetFiles(rootPath, token);

          for (const filePath of candidatePaths) {
            if (token.isCancellationRequested) {
              break;
            }

            let content: string;
            try {
              const stat = await fs.promises.stat(filePath);
              if (stat.size > MAX_SCAN_FILE_BYTES) {
                continue;
              }
              content = await fs.promises.readFile(filePath, 'utf8');
            } catch {
              continue;
            }

            filesScanned++;
            const findings = analyzeText(filePath, content);
            const uri = vscode.Uri.file(filePath);
            this.applyDiagnostics(uri, findings);

            if (findings.length > 0) {
              affectedFiles++;
              const relPath = path.relative(rootPath, filePath).replace(/\\/g, '/');
              this.outputChannel.appendLine('');
              this.outputChannel.appendLine(`File: ${relPath}`);
              for (const finding of findings) {
                if (finding.kind === 'secret') {
                  secretCount++;
                } else {
                  broadRootCount++;
                }
                const level =
                  finding.severity === vscode.DiagnosticSeverity.Error ? 'ERROR' : 'WARN';
                this.outputChannel.appendLine(
                  `  [${level}] Line ${finding.line + 1}: ${finding.message}`
                );
              }
            }

            if (filesScanned % 50 === 0) {
              progress.report({ message: `${filesScanned} config/env files scanned...` });
            }
          }
        }
      }
    );

    this.outputChannel.appendLine('');
    this.outputChannel.appendLine(
      `Summary: Scanned ${filesScanned} file(s) · ${secretCount} secret(s) · ${broadRootCount} broad MCP root(s) across ${affectedFiles} file(s).`
    );

    const totalFindings = secretCount + broadRootCount;
    if (totalFindings === 0) {
      const action = await vscode.window.showInformationMessage(
        `ContextGuard Security: Scanned ${filesScanned} config/env file(s) — no exposed secrets or broad MCP roots found.`,
        'Show Output'
      );
      if (action === 'Show Output') {
        this.outputChannel.show(true);
      }
    } else {
      const action = await vscode.window.showWarningMessage(
        `ContextGuard Security: Found ${secretCount} exposed secret(s) and ${broadRootCount} broad MCP root(s) in ${affectedFiles} file(s).`,
        'Open Problems',
        'Show Output'
      );
      if (action === 'Open Problems') {
        await vscode.commands.executeCommand('workbench.actions.view.problems');
      } else if (action === 'Show Output') {
        this.outputChannel.show(true);
      }
    }
  }

  private applyDiagnostics(uri: vscode.Uri, findings: SecurityFinding[]): void {
    if (findings.length === 0) {
      this.diagnostics.delete(uri);
      return;
    }

    const vsDiagnostics = findings.map((f) => {
      const range = new vscode.Range(f.line, f.startChar, f.line, f.endChar);
      const diag = new vscode.Diagnostic(range, f.message, f.severity);
      diag.source = 'ContextGuard Security';
      diag.code = f.code;
      return diag;
    });

    this.diagnostics.set(uri, vsDiagnostics);
  }

  public dispose(): void {
    this.diagnostics.dispose();
    this.outputChannel.dispose();
    for (const d of this.disposables) {
      d.dispose();
    }
  }
}

async function collectTargetFiles(
  rootDir: string,
  token: vscode.CancellationToken
): Promise<string[]> {
  const results: string[] = [];
  const stack: string[] = [rootDir];

  while (stack.length > 0) {
    if (token.isCancellationRequested) {
      break;
    }

    const current = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (token.isCancellationRequested) {
        break;
      }
      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) {
          continue;
        }
        stack.push(fullPath);
      } else if (entry.isFile() && isTargetFilePath(fullPath)) {
        results.push(fullPath);
      }
    }
  }

  return results;
}

function isTargetFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized);

  if (
    base === 'mcp.json' ||
    base === 'claude_desktop_config.json' ||
    normalized.endsWith('/.cursor/mcp.json') ||
    normalized.endsWith('/.vscode/mcp.json')
  ) {
    return true;
  }

  if (base === '.env' || base.startsWith('.env.')) {
    return true;
  }

  if (base.endsWith('.json') && !SKIPPED_JSON_FILES.has(base)) {
    return true;
  }

  return false;
}

function isExampleEnvFile(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  return base === '.env.example' || base === '.env.sample' || base === '.env.template';
}

function isMcpConfigFile(filePath: string, content: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const base = path.posix.basename(normalized);
  if (
    base === 'mcp.json' ||
    base === 'claude_desktop_config.json' ||
    normalized.endsWith('/.cursor/mcp.json') ||
    normalized.endsWith('/.vscode/mcp.json')
  ) {
    return true;
  }
  if (base.endsWith('.json')) {
    return (
      content.includes('"mcpServers"') ||
      content.includes('@modelcontextprotocol/server-filesystem')
    );
  }
  return false;
}

function redactSecret(secret: string): string {
  const prefixLen = Math.min(7, Math.max(4, Math.floor(secret.length / 4)));
  return `${secret.slice(0, prefixLen)}...****`;
}

function analyzeText(filePath: string, content: string): SecurityFinding[] {
  const findings: SecurityFinding[] = [];
  const lines = content.split(/\r?\n/);
  const exampleEnv = isExampleEnvFile(filePath);

  // 1. Secret detection
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const line = lines[lineIdx];
    const matchedSpans: Array<[number, number]> = [];

    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = rule.regex.exec(line)) !== null) {
        const raw = match[0];
        const start = match.index;
        const end = start + raw.length;

        // Avoid placeholder false positives in .env.example / .env.sample / .env.template
        if (exampleEnv && PLACEHOLDER_HINT.test(raw)) {
          continue;
        }

        const overlaps = matchedSpans.some(([s, e]) => start < e && end > s);
        if (overlaps) {
          continue;
        }
        matchedSpans.push([start, end]);

        const redacted = redactSecret(raw);
        findings.push({
          line: lineIdx,
          startChar: start,
          endChar: end,
          severity: vscode.DiagnosticSeverity.Error,
          code: rule.id,
          kind: 'secret',
          message: `Exposed ${rule.label} detected (${redacted}). Move this credential to an ignored local secret store or environment variable and rotate the key.`
        });
      }
    }
  }

  // 2. Overly broad MCP filesystem roots
  if (isMcpConfigFile(filePath, content)) {
    const inMcpContext =
      content.includes('"mcpServers"') ||
      content.includes('"servers"') ||
      content.includes('"roots"') ||
      content.includes('"args"');

    if (inMcpContext) {
      const stringLiteralRegex = /"((?:\\.|[^"\\])*)"/g;
      for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        stringLiteralRegex.lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = stringLiteralRegex.exec(line)) !== null) {
          const rawLiteral = match[1];
          const unescaped = rawLiteral.replace(/\\\\/g, '\\');

          // Skip JSON property keys (followed by optional whitespace and ':')
          const afterQuoteIdx = match.index + match[0].length;
          const restOfLine = line.slice(afterQuoteIdx).trimStart();
          if (restOfLine.startsWith(':')) {
            continue;
          }

          if (BROAD_ROOT_VALUES.has(rawLiteral) || BROAD_ROOT_VALUES.has(unescaped)) {
            findings.push({
              line: lineIdx,
              startChar: match.index,
              endChar: afterQuoteIdx,
              severity: vscode.DiagnosticSeverity.Warning,
              code: 'broad-mcp-root',
              kind: 'mcp-root',
              message: `Overly broad MCP filesystem root "${unescaped}". Restrict MCP server access to a specific project folder instead of root or home directories.`
            });
          }
        }
      }
    }
  }

  return findings;
}

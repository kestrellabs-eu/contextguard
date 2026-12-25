import { execFile } from 'child_process';
import { promisify } from 'util';
import * as vscode from 'vscode';
import { LicenseManager } from './license';
import { estimateModelCosts, estimateTokens, formatTokenCount } from './tokenizer';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 20 * 1024 * 1024; // 20 MB

interface FileDiffStat {
  filePath: string;
  unstagedTokens: number;
  stagedTokens: number;
  totalTokens: number;
}

let sharedOutputChannel: vscode.OutputChannel | undefined;

function getOutputChannel(): vscode.OutputChannel {
  if (!sharedOutputChannel) {
    sharedOutputChannel = vscode.window.createOutputChannel('ContextGuard: Git Diff Cost');
  }
  return sharedOutputChannel;
}

export async function estimateGitDiffCost(licenseManager: LicenseManager): Promise<void> {
  const allowed = await licenseManager.requirePro('Git-Diff Token Cost Estimator');
  if (!allowed) {
    return;
  }

  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) {
    vscode.window.showWarningMessage(
      'ContextGuard: Open a workspace folder to estimate Git diff token cost.'
    );
    return;
  }

  const cwd = workspaceFolder.uri.fsPath;

  let unstagedDiff = '';
  let stagedDiff = '';

  try {
    const [unstagedRes, stagedRes] = await Promise.all([
      runGitDiff(cwd, ['diff']),
      runGitDiff(cwd, ['diff', '--cached'])
    ]);
    unstagedDiff = unstagedRes;
    stagedDiff = stagedRes;
  } catch (err) {
    const message = formatGitError(err);
    vscode.window.showWarningMessage(`ContextGuard Git Diff Cost: ${message}`);
    return;
  }

  const unstagedTokens = estimateTokens(unstagedDiff);
  const stagedTokens = estimateTokens(stagedDiff);
  const totalTokens = unstagedTokens + stagedTokens;

  if (totalTokens === 0) {
    vscode.window.showInformationMessage(
      'ContextGuard: No unstaged or staged git diff changes found (0 tokens).'
    );
    return;
  }

  const fileBreakdown = buildPerFileBreakdown(unstagedDiff, stagedDiff);
  const modelCosts = estimateModelCosts(totalTokens);

  const config = vscode.workspace.getConfiguration('contextguard');
  const contextWindowTokens = Math.max(8000, config.get<number>('contextWindowTokens', 200000));
  const pctWindow = ((totalTokens / contextWindowTokens) * 100).toFixed(2);

  const channel = getOutputChannel();
  channel.clear();
  channel.appendLine('====================================================================');
  channel.appendLine(`ContextGuard: Git Diff Token Cost Report — ${workspaceFolder.name}`);
  channel.appendLine(`Generated: ${new Date().toLocaleString()}`);
  channel.appendLine('====================================================================');
  channel.appendLine('');
  channel.appendLine('Summary');
  channel.appendLine(`  Unstaged diff : ~${formatTokenCount(unstagedTokens)} tokens (${unstagedTokens.toLocaleString()})`);
  channel.appendLine(`  Staged diff   : ~${formatTokenCount(stagedTokens)} tokens (${stagedTokens.toLocaleString()})`);
  channel.appendLine(`  Combined diff : ~${formatTokenCount(totalTokens)} tokens (${totalTokens.toLocaleString()})`);
  channel.appendLine(
    `  Context share : ${pctWindow}% of ${formatTokenCount(contextWindowTokens)} reference window`
  );
  channel.appendLine('');
  channel.appendLine('Estimated Input Cost by Model');
  for (const item of modelCosts) {
    const modelCol = item.model.padEnd(22, ' ');
    const rateCol = `$${item.inputPerMillionUsd.toFixed(2)}/1M`.padStart(10, ' ');
    const costCol = formatUsd(item.estimatedCostUsd).padStart(10, ' ');
    channel.appendLine(`  ${modelCol} ${rateCol}   ->  ${costCol}`);
  }
  channel.appendLine('');
  channel.appendLine(`Per-File Diff Breakdown (${fileBreakdown.length} file${fileBreakdown.length === 1 ? '' : 's'})`);
  for (const file of fileBreakdown) {
    const scope =
      file.stagedTokens > 0 && file.unstagedTokens > 0
        ? 'staged+unstaged'
        : file.stagedTokens > 0
          ? 'staged'
          : 'unstaged';
    const pct = ((file.totalTokens / totalTokens) * 100).toFixed(1).padStart(5, ' ');
    const tok = formatTokenCount(file.totalTokens).padStart(8, ' ');
    channel.appendLine(`  ${tok} (${pct}%)  [${scope.padEnd(15, ' ')}]  ${file.filePath}`);
  }

  const sonnet = modelCosts.find((m) => m.model.toLowerCase().includes('sonnet'));
  const gpt4o = modelCosts.find((m) => m.model.toLowerCase().includes('gpt-4o'));
  const costSnippetParts: string[] = [];
  if (sonnet) {
    costSnippetParts.push(`~${formatUsd(sonnet.estimatedCostUsd)} ${sonnet.model}`);
  }
  if (gpt4o) {
    costSnippetParts.push(`~${formatUsd(gpt4o.estimatedCostUsd)} ${gpt4o.model}`);
  }
  if (costSnippetParts.length === 0 && modelCosts.length > 0) {
    costSnippetParts.push(`~${formatUsd(modelCosts[0].estimatedCostUsd)} ${modelCosts[0].model}`);
  }

  const summaryMsg = `Git diff: ~${formatTokenCount(totalTokens)} tokens (${costSnippetParts.join(' / ')})`;
  const choice = await vscode.window.showInformationMessage(summaryMsg, 'View Breakdown');
  if (choice === 'View Breakdown') {
    channel.show(true);
  }
}

async function pickWorkspaceFolder(): Promise<vscode.WorkspaceFolder | undefined> {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  return vscode.window.showWorkspaceFolderPick({
    placeHolder: 'Select workspace folder for Git Diff Cost Estimator'
  });
}

async function runGitDiff(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: GIT_MAX_BUFFER,
    windowsHide: true
  });
  return stdout;
}

function buildPerFileBreakdown(unstagedDiff: string, stagedDiff: string): FileDiffStat[] {
  const map = new Map<string, FileDiffStat>();

  const ingest = (rawDiff: string, kind: 'unstaged' | 'staged'): void => {
    if (!rawDiff.trim()) {
      return;
    }
    const sections = rawDiff.split(/^diff --git /m).filter((s) => s.trim().length > 0);
    for (const section of sections) {
      const fullSection = `diff --git ${section}`;
      const firstLine = section.split(/\r?\n/, 1)[0] ?? '';
      const filePath = extractFilePath(firstLine);
      const tokens = estimateTokens(fullSection);

      const entry = map.get(filePath) ?? {
        filePath,
        unstagedTokens: 0,
        stagedTokens: 0,
        totalTokens: 0
      };
      if (kind === 'unstaged') {
        entry.unstagedTokens += tokens;
      } else {
        entry.stagedTokens += tokens;
      }
      entry.totalTokens = entry.unstagedTokens + entry.stagedTokens;
      map.set(filePath, entry);
    }
  };

  ingest(unstagedDiff, 'unstaged');
  ingest(stagedDiff, 'staged');

  return Array.from(map.values()).sort((a, b) => b.totalTokens - a.totalTokens);
}

function extractFilePath(diffHeaderRest: string): string {
  // Format: a/path/to/file b/path/to/file (or quoted paths)
  const bMatch = diffHeaderRest.match(/\sb\/(.+)$/);
  if (bMatch && bMatch[1]) {
    return bMatch[1].replace(/^"|"$/g, '');
  }
  const parts = diffHeaderRest.trim().split(/\s+/);
  return parts[parts.length - 1] || '(unknown file)';
}

function formatUsd(amount: number): string {
  if (amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

function formatGitError(err: unknown): string {
  const errorObj = err as NodeJS.ErrnoException & { stderr?: string };
  if (errorObj?.code === 'ENOENT') {
    return 'Git executable was not found in PATH.';
  }
  const stderr = typeof errorObj?.stderr === 'string' ? errorObj.stderr.trim() : '';
  if (/not a git repository/i.test(stderr)) {
    return 'This workspace folder is not a Git repository.';
  }
  if (stderr) {
    return stderr;
  }
  return err instanceof Error ? err.message : String(err);
}

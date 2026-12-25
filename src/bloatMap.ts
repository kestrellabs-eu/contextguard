import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { appendIgnoreEntry, generateIgnoreFiles, loadIgnoreMatchers } from './ignoreGenerator';
import { LicenseManager } from './license';
import { estimateModelCosts, estimateTokens, formatTokenCount } from './tokenizer';

const MAX_FILE_READ_BYTES = 2 * 1024 * 1024; // 2 MB cap per file
const BINARY_PROBE_BYTES = 1024;
const MAX_SCANNED_FILES = 25000;

const BINARY_EXTENSIONS = new Set<string>([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.tiff', '.tif', '.ico', '.icns',
  '.pdf', '.zip', '.tar', '.gz', '.bz2', '.xz', '.7z', '.rar', '.zst',
  '.wasm', '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.o', '.a', '.lib', '.node',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.webm', '.mov', '.avi', '.mkv',
  '.sqlite', '.sqlite3', '.db', '.pyc', '.pyo', '.class', '.jar', '.war', '.vsix',
  '.psd', '.ai', '.sketch', '.fig', '.blend', '.fbx', '.glb', '.gltf'
]);

interface FileTokenStat {
  relPath: string;
  folder: string;
  topFolder: string;
  tokens: number;
  bytes: number;
  truncated: boolean;
}

interface FolderTokenStat {
  folder: string;
  tokens: number;
  fileCount: number;
  isTopLevel: boolean;
}

interface BloatScanResult {
  workspaceName: string;
  workspaceRoot: string;
  totalTokens: number;
  scannedFiles: number;
  skippedBinaryFiles: number;
  filesOverWarning: number;
  warningThresholdTokens: number;
  contextWindowTokens: number;
  sonnetCostUsd: number;
  sonnetModelName: string;
  topFolders: FolderTokenStat[];
  nestedFolders: FolderTokenStat[];
  files: FileTokenStat[];
  cappedAtMaxFiles: boolean;
  scannedAt: string;
}

interface WebviewMessage {
  type: 'ignore' | 'openFile' | 'refresh' | 'generateIgnores';
  pattern?: string;
  relPath?: string;
}

let activePanel: vscode.WebviewPanel | undefined;
let activeMessageDisposable: vscode.Disposable | undefined;

export async function openContextBloatMap(
  context: vscode.ExtensionContext,
  licenseManager: LicenseManager
): Promise<void> {
  const allowed = await licenseManager.requirePro('Workspace Context Bloat Map');
  if (!allowed) {
    return;
  }

  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) {
    vscode.window.showWarningMessage('ContextGuard: Open a workspace folder to inspect Context Bloat Map.');
    return;
  }

  const panel = getOrCreatePanel(context);

  const runScanAndRender = async (): Promise<void> => {
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `ContextGuard: Scanning ${workspaceFolder.name} for context bloat...`,
        cancellable: true
      },
      async (progress, token) => {
        return scanWorkspace(workspaceFolder, progress, token);
      }
    );

    if (activePanel !== panel) {
      return;
    }
    panel.webview.html = renderWebviewHtml(panel.webview, result);
  };

  activeMessageDisposable?.dispose();
  activeMessageDisposable = panel.webview.onDidReceiveMessage(async (msg: WebviewMessage) => {
    if (!msg || typeof msg.type !== 'string') {
      return;
    }

    try {
      if (msg.type === 'refresh') {
        await runScanAndRender();
      } else if (msg.type === 'generateIgnores') {
        await generateIgnoreFiles(workspaceFolder);
        await runScanAndRender();
      } else if (msg.type === 'openFile' && typeof msg.relPath === 'string' && msg.relPath.length > 0) {
        const fullPath = path.resolve(workspaceFolder.uri.fsPath, msg.relPath);
        if (!isPathInside(workspaceFolder.uri.fsPath, fullPath)) {
          return;
        }
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(fullPath));
        await vscode.window.showTextDocument(doc, vscode.ViewColumn.Beside);
      } else if (msg.type === 'ignore' && typeof msg.pattern === 'string' && msg.pattern.trim().length > 0) {
        const pattern = msg.pattern.trim();
        await appendIgnoreEntry(workspaceFolder.uri.fsPath, pattern);
        vscode.window.showInformationMessage(
          `ContextGuard: Added "${pattern}" to ignore files and re-scanning.`
        );
        await runScanAndRender();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`ContextGuard Bloat Map error: ${message}`);
    }
  });

  await runScanAndRender();
}

function getOrCreatePanel(context: vscode.ExtensionContext): vscode.WebviewPanel {
  if (activePanel) {
    activePanel.reveal(vscode.ViewColumn.One);
    return activePanel;
  }

  const panel = vscode.window.createWebviewPanel(
    'contextguard.bloatMap',
    'ContextGuard: Context Bloat Map',
    vscode.ViewColumn.One,
    {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [context.extensionUri]
    }
  );

  panel.onDidDispose(() => {
    activeMessageDisposable?.dispose();
    activeMessageDisposable = undefined;
    if (activePanel === panel) {
      activePanel = undefined;
    }
  });

  activePanel = panel;
  return panel;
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
    placeHolder: 'Select workspace folder for ContextGuard Bloat Map'
  });
}

function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function scanWorkspace(
  workspaceFolder: vscode.WorkspaceFolder,
  progress: vscode.Progress<{ message?: string; increment?: number }>,
  cancellationToken: vscode.CancellationToken
): Promise<BloatScanResult> {
  const workspaceRoot = workspaceFolder.uri.fsPath;
  const isIgnored = await loadIgnoreMatchers(workspaceRoot);

  const config = vscode.workspace.getConfiguration('contextguard');
  const warningThresholdTokens = Math.max(500, config.get<number>('warningThresholdTokens', 8000));
  const contextWindowTokens = Math.max(8000, config.get<number>('contextWindowTokens', 200000));

  const files: FileTokenStat[] = [];
  const topFolderMap = new Map<string, { tokens: number; fileCount: number }>();
  const nestedFolderMap = new Map<string, { tokens: number; fileCount: number }>();

  let totalTokens = 0;
  let skippedBinaryFiles = 0;
  let filesOverWarning = 0;
  let cappedAtMaxFiles = false;

  const stack: string[] = [workspaceRoot];

  while (stack.length > 0) {
    if (cancellationToken.isCancellationRequested) {
      break;
    }
    if (files.length >= MAX_SCANNED_FILES) {
      cappedAtMaxFiles = true;
      break;
    }

    const currentDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (cancellationToken.isCancellationRequested) {
        break;
      }
      if (files.length >= MAX_SCANNED_FILES) {
        cappedAtMaxFiles = true;
        break;
      }

      if (entry.isSymbolicLink()) {
        continue;
      }

      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(workspaceRoot, fullPath).replace(/\\/g, '/');

      if (entry.isDirectory()) {
        if (entry.name === '.git') {
          continue;
        }
        if (isIgnored(relPath) || isIgnored(`${relPath}/`)) {
          continue;
        }
        stack.push(fullPath);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (isIgnored(relPath)) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) {
        skippedBinaryFiles++;
        continue;
      }

      const fileResult = await readAndEstimateFile(fullPath);
      if (fileResult === 'binary') {
        skippedBinaryFiles++;
        continue;
      }
      if (fileResult === 'error') {
        continue;
      }

      const { tokens, bytes, truncated } = fileResult;
      const slashIndex = relPath.indexOf('/');
      const topFolder = slashIndex === -1 ? '(root)' : relPath.slice(0, slashIndex);
      const lastSlash = relPath.lastIndexOf('/');
      const parentFolder = lastSlash === -1 ? '(root)' : relPath.slice(0, lastSlash);

      files.push({
        relPath,
        folder: parentFolder,
        topFolder,
        tokens,
        bytes,
        truncated
      });

      totalTokens += tokens;
      if (tokens >= warningThresholdTokens) {
        filesOverWarning++;
      }

      const topAgg = topFolderMap.get(topFolder) ?? { tokens: 0, fileCount: 0 };
      topAgg.tokens += tokens;
      topAgg.fileCount += 1;
      topFolderMap.set(topFolder, topAgg);

      // Aggregate nested parent folders
      if (lastSlash === -1) {
        const rootAgg = nestedFolderMap.get('(root)') ?? { tokens: 0, fileCount: 0 };
        rootAgg.tokens += tokens;
        rootAgg.fileCount += 1;
        nestedFolderMap.set('(root)', rootAgg);
      } else {
        const parts = relPath.slice(0, lastSlash).split('/');
        let prefix = '';
        for (const part of parts) {
          prefix = prefix ? `${prefix}/${part}` : part;
          const agg = nestedFolderMap.get(prefix) ?? { tokens: 0, fileCount: 0 };
          agg.tokens += tokens;
          agg.fileCount += 1;
          nestedFolderMap.set(prefix, agg);
        }
      }

      if (files.length % 200 === 0) {
        progress.report({ message: `${files.length} files scanned...` });
      }
    }
  }

  files.sort((a, b) => b.tokens - a.tokens);

  const topFolders: FolderTokenStat[] = Array.from(topFolderMap.entries())
    .map(([folder, agg]) => ({
      folder,
      tokens: agg.tokens,
      fileCount: agg.fileCount,
      isTopLevel: true
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const nestedFolders: FolderTokenStat[] = Array.from(nestedFolderMap.entries())
    .map(([folder, agg]) => ({
      folder,
      tokens: agg.tokens,
      fileCount: agg.fileCount,
      isTopLevel: !folder.includes('/')
    }))
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 100);

  const costs = estimateModelCosts(totalTokens);
  const sonnetCost =
    costs.find((c) => c.model.toLowerCase().includes('sonnet')) ??
    costs[0] ?? {
      model: 'Claude Sonnet',
      inputPerMillionUsd: 3,
      estimatedCostUsd: (totalTokens / 1_000_000) * 3
    };

  return {
    workspaceName: workspaceFolder.name,
    workspaceRoot,
    totalTokens,
    scannedFiles: files.length,
    skippedBinaryFiles,
    filesOverWarning,
    warningThresholdTokens,
    contextWindowTokens,
    sonnetCostUsd: sonnetCost.estimatedCostUsd,
    sonnetModelName: sonnetCost.model,
    topFolders,
    nestedFolders,
    files: files.slice(0, 500),
    cappedAtMaxFiles,
    scannedAt: new Date().toLocaleTimeString()
  };
}

async function readAndEstimateFile(
  filePath: string
): Promise<{ tokens: number; bytes: number; truncated: boolean } | 'binary' | 'error'> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    const stat = await fs.promises.stat(filePath);
    if (stat.size === 0) {
      return { tokens: 0, bytes: 0, truncated: false };
    }

    const bytesToRead = Math.min(stat.size, MAX_FILE_READ_BYTES);
    const buffer = Buffer.allocUnsafe(bytesToRead);
    handle = await fs.promises.open(filePath, 'r');
    const { bytesRead } = await handle.read(buffer, 0, bytesToRead, 0);

    const probeLen = Math.min(bytesRead, BINARY_PROBE_BYTES);
    for (let i = 0; i < probeLen; i++) {
      if (buffer[i] === 0) {
        return 'binary';
      }
    }

    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const sampleTokens = estimateTokens(text);
    const truncated = stat.size > MAX_FILE_READ_BYTES;
    const tokens =
      truncated && bytesRead > 0
        ? Math.round(sampleTokens * (stat.size / bytesRead))
        : sampleTokens;

    return { tokens, bytes: stat.size, truncated };
  } catch {
    return 'error';
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // ignore close error
      }
    }
  }
}

function renderWebviewHtml(webview: vscode.Webview, data: BloatScanResult): string {
  const nonce = crypto.randomBytes(16).toString('base64');
  const csp = [
    `default-src 'none'`,
    `style-src ${webview.cspSource} 'nonce-${nonce}'`,
    `script-src 'nonce-${nonce}'`
  ].join('; ');

  const payloadJson = JSON.stringify({
    ...data,
    formattedTotalTokens: formatTokenCount(data.totalTokens),
    formattedWarningThreshold: formatTokenCount(data.warningThresholdTokens),
    formattedContextWindow: formatTokenCount(data.contextWindowTokens)
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ContextGuard: Context Bloat Map</title>
  <style nonce="${nonce}">
    :root {
      --bg: var(--vscode-editor-background);
      --fg: var(--vscode-foreground);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
      --card-bg: var(--vscode-sideBar-background, rgba(128, 128, 128, 0.08));
      --hover-bg: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.14));
      --btn-bg: var(--vscode-button-background);
      --btn-fg: var(--vscode-button-foreground);
      --btn-hover: var(--vscode-button-hoverBackground);
      --btn-sec-bg: var(--vscode-button-secondaryBackground, rgba(128, 128, 128, 0.2));
      --btn-sec-fg: var(--vscode-button-secondaryForeground, var(--fg));
      --btn-sec-hover: var(--vscode-button-secondaryHoverBackground, rgba(128, 128, 128, 0.3));
      --input-bg: var(--vscode-input-background);
      --input-fg: var(--vscode-input-foreground);
      --input-border: var(--vscode-input-border, var(--border));
      --warn: var(--vscode-editorWarning-foreground, #cca700);
      --accent: var(--vscode-charts-blue, #3794ff);
      --accent2: var(--vscode-charts-purple, #b180d7);
      --accent3: var(--vscode-charts-green, #89d185);
      --accent4: var(--vscode-charts-orange, #d18616);
      --accent5: var(--vscode-charts-red, #f14c4c);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      padding: 20px 24px 40px;
      background: var(--bg);
      color: var(--fg);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size, 13px);
      line-height: 1.45;
    }

    .header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
      margin-bottom: 20px;
    }

    .header-title h1 {
      margin: 0 0 4px;
      font-size: 18px;
      font-weight: 600;
    }

    .header-sub {
      color: var(--muted);
      font-size: 12px;
    }

    .header-actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }

    button {
      border: none;
      border-radius: 3px;
      padding: 6px 12px;
      font-size: 12px;
      font-family: inherit;
      cursor: pointer;
      background: var(--btn-bg);
      color: var(--btn-fg);
      transition: opacity 0.12s ease;
    }

    button:hover {
      background: var(--btn-hover);
    }

    button.secondary {
      background: var(--btn-sec-bg);
      color: var(--btn-sec-fg);
    }

    button.secondary:hover {
      background: var(--btn-sec-hover);
    }

    button.small {
      padding: 3px 8px;
      font-size: 11px;
    }

    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }

    .kpi-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 14px 16px;
    }

    .kpi-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin-bottom: 6px;
    }

    .kpi-value {
      font-size: 22px;
      font-weight: 700;
      margin-bottom: 4px;
    }

    .kpi-value.warn {
      color: var(--warn);
    }

    .kpi-meta {
      font-size: 11px;
      color: var(--muted);
    }

    .section {
      margin-bottom: 28px;
    }

    .section-header {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }

    .section-header h2 {
      margin: 0;
      font-size: 15px;
      font-weight: 600;
    }

    .treemap {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-bottom: 16px;
      min-height: 76px;
    }

    .treemap-block {
      min-width: 110px;
      min-height: 64px;
      padding: 8px 10px;
      border-radius: 5px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      cursor: pointer;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      overflow: hidden;
      transition: transform 0.1s ease, filter 0.1s ease;
    }

    .treemap-block:hover {
      filter: brightness(1.12);
      transform: translateY(-1px);
    }

    .treemap-block.active {
      outline: 2px solid var(--fg);
    }

    .treemap-name {
      font-weight: 600;
      font-size: 12px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }

    .treemap-stats {
      font-size: 11px;
      opacity: 0.9;
    }

    .tab-group {
      display: inline-flex;
      gap: 4px;
    }

    .tab-btn.active {
      background: var(--btn-bg);
      color: var(--btn-fg);
    }

    .folder-list {
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }

    .folder-row {
      display: grid;
      grid-template-columns: minmax(160px, 1.6fr) minmax(120px, 2fr) 90px 64px 104px;
      align-items: center;
      gap: 10px;
      padding: 8px 12px;
      border-bottom: 1px solid var(--border);
    }

    .folder-row:last-child {
      border-bottom: none;
    }

    .folder-row:hover {
      background: var(--hover-bg);
    }

    .folder-name {
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: pointer;
    }

    .folder-name:hover {
      text-decoration: underline;
    }

    .bar-track {
      height: 8px;
      background: rgba(128, 128, 128, 0.2);
      border-radius: 4px;
      overflow: hidden;
    }

    .bar-fill {
      height: 100%;
      border-radius: 4px;
      background: var(--accent);
    }

    .bar-fill.warn {
      background: var(--warn);
    }

    .num {
      text-align: right;
      font-variant-numeric: tabular-nums;
      font-size: 12px;
    }

    .filter-bar {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    input[type="text"] {
      background: var(--input-bg);
      color: var(--input-fg);
      border: 1px solid var(--input-border);
      border-radius: 3px;
      padding: 5px 10px;
      font-size: 12px;
      min-width: 240px;
      outline: none;
    }

    input[type="text"]:focus {
      border-color: var(--accent);
    }

    table {
      width: 100%;
      border-collapse: collapse;
      border: 1px solid var(--border);
      border-radius: 6px;
      overflow: hidden;
    }

    th, td {
      padding: 8px 10px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      font-size: 12px;
    }

    th {
      background: var(--card-bg);
      color: var(--muted);
      font-weight: 600;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }

    tr:hover td {
      background: var(--hover-bg);
    }

    .file-path {
      font-family: var(--vscode-editor-font-family, monospace);
      word-break: break-all;
    }

    .badge-warn {
      display: inline-block;
      margin-left: 6px;
      padding: 1px 5px;
      border-radius: 3px;
      font-size: 10px;
      font-weight: 600;
      background: rgba(204, 167, 0, 0.2);
      color: var(--warn);
    }

    .actions-cell {
      white-space: nowrap;
      text-align: right;
    }

    .actions-cell button {
      margin-left: 4px;
    }

    .empty-state {
      padding: 24px;
      text-align: center;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-title">
      <h1 id="wsTitle">Context Bloat Map</h1>
      <div class="header-sub" id="wsSub"></div>
    </div>
    <div class="header-actions">
      <button id="btnRefresh">Refresh Scan</button>
      <button id="btnGenerateIgnores" class="secondary">Generate Ignore Files</button>
    </div>
  </div>

  <div class="kpi-grid" id="kpiGrid"></div>

  <div class="section">
    <div class="section-header">
      <h2>Folder Breakdown</h2>
      <div class="tab-group">
        <button id="tabTopFolders" class="secondary small active">Top-Level Folders</button>
        <button id="tabNestedFolders" class="secondary small">Nested Folders</button>
      </div>
    </div>
    <div class="treemap" id="treemap"></div>
    <div class="folder-list" id="folderList"></div>
  </div>

  <div class="section">
    <div class="section-header">
      <h2 id="filesHeading">Top Token-Hogging Files</h2>
      <div class="filter-bar">
        <input type="text" id="fileSearch" placeholder="Filter files by path..." />
        <button id="btnClearFilter" class="secondary small" style="display:none;">Clear Filter</button>
      </div>
    </div>
    <table>
      <thead>
        <tr>
          <th style="width: 42%;">File</th>
          <th style="width: 22%;">Share</th>
          <th style="width: 11%; text-align: right;">Tokens</th>
          <th style="width: 9%; text-align: right;">% Total</th>
          <th style="width: 16%; text-align: right;">Actions</th>
        </tr>
      </thead>
      <tbody id="filesBody"></tbody>
    </table>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    const data = ${payloadJson};

    const PALETTE = [
      'rgba(55, 148, 255, 0.28)',
      'rgba(177, 128, 215, 0.28)',
      'rgba(137, 209, 133, 0.26)',
      'rgba(209, 134, 22, 0.28)',
      'rgba(241, 76, 76, 0.26)',
      'rgba(78, 201, 176, 0.26)'
    ];

    let folderMode = 'top';
    let selectedFolderFilter = '';

    function esc(str) {
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    }

    function fmtTokens(n) {
      if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
      if (n >= 1000) return (n / 1000).toFixed(1) + 'k';
      return String(n);
    }

    function fmtCost(usd) {
      if (usd < 0.01) return '$' + usd.toFixed(4);
      return '$' + usd.toFixed(2);
    }

    function renderHeaderAndKpis() {
      document.getElementById('wsTitle').textContent = 'Context Bloat Map — ' + data.workspaceName;
      const capNote = data.cappedAtMaxFiles ? ' (capped at 25,000 files)' : '';
      document.getElementById('wsSub').textContent =
        'Last scanned at ' + data.scannedAt + ' · Respects .cursorignore / .claudeignore' + capNote;

      const pctWindow = data.contextWindowTokens > 0
        ? ((data.totalTokens / data.contextWindowTokens) * 100).toFixed(1)
        : '0.0';

      document.getElementById('kpiGrid').innerHTML = [
        {
          label: 'Total Workspace Tokens',
          value: data.formattedTotalTokens,
          meta: pctWindow + '% of ' + data.formattedContextWindow + ' context window',
          warn: false
        },
        {
          label: 'Scanned Files',
          value: data.scannedFiles.toLocaleString(),
          meta: data.skippedBinaryFiles.toLocaleString() + ' binary files skipped',
          warn: false
        },
        {
          label: 'Files Over Warning Threshold',
          value: data.filesOverWarning.toLocaleString(),
          meta: 'Threshold: >= ' + data.formattedWarningThreshold + ' tokens',
          warn: data.filesOverWarning > 0
        },
        {
          label: 'Est. Full-Context Read Cost',
          value: fmtCost(data.sonnetCostUsd),
          meta: data.sonnetModelName + ' (input tokens)',
          warn: false
        }
      ].map(c => \`
        <div class="kpi-card">
          <div class="kpi-label">\${esc(c.label)}</div>
          <div class="kpi-value \${c.warn ? 'warn' : ''}">\${esc(c.value)}</div>
          <div class="kpi-meta">\${esc(c.meta)}</div>
        </div>
      \`).join('');
    }

    function renderTreemap() {
      const container = document.getElementById('treemap');
      const folders = data.topFolders.slice(0, 12);
      if (folders.length === 0 || data.totalTokens === 0) {
        container.innerHTML = '<div class="empty-state">No scannable text files found in workspace.</div>';
        return;
      }

      container.innerHTML = folders.map((f, idx) => {
        const pct = (f.tokens / data.totalTokens) * 100;
        const grow = Math.max(1, Math.round(pct * 10));
        const basis = Math.max(115, Math.min(320, Math.round(pct * 5)));
        const bg = PALETTE[idx % PALETTE.length];
        const activeClass = selectedFolderFilter === f.folder ? 'active' : '';
        return \`
          <div class="treemap-block \${activeClass}" data-folder="\${esc(f.folder)}"
               style="flex: \${grow} 1 \${basis}px; background: \${bg};"
               title="\${esc(f.folder)} — \${fmtTokens(f.tokens)} tokens (\${pct.toFixed(1)}%)">
            <div class="treemap-name">\${esc(f.folder)}</div>
            <div class="treemap-stats">\${fmtTokens(f.tokens)} · \${pct.toFixed(1)}% · \${f.fileCount} files</div>
          </div>
        \`;
      }).join('');

      container.querySelectorAll('.treemap-block').forEach(el => {
        el.addEventListener('click', () => {
          const folder = el.getAttribute('data-folder') || '';
          selectedFolderFilter = selectedFolderFilter === folder ? '' : folder;
          renderTreemap();
          renderFiles();
        });
      });
    }

    function renderFolders() {
      const list = document.getElementById('folderList');
      const folders = (folderMode === 'top' ? data.topFolders : data.nestedFolders).slice(0, 40);
      if (folders.length === 0) {
        list.innerHTML = '<div class="empty-state">No folders to display.</div>';
        return;
      }

      const maxTokens = Math.max(1, folders[0].tokens);
      list.innerHTML = folders.map(f => {
        const pctTotal = data.totalTokens > 0 ? (f.tokens / data.totalTokens) * 100 : 0;
        const barPct = Math.max(2, (f.tokens / maxTokens) * 100);
        const canIgnore = f.folder !== '(root)';
        const ignoreBtn = canIgnore
          ? \`<button class="secondary small btn-ignore-folder" data-pattern="\${esc(f.folder)}/">Ignore Folder</button>\`
          : \`<span style="color: var(--muted); font-size: 11px;">Root</span>\`;
        return \`
          <div class="folder-row">
            <div class="folder-name" data-folder="\${esc(f.folder)}" title="Click to filter files in \${esc(f.folder)}">
              \${esc(f.folder)} <span style="color: var(--muted);">(\${f.fileCount})</span>
            </div>
            <div class="bar-track"><div class="bar-fill" style="width: \${barPct.toFixed(1)}%"></div></div>
            <div class="num">\${fmtTokens(f.tokens)}</div>
            <div class="num">\${pctTotal.toFixed(1)}%</div>
            <div style="text-align: right;">\${ignoreBtn}</div>
          </div>
        \`;
      }).join('');

      list.querySelectorAll('.folder-name').forEach(el => {
        el.addEventListener('click', () => {
          const folder = el.getAttribute('data-folder') || '';
          selectedFolderFilter = selectedFolderFilter === folder ? '' : folder;
          renderTreemap();
          renderFiles();
        });
      });

      list.querySelectorAll('.btn-ignore-folder').forEach(btn => {
        btn.addEventListener('click', () => {
          const pattern = btn.getAttribute('data-pattern');
          if (pattern) {
            vscode.postMessage({ type: 'ignore', pattern });
          }
        });
      });
    }

    function renderFiles() {
      const searchVal = (document.getElementById('fileSearch').value || '').trim().toLowerCase();
      const clearBtn = document.getElementById('btnClearFilter');
      clearBtn.style.display = (searchVal || selectedFolderFilter) ? 'inline-block' : 'none';

      const filtered = data.files.filter(f => {
        if (selectedFolderFilter) {
          if (selectedFolderFilter === '(root)') {
            if (f.folder !== '(root)') return false;
          } else {
            if (f.relPath !== selectedFolderFilter && !f.relPath.startsWith(selectedFolderFilter + '/')) {
              return false;
            }
          }
        }
        if (searchVal && !f.relPath.toLowerCase().includes(searchVal)) {
          return false;
        }
        return true;
      });

      const heading = document.getElementById('filesHeading');
      heading.textContent = selectedFolderFilter
        ? 'Top Token-Hogging Files in ' + selectedFolderFilter + ' (' + filtered.length + ')'
        : 'Top Token-Hogging Files (' + filtered.length + ')';

      const tbody = document.getElementById('filesBody');
      if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" class="empty-state">No matching files.</td></tr>';
        return;
      }

      const topSlice = filtered.slice(0, 200);
      const maxTokens = Math.max(1, topSlice[0].tokens);

      tbody.innerHTML = topSlice.map(f => {
        const pctTotal = data.totalTokens > 0 ? (f.tokens / data.totalTokens) * 100 : 0;
        const barPct = Math.max(2, (f.tokens / maxTokens) * 100);
        const isWarn = f.tokens >= data.warningThresholdTokens;
        const warnBadge = isWarn ? '<span class="badge-warn">HIGH</span>' : '';
        const truncNote = f.truncated ? ' <span style="color:var(--muted);font-size:10px;">(est.)</span>' : '';
        return \`
          <tr>
            <td class="file-path">\${esc(f.relPath)}\${warnBadge}\${truncNote}</td>
            <td><div class="bar-track"><div class="bar-fill \${isWarn ? 'warn' : ''}" style="width: \${barPct.toFixed(1)}%"></div></div></td>
            <td class="num">\${fmtTokens(f.tokens)}</td>
            <td class="num">\${pctTotal.toFixed(1)}%</td>
            <td class="actions-cell">
              <button class="secondary small btn-open" data-rel="\${esc(f.relPath)}">Open</button>
              <button class="secondary small btn-ignore-file" data-rel="\${esc(f.relPath)}">Ignore File</button>
            </td>
          </tr>
        \`;
      }).join('');

      tbody.querySelectorAll('.btn-open').forEach(btn => {
        btn.addEventListener('click', () => {
          const relPath = btn.getAttribute('data-rel');
          if (relPath) {
            vscode.postMessage({ type: 'openFile', relPath });
          }
        });
      });

      tbody.querySelectorAll('.btn-ignore-file').forEach(btn => {
        btn.addEventListener('click', () => {
          const pattern = btn.getAttribute('data-rel');
          if (pattern) {
            vscode.postMessage({ type: 'ignore', pattern });
          }
        });
      });
    }

    document.getElementById('btnRefresh').addEventListener('click', () => {
      vscode.postMessage({ type: 'refresh' });
    });

    document.getElementById('btnGenerateIgnores').addEventListener('click', () => {
      vscode.postMessage({ type: 'generateIgnores' });
    });

    document.getElementById('tabTopFolders').addEventListener('click', () => {
      folderMode = 'top';
      document.getElementById('tabTopFolders').classList.add('active');
      document.getElementById('tabNestedFolders').classList.remove('active');
      renderFolders();
    });

    document.getElementById('tabNestedFolders').addEventListener('click', () => {
      folderMode = 'nested';
      document.getElementById('tabNestedFolders').classList.add('active');
      document.getElementById('tabTopFolders').classList.remove('active');
      renderFolders();
    });

    document.getElementById('fileSearch').addEventListener('input', () => {
      renderFiles();
    });

    document.getElementById('btnClearFilter').addEventListener('click', () => {
      selectedFolderFilter = '';
      document.getElementById('fileSearch').value = '';
      renderTreemap();
      renderFiles();
    });

    renderHeaderAndKpis();
    renderTreemap();
    renderFolders();
    renderFiles();
  </script>
</body>
</html>`;
}

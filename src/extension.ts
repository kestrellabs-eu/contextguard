import * as vscode from 'vscode';
import { openContextBloatMap } from './bloatMap';
import { estimateGitDiffCost } from './gitDiffCost';
import { generateIgnoreFiles } from './ignoreGenerator';
import { LicenseManager } from './license';
import { McpSecurityLinter } from './mcpSecurityLinter';
import { TokenStatusBar } from './statusBar';

export function activate(context: vscode.ExtensionContext): void {
  const licenseManager = new LicenseManager(context);
  const statusBar = new TokenStatusBar(context);
  const securityLinter = new McpSecurityLinter(licenseManager);

  const disposables: vscode.Disposable[] = [
    statusBar,
    securityLinter,
    vscode.commands.registerCommand('contextguard.generateIgnoreFiles', async () => {
      await generateIgnoreFiles();
    }),
    vscode.commands.registerCommand('contextguard.openBloatMap', async () => {
      await openContextBloatMap(context, licenseManager);
    }),
    vscode.commands.registerCommand('contextguard.scanMcpAndSecrets', async () => {
      await securityLinter.scanWorkspaceCommand();
    }),
    vscode.commands.registerCommand('contextguard.estimateGitDiffCost', async () => {
      await estimateGitDiffCost(licenseManager);
    }),
    vscode.commands.registerCommand('contextguard.activateLicense', async () => {
      await licenseManager.activateLicenseInteractive();
    }),
    vscode.commands.registerCommand('contextguard.deactivateLicense', async () => {
      await licenseManager.deactivateLicense();
    })
  ];

  context.subscriptions.push(...disposables);
}

export function deactivate(): void {
  // All resources are cleaned up via context.subscriptions
}

import * as vscode from 'vscode';
import { scheduleActivationTeaser } from './activationTeaser';
import { openContextBloatMap } from './bloatMap';
import { estimateGitDiffCost } from './gitDiffCost';
import { generateIgnoreFiles } from './ignoreGenerator';
import { LicenseManager } from './license';
import { McpSecurityLinter } from './mcpSecurityLinter';
import { openQuickMenu, TokenStatusBar } from './statusBar';

export function activate(context: vscode.ExtensionContext): void {
  const licenseManager = new LicenseManager(context);
  const statusBar = new TokenStatusBar(context);
  const securityLinter = new McpSecurityLinter(licenseManager);
  const activationTeaser = scheduleActivationTeaser(context);

  const disposables: vscode.Disposable[] = [
    statusBar,
    securityLinter,
    activationTeaser,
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
    }),
    vscode.commands.registerCommand('contextguard.joinProWaitlist', async () => {
      await licenseManager.joinProWaitlist();
    }),
    vscode.commands.registerCommand('contextguard.openQuickMenu', async () => {
      await openQuickMenu();
    })
  ];

  context.subscriptions.push(...disposables);
}

export function deactivate(): void {
  // All resources are cleaned up via context.subscriptions
}

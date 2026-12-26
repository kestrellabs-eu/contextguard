import * as path from 'path';
import * as vscode from 'vscode';
import { estimateModelCosts, estimateTokens, formatTokenCount } from './tokenizer';

const DEBOUNCE_MS = 150;
const DEFAULT_WARNING_THRESHOLD = 8_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;

function formatUsd(amount: number): string {
	if (amount === 0) {
		return '$0.0000';
	}
	if (amount < 0.01) {
		return `$${amount.toFixed(4)}`;
	}
	return `$${amount.toFixed(3)}`;
}

export class TokenStatusBar implements vscode.Disposable {
	private readonly statusBarItem: vscode.StatusBarItem;
	private readonly disposables: vscode.Disposable[] = [];
	private debounceTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(private readonly context: vscode.ExtensionContext) {
		this.statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.statusBarItem.name = 'ContextGuard Token Counter';
		this.statusBarItem.command = 'contextguard.openQuickMenu';

		this.disposables.push(
			vscode.window.onDidChangeActiveTextEditor(() => {
				this.update();
			}),
			vscode.workspace.onDidChangeTextDocument((event) => {
				const activeEditor = vscode.window.activeTextEditor;
				if (activeEditor && event.document === activeEditor.document) {
					this.scheduleUpdate();
				}
			}),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration('contextguard')) {
					this.update();
				}
			})
		);

		this.context.subscriptions.push(this);
		this.update();
	}

	private scheduleUpdate(): void {
		if (this.debounceTimer !== undefined) {
			clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = undefined;
			this.update();
		}, DEBOUNCE_MS);
	}

	update(): void {
		if (this.debounceTimer !== undefined) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}

		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			this.statusBarItem.hide();
			return;
		}

		const document = editor.document;
		const text = document.getText();
		const tokens = estimateTokens(text);

		const config = vscode.workspace.getConfiguration('contextguard');
		const warningThreshold = Math.max(
			1,
			config.get<number>('warningThresholdTokens', DEFAULT_WARNING_THRESHOLD)
		);
		const contextWindow = Math.max(
			1,
			config.get<number>('contextWindowTokens', DEFAULT_CONTEXT_WINDOW)
		);

		const compactTokens = formatTokenCount(tokens);
		if (tokens > warningThreshold) {
			this.statusBarItem.text = `$(warning) ${compactTokens} tok`;
			this.statusBarItem.backgroundColor =
				tokens > warningThreshold * 2
					? new vscode.ThemeColor('statusBarItem.errorBackground')
					: new vscode.ThemeColor('statusBarItem.warningBackground');
		} else {
			this.statusBarItem.text = `$(symbol-numeric) ${compactTokens} tok`;
			this.statusBarItem.backgroundColor = undefined;
		}

		const fileName = path.basename(document.fileName || document.uri.path) || 'Untitled';
		const windowPercent = ((tokens / contextWindow) * 100).toFixed(2);
		const costs = estimateModelCosts(tokens);
		const sonnetCost = costs.find((c) => c.model === 'Claude Sonnet');
		const gpt4oCost = costs.find((c) => c.model === 'GPT-4o');

		const tooltip = new vscode.MarkdownString();
		tooltip.appendMarkdown(`**ContextGuard** — \`${fileName}\`\n\n`);
		tooltip.appendMarkdown(`- **Tokens:** ${tokens.toLocaleString('en-US')}\n`);
		tooltip.appendMarkdown(
			`- **Context Window:** ${windowPercent}% of ${formatTokenCount(contextWindow)}\n`
		);
		tooltip.appendMarkdown(
			`- **Size:** ${document.lineCount.toLocaleString('en-US')} lines · ${text.length.toLocaleString('en-US')} chars\n`
		);

		if (sonnetCost || gpt4oCost) {
			const costParts: string[] = [];
			if (sonnetCost) {
				costParts.push(`Claude Sonnet ${formatUsd(sonnetCost.estimatedCostUsd)}`);
			}
			if (gpt4oCost) {
				costParts.push(`GPT-4o ${formatUsd(gpt4oCost.estimatedCostUsd)}`);
			}
			tooltip.appendMarkdown(`- **Est. 1-read input cost:** ${costParts.join(' · ')}\n`);
		}

		tooltip.appendMarkdown('\n_Click to open ContextGuard Quick Menu_');

		this.statusBarItem.tooltip = tooltip;
		this.statusBarItem.show();
	}

	dispose(): void {
		if (this.debounceTimer !== undefined) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.disposables.length = 0;
		this.statusBarItem.dispose();
	}
}

interface QuickMenuItem extends vscode.QuickPickItem {
	commandId: string;
}

export async function openQuickMenu(): Promise<void> {
	const items: QuickMenuItem[] = [
		{
			label: '$(shield) Generate .cursorignore & .claudeignore (Free)',
			commandId: 'contextguard.generateIgnoreFiles',
		},
		{
			label: '$(graph) Open Workspace Context Bloat Map (Pro)',
			commandId: 'contextguard.openBloatMap',
		},
		{
			label: '$(lock) Scan mcp.json & .env for Secrets (Pro)',
			commandId: 'contextguard.scanMcpAndSecrets',
		},
		{
			label: '$(git-compare) Estimate Git Diff Token Cost (Pro)',
			commandId: 'contextguard.estimateGitDiffCost',
		},
		{
			label: '$(sparkle) Join Pro Early Access — 30% Off (€13 one-time)',
			commandId: 'contextguard.joinProWaitlist',
		},
		{
			label: '$(key) Activate Pro License Key',
			commandId: 'contextguard.activateLicense',
		},
	];

	const selected = await vscode.window.showQuickPick(items, {
		title: 'ContextGuard',
		placeHolder: 'Select a ContextGuard action',
	});

	if (selected) {
		await vscode.commands.executeCommand(selected.commandId);
	}
}

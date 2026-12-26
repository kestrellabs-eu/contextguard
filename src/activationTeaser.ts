import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';

const TEASER_STATE_KEY = 'contextguard.teaserShown.v1';
const TEASER_DELAY_MS = 2500;
const LARGE_FILE_BYTES = 100 * 1024;
const MAX_SCAN_DEPTH = 2;
const MAX_ENTRIES_VISITED = 250;

const LOCKFILE_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);
const LARGE_DATA_EXTENSIONS = new Set(['.json', '.csv', '.sql']);
const IGNORED_DIRS = new Set([
	'node_modules',
	'.git',
	'dist',
	'out',
	'build',
	'.next',
	'.nuxt',
	'.venv',
	'venv',
	'vendor',
	'target',
	'__pycache__',
]);

async function pathExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

interface WorkspaceFindings {
	contextHogs: number;
	mcpOrEnvConfigs: number;
}

async function inspectWorkspaceRoot(rootPath: string): Promise<WorkspaceFindings> {
	let contextHogs = 0;
	let mcpOrEnvConfigs = 0;

	const mcpAndEnvCandidates = [
		path.join(rootPath, 'mcp.json'),
		path.join(rootPath, '.cursor', 'mcp.json'),
		path.join(rootPath, '.env'),
	];

	for (const candidate of mcpAndEnvCandidates) {
		if (await pathExists(candidate)) {
			mcpOrEnvConfigs++;
		}
	}

	const hasCursorIgnore = await pathExists(path.join(rootPath, '.cursorignore'));
	if (hasCursorIgnore) {
		return { contextHogs, mcpOrEnvConfigs };
	}

	let visited = 0;

	async function walk(dirPath: string, depth: number): Promise<void> {
		if (depth > MAX_SCAN_DEPTH || visited >= MAX_ENTRIES_VISITED) {
			return;
		}

		let entries;
		try {
			entries = await fs.readdir(dirPath, { withFileTypes: true });
		} catch {
			return;
		}

		for (const entry of entries) {
			if (visited >= MAX_ENTRIES_VISITED) {
				break;
			}
			visited++;

			const fullPath = path.join(dirPath, entry.name);
			if (entry.isDirectory()) {
				if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith('.')) {
					await walk(fullPath, depth + 1);
				}
				continue;
			}

			if (!entry.isFile()) {
				continue;
			}

			if (LOCKFILE_NAMES.has(entry.name) || entry.name.endsWith('.snap')) {
				contextHogs++;
				continue;
			}

			const ext = path.extname(entry.name).toLowerCase();
			if (LARGE_DATA_EXTENSIONS.has(ext)) {
				try {
					const stat = await fs.stat(fullPath);
					if (stat.size > LARGE_FILE_BYTES) {
						contextHogs++;
					}
				} catch {
					// Ignore unreadable files
				}
			}
		}
	}

	await walk(rootPath, 0);

	return { contextHogs, mcpOrEnvConfigs };
}

function buildTeaserMessage(findings: WorkspaceFindings): string {
	const { contextHogs, mcpOrEnvConfigs } = findings;
	const hogLabel = `${contextHogs} context hog${contextHogs === 1 ? '' : 's'}`;
	const configLabel = `${mcpOrEnvConfigs} MCP/env config${mcpOrEnvConfigs === 1 ? '' : 's'}`;

	if (contextHogs > 0 && mcpOrEnvConfigs > 0) {
		return `ContextGuard found ${hogLabel} & ${configLabel} in this workspace.`;
	}
	if (contextHogs > 0) {
		return `ContextGuard found ${hogLabel} in this workspace (no .cursorignore yet).`;
	}
	return `ContextGuard found ${configLabel} in this workspace.`;
}

export function scheduleActivationTeaser(context: vscode.ExtensionContext): vscode.Disposable {
	if (context.workspaceState.get<boolean>(TEASER_STATE_KEY)) {
		return { dispose: () => undefined };
	}

	const folders = vscode.workspace.workspaceFolders;
	if (!folders || folders.length === 0) {
		return { dispose: () => undefined };
	}

	const rootPath = folders[0].uri.fsPath;
	let disposed = false;

	const timer = setTimeout(() => {
		void (async () => {
			if (disposed || context.workspaceState.get<boolean>(TEASER_STATE_KEY)) {
				return;
			}

			try {
				const findings = await inspectWorkspaceRoot(rootPath);
				if (disposed) {
					return;
				}

				if (findings.contextHogs === 0 && findings.mcpOrEnvConfigs === 0) {
					return;
				}

				await context.workspaceState.update(TEASER_STATE_KEY, true);

				const selection = await vscode.window.showInformationMessage(
					buildTeaserMessage(findings),
					'Generate .cursorignore (Free)',
					'Join Pro Waitlist (30% Off)',
					'Dismiss'
				);

				if (selection === 'Generate .cursorignore (Free)') {
					await vscode.commands.executeCommand('contextguard.generateIgnoreFiles');
				} else if (selection === 'Join Pro Waitlist (30% Off)') {
					await vscode.commands.executeCommand('contextguard.joinProWaitlist');
				}
			} catch {
				// Never interrupt activation on filesystem errors
			}
		})();
	}, TEASER_DELAY_MS);

	return {
		dispose: () => {
			disposed = true;
			clearTimeout(timer);
		},
	};
}

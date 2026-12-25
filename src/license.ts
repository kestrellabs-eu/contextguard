import * as vscode from 'vscode';

const SECRET_KEY_LICENSE = 'contextguard.proLicenseKey';
const SECRET_KEY_META = 'contextguard.proLicenseMeta';

const DEFAULT_LICENSE_ENDPOINT = 'https://api.polar.sh/v1/customer-portal/license-keys/validate';
const DEFAULT_POLAR_ORGANIZATION_ID = '96169c61-4b69-4583-9f90-03075e3ae642';
const DEFAULT_CHECKOUT_URL_PERSONAL = 'https://buy.polar.sh/polar_cl_HNlxwh1uzMAdJjHTDsN77GW0z0tozyGeCmly14MEbXe';
const DEFAULT_CHECKOUT_URL_TEAM = 'https://buy.polar.sh/polar_cl_ofk5Adfgza8fGQQeha7uTv8nha7lasGSD6jnl4Y6jcB';
const VALIDATION_TIMEOUT_MS = 15_000;

export interface LicenseInfo {
	active: boolean;
	tier: 'free' | 'personal' | 'team';
	maskedKey?: string;
	validatedAt?: string;
}

interface StoredLicenseMeta {
	tier: 'personal' | 'team';
	validatedAt: string;
}

interface PolarValidationResponse {
	status?: string;
	valid?: boolean;
	tier?: string;
	benefit?: { description?: string; name?: string };
	product?: { name?: string };
	detail?: string;
	error?: string;
	message?: string;
}

function maskLicenseKey(key: string): string {
	const trimmed = key.trim();
	if (trimmed.length <= 8) {
		return '••••';
	}
	return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function extractTier(payload: PolarValidationResponse): 'personal' | 'team' {
	const candidates = [
		payload.tier,
		payload.benefit?.name,
		payload.benefit?.description,
		payload.product?.name,
	]
		.filter((v): v is string => typeof v === 'string')
		.join(' ')
		.toLowerCase();

	if (candidates.includes('team')) {
		return 'team';
	}

	try {
		if (JSON.stringify(payload).toLowerCase().includes('team')) {
			return 'team';
		}
	} catch {
		// Fall back to personal
	}

	return 'personal';
}

function parseStoredMeta(raw: string | undefined): StoredLicenseMeta | undefined {
	if (!raw) {
		return undefined;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== 'object' || parsed === null) {
			return undefined;
		}
		const record = parsed as Record<string, unknown>;
		const tier = record.tier === 'team' ? 'team' : 'personal';
		const validatedAt = typeof record.validatedAt === 'string' ? record.validatedAt : undefined;
		if (!validatedAt) {
			return undefined;
		}
		return { tier, validatedAt };
	} catch {
		return undefined;
	}
}

export class LicenseManager {
	constructor(private readonly context: vscode.ExtensionContext) {}

	async isPro(): Promise<boolean> {
		const key = await this.context.secrets.get(SECRET_KEY_LICENSE);
		return typeof key === 'string' && key.trim().length > 0;
	}

	async getLicenseInfo(): Promise<LicenseInfo> {
		const key = await this.context.secrets.get(SECRET_KEY_LICENSE);
		if (!key || key.trim().length === 0) {
			return { active: false, tier: 'free' };
		}

		const metaRaw = await this.context.secrets.get(SECRET_KEY_META);
		const meta = parseStoredMeta(metaRaw);

		return {
			active: true,
			tier: meta?.tier ?? 'personal',
			maskedKey: maskLicenseKey(key),
			validatedAt: meta?.validatedAt,
		};
	}

	async activateLicenseInteractive(): Promise<boolean> {
		const input = await vscode.window.showInputBox({
			title: 'Activate ContextGuard Pro License',
			prompt: 'Enter your Polar.sh license key',
			placeHolder: 'CG-XXXX-XXXX-XXXX-XXXX',
			ignoreFocusOut: true,
			validateInput: (value) => {
				if (!value || value.trim().length < 4) {
					return 'Please enter a valid license key.';
				}
				return undefined;
			},
		});

		if (!input) {
			return false;
		}

		const key = input.trim();
		const config = vscode.workspace.getConfiguration('contextguard');
		const endpoint = (config.get<string>('licenseEndpoint') ?? '').trim() || DEFAULT_LICENSE_ENDPOINT;
		const organizationId =
			(config.get<string>('polarOrganizationId') ?? '').trim() || DEFAULT_POLAR_ORGANIZATION_ID;

		const requestBody: Record<string, string> = {
			key,
			organization_id: organizationId,
		};

		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), VALIDATION_TIMEOUT_MS);

		try {
			const response = await fetch(endpoint, {
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					Accept: 'application/json',
				},
				body: JSON.stringify(requestBody),
				signal: controller.signal,
			});

			let data: PolarValidationResponse = {};
			try {
				const parsed: unknown = await response.json();
				if (typeof parsed === 'object' && parsed !== null) {
					data = parsed as PolarValidationResponse;
				}
			} catch {
				// Non-JSON response body
			}

			if (response.status === 200 && (data.status === 'granted' || data.valid === true)) {
				const tier = extractTier(data);
				const meta: StoredLicenseMeta = {
					tier,
					validatedAt: new Date().toISOString(),
				};

				await this.context.secrets.store(SECRET_KEY_LICENSE, key);
				await this.context.secrets.store(SECRET_KEY_META, JSON.stringify(meta));

				const tierLabel = tier === 'team' ? 'Team' : 'Personal';
				void vscode.window.showInformationMessage(
					`ContextGuard Pro (${tierLabel}) activated! Thank you for supporting ContextGuard.`
				);
				return true;
			}

			const reason =
				data.detail ??
				data.error ??
				data.message ??
				(data.status ? `License status: ${data.status}` : `HTTP ${response.status}`);

			void vscode.window.showErrorMessage(
				`ContextGuard license validation failed: ${reason}. Please verify your key and try again.`
			);
			return false;
		} catch (error: unknown) {
			const isAbort = error instanceof Error && error.name === 'AbortError';
			const message = isAbort
				? 'License validation timed out. Please check your internet connection and try again.'
				: `Could not reach the license server: ${error instanceof Error ? error.message : String(error)}`;

			void vscode.window.showErrorMessage(`ContextGuard: ${message}`);
			return false;
		} finally {
			clearTimeout(timeout);
		}
	}

	async deactivateLicense(): Promise<void> {
		await this.context.secrets.delete(SECRET_KEY_LICENSE);
		await this.context.secrets.delete(SECRET_KEY_META);
		void vscode.window.showInformationMessage('ContextGuard Pro license has been deactivated on this device.');
	}

	async requirePro(featureName: string): Promise<boolean> {
		if (await this.isPro()) {
			return true;
		}

		const selection = await vscode.window.showInformationMessage(
			`${featureName} is a ContextGuard Pro feature (€19 Personal / €39 Team).`,
			'Activate License',
			'Get Personal (€19)',
			'Get Team (€39)'
		);

		if (selection === 'Activate License') {
			return this.activateLicenseInteractive();
		}

		if (selection === 'Get Personal (€19)') {
			const config = vscode.workspace.getConfiguration('contextguard');
			const checkoutUrl =
				(config.get<string>('checkoutUrl') ?? '').trim() || DEFAULT_CHECKOUT_URL_PERSONAL;
			await vscode.env.openExternal(vscode.Uri.parse(checkoutUrl));
		}

		if (selection === 'Get Team (€39)') {
			const config = vscode.workspace.getConfiguration('contextguard');
			const teamCheckoutUrl =
				(config.get<string>('teamCheckoutUrl') ?? '').trim() || DEFAULT_CHECKOUT_URL_TEAM;
			await vscode.env.openExternal(vscode.Uri.parse(teamCheckoutUrl));
		}

		return false;
	}
}

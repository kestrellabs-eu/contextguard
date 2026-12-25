export interface ModelCostEstimate {
	model: string;
	inputPerMillionUsd: number;
	estimatedCostUsd: number;
}

interface ModelPricing {
	readonly model: string;
	readonly inputPerMillionUsd: number;
}

const MODEL_PRICING: readonly ModelPricing[] = [
	{ model: 'Claude Sonnet', inputPerMillionUsd: 3 },
	{ model: 'Claude Opus', inputPerMillionUsd: 15 },
	{ model: 'GPT-4o', inputPerMillionUsd: 2.5 },
	{ model: 'GPT-4.1 mini', inputPerMillionUsd: 0.4 },
];

function isAsciiUpper(code: number): boolean {
	return code >= 65 && code <= 90;
}

function isAsciiLower(code: number): boolean {
	return code >= 97 && code <= 122;
}

function isAsciiLetter(code: number): boolean {
	return isAsciiUpper(code) || isAsciiLower(code);
}

function isAsciiDigit(code: number): boolean {
	return code >= 48 && code <= 57;
}

function isCjkOrWide(code: number): boolean {
	return (
		(code >= 0x3000 && code <= 0x30ff) || // CJK punctuation, Hiragana, Katakana
		(code >= 0x3400 && code <= 0x4dbf) || // CJK Extension A
		(code >= 0x4e00 && code <= 0x9fff) || // CJK Unified Ideographs
		(code >= 0xac00 && code <= 0xd7af) || // Hangul Syllables
		(code >= 0xf900 && code <= 0xfaff) || // CJK Compatibility Ideographs
		(code >= 0xff00 && code <= 0xffef) // Halfwidth and Fullwidth Forms
	);
}

function scoreWordLength(len: number): number {
	if (len <= 6) {
		return 1;
	}
	return Math.ceil(len / 4.5);
}

/**
 * Fast, single-pass BPE-calibrated local token estimator.
 * Runs in O(n) with zero regex backtracking or WASM overhead (<5ms on 200KB).
 */
export function estimateTokens(text: string): number {
	const len = text.length;
	if (len === 0) {
		return 0;
	}

	let tokens = 0;
	let i = 0;

	while (i < len) {
		const code = text.charCodeAt(i);

		// Newlines (\n or \r\n)
		if (code === 10 || code === 13) {
			let newlines = 0;
			while (i < len) {
				const c = text.charCodeAt(i);
				if (c === 13) {
					i++;
					if (i < len && text.charCodeAt(i) === 10) {
						i++;
					}
					newlines++;
				} else if (c === 10) {
					i++;
					newlines++;
				} else {
					break;
				}
			}
			// Consecutive newlines frequently merge in BPE (e.g. "\n\n" -> 1 token)
			tokens += Math.ceil(newlines * 0.75);
			continue;
		}

		// Spaces and tabs
		if (code === 32 || code === 9) {
			let spaces = 0;
			let tabs = 0;
			while (i < len) {
				const c = text.charCodeAt(i);
				if (c === 32) {
					spaces++;
					i++;
				} else if (c === 9) {
					tabs++;
					i++;
				} else {
					break;
				}
			}

			if (tabs > 0) {
				tokens += Math.ceil(tabs / 2);
			}
			if (spaces > 0) {
				// A single space before an ASCII word or digit merges into the next token in BPE
				const nextCode = i < len ? text.charCodeAt(i) : 0;
				if (spaces === 1 && (isAsciiLetter(nextCode) || isAsciiDigit(nextCode))) {
					// Absorbed by the following token
				} else {
					tokens += Math.ceil(spaces / 4);
				}
			}
			continue;
		}

		// ASCII letters (prose words and camelCase/PascalCase code identifiers)
		if (isAsciiLetter(code)) {
			const start = i;
			i++;

			if (isAsciiUpper(code)) {
				// Distinguish ACRONYM (e.g. HTTPServer -> HTTP + Server) from PascalCase (MyClass)
				let upperRun = 1;
				while (i < len && isAsciiUpper(text.charCodeAt(i))) {
					upperRun++;
					i++;
				}
				if (upperRun === 1) {
					// PascalCase: consume following lowercase letters
					while (i < len && isAsciiLower(text.charCodeAt(i))) {
						i++;
					}
				} else if (i < len && isAsciiLower(text.charCodeAt(i))) {
					// Back off one uppercase letter so "HTTPServer" splits into "HTTP" + "Server"
					i--;
				}
			} else {
				// Lowercase word/segment: stop at camelCase boundary (uppercase letter)
				while (i < len && isAsciiLower(text.charCodeAt(i))) {
					i++;
				}
			}

			tokens += scoreWordLength(i - start);
			continue;
		}

		// ASCII digits (BPE tokenizers chunk digits into groups of up to 3)
		if (isAsciiDigit(code)) {
			const start = i;
			i++;
			while (i < len && isAsciiDigit(text.charCodeAt(i))) {
				i++;
			}
			tokens += Math.ceil((i - start) / 3);
			continue;
		}

		// Underscore in snake_case often merges with the following identifier segment
		if (code === 95) {
			let underscores = 0;
			while (i < len && text.charCodeAt(i) === 95) {
				underscores++;
				i++;
			}
			const nextCode = i < len ? text.charCodeAt(i) : 0;
			if (underscores === 1 && (isAsciiLetter(nextCode) || isAsciiDigit(nextCode))) {
				// Merges with following subword (e.g. "_count") with slight overhead
				tokens += 0.25;
			} else {
				tokens += Math.ceil(underscores / 2);
			}
			continue;
		}

		// Remaining ASCII punctuation / operators / control characters
		if (code < 128) {
			let punctRun = 0;
			while (i < len) {
				const c = text.charCodeAt(i);
				if (
					c < 128 &&
					c !== 10 &&
					c !== 13 &&
					c !== 32 &&
					c !== 9 &&
					c !== 95 &&
					!isAsciiLetter(c) &&
					!isAsciiDigit(c)
				) {
					punctRun++;
					i++;
				} else {
					break;
				}
			}
			// Common 2-char operators and JSON/CSV punctuation pairs (=>, ==, ":, ",) merge into 1 token
			tokens += punctRun === 1 ? 1 : Math.ceil(punctRun / 2);
			continue;
		}

		// Non-ASCII characters
		// UTF-16 surrogate pair (emoji, astral symbols)
		if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
			const low = text.charCodeAt(i + 1);
			if (low >= 0xdc00 && low <= 0xdfff) {
				i += 2;
				tokens += 2;
				continue;
			}
		}

		// CJK / Hangul / Kana / Fullwidth
		if (isCjkOrWide(code)) {
			let cjkCount = 0;
			while (i < len && isCjkOrWide(text.charCodeAt(i))) {
				cjkCount++;
				i++;
			}
			tokens += cjkCount * 1.25;
			continue;
		}

		// Other non-ASCII (accented Latin, Cyrillic, Greek, Arabic, symbols)
		let nonAsciiCount = 0;
		while (i < len) {
			const c = text.charCodeAt(i);
			if (c >= 128 && !(c >= 0xd800 && c <= 0xdbff) && !isCjkOrWide(c)) {
				nonAsciiCount++;
				i++;
			} else {
				break;
			}
		}
		// Multi-byte UTF-8 letters typically encode at ~0.55 tokens/char in modern BPE
		tokens += Math.max(1, nonAsciiCount * 0.55);
	}

	return Math.max(1, Math.round(tokens));
}

/**
 * Formats a token count into a compact human-readable label (e.g. `850`, `2.4k`, `142k`, `1.2M`).
 */
export function formatTokenCount(tokens: number): string {
	const safe = Number.isFinite(tokens) ? Math.max(0, Math.round(tokens)) : 0;

	if (safe < 1_000) {
		return `${safe}`;
	}
	if (safe < 99_950) {
		const formatted = (safe / 1_000).toFixed(1).replace(/\.0$/, '');
		return `${formatted}k`;
	}
	if (safe < 999_500) {
		return `${Math.round(safe / 1_000)}k`;
	}
	const millions = (safe / 1_000_000).toFixed(1).replace(/\.0$/, '');
	return `${millions}M`;
}

/**
 * Estimates single-read input token costs across major LLM models.
 */
export function estimateModelCosts(tokens: number): ModelCostEstimate[] {
	const safeTokens = Number.isFinite(tokens) ? Math.max(0, tokens) : 0;

	return MODEL_PRICING.map(({ model, inputPerMillionUsd }) => ({
		model,
		inputPerMillionUsd,
		estimatedCostUsd: (safeTokens / 1_000_000) * inputPerMillionUsd,
	}));
}

# ContextGuard

[![Editors](https://img.shields.io/badge/Editors-VS%20Code%20%7C%20Cursor%20%7C%20Windsurf-0b0f17?style=flat-square&logo=visualstudiocode)](https://github.com/kestrellabs-eu/contextguard/releases/latest)
[![Execution](https://img.shields.io/badge/Execution-100%25%20Local-10b981?style=flat-square)](#privacy-guarantee)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](./LICENSE)

**Stop burning AI context windows — and leaking MCP keys.**

ContextGuard (`kestrel-labs.contextguard`) is a lightweight, 100% local extension for **VS Code, Cursor, and Windsurf**. It gives you live status-bar token counting, one-click `.cursorignore` / `.claudeignore` generation, an interactive Workspace Context Bloat Map, an MCP & Secret-Leak Linter, and a Git-Diff Token Cost Estimator — with zero telemetry and €0 LLM API cost.

---

## Free vs Pro

| Feature | Free (€0 forever) | Pro Personal (€19 one-time) | Pro Team (€39 one-time, up to 10 seats) |
| --- | :---: | :---: | :---: |
| **Live Status-Bar Token Counter** (active file & selection) | ✅ | ✅ | ✅ |
| **Configurable Warning Threshold** (amber status-bar alert) | ✅ | ✅ | ✅ |
| **One-Click `.cursorignore` & `.claudeignore` Generator** | ✅ | ✅ | ✅ |
| **Interactive Workspace Context Bloat Map** | — | ✅ | ✅ |
| **MCP & Secret-Leak Linter** (`mcp.json`, `.env`, configs) | — | ✅ | ✅ |
| **Git-Diff Token Cost Estimator** | — | ✅ | ✅ |
| **Team License Key & Priority Updates** | — | — | ✅ |

- **Pro Personal (€19 one-time):** [Get License via Polar.sh](https://buy.polar.sh/polar_cl_HNlxwh1uzMAdJjHTDsN77GW0z0tozyGeCmly14MEbXe)
- **Pro Team (€39 one-time, up to 10 seats):** [Get Team License via Polar.sh](https://buy.polar.sh/polar_cl_ofk5Adfgza8fGQQeha7uTv8nha7lasGSD6jnl4Y6jcB)

---

## Commands

Open the Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`) and run:

| Command | Tier | Description |
| --- | :---: | --- |
| `ContextGuard: Generate Ignore Files` | Free | Scans your workspace for lockfiles, build artifacts, and oversized assets to create or update `.cursorignore` and `.claudeignore`. |
| `ContextGuard: Open Context Bloat Map` | Pro | Opens an interactive breakdown of the heaviest files and directories consuming your AI context budget. |
| `ContextGuard: Scan MCP & Secrets` | Pro | Audits `.cursor/mcp.json`, `.vscode/mcp.json`, `.env`, and workspace configs for hardcoded API keys and secrets. |
| `ContextGuard: Estimate Git Diff Cost` | Pro | Estimates the token footprint and model API cost of your staged or unstaged `git diff`. |
| `ContextGuard: Activate Pro License` | Pro | Activates your Polar.sh Personal or Team license key inside the editor. |

---

## Configuration Settings

Configure ContextGuard in VS Code / Cursor / Windsurf `settings.json`:

| Setting | Type | Default | Description |
| --- | --- | --- | --- |
| `contextguard.warningThresholdTokens` | `number` | `12000` | Token count threshold above which the status-bar counter displays an amber warning (`⚠`). |
| `contextguard.contextWindowTokens` | `number` | `32000` | Target AI context window size used to calculate utilization percentages in the Bloat Map. |
| `contextguard.largeFileThresholdKB` | `number` | `200` | File size threshold (in KB) flagged as potential context bloat when generating ignore files. |
| `contextguard.autoScanMcpAndSecrets` | `boolean` | `true` | Automatically lint MCP config and environment files on open and save (Pro). |
| `contextguard.licenseEndpoint` | `string` | `""` | Optional custom license verification endpoint override for Polar.sh license activation. |

---

## Privacy Guarantee

- **100% Local Execution:** Token counting, workspace bloat mapping, MCP secret linting, and git-diff estimation all run locally inside your editor process.
- **Zero Code Leaves Your Machine:** ContextGuard never uploads source code, prompts, diffs, or secrets to any server, and includes zero telemetry or analytics.
- **No WASM Bloat:** Pure lightweight TypeScript with instant activation and minimal memory overhead.
- **Optional License Check Only:** The only outbound network request occurs when you explicitly activate a Pro license key.

---

## Development & Build

```bash
npm install && npm run build
```

Press `F5` in VS Code to launch an Extension Development Host with ContextGuard loaded.

---

## License

MIT License — see [LICENSE](./LICENSE).
© 2026 Kestrel Labs.

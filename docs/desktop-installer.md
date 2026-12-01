# Lux-Tax Windows Desktop Executable & Installer

Lux-Tax ships as a self-contained Windows x64 desktop application (`Lux-Tax.exe`) distributed on [GitHub Releases](https://github.com/Luxembourg-AI-Tinkerers/Lux-Tax/releases/latest) in two formats:

- **Windows NSIS Installer (`Lux-Tax-Setup-<version>.exe`)** — Guided installation with optional offline Tesseract OCR & LM Studio checkboxes, Desktop/Start Menu shortcuts, data-preserving uninstaller, and automatic Setup Wizard launch.
- **Portable Windows ZIP (`Lux-Tax-<version>-x64.zip`)** — Unzip to any writable folder and run `Lux-Tax.exe` directly without running an installer.
- **Checksums (`SHA256SUMS.txt`)** — SHA-256 hashes for verifying downloaded binaries.

---

## End-User Installation & First-Run Flow

1. **Run `Lux-Tax-Setup-<version>.exe`**:
   - Installs `Lux-Tax.exe`, standalone NestJS API, standalone Next.js 16 web server, and trimmed embedded PostgreSQL (13 core DLLs) under `%LOCALAPPDATA%\Programs\Lux-Tax` (default per-user install, no UAC elevation required; optional per-machine toggle).
   - Presents a custom **Optional Components** page:
     - **Lux-Tax Core Desktop App & Embedded PostgreSQL** *(required)*
     - **Offline Document OCR — Tesseract (French, English, German)** *(checked by default; uninstalls `resources\tesseract` if unchecked)*
     - **Enable Local AI Document Vision via LM Studio** *(opt-in tickbox; persists choice to `%LOCALAPPDATA%\Lux-Tax\config\install-choices.json` so the Setup Wizard pre-selects LM Studio)*
   - Creates Desktop (`Lux-Tax.lnk`) and Start Menu shortcuts, and launches Lux-Tax automatically on finish.
2. **Branded 5-Step Setup Wizard** (runs on first launch, or anytime via tray menu *"Add Account / Reconfigure Integrations..."*):
   - **Step 1 — Account Type:**
     | Preset | Accounts Created | Household Role(s) | `ADMIN_EMAILS` Allowlist |
     |---|---|---|---|
     | **Taxpayer (Personal / Single)** | 1 verified user | `PRIMARY_FILER` | Empty (fail-closed) |
     | **Joint Household (2 Spouses)** | 2 verified users in 1 shared Class 2 household | `PRIMARY_FILER` + `CO_FILER` | Empty (fail-closed) |
     | **Platform Admin + Taxpayer** | 1 verified user | `PRIMARY_FILER` | Primary user email allowlisted |
     | **Admin + Separate Taxpayer** | 2 verified users in 2 separate households | Admin (`PRIMARY_FILER`) + Taxpayer (`PRIMARY_FILER`) | Admin email allowlisted only |
   - **Step 2 — Account Credentials & Tax Workspace:**
     - Validates names, emails, and passwords live against `@luxtax/validation`'s `registerSchema` (≥ 8 chars, letter + number, rejects common passwords).
     - Configures Household Name, Tax Year (`2025` / `2026`), Tax Class (`CLASS_1` / `CLASS_1A` / `CLASS_2`), Residence (`RESIDENT` / `NON_RESIDENT`), and optional starter demo facts.
   - **Step 3 — Local Network, Offline OCR & LM Studio Local AI Integration:**
     - Toggle bundled offline Tesseract OCR (EN/FR/DE).
     - Toggle **Local Network (LAN) Access — Single-Port Reverse Proxy** (enabled by default; exposes one HTTP port, default `13000`, so phones and laptops on your local network can use Lux-Tax as thin clients while backend services stay locked to `127.0.0.1` — shows a live preview of detected `http://<lan-ip>:13000` URLs and can be toggled anytime from the system tray).
     - Toggle **LM Studio Local AI** (auto-installs LM Studio via `winget` or direct official Windows x64 silent installer fallback, starts `lms daemon up` and `lms server start --bind 127.0.0.1`, downloads & loads the selected model profile, and wires `custom_ai_models` + `custom_ai_routes`):
       | Profile | Approx. Download | Model Slug(s) | Capabilities |
       |---|---|---|---|
       | **Compact Multimodal (Recommended)** | ~3.0 GB | `qwen/qwen3-vl-4b` | Unified `TEXT` + `VISION` (`luxtax-vision`) |
       | **High-Accuracy Vision + Text Pair** | ~6.5 GB | `qwen/qwen2.5-vl-7b-instruct` + `qwen/qwen3.5-4b` | Dedicated `VISION` + `TEXT` |
       | **Custom Model Slug** | Varies | Any validated GGUF/HF handle (`^[a-zA-Z0-9._/:@-]+$`) | Custom |
     - Includes an offline fallback option (*"Finish tax setup even if model download fails"*) so a dropped network connection never blocks tax filing.
   - **Step 4 — Live Provisioning:**
     - Creates per-user directories and locks Windows ACLs (`icacls`) on `config\` and `pgdata\`.
     - Generates unique random cryptographic secrets (`JWT_ACCESS_SECRET`, `MODEL_KEY_ENCRYPTION_KEY`, `luxtax_admin` and `luxtax_app` DB passwords).
     - Initializes & starts embedded PostgreSQL (`127.0.0.1`, default port `55432` with auto-fallback).
     - Applies all **23 SQL migrations** via the pure-Node Prisma-compatible runner (`migrate-cli.js`) and creates least-privilege role `luxtax_app` (`NOSUPERUSER`, excluded from `luxtax_audit_purge`).
     - Seeds accounts, households, workspaces, demo data, and LM Studio routes via **stdin JSON** (`seed-cli.js` — passwords never appear in CLI arguments).
     - Starts the loopback-only NestJS API (`13001`) + Next.js standalone UI (`13002`) behind the single-port HTTP reverse proxy (`13000`) under Electron's Node runtime (`ELECTRON_RUN_AS_NODE=1`) and verifies `GET /api/health/ready`.
   - **Step 5 — Ready:** Displays provisioned account(s), local/LAN proxy URL(s), and active integrations, then opens the native Lux-Tax desktop window.
3. **Subsequent Launches (`Lux-Tax.exe`)**:
   - Skips the Setup Wizard, shows a lightweight splash screen while starting embedded PostgreSQL, auto-applies any newly shipped migrations after app upgrades, starts the loopback-only API + Web services behind the single-port reverse proxy (`13000`, bound to `0.0.0.0` when LAN Access is enabled or `127.0.0.1` when disabled), optionally warms up LM Studio in the background, and opens straight into the workspace.
   - Minimizes to the Windows system tray with quick actions for **Open Lux-Tax Workspace**, **Copy Local Network URL**, **Enable / Disable Local Network (LAN) Access** (toggles live without restarting PostgreSQL, API, or Web), **Start/Stop LM Studio Local Server**, **Backup Tax Database (.sql)...**, **Add Account / Reconfigure Integrations...**, **Open Local Data Folder**, **Open Logs Folder**, and **Quit Lux-Tax** (graceful shutdown of proxy, Web, API, and `pg_ctl -m fast stop`).

---

## Security Invariants

- **Loopback-only backend services & single-port proxy:** Embedded PostgreSQL (`55432`), NestJS API (`HOST=127.0.0.1:13001`), Next.js standalone (`HOSTNAME=127.0.0.1:13002`), and LM Studio (`--bind 127.0.0.1:1234`) always remain strictly on `127.0.0.1`. When LAN Access is enabled, only the single-port HTTP reverse proxy (`0.0.0.0:13000`) accepts local network thin clients — mapping `/api/*` to the API and `/*` to Next.js, rewriting genuine same-origin LAN `Origin` headers while leaving cross-site origins blocked, rejecting path-traversal/control characters, and stripping client-supplied `X-Forwarded-*` headers so `TRUST_PROXY=127.0.0.1` records real client socket IPs. Disabling LAN Access binds the proxy to `127.0.0.1` with zero Windows Firewall prompts.
- **Per-install random secrets:** `JWT_ACCESS_SECRET`, `MODEL_KEY_ENCRYPTION_KEY`, and PostgreSQL passwords are generated via `crypto.randomBytes` on the user's machine. User login passwords are piped over stdin to `seed-cli.js`, hashed with Argon2id, and never written to disk in plaintext.
- **Least-privilege DB role:** Runtime API connections authenticate as `luxtax_app` (`NOSUPERUSER`, NOT a member of `luxtax_audit_purge`), preserving the append-only audit trail trigger (M4 / API-10).
- **Narrow SSRF allowlist:** When LM Studio is enabled in production desktop mode, `LOCAL_MODEL_ALLOWED_ORIGINS` allowlists ONLY `http://127.0.0.1:<port>` and `http://localhost:<port>`; cloud metadata IPs, RFC1918 LAN ranges, and other loopback ports remain blocked.
- **Hardened Electron shell:** `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict navigation guard (allowing only official `https:` external links to open in the OS browser), and Zod validation on all Setup Wizard IPC handlers.

---

## Build Commands (Windows x64)

```powershell
# 1. Install workspace dependencies (including Electron & electron-builder)
pnpm install

# 2. Run desktop unit tests (22 specs)
pnpm --filter @luxtax/desktop test

# 3. Stage standalone API, Next.js standalone, portable PostgreSQL, and Tesseract OCR (EN/FR/DE)
pnpm desktop:stage

# 4. Run live end-to-end staged smoke test (embedded Postgres + 23 migrations + seed + API + Web)
pnpm --filter @luxtax/desktop run smoke-test

# 5. Build Windows NSIS installer + portable ZIP into apps/desktop/release/
pnpm desktop:build
```

### Build Environment Overrides

- `LUXTAX_POSTGRES_DIR` — Point at a local PostgreSQL Windows installation (auto-detects `C:\Program Files\PostgreSQL\<ver>` or downloads EnterpriseDB portable PostgreSQL 17).
- `LUXTAX_TESSERACT_DIR` — Point at a local Tesseract OCR installation (or set `LUXTAX_SKIP_TESSERACT=1` to skip bundling Tesseract).
- `LUXTAX_SKIP_BUILD=1` — Reuse already-compiled workspace/API/Web outputs during iterative staging.
- `CSC_LINK` & `CSC_KEY_PASSWORD` — Optional Authenticode certificate for signing `Lux-Tax.exe` and `Lux-Tax-Setup-<version>.exe` in CI/release builds (unsigned local builds trigger Windows SmartScreen on other PCs).

---

## Per-User Data, Backups & Uninstall

All writable state lives outside the installation folder under `%LOCALAPPDATA%\Lux-Tax\` (overridable via `LUXTAX_DATA_DIR`):

- `config\desktop.env` — Generated runtime secrets and configuration (Windows ACL locked to current user).
- `config\setup-state.json` — Non-secret setup state, allocated ports, and integration metadata.
- `config\install-choices.json` — Optional component checkboxes selected during NSIS install.
- `pgdata\` — Embedded PostgreSQL cluster (`scram-sha-256`, UTF-8).
- `uploads\` — Uploaded tax certificates, receipts, and invoices (`UPLOAD_DIR`).
- `backups\` — SQL dumps created via tray menu (`Backup Tax Database (.sql)...`).
- `logs\` — `postgres.log`, `api.log`, and `web.log`.

Uninstalling Lux-Tax prompts whether to **keep** `%LOCALAPPDATA%\Lux-Tax\` (default **Yes**) so tax returns and uploaded documents are never lost during upgrades or reinstalls.

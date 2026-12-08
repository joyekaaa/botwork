# Job Radar Discord

Private, Rp 0/bulan Discord job discovery & curation service powered by **Cloudflare Workers + D1**, **GitHub Actions**, and an optional **Windows Local Catch-Up** runner for cloud-blocked Tier 2 job boards.

---

## Architecture Overview

1. **Cloudflare Worker (`worker/`)**: Handles Discord HTTP Interactions (Ed25519 verified, ephemeral 3-state filter/browse/detail UI, `/upload-loker` SSRF-safe ATS/JSON-LD analyzer, admin moderation), D1 persistence & 60/90/180-day auto-pruning (`0 19 * * *` UTC / 02:00 WIB), and triggers GitHub Actions Monday–Friday at `0 2 * * 1-5` UTC (09:00 WIB).
2. **Python Scraper (`scraper/`)**: Discovers Tier 1 ATS/public boards + best-effort Tier 2 boards (`--mode cloud`), applies geo-eligibility & Open Bot enrichment/quotas (`20/role`, `max 2/company`), and posts to `/api/internal/ingest`.
3. **Windows Local Catch-Up (`local-catchup`)**: Runs windowless via `pythonw.exe` on Mon–Fri `>= 09:05 WIB`, checks `GET /api/internal/pending-catchup`, exits cleanly in `<1s` when empty, or retries only cloud-blocked Tier 2 sources (`+10 bonus/role`, no duplicate announcement).

---

## Operator Setup Guide (Step-by-Step)

### 1. Discord Developer Portal (`Public Bot = OFF`)

1. Buka [Discord Developer Portal](https://discord.com/developers/applications) -> **New Application** -> beri nama bot (mis. `Job Radar`).
2. Di **General Information**, salin **Application ID** (`DISCORD_APPLICATION_ID`) dan **Public Key** (`DISCORD_PUBLIC_KEY`).
3. Buka tab **Bot**:
   - Klik **Reset Token** dan simpan `DISCORD_BOT_TOKEN`.
   - Matikan **Public Bot = OFF** (WAJIB agar bot tetap privat dan hanya Anda sebagai Application Owner yang dapat meng-invite bot ke server).
4. Aktifkan **Developer Mode** di aplikasi Discord Anda -> klik kanan profil Anda -> **Copy User ID** untuk `OWNER_DISCORD_ID`.
5. Siapkan link invite di **OAuth2 -> URL Generator**:
   - **Scopes:** `bot`, `applications.commands`
   - **Bot Permissions:** `View Channels`, `Send Messages`, `Embed Links`
   - *Catatan:* Karena `Public Bot = OFF`, Anda memerlukan izin sementara **Manage Server** saat pertama kali meng-invite bot ke server milik teman.

---

### 2. Cloudflare D1 Database & Migrations

```bash
cd worker
npm install
npx wrangler login
npx wrangler d1 create job_radar_db
```

1. Salin `database_id` hasil output ke `worker/wrangler.toml`:
   ```toml
   database_id = "<YOUR_D1_DATABASE_ID>"
   ```
2. Perbarui `[vars]` di `worker/wrangler.toml`:
   ```toml
   GITHUB_REPO = "<YOUR_GITHUB_OWNER>/<YOUR_REPO_NAME>"
   ```
   *(Opsional: jika branch utama bukan `main`, tambahkan `GITHUB_REF = "nama-branch"` di `[vars]`.)*
3. Jalankan migrasi D1 remote:
   ```bash
   npx wrangler d1 migrations apply job_radar_db --remote
   ```
   *(Untuk pengujian lokal, gunakan `npm --prefix worker run migrate:local`.)*

---

### 3. Cloudflare Worker Secrets & Deploy

Masih di direktori `worker/`, set keenam secrets berikut menggunakan `wrangler secret put`:

```bash
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put DISCORD_APPLICATION_ID
npx wrangler secret put OWNER_DISCORD_ID
npx wrangler secret put INTERNAL_API_TOKEN
npx wrangler secret put GITHUB_DISPATCH_TOKEN
```

- `INTERNAL_API_TOKEN`: string acak panjang (mis. output `openssl rand -hex 32`) yang juga akan dipakai di GitHub Secrets & `.env` lokal.
- `GITHUB_DISPATCH_TOKEN`: GitHub Fine-Grained Personal Access Token dengan izin **Actions: Read and write** pada repository ini agar Cloudflare Cron pukul 09:00 WIB dapat memicu `.github/workflows/daily-discovery.yml`.

Deploy Worker:

```bash
npm --prefix worker run deploy
```

Setelah deploy selesai, catat URL Worker Anda (mis. `https://job-radar-discord.<subdomain>.workers.dev`) sebagai `WORKER_BASE_URL`.

Lalu kembali ke **Discord Developer Portal -> General Information -> Interactions Endpoint URL**, isi:

```text
https://<your-worker-url>/discord/interactions
```

Klik **Save Changes** (Discord akan langsung memverifikasi signature Ed25519 via `PING`).

---

### 4. Register Slash Commands & Setup Server Channels

Daftarkan seluruh 9 slash commands (`/loker`, `/saved`, `/sources`, `/upload-loker`, `/ajukan-role`, `/setup-channel`, `/admin-sources`, `/admin-roles`, `/admin-delete-job`):

```powershell
# PowerShell (isi DISCORD_GUILD_ID jika ingin instant update ke 1 server saat testing; kosongkan untuk global)
$env:DISCORD_APPLICATION_ID = "your-app-id"
$env:DISCORD_BOT_TOKEN = "your-bot-token"
npx tsx worker/scripts/register-commands.ts
```

Invite bot ke server Anda, lalu jalankan di Discord:
- **Server Admin Pribadi:** `/setup-channel announce_channel:#loker-harian admin_channel:#admin-approval is_admin_guild:True`
- **Server Teman:** `/setup-channel announce_channel:#info-loker`

---

### 5. Seed Universal Roles & Sources (`--mode seed`)

Siapkan virtualenv Python 3.13 dan install dependensi scraper:

```powershell
python -m venv scraper\.venv
scraper\.venv\Scripts\python.exe -m pip install -r scraper\requirements.txt
```

Salin `.env.example` menjadi `.env` di root repo (jangan pernah commit `.env`):

```ini
WORKER_BASE_URL=https://job-radar-discord.<subdomain>.workers.dev
INTERNAL_API_TOKEN=<same-random-secret-as-worker>
```

Jalankan seed untuk mengisi 10 role (`scraper/config/roles.yaml`) dan `sources_registry` (`scraper/config/seed_sources.yaml`) ke D1:

```powershell
Set-Location scraper
.\.venv\Scripts\python.exe -m src.cli --mode seed
```

---

### 6. GitHub Actions Secrets (`daily-discovery.yml`)

Buka repository GitHub Anda -> **Settings -> Secrets and variables -> Actions -> New repository secret**, lalu tambahkan:

- `WORKER_BASE_URL` — URL Worker Cloudflare Anda (tanpa trailing slash)
- `INTERNAL_API_TOKEN` — token Bearer yang sama dengan Worker secret

Workflow `.github/workflows/daily-discovery.yml` berjalan otomatis lewat:
- **Worker Cron (`0 2 * * 1-5` UTC / 09:00 WIB)** via `workflow_dispatch`
- **Backup GitHub Schedule (`10 2 * * 1-5` UTC / 09:10 WIB)**
- **Manual trigger** dari tab Actions -> **Daily Job Discovery** -> **Run workflow**

---

### 7. Windows Local Catch-Up Task Scheduler

Agar sumber Tier 2 yang terkena blokir IP cloud (`jobspy:linkedin`, `jobspy:indeed`, `jobspy:seek`, `glints`, `dealls`) otomatis dicoba ulang dari IP rumah saat PC Windows menyala (Senin–Jumat `>= 09:05 WIB`):

1. Pastikan `.env` sudah ada di root repository (atau di `scraper/.env`), atau variabel `WORKER_BASE_URL` dan `INTERNAL_API_TOKEN` sudah diset di Windows Environment Variables.
2. Daftarkan Windows Scheduled Task (windowless via `pythonw.exe`, berjalan saat logon & tiap 30 menit di hari kerja):

```powershell
powershell -ExecutionPolicy Bypass -File scraper\scripts\register_local_catchup.ps1
```

Untuk menghapus task terjadwal di kemudian hari:

```powershell
powershell -ExecutionPolicy Bypass -File scraper\scripts\register_local_catchup.ps1 -Unregister
```

---

## Development & Verification

```powershell
# Python scraper tests
scraper\.venv\Scripts\python.exe -m pytest scraper\tests -v

# Cloudflare Worker tests & TypeScript typecheck
npm --prefix worker test
npm --prefix worker run typecheck
```

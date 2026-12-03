# Design Document: Job Radar Discord Bot (Phase 1 — Hybrid-Ready)

**Tanggal:** 1 Desember 2026
**Owner:** Joy Eka Putra Suparman
**Status:** Disetujui (*Approved*)
**Lokasi Repo Target (Usulan):** `C:\Users\joy\.gemini\antigravity\scratch\job-radar-discord` *(terpisah sepenuhnya dari `C:\Users\joy\Downloads\career-copilot` agar data pribadi seperti CV/profile/tracker tidak pernah tercampur atau terunggah ke cloud)*

---

## 1. Intent & Why

Anda sudah memiliki sistem otomasi pencari kerja pribadi (`career-copilot`) yang mencakup pencarian lowongan harian dan pembuatan paket CV/Cover Letter lokal. Proyek baru ini memisahkan **khusus mesin pencarian & kurasi lowongan kerjanya** menjadi layanan bersama untuk orang lain—dimulai lewat **Discord Interactive Bot** (dipasang di server milik kawan + server admin/staging pribadi Anda)—dengan biaya operasional **Rp 0/bulan**.

Rancangan Fase 1 ini sengaja menempatkan **Cloudflare D1** sebagai *Single Source of Truth* agar jika di masa depan Anda ingin menambahkan **Fase 2 (Web Companion di Cloudflare Pages + Login with Discord)**, Web tersebut langsung membaca database dan bookmark yang sama tanpa membangun ulang scraper.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Rp 0/bulan** di Cloudflare Workers + D1 Free Tier dan GitHub Actions Free Tier.
- **Jadwal Otomatis:** Senin–Jumat pukul **09:00 WIB (`Asia/Jakarta`)**.
- **Kuota Per Job Role:** Maksimal **20 lowongan baru (terdeduplikasi) per job role per hari** (dimulai dari 2 role statis seperti `career-copilot`, skalabel ke **10–20 job role** tanpa ubah kode).
- **Transparansi Sumber:** Jika suatu role menemukan < 20 atau 0 lowongan baru hari itu, sistem tidak memaksakan/mengulang loker lama, melainkan menampilkan **audit log detail seluruh sumber yang sudah dicek**.
- **Private Per-User UX:** Channel publik tetap bersih (hanya 1 pesan pengumuman ringkas per hari); seluruh pemilihan role, filter (Work Mode, Tipe Kerja, Pengalaman Tahun, Gaji), hasil berhalaman (**langsung menampilkan link klik ke halaman loker pada setiap item**), dan detail *requirement* ditampilkan secara **privat (`Ephemeral Message`)** kepada masing-masing user dengan **tampilan Discord minimalis** (tanpa stiker dan tanpa emoji berlebihan; memakai tipografi bersih, pemisah `·` / `|`, serta label tombol teks langsung).
- **Indonesia & Global Remote Disajikan Langsung Bersama** — tanpa filter pemisah region, namun tetap menyaring lowongan yang **tidak bisa dilamar dari Indonesia** (menolak *non-Indonesia onsite/hybrid* dan *geo-locked remote* seperti US-only/EU-only).
- **Universal Seed Dataset:** Daftar sumber utama (ATS publik, job boards, `https://idnremote.com/`, dan direktori startup Google Sheet publik) disimpan dalam format `seed_sources.yaml` yang portabel agar dapat digunakan lintas proyek (termasuk dapat disinkronkan ke `career-copilot` pribadi).
- **Aturan Filter Terbuka (Mengikuti Aturan Bot):** Semua level senioritas, tipe kerja (*Full-time/Contract/Freelance/Internship*), dan kisaran gaji masuk dengan badge terstruktur agar tiap user menyaring sendiri.
- **Tier 2 Hybrid Discovery:** Sumber rawan blokir IP cloud (LinkedIn, Indeed, SEEK/JobStreet, Glints, Dealls) dijalankan *best-effort* di cloud, lalu dilengkapi otomatis melalui **Local-to-Cloud Catch-Up** ketika PC Windows Anda menyala di hari yang sama.
- **Manual Upload + Automatic Source Analyzer (`/upload-loker`):** Anggota dapat menyetor tautan lowongan secara manual (menunggu **Admin Approval**), dan bot otomatis menganalisa apakah domain tersebut dapat ditambahkan ke dataset sumber pencarian otomatis (juga lewat **Admin Approval**).
- **Private Multi-Server (`Public Bot = OFF`):** Hanya Anda (Application Owner) yang dapat meng-invite bot ke server pilihan Anda (Hari ke-1: Server Admin Pribadi + Server Kawan), diperkuat dengan allowlist `guilds` di D1.

### Non-Goals (Di Luar Ruang Lingkup Fase 1)
- Web Companion Frontend (Cloudflare Pages) & Discord OAuth2 Web Login *(Fase 2)*.
- Pembuatan CV ATS, Cover Letter, email lamaran, atau pencocokan terhadap `master_profile.yaml`.
- Proxy residential berbayar, API lowongan berbayar, atau parsing deskripsi menggunakan LLM berbayar.
- Scraping otomatis ber-login terhadap feed media sosial (**LinkedIn Posts**, **Threads Posts**).
- Google Sheets sebagai database utama.
- Bot Discord WebSocket 24/7 (seluruh interaksi memakai *serverless* Discord HTTP Interactions).

### Anti-Goals
- Dilarang mengirim 20+ pesan spam ke channel publik Discord.
- Dilarang membocorkan filter, hasil pencarian, atau bookmark milik satu user ke user lain.
- Dilarang memakai aturan filter pribadi `career-copilot` (batas gaji Rp 10 jt, BA wajib Junior ≤ 3 thn, tolak PKWT/magang) untuk membuang data di layanan bersama.
- Dilarang melakukan bypass CAPTCHA/anti-bot atau memakai kredensial akun pribadi LinkedIn/Meta untuk scraping.
- Dilarang mengeksekusi fetch URL kiriman user tanpa proteksi SSRF atau langsung mengaktifkan domain kiriman user ke cron harian tanpa persetujuan Admin.

---

## 3. Constraints

- **Cloudflare Workers Free Tier:** 10 ms CPU/request, 50 subrequest/request, 100.000 request/hari.
- **Cloudflare D1 Free Tier:** Maks **500 MB per database** (5 GB total akun), 5.000.000 *rows read*/hari, 100.000 *rows written*/hari.
  - Pada skala ekstrem 20 role (~500 loker/hari ≈ 33 MB/bulan), **auto-pruning 60 hari** dan **composite SQL indexes** wajib aktif sejak awal agar ukuran DB stabil di ~65–75 MB (< 15% batas) dan *rows read* tetap sangat hemat.
- **GitHub Actions Free Tier:** 2.000 menit/bulan (private repo) / unlimited (public repo). Estimasi pemakaian 2–20 role: ~45–176 menit/bulan.
- **Discord HTTP Interactions API:**
  - Wajib verifikasi signature Ed25519 dan merespons dalam **≤ 3 detik** (menggunakan `DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE` untuk probe URL `/upload-loker`).
  - Maks **5 Action Rows** per pesan, **25 opsi** per Select Menu (aman hingga 25 job role dalam 1 dropdown), **6.000 karakter** total embed per pesan.
  - Modal tidak boleh dikirim langsung setelah respons `DEFERRED` (ditangani via tombol `[📝 Isi Detail Manual]`).
  - Pesan *ephemeral* bersifat sementara (token interaksi 15 menit, hilang saat reload Discord) -> dimitigasi dengan `[🔖 Simpan]` (persisten di D1) dan `[📩 Kirim ke DM]`.
  - Dengan `Public Bot = OFF`, Anda memerlukan izin **`Manage Server`** sementara saat pertama kali meng-invite bot ke server milik kawan.

---

## 4. Approaches Considered & Picked

| Pendekatan | Ringkasan | Trade-Off Utama | Keputusan |
|---|---|---|---|
| **1. Polyglot Split** *(TypeScript CF Worker + Python Scraper di GH Actions & Local)* | CF Worker (TS) + D1 menangani Discord Bot, API internal, & Cron trigger presisi. Scraper Python tunggal menangani cloud run (`--mode cloud`) dan local catch-up (`--mode local-catchup`). | 2 bahasa (TS + Python) dihubungkan kontrak 3 endpoint JSON tipis. Menghemat 80%+ logika scraping & `python-jobspy` dari `career-copilot`, bebas limit 50 subrequest Workers, respons Discord < 50 ms, **Rp 0**. | **✅ DIPILIH** |
| **2. Full TypeScript Everywhere** | Seluruh Worker & Scraper ditulis dalam TypeScript (Node.js). | Harus menulis ulang ~1.500 baris `sources.py` + `filters.py` dari awal dan kehilangan `python-jobspy`. | Ditolak |
| **3. Cloudflare-Native Full-Edge Scraper** | Bot + Scraper Tier 1 seluruhnya berjalan di Cloudflare Workers Cron; Python hanya untuk local catch-up. | Menabrak batas **50 subrequest & 10 ms CPU** Workers Free saat role berkembang ke 10–20 + 25+ ATS, dan tidak bisa menjalankan Tier 2 *best-effort* di cloud. | Ditolak |

### Evaluasi Tool Tambahan (`Scrapling` & `Coolify`)
- **`D4Vinci/Scrapling` (Opsi 1 — Disetujui):** Digunakan **khusus Core Adaptive Parser (`Selector`, `pip install scrapling`)** bersama `httpx` standar untuk sumber HTML (`HaloDesigners`, `Remotejobify`, halaman karier JSON-LD) agar ekstraksi tetap tahan perubahan struktur DOM. **`StealthyFetcher` / `StealthySession` dan segala bentuk bypass CAPTCHA/Turnstile tidak digunakan.**
- **`coollabsio/coolify`:** Tidak dipakai di Fase 1–2 karena membutuhkan VPS Linux 24/7 (min. 2–4 GB RAM, berbayar) yang bertentangan dengan target **Rp 0 serverless** Cloudflare Workers + D1 + GitHub Actions. Disimpan sebagai opsi masa depan jika suatu hari ingin mengonsolidasi banyak proyek/bot 24/7 di VPS sendiri.

---

## 5. System Architecture & Detailed Design

### 5.1 Alur End-to-End

```text
[09:00 WIB · Senin–Jumat]
Cloudflare Worker Cron Trigger ──► GitHub Actions `workflow_dispatch` (`daily-discovery.yml`)
                                          │
                                          ▼
                            Python Scraper (`--mode cloud`)
                            1. GET /api/internal/sources (ambil active roles, active sources, seen hashes)
                            2. Scrape Tier 1 (ATS APIs + Kalibrr + Himalayas + HiringCafe + Remote APIs + idnremote.com + gsheet_directory + Boards)
                            3. Scrape Tier 2 Best-Effort (JobSpy LinkedIn/Indeed/Seek + Glints + Dealls)
                               -> jika kena block/429/timeout: catat `needs_local_catchup = 1`
                            4. Geo-eligibility filter (Indonesia + Unrestricted Global Remote)
                            5. Enrich: work_mode, employment_type, seniority, exp years, salary IDR,
                               requirements_excerpt (<= 1.500 char, rule-based)
                            6. Cap maks 20 loker BARU per role + susun Audit Log per sumber
                            7. POST /api/internal/ingest (`run_mode: "cloud"`)
                                          │
                                          ▼
                            Cloudflare Worker + Cloudflare D1
                            • Upsert jobs (`approval_status = 'approved'`), seen_fingerprints, daily_source_logs
                            • Kirim 1 embed pengumuman ringkas + tombol `[🔍 Cari & Filter Loker]`
                              ke `announce_channel_id` tiap server aktif di tabel `guilds`

[Kapan pun PC Windows Owner Menyala · Senin–Jumat >= 09:05 WIB]
Windows Task Scheduler (`pythonw.exe`, `--mode local-catchup`)
  1. GET /api/internal/pending-catchup?date=YYYY-MM-DD (keluar < 1 dtk jika kosong)
  2. Scrape HANYA sumber Tier 2 yang tadi terblokir di cloud (memakai IP residential)
  3. POST /api/internal/ingest (`run_mode: "local_catchup"`)
     -> D1 dedup + simpan sebagai TAMBAHAN (maks +10/role) + update status Audit Log

[On-Demand · 24/7 Serverless]
User di Discord Server Terdaftar ──► Cloudflare Worker (`/discord/interactions`)
  • Verifikasi Ed25519 + cek `guilds.is_active = 1`
  • Query D1 ber-index (< 20 ms) -> balas PRIVAT (`Ephemeral Message`)
```

### 5.2 Struktur Repository

```text
job-radar-discord/
├── worker/                         # TypeScript — Cloudflare Workers + D1
│   ├── wrangler.toml
│   ├── package.json
│   ├── tsconfig.json
│   ├── migrations/
│   │   └── 0001_initial.sql
│   ├── src/
│   │   ├── index.ts                # Entry router (/discord/interactions, /api/internal/*, scheduled)
│   │   ├── discord/
│   │   │   ├── verify.ts           # Ed25519 signature verification
│   │   │   ├── commands.ts         # Slash commands (/loker, /saved, /sources, /upload-loker, /setup-channel, /admin-sources, /admin-delete-job)
│   │   │   ├── components.ts       # Ephemeral 3-state UI, Modal fallback, Admin Approval buttons
│   │   │   ├── rest.ts             # Discord REST helpers (channel announce, DM, deferred followup)
│   │   │   └── views.ts            # Embed & ActionRow builders
│   │   ├── api/
│   │   │   ├── internal.ts         # Bearer-auth API (/sources, /ingest, /pending-catchup)
│   │   │   └── analyzer.ts         # SSRF-safe URL fetcher + ATS/JSON-LD Source Analyzer
│   │   ├── db/
│   │   │   ├── queries.ts          # Indexed D1 queries, inclusive filters, dedup, auto-pruning
│   │   │   └── types.ts
│   │   └── cron.ts                 # 09:00 WIB GitHub dispatch trigger + 02:00 WIB D1 pruning
│   └── tests/
├── scraper/                        # Python 3.11+ — GitHub Actions & Local Windows Catch-Up
│   ├── requirements.txt
│   ├── config/
│   │   ├── roles.yaml              # Disalin & disanitasi dari career-copilot (initial 2 -> 10-20 roles)
│   │   └── seed_sources.yaml       # Seed 25+ ATS & Job Boards non-PII dari career-copilot
│   ├── src/
│   │   ├── models.py
│   │   ├── sources/                # Adapter Tier 1 & Tier 2 (ATS, Kalibrr, Himalayas, HiringCafe,
│   │   │                           # HaloDesigners, Remotejobify, idnremote.com, gsheet_directory [XLSX],
│   │   │                           # Remote APIs, JobSpy, Glints, Dealls)
│   │   ├── enricher.py             # Role matcher, geo-eligibility, work_mode, seniority, exp years,
│   │   │                           # salary IDR parser, rule-based requirements_excerpt
│   │   ├── dedup.py                # normalize_url + company::title fingerprint
│   │   ├── client.py               # Client HTTPS ke CF Worker /api/internal/*
│   │   ├── cli.py                  # --mode cloud | --mode local-catchup | --mode seed
│   │   └── local_runner.py         # Mon-Fri >=09:05 WIB check + network wait + catch-up runner
│   ├── scripts/
│   │   └── register_local_catchup.ps1
│   └── tests/
├── .github/workflows/
│   └── daily-discovery.yml
├── docs/
│   ├── superpowers/specs/
│   └── adr/
└── GLOSSARY.md
```

### 5.3 Skema Database Cloudflare D1 (`0001_initial.sql`)

1. **`roles`**: `slug` (PK), `display_name`, `keywords_json`, `exclude_keywords_json`, `queries_json`, `is_active`, `sort_order`.
   - Seed awal identik dengan `career-copilot` (non-PII):
     - `ui-ux-design` (*UI/UX & Product Design* — 14 keyword desain; eksklusi judul *software/backend/devops engineer* yang bukan designer).
     - `business-analyst` (*Business Analyst* — 5 keyword BA; eksklusi `system analyst`/`systems analyst`/`it system analyst` sesuai definisi role sebelumnya; semua level & intern diizinkan).
2. **`sources_registry`**: `id` (PK), `adapter`, `slug_or_key`, `display_name`, `tier` (`1|2`), `config_json`, `is_active`, `added_by`, `created_at`, `UNIQUE(adapter, slug_or_key)`.
3. **`jobs`**:
   - Kolom inti: `id` (PK), `role_slug`, `source`, `company`, `title`, `location`, `work_mode` (`remote|hybrid|onsite|unknown`), `employment_type` (`full_time|contract|freelance|internship|unknown`), `seniority` (`intern|junior|mid|senior|lead_plus|unknown`), `exp_min_years`, `exp_max_years`, `exp_label`, `estimated_monthly_idr`, `salary_display`, `requirements_excerpt` (≤ 1.500 char), `apply_url`, `normalized_url`, `fingerprint`, `date_posted`, `date_found`, `ingest_mode` (`cloud|local_catchup|manual`), `approval_status` (`approved|pending|rejected`, default `'approved'`), `submitted_by_discord_id`, `submitted_guild_id`, `created_at`.
   - Uniqueness: `UNIQUE(normalized_url, role_slug)` dan `UNIQUE(fingerprint, role_slug)`.
   - Composite Indexes (wajib untuk menjaga *rows read* D1 tetap rendah):
     - `idx_jobs_approved_role_date (approval_status, role_slug, date_found DESC, created_at DESC)`
     - `idx_jobs_approved_role_mode (approval_status, role_slug, work_mode, employment_type, date_found DESC)`
     - `idx_jobs_approved_role_salary (approval_status, role_slug, estimated_monthly_idr, date_found DESC)`
     - `idx_jobs_approved_role_exp (approval_status, role_slug, exp_min_years, seniority, date_found DESC)`
4. **`source_candidates`**: `id` (PK), `submitted_job_id` (opsional FK ke `jobs.id`), `submitted_url`, `detected_adapter`, `detected_slug`, `display_name`, `config_json`, `probe_job_count`, `status` (`pending|approved|rejected`), `submitted_by_discord_id`, `guild_id`, `reviewed_by_discord_id`, `reviewed_at`, `created_at`.
5. **`seen_fingerprints`**: `hash_key` (PK), `role_slug`, `first_seen_date`, `last_seen_date` — dipertahankan 180 hari (~100 byte/baris) agar loker yang sudah di-prune tidak pernah masuk ulang sebagai "baru".
6. **`daily_runs`**: `run_date`, `run_mode`, `started_at`, `finished_at`, `total_new_jobs`, `announced_at`, `PRIMARY KEY(run_date, run_mode)`.
7. **`daily_source_logs`**: `run_date`, `role_slug`, `source_name`, `tier`, `status` (`ok|blocked|timeout|error|ok_local_catchup`), `raw_fetched`, `matched_role`, `dedup_skipped`, `newly_added`, `needs_local_catchup`, `error_summary`, `updated_at`, `PRIMARY KEY(run_date, role_slug, source_name)`.
8. **`guilds`**: `guild_id` (PK), `guild_name`, `announce_channel_id`, `admin_channel_id`, `is_admin_guild`, `is_active`, `created_at`.
9. **`user_bookmarks`** *(siap dipakai langsung oleh Web Companion Fase 2)*: `discord_user_id`, `job_id`, `status` (`saved|applied|interview|rejected`), `notes`, `created_at`, `updated_at`, `PRIMARY KEY(discord_user_id, job_id)`.
10. **`user_filter_state`**: `discord_user_id` (PK), `role_slug`, `work_modes_json` (`[]`), `employment_types_json` (`[]`), `exp_bucket` (`all`), `salary_min_idr` (`0`), `salary_disclosed_only` (`0`), `date_window_days` (`0` = Batch Terakhir, `7`, `30`), `updated_at`.

### 5.3a Dataset Sumber Universal (Audit Sumber Baru)

- **`https://idnremote.com/` (Tier 1 — Aktif):** HTTP 200 tanpa Cloudflare challenge; data lowongan lengkap (judul, deskripsi, link apply langsung ke ATS/perusahaan, tanggal kedaluwarsa) sudah tertanam langsung di HTML statis dan khusus dikurasi untuk talenta remote Indonesia.
- **Google Sheet Publik (`1X2Q1iSeAne_MUgziNt9Q7tzaciNszLyxS2n3faPCK-8`, gid `636614546`) (Tier 1 — Aktif):** 55 startup aktif (19+ mendukung Remote). Diambil lewat `export?format=xlsx` menggunakan stdlib Python (`zipfile` + XML) agar **61+ hyperlink asli** di kolom `Careers / apply` tidak hilang (CSV menghilangkan hyperlink), lalu disaring oleh *geo-eligibility* & keyword role. URL ATS di dalamnya (mis. Ashby) juga dapat di-seed ke `sources_registry`.
- **`cariinkerja.id` (Tidak Dijadikan Scraper Otomatis):** Aplikasi berbasis login/profil personal (Google Sign-In) yang tidak menyediakan halaman daftar loker publik dan secara eksplisit melarang crawling `/dashboard` di `robots.txt`. Link lowongan individual yang ditemukan user di sana tetap dapat dibagikan manual melalui `/upload-loker`.

### 5.4 Aturan Seleksi, Geo-Eligibility, Kuota & Pruning

- **Kelayakan Lokasi (*Geo-Eligibility*):** Hanya meloloskan lowongan yang dapat dilamar dari Indonesia:
  - `(Lokasi di Indonesia — semua work mode: onsite/hybrid/remote/unknown)` **ATAU** `(Remote Worldwide / Anywhere / Global / APAC / Southeast Asia / tidak terkunci ke negara non-Indonesia)`.
  - Menolak *non-Indonesia onsite/hybrid* (mis. Onsite San Francisco/London) dan *geo-locked remote* (mis. `Remote - US Only`, `EU Only`, `UK Only`, `US Citizens Only`).
- **Kompetisi Kuota 20/Role/Hari:** Seluruh loker layak (Indonesia & Global Remote) langsung disajikan bersama dan bersaing murni berdasarkan kesegaran (`date_posted`) & kelengkapan metadata, dibatasi maks **2 lowongan/perusahaan/role/hari**. *(Lihat daftar keputusan teknis di akhir jika Anda ingin menambahkan kuota minimal loker lokal).*
- **Batas Usia & Overflow (*Builder Call*):**
  - Lowongan dengan `date_posted` > **30 hari** diabaikan.
  - Hanya lowongan yang **benar-benar masuk kuota 20** yang ditulis ke `seen_fingerprints`, sehingga overflow hari ramai tetap berpeluang muncul keesokan harinya selama masih ≤ 30 hari.
  - Pada Hari ke-1 (*cold start*), langsung menampilkan maks 20 lowongan terbaru (≤ 30 hari) per role.
- **Local Catch-Up Bonus:** Sumber Tier 2 yang menyusul dari PC lokal menyimpan hingga **+10 lowongan tambahan per role** di hari tersebut (tetap terdeduplikasi di D1) tanpa mengirim pesan pengumuman kedua ke channel publik.
- **Auto-Pruning D1 (02:00 WIB harian via CF Cron):**
  - Hapus `jobs` berumur > **60 hari** yang **tidak ada** di `user_bookmarks`.
  - Hapus `daily_source_logs` berumur > **90 hari**.
  - Hapus `seen_fingerprints` berumur > **180 hari**.

### 5.5 Interaksi Discord, Semantik Filter & `/upload-loker`

- **Prinsip Tampilan Minimalis:** Seluruh pesan pengumuman, *ephemeral UI*, dan kartu moderasi dibuat **tanpa stiker dan tanpa emoji berlebihan**; mengutamakan tipografi bersih, pemisah `·` / `|`, serta label tombol teks langsung (`Cari & Filter`, `Simpan`, `Kirim ke DM`, `Log Sumber`, `Prev`, `Next`, `Approve`, `Tolak`).

- **Commands:**
  - `/loker` — Membuka UI Ephemeral 3-State (atau klik `[Cari & Filter Loker]` di pengumuman pagi).
  - `/saved` — Daftar bookmark privat user (`user_bookmarks`) dengan `[Hapus]` & `[Kirim ke DM]`.
  - `/sources` — Daftar sumber aktif + *audit log* pencarian terbaru per role.
  - `/upload-loker` — Setor lowongan manual + *Automatic Source Analyzer*.
  - `/setup-channel` *(Owner-only)* — Mendaftarkan `guild_id` ke allowlist D1 dan mengatur `announce_channel_id` (serta `admin_channel_id` di server pribadi Owner).
  - `/admin-sources` & `/admin-delete-job` *(Owner-only)* — Kelola kandidat sumber dan hapus/tolak lowongan bila diperlukan.

- **Alur Ephemeral 3-State (`/loker`):**
  - **State A (Panel Filter — 5 Action Rows):**
    - Row 1: Select Menu **Job Role** (dinamis dari D1 `roles`, maks 25 opsi).
    - Row 2: **Multi-Select** (`max_values: 3`) **Work Mode & Tipe Kerja** (`Remote`, `Hybrid`, `Onsite`, `Full-time`, `Contract/Freelance`, `Internship`; kosong = Semua). Logika: `OR` di dalam kategori sama, `AND` antar kategori (*mis. `Remote` + `Full-time`*).
    - Row 3: Select Menu **Pengalaman** (`Semua`, `0–1 thn / Fresh Grad`, `1–3 thn`, `3–5 thn`, `5+ thn`).
    - Row 4: Select Menu **Gaji** (`Semua`, `Ada Info Gaji`, `≥ Rp 7 jt`, `≥ Rp 10 jt`, `≥ Rp 15 jt`, `≥ Rp 25 jt`).
    - Row 5: Tombol `[Tampilkan Loker]` `[Batch Terakhir / 7 Hari / 30 Hari]` `[Log Sumber]`.
  - **Semantik Filter Inklusif (Keputusan Anda):**
    - **Gaji:** Opsi `≥ Rp X` menyaring `estimated_monthly_idr IS NULL OR estimated_monthly_idr >= X` (loker `Undisclosed` tetap tampil; hanya yang eksplisit di bawah floor yang dibuang). Opsi `Ada Info Gaji` menyaring ketat `estimated_monthly_idr IS NOT NULL`.
    - **Pengalaman:** Jika `exp_min_years` ada, cocokkan lewat *range overlap* (`exp_min <= bucket_max AND COALESCE(exp_max, exp_min) >= bucket_min`). Jika `exp_min_years IS NULL`, gunakan fallback `seniority` jika terdeteksi (mis. `senior` tidak muncul di `0–1 thn`), dan **tetap tampilkan** jika benar-benar `Tidak dicantumkan / unknown`.
    - **Default Rentang Waktu (*Builder Call*):** Default `Batch Terakhir` (`date_window_days = 0`) mengacu pada `MAX(run_date)` di `daily_runs` (mis. pada Sabtu/Minggu atau Senin sebelum 09:00 WIB tetap menampilkan batch Jumat + log sumber Jumat dengan label jelas `Batch Terakhir (Jum, ...)`, bukan layar kosong `0 loker`).
  - **State B (Daftar Hasil — 5 loker/halaman):**
    - Menampilkan 5 loker ringkas yang **masing-masing langsung memuat link klik ke halaman loker** (`#1 **[Title](apply_url)** — Company` + `Link langsung`, `Location · Work Mode | Exp | Salary | Source`) sehingga user bisa langsung klik lamar tanpa harus membuka State C terlebih dahulu. Jika total hasil batch terakhir < 20 atau 0, langsung sertakan ringkasan *audit log* sumber yang dicek.
    - Row 1: Select Menu `Detail Requirement / Simpan (#1–#5)`.
    - Row 2: `[Prev]` `[Hal X/Y]` `[Next]` `[Ubah Filter]` `[Log Sumber]`.
    - Row 3: `[Kirim Halaman Ini ke DM]`.
  - **State C (Detail Loker):**
    - Menampilkan metadata lengkap + `requirements_excerpt` (≤ 1.500 char) + tombol `[Apply Sekarang]` (Link button), `[Simpan]`, `[Kirim ke DM]`, `[Kembali]`.

- **Alur `/upload-loker` + Moderasi Admin + Fallback URL Tak Terbaca:**
  - Parameter command: `url` (wajib), `role` (wajib), opsional `title`, `company`, `location`, `work_mode`, `notes`.
  - Worker merespons `DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE` (ephemeral) lalu melakukan fetch aman (SSRF-guarded: hanya `https://`, tolak IP privat/loopback/hostname lokal, maks 3 redirect aman, timeout 4 dtk, maks 512 KB).
  - **Jika URL tidak bisa di-parse** (mis. LinkedIn Post, Threads, login-wall) **dan user tidak mengisi `title`/`company`**: Worker membalas ephemeral dengan tombol `[Isi Detail Manual]` -> membuka **Discord Modal** agar user tetap bisa menyetor loker secara manual (mematuhi aturan Discord bahwa Modal tidak boleh mengikuti respons `DEFERRED` secara langsung).
  - **Moderasi:**
    - Kiriman **non-admin** masuk ke `jobs` dengan `approval_status = 'pending'` (belum tampil di `/loker`).
    - Bot menjalankan **Source Analyzer** (cek pola ATS Greenhouse, Lever, Ashby, SmartRecruiters, Workable, Workday, atau JSON-LD `JobPosting` + *live probe* API publiknya).
    - Bot mengirim **Kartu Admin Approval** ke `admin_channel_id` di Server Admin Pribadi Anda:
      - Jika tidak ada kandidat sumber baru: `[Approve Loker]` `[Tolak Loker]`.
      - Jika terdeteksi sumber ATS/JSON-LD baru: `[Approve Loker + Sumber]` `[Loker Saja]` `[Tolak Semua]`.
    - Begitu di-Approve, lowongan langsung tampil di seluruh server aktif, dan sumber yang di-Approve masuk `sources_registry` (`is_active = 1`) untuk dipakai otomatis pada run 09:00 WIB berikutnya.
    - Kiriman **Owner sendiri** langsung berstatus `approved`, dengan tombol opsional `[Aktifkan Sumber]` langsung di balasan ephemeral jika sumber baru terdeteksi.

### 5.6 Keamanan & Secrets
- `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_APPLICATION_ID`, `OWNER_DISCORD_ID`, `INTERNAL_API_TOKEN`, `GITHUB_DISPATCH_TOKEN` hanya disimpan di Cloudflare Worker Secrets, GitHub Actions Secrets, dan `.env` lokal (`.gitignore`).
- Endpoint `/api/internal/*` diamankan verifikasi Bearer token *constant-time*.
- Bot menolak interaksi dari `guild_id` yang tidak aktif di tabel `guilds` (kecuali `/setup-channel` dari `OWNER_DISCORD_ID`).

---

## 6. What's Left to the Builder

- Pilihan test runner & tooling detail (`vitest` + Wrangler/Miniflare untuk pengujian D1/Worker; `pytest` + mocked HTTP untuk Python scraper).
- Detail estetika embed Discord minimalis (warna aksen netral, tanpa stiker/emoji berlebihan, pemotongan teks agar aman di bawah batas 4.096 char deskripsi / 6.000 char total).
- Penyempurnaan regex ekstraksi pengalaman (`0–1 thn`, `min. 3 tahun`, `3+ years`) dan rule-based slicing seksi *Requirements/Qualifications* di `enricher.py`.
- Implementasi detail adapter *best-effort* `glints` dan `dealls` (dengan *graceful fallback* ke `blocked` jika kena WAF/403).
- Ukuran batching chunk `POST /api/internal/ingest` dan `db.batch()` D1.

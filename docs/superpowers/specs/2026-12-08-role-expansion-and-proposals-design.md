# Design (Ringkas): Perluasan Job Role & Pengajuan Role Mandiri

**Tanggal:** 8 Desember 2026
**Status:** Disetujui
**Repo:** `job-radar-discord` (`joyekaaa/botwork`)
**Ukuran pekerjaan:** perubahan sedang, desain ringkas.

## 1. Intent & Why
Dataset baru berisi 2 role (UI/UX, Business Analyst). Pengguna ingin 8 role teknis tambahan, dan ingin member bisa mengusulkan role baru sendiri. Role usulan harus lolos filter otomatis dulu, baru masuk antrean approval admin. Karena role teknis saling tumpang tindih ("Full Stack Web Developer" cocok dengan 3 role), setiap loker hanya boleh tampil di **satu role paling spesifik**.

## 2. Goals, Non-Goals, Anti-Goals
**Goals**
- 8 role seed: Programmer, Front End, Back End, Full Stack, DevOps, Mobile Engineer, Android Engineer, Web Developer.
- Setiap loker ditugaskan ke tepat satu role lewat **prioritas eksplisit** (pendekatan A).
- Command pengajuan role oleh member, dengan filter 2 tahap dan alasan penolakan yang jelas.
- Role usulan hanya muncul di `/loker` dan ikut pencarian harian setelah di-approve admin.

**Non-goals**
- Pengecekan dengan LLM atau layanan berbayar (tetap Rp 0).
- Backfill loker lama untuk role baru.
- Role per-server (role bersifat global).
- Member mengedit role yang sudah disetujui.

**Anti-goals**
- Satu loker tampil ganda di beberapa role pada run baru.
- Role usulan aktif sebelum di-approve admin.
- Admin menekan Approve dua kali lalu role atau kartu ganda.

## 3. Constraints
- Cloudflare Workers Free: 50 subrequest per request. Cek pasar maksimal 3 fetch eksternal.
- Discord: respons awal maksimal 3 detik, jadi pengajuan memakai balasan `DEFERRED` ephemeral. `custom_id` maksimal 100 karakter.
- Tampilan Discord minimalis: tanpa emoji atau stiker berlebihan.
- D1 Free Tier dan GitHub Actions Free Tier tetap cukup untuk 10 role.

## 4. Approaches
| Keputusan | Pilihan | Hasil |
|---|---|---|
| Role paling spesifik | **A. Prioritas eksplisit per role** | **Dipilih** |
| | B. Kata kunci terpanjang yang cocok | Ditolak: "Full Stack Web Developer" salah masuk Web Dev |
| Filter pengajuan | Statis + cek pasar (live) | **Dipilih** |
| | Statis saja | Ditolak: tidak membuktikan ada loker nyata |

## 5. Desain

### 5.1 Data
- **Migrasi `0002`:** `ALTER TABLE roles ADD COLUMN priority INTEGER NOT NULL DEFAULT 50`; set prioritas 2 role lama (UI/UX 20, BA 20); tabel baru `role_proposals` (`id`, `slug`, `display_name`, `keywords_json`, `queries_json`, `status` `pending|approved|rejected`, `market_check_json`, `submitted_by_discord_id`, `guild_id`, `reviewed_by_discord_id`, `reviewed_at`, `created_at`).
- Role usulan **tidak** masuk tabel `roles` sampai di-approve, sehingga dropdown dan pencarian harian tidak berubah.

### 5.2 Prioritas seed (angka kecil = lebih spesifik)
| Role | Priority |
|---|---|
| Android Engineer | 10 |
| Mobile Engineer | 20 |
| UI/UX & Product Design, Business Analyst | 20 |
| DevOps | 30 |
| Full Stack | 40 |
| Front End, Back End | 50 |
| *Default role usulan yang di-approve* | 55 |
| Web Developer | 60 |
| Programmer (paling umum) | 90 |

Seri dipecah oleh `sort_order`, lalu `slug`, sehingga hasilnya selalu deterministik.

### 5.3 Penugasan satu role per loker (scraper)
- Langkah baru `assign_roles(raw_jobs, roles)` sebelum kuota: tiap loker dicocokkan ke semua role, lalu diberikan ke role dengan `(priority, sort_order, slug)` terkecil.
- `enrich_and_select_for_role` hanya menerima loker yang ditugaskan ke role itu. Kuota 20/role dan maksimal 2/perusahaan tetap berlaku.
- Audit log: `raw_fetched` tetap total hasil tarik per sumber, `matched_role` menghitung loker yang ditugaskan ke role tersebut.
- `GET /api/internal/sources` dan `pending-catchup` ikut membawa `priority`. `--mode seed` menerima `priority`.
- **Seed tidak menimpa `is_active` dan `priority` role yang sudah ada.** Perubahan admin bertahan saat seed dijalankan ulang.
- **Konsekuensi:** setelah role baru di-approve, loker yang pernah tampil di role lain bisa muncul sekali lagi di role baru (kunci dedup per role). Setelah itu tidak ada duplikat.

### 5.4 Command pengajuan (`/ajukan-role`)
Opsi: `nama` (wajib), `kata_kunci` (wajib, dipisah koma), `catatan` (opsional). Query pencarian diturunkan dari nama dan kata kunci.

**Tahap 1, aturan statis (instan, semua alasan ditampilkan sekaligus):**
- Nama 3–40 karakter, hanya huruf, angka, spasi, dan `/ & + . -`. Slug turunan harus unik terhadap role dan usulan pending.
- 1–5 kata kunci, masing-masing 3–40 karakter, tanpa duplikat.
- Kata kunci yang hanya satu kata umum ditolak (`engineer`, `developer`, `manager`, `intern`, `magang`, `remote`, `job`, `loker`, `kerja`, `senior`, `junior`, `lead`, dan sejenisnya).
- Ditolak jika semua kata kuncinya sudah ada persis di role lain ("sudah tercakup oleh role X"). Tumpang tindih sebagian diizinkan karena prioritas yang menyelesaikannya.
- Maksimal 3 usulan pending per user.

**Tahap 2, cek pasar:**
- Worker mencari kata kunci di Kalibrr, Himalayas, dan Remotive (timeout 4 detik masing-masing) dan menghitung judul yang cocok.
- Ada kecocokan: lolos. Tidak ada kecocokan padahal minimal satu sumber merespons: ditolak dengan alasan "belum ada loker berjudul itu di sumber publik". Semua sumber gagal atau terblokir: **tidak ditolak**, diteruskan ke admin dengan catatan "tidak terverifikasi".

**Setelah lolos:** usulan disimpan `pending` dan kartu **Approve Role / Tolak Role** dikirim ke channel admin (nama, slug, kata kunci, hasil cek pasar, pengaju, prioritas default 55). Pengaju mendapat balasan ephemeral. Usulan dari owner yang lolos filter langsung di-approve, sama seperti `/upload-loker`.

### 5.5 Approval & manajemen
- **Approve:** satu transaksi menyisipkan ke `roles` (`is_active = 1`, `priority = 55`, `sort_order` berikutnya) dan menandai usulan `approved`. Dijaga `WHERE status = 'pending'` dan pengecekan `changes`, sehingga klik ganda tidak berefek. Kartu diperbarui dan pengaju dikabari lewat DM (best-effort, kegagalan DM diabaikan).
- **Tolak:** usulan ditandai `rejected` dan pengaju dikabari.
- **`/admin-roles` (owner-only, minimal):** `list`, `priority <slug> <angka>`, `toggle <slug>`.
- Role yang di-approve langsung muncul di dropdown `/loker`, tetapi baru terisi pada run 09:00 berikutnya. Admin bisa menjalankan workflow manual (`--force`) bila ingin lebih cepat.

## 6. Keputusan yang saya ambil (mohon dikoreksi)
- Prioritas default usulan 55, dan tabel prioritas seed di 5.2.
- Batas 3 usulan pending per user.
- Daftar kata terlalu umum, dan 3 sumber cek pasar (Kalibrr, Himalayas, Remotive).
- Usulan owner yang lolos filter langsung aktif.
- DM pemberitahuan ke pengaju.
- Penambahan `/admin-roles`.
- Seed tidak menimpa `is_active` dan `priority`.
- Kata kunci role Programmer: `programmer`, `software developer`, `software engineer`.

## 7. Diserahkan ke builder
- Daftar kata kunci dan query lengkap tiap role seed (selain contoh di atas).
- Bentuk persis URL pencarian ketiga sumber cek pasar dan pencocokan judul.
- Redaksi pesan dan tampilan embed (minimalis).
- Urutan penerapan: migrasi remote, deploy Worker, registrasi command baru, seed ulang.

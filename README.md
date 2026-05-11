# HASH256 Multi-Instance Miner v3

CPU + GPU OpenCL miner untuk [$HASH](https://hash256.org/mine) — support **2 server sekaligus** tanpa overlap nonce.

## Fitur

- **Multi-Instance** — 2+ server mining dengan nonce range berbeda (tidak buang hash)
- **GPU OpenCL** — ratusan GH/s dengan GPU NVIDIA/AMD/Intel
- **CPU Multi-core** — semua core dipakai via Worker Threads
- **Auto-detect backend** — GPU jika binary ada, fallback CPU otomatis
- **Epoch check** — cek sebelum submit TX agar tidak buang gas
- **Gas estimation** — estimasi otomatis + buffer 20k
- **Exponential backoff** — retry cerdas saat error RPC
- **Session stats** — total mint, GH, uptime, peak hashrate

---

## Setup 2 Instance (A40 + RTX PRO 4000)

### Cara kerja anti-overlap

Ruang nonce 2^256 dibagi rata:
```
Instance 0 (A40)       → nonce  0           … 2^255 - 1
Instance 1 (RTX PRO)   → nonce  2^255       … 2^256 - 1
```
Kedua server tidak pernah mengecek nonce yang sama → **tidak ada hash yang terbuang**.

---

## Install di Setiap Server

### 1. Clone repo

```bash
git clone https://github.com/FzRyy10/hashgpuminer.git
cd hashgpuminer
npm install
```

### 2. Install dependensi GPU

```bash
bash scripts/install-gpu-deps.sh
```

### 3. Build binary OpenCL

```bash
bash scripts/build-opencl.sh
```

---

## Konfigurasi `.env`

### Server 1 — A40

```env
RPC_URL=https://ethereum-rpc.publicnode.com
PRIVATE_KEY=0xPRIVATE_KEY_KAMU

INSTANCE_INDEX=0
INSTANCE_TOTAL=2

MINER_BACKEND=opencl
GPU_BATCH_SIZE=268435456
PRIORITY_FEE_GWEI=2
```

### Server 2 — RTX PRO 4000

```env
RPC_URL=https://ethereum-rpc.publicnode.com
PRIVATE_KEY=0xPRIVATE_KEY_KAMU

INSTANCE_INDEX=1
INSTANCE_TOTAL=2

MINER_BACKEND=opencl
GPU_BATCH_SIZE=268435456
PRIORITY_FEE_GWEI=2
```

> ⚠️ `PRIVATE_KEY` boleh sama di kedua server — miner pakai wallet yang sama untuk submit TX.  
> ⚠️ Pastikan wallet punya cukup ETH untuk gas di kedua server.

---

## Jalankan

Di **setiap server**, jalankan:

```bash
npm start
```

Atau dengan `screen` / `tmux` agar tetap jalan setelah SSH disconnect:

```bash
# Pakai screen
screen -S miner
npm start
# Ctrl+A lalu D untuk detach

# Atau pakai pm2
npm install -g pm2
pm2 start miner.js --name "hash-miner"
pm2 logs hash-miner
```

---

## Output yang diharapkan

```
[2025-...] [inst-0] ==========================================
[2025-...] [inst-0]   HASH256 Multi-Instance Miner v2
[2025-...] [inst-0] ==========================================
[2025-...] [inst-0] Wallet      : 0x...
[2025-...] [inst-0] Backend     : GPU OpenCL
[2025-...] [inst-0] Instance    : 1 / 2
[2025-...] [inst-0] Nonce range : 0... → 578960...
[2025-...] [inst-0] GPU Batch   : 268,435,456
[2025-...] [inst-0] Mining...
  0.743 GH/s | 1.34 GH | peak 0.743 GH/s | GPU inst-0/2 | 2s
[2025-...] [inst-0] Nonce found: 12345678
[2025-...] [inst-0] ✓ MINT #1 | Block: ...
```

---

## Environment Variables

| Variable | Default | Keterangan |
|---|---|---|
| `RPC_URL` | — | **Wajib.** RPC Ethereum |
| `PRIVATE_KEY` | — | **Wajib.** Private key (0x...) |
| `INSTANCE_INDEX` | `0` | Nomor urut instance (0-based) |
| `INSTANCE_TOTAL` | `1` | Total instance berjalan |
| `MINER_BACKEND` | `auto` | `auto` / `cpu` / `opencl` |
| `GPU_BATCH_SIZE` | `268435456` | Hash per batch GPU (256M) |
| `CPU_WORKERS` | semua core | Jumlah CPU worker |
| `PRIORITY_FEE_GWEI` | `2` | Priority fee TX (gwei) |
| `REPORT_EVERY` | `1000000` | Progress report interval (CPU) |
| `OPENCL_MINER_BIN` | `./bin/hash256-opencl` | Path binary GPU |

---

## Estimasi Kecepatan

| Instance | GPU | Estimasi |
|---|---|---|
| inst-0 | A40 (45GB) | ~500–800 GH/s |
| inst-1 | RTX PRO 4000 (23GB) | ~300–500 GH/s |
| **Total** | **2 GPU** | **~800–1300 GH/s** |

---

## Error Umum

**`GPU binary tidak ditemukan`** → `bash scripts/build-opencl.sh`

**`clGetDeviceIDs failed`** → Driver GPU belum install. Jalankan `clinfo`.

**`insufficient funds`** → Top up ETH untuk gas.

**`execution reverted`** → Epoch berubah, miner otomatis ulang.

**`INSTANCE_INDEX >= INSTANCE_TOTAL`** → Cek nilai di `.env`.

---

## Contract

`0xAC7b5d06fa1e77D08aea40d46cB7C5923A87A0cc` di Ethereum mainnet  
[Lihat di Etherscan](https://etherscan.io/address/0xAC7b5d06fa1e77D08aea40d46cB7C5923A87A0cc)

## Lisensi

MIT

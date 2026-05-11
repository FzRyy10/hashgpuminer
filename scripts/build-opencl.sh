#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# build-opencl.sh
# Build binary GPU OpenCL untuk hash256 miner (multi-instance support)
# Jalankan: bash scripts/build-opencl.sh
# ─────────────────────────────────────────────────────────────────────────────
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
BIN_DIR="$ROOT_DIR/bin"
NATIVE_DIR="$ROOT_DIR/native"
OUT="$BIN_DIR/hash256-opencl"

echo "======================================"
echo "  HASH256 OpenCL Miner Builder"
echo "  (Multi-Instance Support)"
echo "======================================"

# ── Cek dependensi ─────────────────────────────────────────────────────────
echo "[1/4] Cek dependensi..."

if ! command -v cc &>/dev/null && ! command -v gcc &>/dev/null && ! command -v clang &>/dev/null; then
  echo "ERROR: C compiler tidak ditemukan."
  echo "       Ubuntu/Debian: sudo apt install build-essential"
  exit 1
fi

CC=${CC:-$(command -v cc || command -v gcc || command -v clang)}
echo "  Compiler : $CC"

OCL_HEADER=""
for p in /usr/include/CL/cl.h /usr/local/include/CL/cl.h /opt/intel/opencl/include/CL/cl.h; do
  if [ -f "$p" ]; then OCL_HEADER="$p"; break; fi
done

if [ -z "$OCL_HEADER" ]; then
  echo "  OpenCL header tidak ditemukan. Install:"
  echo "  Ubuntu/Debian : sudo apt install ocl-icd-opencl-dev"
  read -rp "  Install sekarang? (Ubuntu/Debian) [y/N] " ans
  if [[ "$ans" =~ ^[Yy]$ ]]; then
    sudo apt update && sudo apt install -y ocl-icd-opencl-dev
  else
    echo "Abort."; exit 1
  fi
fi

echo "  OpenCL header: $OCL_HEADER"

# ── Siapkan direktori ──────────────────────────────────────────────────────
echo "[2/4] Siapkan direktori..."
mkdir -p "$BIN_DIR"
mkdir -p "$NATIVE_DIR"

# ── Tulis source C ─────────────────────────────────────────────────────────
echo "[3/4] Generate source C..."

cat > "$NATIVE_DIR/hash256_opencl.c" << 'EOF'
/*
 * hash256_opencl.c — Multi-Instance GPU Miner
 *
 * Usage: ./hash256-opencl <challenge_hex> <difficulty_dec> <batch_size> [start_nonce]
 *
 * start_nonce (opsional): nonce awal untuk instance ini
 *   - Instance 0 (A40)       : start_nonce = 0
 *   - Instance 1 (RTX PRO)   : start_nonce = 2^255 (setengah ruang nonce)
 *
 * Output:
 *   progress:<total_hashes>
 *   found:<nonce_dec>:<hash_hex>
 */

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <time.h>

#ifdef __APPLE__
  #include <OpenCL/opencl.h>
#else
  #include <CL/cl.h>
#endif

/* OpenCL kernel source */
static const char *KERNEL_SRC =
"#pragma OPENCL EXTENSION cl_khr_int64_base_atomics : enable\n"
"\n"
"typedef ulong  u64;\n"
"typedef uint   u32;\n"
"typedef uchar  u8;\n"
"\n"
"static const u64 RC[24] = {\n"
"  0x0000000000000001UL, 0x0000000000008082UL, 0x800000000000808aUL,\n"
"  0x8000000080008000UL, 0x000000000000808bUL, 0x0000000080000001UL,\n"
"  0x8000000080008081UL, 0x8000000000008009UL, 0x000000000000008aUL,\n"
"  0x0000000000000088UL, 0x0000000080008009UL, 0x000000008000000aUL,\n"
"  0x000000008000808bUL, 0x800000000000008bUL, 0x8000000000008089UL,\n"
"  0x8000000000008003UL, 0x8000000000008002UL, 0x8000000000000080UL,\n"
"  0x000000000000800aUL, 0x800000008000000aUL, 0x8000000080008081UL,\n"
"  0x8000000000008080UL, 0x0000000080000001UL, 0x8000000080008008UL\n"
"};\n"
"\n"
"#define ROL64(x,n) (((x)<<(n))|((x)>>(64-(n))))\n"
"\n"
"void keccak256(__global const u8 *in, u64 nonce, u8 *out) {\n"
"  u64 st[25] = {0};\n"
"  for (int i = 0; i < 4; i++) {\n"
"    u8 tmp[8]; u64 v = 0;\n"
"    for (int b=0;b<8;b++) tmp[b]=in[i*8+b];\n"
"    u64 lew=0; for(int b=0;b<8;b++) lew|=((u64)tmp[b])<<(b*8);\n"
"    st[i] = lew;\n"
"  }\n"
"  /* nonce little-endian 32 bytes (upper 24 bytes = 0) */\n"
"  st[4] ^= nonce;\n"
"  /* padding keccak: rate=136, domain=0x01 */\n"
"  st[8] ^= 0x0000000000000001UL;\n"
"  st[16] ^= 0x8000000000000000UL;\n"
"  /* keccak-f[1600] */\n"
"  for (int r = 0; r < 24; r++) {\n"
"    u64 C[5], D[5];\n"
"    C[0]=st[0]^st[5]^st[10]^st[15]^st[20];\n"
"    C[1]=st[1]^st[6]^st[11]^st[16]^st[21];\n"
"    C[2]=st[2]^st[7]^st[12]^st[17]^st[22];\n"
"    C[3]=st[3]^st[8]^st[13]^st[18]^st[23];\n"
"    C[4]=st[4]^st[9]^st[14]^st[19]^st[24];\n"
"    D[0]=C[4]^ROL64(C[1],1); D[1]=C[0]^ROL64(C[2],1);\n"
"    D[2]=C[1]^ROL64(C[3],1); D[3]=C[2]^ROL64(C[4],1);\n"
"    D[4]=C[3]^ROL64(C[0],1);\n"
"    for(int i=0;i<25;i++) st[i]^=D[i%5];\n"
"    u64 B[25];\n"
"    B[0]=st[0];              B[1]=ROL64(st[6],44);   B[2]=ROL64(st[12],43);\n"
"    B[3]=ROL64(st[18],21);   B[4]=ROL64(st[24],14);  B[5]=ROL64(st[3],28);\n"
"    B[6]=ROL64(st[9],20);    B[7]=ROL64(st[10],3);   B[8]=ROL64(st[16],45);\n"
"    B[9]=ROL64(st[22],61);   B[10]=ROL64(st[1],1);   B[11]=ROL64(st[7],6);\n"
"    B[12]=ROL64(st[13],25);  B[13]=ROL64(st[19],8);  B[14]=ROL64(st[20],18);\n"
"    B[15]=ROL64(st[4],27);   B[16]=ROL64(st[5],36);  B[17]=ROL64(st[11],10);\n"
"    B[18]=ROL64(st[17],15);  B[19]=ROL64(st[23],56); B[20]=ROL64(st[2],62);\n"
"    B[21]=ROL64(st[8],55);   B[22]=ROL64(st[14],39); B[23]=ROL64(st[15],41);\n"
"    B[24]=ROL64(st[21],2);\n"
"    for(int i=0;i<25;i++) st[i]=B[i]^((~B[(i+5)%25])&B[(i+10)%25]);\n"
"    st[0]^=RC[r];\n"
"  }\n"
"  /* squeeze 32 bytes */\n"
"  for(int i=0;i<4;i++) {\n"
"    u64 w = st[i];\n"
"    for(int b=0;b<8;b++) out[i*8+b] = (w>>(b*8))&0xFF;\n"
"  }\n"
"}\n"
"\n"
"__kernel void mine(\n"
"  __global const uchar  *challenge,\n"
"  __global const uchar  *difficulty,\n"
"  __global       ulong  *result_nonce,\n"
"  __global       uchar  *result_hash,\n"
"  ulong start_nonce\n"
") {\n"
"  ulong id    = get_global_id(0);\n"
"  ulong nonce = start_nonce + id;\n"
"  uchar hash[32];\n"
"  keccak256(challenge, nonce, hash);\n"
"  for (int i = 0; i < 32; i++) {\n"
"    if (hash[i] < difficulty[i]) {\n"
"      ulong old = atom_cmpxchg(result_nonce, (ulong)-1, nonce);\n"
"      if (old == (ulong)-1)\n"
"        for(int j=0;j<32;j++) result_hash[j]=hash[j];\n"
"      return;\n"
"    }\n"
"    if (hash[i] > difficulty[i]) return;\n"
"  }\n"
"  ulong old = atom_cmpxchg(result_nonce, (ulong)-1, nonce);\n"
"  if (old == (ulong)-1)\n"
"    for(int j=0;j<32;j++) result_hash[j]=hash[j];\n"
"}\n";

/* ── Hex helpers ──────────────────────────────────────────────────────────── */
static void hex2bytes(const char *hex, uint8_t *out, int len) {
  const char *p = hex;
  if (p[0]=='0' && (p[1]=='x'||p[1]=='X')) p += 2;
  for (int i = 0; i < len; i++) {
    unsigned int v; sscanf(p + i*2, "%02x", &v); out[i] = (uint8_t)v;
  }
}

static void bigdec2bytes(const char *dec, uint8_t *out, int len) {
  uint8_t tmp[32] = {0};
  int tlen = strlen(dec);
  for (int i = 0; i < tlen; i++) {
    int carry = dec[i] - '0';
    for (int j = len-1; j >= 0; j--) {
      int v = tmp[j]*10 + carry; tmp[j] = v & 0xFF; carry = v >> 8;
    }
  }
  memcpy(out, tmp, len);
}

static void bytes2hex(const uint8_t *b, int len, char *out) {
  for (int i = 0; i < len; i++) sprintf(out + i*2, "%02x", b[i]);
  out[len*2] = '\0';
}

/* ── Main ─────────────────────────────────────────────────────────────────── */
int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "Usage: %s <challenge_hex> <difficulty_dec> <batch_size> [start_nonce_dec]\n", argv[0]);
    return 1;
  }

  uint8_t challenge[32], difficulty[32];
  hex2bytes(argv[1], challenge, 32);
  bigdec2bytes(argv[2], difficulty, 32);

  uint64_t batch = (uint64_t)atoll(argv[3]);
  if (batch == 0) batch = 268435456ULL;

  /* start_nonce opsional — default 0 */
  uint64_t start_nonce_base = 0;
  if (argc >= 5) {
    /* parse desimal besar, ambil 64-bit LSB */
    const char *sn = argv[4];
    unsigned long long v = 0;
    for (int i = 0; sn[i]; i++) {
      v = v * 10 + (sn[i] - '0');
    }
    start_nonce_base = (uint64_t)v;
  }

  /* ── Init OpenCL ── */
  cl_platform_id platform;
  cl_device_id   device;
  cl_int         err;

  err = clGetPlatformIDs(1, &platform, NULL);
  if (err != CL_SUCCESS) {
    fprintf(stderr, "ERROR: Tidak ada platform OpenCL (err %d)\n", err);
    return 1;
  }

  err = clGetDeviceIDs(platform, CL_DEVICE_TYPE_GPU, 1, &device, NULL);
  if (err != CL_SUCCESS) {
    fprintf(stderr, "WARN: GPU tidak ditemukan, coba CPU OpenCL...\n");
    err = clGetDeviceIDs(platform, CL_DEVICE_TYPE_CPU, 1, &device, NULL);
    if (err != CL_SUCCESS) { fprintf(stderr, "ERROR: Tidak ada device OpenCL\n"); return 1; }
  }

  char devname[256] = {0};
  clGetDeviceInfo(device, CL_DEVICE_NAME, sizeof(devname), devname, NULL);
  fprintf(stderr, "Device: %s | batch: %llu | start_nonce: %llu\n",
    devname, (unsigned long long)batch, (unsigned long long)start_nonce_base);

  cl_context       ctx   = clCreateContext(NULL, 1, &device, NULL, NULL, &err);
  cl_command_queue queue = clCreateCommandQueue(ctx, device, 0, &err);

  cl_program prog = clCreateProgramWithSource(ctx, 1, &KERNEL_SRC, NULL, &err);
  err = clBuildProgram(prog, 1, &device, "-cl-std=CL1.2", NULL, NULL);
  if (err != CL_SUCCESS) {
    size_t loglen;
    clGetProgramBuildInfo(prog, device, CL_PROGRAM_BUILD_LOG, 0, NULL, &loglen);
    char *blog = malloc(loglen);
    clGetProgramBuildInfo(prog, device, CL_PROGRAM_BUILD_LOG, loglen, blog, NULL);
    fprintf(stderr, "Build error:\n%s\n", blog); free(blog); return 1;
  }

  cl_kernel kernel = clCreateKernel(prog, "mine", &err);

  cl_mem buf_challenge    = clCreateBuffer(ctx, CL_MEM_READ_ONLY|CL_MEM_COPY_HOST_PTR,  32, challenge, &err);
  cl_mem buf_difficulty   = clCreateBuffer(ctx, CL_MEM_READ_ONLY|CL_MEM_COPY_HOST_PTR,  32, difficulty, &err);
  cl_ulong result_nonce   = (cl_ulong)-1;
  uint8_t  result_hash[32]= {0};
  cl_mem buf_result_nonce = clCreateBuffer(ctx, CL_MEM_READ_WRITE|CL_MEM_COPY_HOST_PTR, sizeof(cl_ulong), &result_nonce, &err);
  cl_mem buf_result_hash  = clCreateBuffer(ctx, CL_MEM_READ_WRITE|CL_MEM_COPY_HOST_PTR, 32, result_hash, &err);

  clSetKernelArg(kernel, 0, sizeof(cl_mem), &buf_challenge);
  clSetKernelArg(kernel, 1, sizeof(cl_mem), &buf_difficulty);
  clSetKernelArg(kernel, 2, sizeof(cl_mem), &buf_result_nonce);
  clSetKernelArg(kernel, 3, sizeof(cl_mem), &buf_result_hash);

  uint64_t cur_nonce    = start_nonce_base;
  uint64_t total_hashes = 0;
  struct timespec t0, tnow;
  clock_gettime(CLOCK_MONOTONIC, &t0);

  while (1) {
    cl_ulong sn = (cl_ulong)cur_nonce;
    clSetKernelArg(kernel, 4, sizeof(cl_ulong), &sn);

    size_t global = (size_t)batch;
    clEnqueueNDRangeKernel(queue, kernel, 1, NULL, &global, NULL, 0, NULL, NULL);
    clFinish(queue);

    total_hashes += batch;
    cur_nonce    += batch;

    cl_ulong found_nonce = (cl_ulong)-1;
    clEnqueueReadBuffer(queue, buf_result_nonce, CL_TRUE, 0, sizeof(cl_ulong), &found_nonce, 0, NULL, NULL);

    clock_gettime(CLOCK_MONOTONIC, &tnow);
    double elapsed = (tnow.tv_sec - t0.tv_sec) + (tnow.tv_nsec - t0.tv_nsec) * 1e-9;
    double ghps    = (double)total_hashes / elapsed / 1e9;
    fprintf(stderr, "%.3f GH/s | %llu hashes | %.0fs\r",
      ghps, (unsigned long long)total_hashes, elapsed);
    fflush(stderr);
    printf("progress:%llu\n", (unsigned long long)total_hashes);
    fflush(stdout);

    if (found_nonce != (cl_ulong)-1) {
      clEnqueueReadBuffer(queue, buf_result_hash, CL_TRUE, 0, 32, result_hash, 0, NULL, NULL);
      char hash_hex[65];
      bytes2hex(result_hash, 32, hash_hex);
      fprintf(stderr, "\nFound! nonce=%llu hash=0x%s\n",
        (unsigned long long)found_nonce, hash_hex);
      printf("found:%llu:0x%s\n", (unsigned long long)found_nonce, hash_hex);
      fflush(stdout);
      break;
    }
  }

  clReleaseMemObject(buf_challenge);
  clReleaseMemObject(buf_difficulty);
  clReleaseMemObject(buf_result_nonce);
  clReleaseMemObject(buf_result_hash);
  clReleaseKernel(kernel);
  clReleaseProgram(prog);
  clReleaseCommandQueue(queue);
  clReleaseContext(ctx);
  return 0;
}
EOF

# ── Compile ────────────────────────────────────────────────────────────────
echo "[4/4] Compile..."

OCL_LIB=""
for p in /usr/lib/x86_64-linux-gnu/libOpenCL.so.1 \
          /usr/lib/libOpenCL.so \
          /usr/local/lib/libOpenCL.so \
          /usr/lib/x86_64-linux-gnu/libOpenCL.so; do
  if [ -f "$p" ]; then OCL_LIB="$p"; break; fi
done

if [ -z "$OCL_LIB" ]; then
  echo "ERROR: libOpenCL tidak ditemukan."
  echo "       Ubuntu: sudo apt install ocl-icd-opencl-dev"
  exit 1
fi

$CC -O3 -o "$OUT" "$NATIVE_DIR/hash256_opencl.c" \
    -lOpenCL -lm \
    -I"$(dirname "$OCL_HEADER")" \
    && echo "✓ Binary berhasil dibuild: $OUT" \
    || { echo "ERROR: Build gagal."; exit 1; }

chmod +x "$OUT"
echo ""
echo "======================================"
echo "  Build selesai!"
echo "  Binary : $OUT"
echo ""
echo "  Setup .env untuk 2 instance:"
echo ""
echo "  SERVER 1 (A40):"
echo "    MINER_BACKEND=opencl"
echo "    INSTANCE_INDEX=0"
echo "    INSTANCE_TOTAL=2"
echo "    GPU_BATCH_SIZE=268435456"
echo ""
echo "  SERVER 2 (RTX PRO 4000):"
echo "    MINER_BACKEND=opencl"
echo "    INSTANCE_INDEX=1"
echo "    INSTANCE_TOTAL=2"
echo "    GPU_BATCH_SIZE=268435456"
echo "======================================"

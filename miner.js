require("dotenv").config();

const { ethers }  = require("ethers");
const { Worker, isMainThread, parentPort, workerData } = require("worker_threads");
const { spawn }   = require("child_process");
const os          = require("os");
const fs          = require("fs");
const path        = require("path");

// ─── CONFIG ───────────────────────────────────────────────────────────────────
const RPC_URL          = process.env.RPC_URL;
const PRIVATE_KEY      = process.env.PRIVATE_KEY;
const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS || "0xAC7b5d06fa1e77D08aea40d46cB7C5923A87A0cc";
const NUM_CORES        = parseInt(process.env.CPU_WORKERS)    || os.cpus().length;
const REPORT_EVERY     = parseInt(process.env.REPORT_EVERY)   || 1_000_000;
const GPU_BATCH_SIZE   = parseInt(process.env.GPU_BATCH_SIZE) || 268_435_456; // 256M optimal A40/RTX PRO
const MINER_BACKEND    = (process.env.MINER_BACKEND || "auto").toLowerCase();
const OPENCL_BIN       = process.env.OPENCL_MINER_BIN || path.join(__dirname, "bin", "hash256-opencl");
const LOG_FILE         = path.join(__dirname, "miner.log");
const PRIORITY_FEE     = parseInt(process.env.PRIORITY_FEE_GWEI || "2");

// ── Multi-instance nonce partitioning ─────────────────────────────────────────
// INSTANCE_INDEX : 0 = instance pertama (A40), 1 = instance kedua (RTX PRO 4000)
// INSTANCE_TOTAL : total instance yang berjalan (set 2 untuk 2 server)
const INSTANCE_INDEX = parseInt(process.env.INSTANCE_INDEX || "0");
const INSTANCE_TOTAL = parseInt(process.env.INSTANCE_TOTAL || "1");

const ABI = [
  "function getChallenge(address miner) view returns (bytes32)",
  "function miningState() view returns (uint256 era,uint256 reward,uint256 difficulty,uint256 minted,uint256 remaining,uint256 epoch,uint256 epochBlocksLeft_)",
  "function mine(uint256 nonce)"
];

// ─── NONCE RANGE ──────────────────────────────────────────────────────────────
// Membagi ruang nonce 2^256 secara merata per instance
function instanceNonceRange() {
  const MAX   = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF");
  const slice = MAX / BigInt(INSTANCE_TOTAL);
  const start = slice * BigInt(INSTANCE_INDEX);
  const end   = INSTANCE_INDEX === INSTANCE_TOTAL - 1 ? MAX : start + slice - 1n;
  return { start, end, slice };
}

// ═══════════════════════════════════════════════════════════════════════════════
// WORKER THREAD — CPU mining
// ═══════════════════════════════════════════════════════════════════════════════
if (!isMainThread) {
  const { challenge, difficulty, startNonce, workerId } = workerData;

  const challengeBuf = Buffer.from(challenge.slice(2), "hex");
  const packed       = Buffer.allocUnsafe(64);
  const nonceBuf     = Buffer.allocUnsafe(32);
  challengeBuf.copy(packed, 0);

  const diffBuf = Buffer.from(
    BigInt(difficulty).toString(16).padStart(64, "0"), "hex"
  );

  let nonce    = BigInt(startNonce);
  let attempts = 0;

  function writeBE(buf, val) {
    let v = val;
    for (let i = 31; i >= 0; i--) {
      buf[i] = Number(v & 0xffn);
      v >>= 8n;
    }
  }

  function bufLT(a, b) {
    for (let i = 0; i < 32; i++) {
      if (a[i] < b[i]) return true;
      if (a[i] > b[i]) return false;
    }
    return false;
  }

  let hashFn = null;
  try {
    const { keccak256 } = require("js-sha3");
    hashFn = (buf) => Buffer.from(keccak256.arrayBuffer(buf));
    hashFn(Buffer.alloc(1));
  } catch (_) { hashFn = null; }

  if (!hashFn) {
    try {
      const Keccak = require("keccak");
      hashFn = (buf) => Keccak("keccak256").update(buf).digest();
      hashFn(Buffer.alloc(1));
    } catch (_) { hashFn = null; }
  }

  if (hashFn) {
    while (true) {
      writeBE(nonceBuf, nonce);
      nonceBuf.copy(packed, 32);
      const hash = hashFn(packed);
      attempts++;
      if (bufLT(hash, diffBuf)) {
        parentPort.postMessage({ type: "found", nonce: nonce.toString(), hash: "0x" + hash.toString("hex"), workerId });
        break;
      }
      nonce++;
      if (attempts % REPORT_EVERY === 0)
        parentPort.postMessage({ type: "progress", attempts, workerId });
    }
  } else {
    const { solidityPackedKeccak256 } = require("ethers");
    const diffBigInt = BigInt(difficulty);
    while (true) {
      const hash = solidityPackedKeccak256(["bytes32", "uint256"], [challenge, nonce]);
      attempts++;
      if (BigInt(hash) < diffBigInt) {
        parentPort.postMessage({ type: "found", nonce: nonce.toString(), hash, workerId });
        break;
      }
      nonce++;
      if (attempts % REPORT_EVERY === 0)
        parentPort.postMessage({ type: "progress", attempts, workerId });
    }
  }

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN THREAD
// ═══════════════════════════════════════════════════════════════════════════════
} else {

  const logStream = fs.createWriteStream(LOG_FILE, { flags: "a" });
  function log(msg) {
    const line = `[${new Date().toISOString()}] [inst-${INSTANCE_INDEX}] ${msg}`;
    console.log(line);
    logStream.write(line + "\n");
  }

  function checkEnv() {
    if (!RPC_URL || !PRIVATE_KEY) {
      console.error("ERROR: Set RPC_URL dan PRIVATE_KEY di .env");
      process.exit(1);
    }
    if (!PRIVATE_KEY.startsWith("0x")) {
      console.error("ERROR: PRIVATE_KEY harus diawali 0x");
      process.exit(1);
    }
    if (INSTANCE_INDEX >= INSTANCE_TOTAL) {
      console.error(`ERROR: INSTANCE_INDEX (${INSTANCE_INDEX}) >= INSTANCE_TOTAL (${INSTANCE_TOTAL})`);
      process.exit(1);
    }
  }

  // ── CPU: bagi slice instance ke tiap worker ──────────────────────────────
  function workerStartNonce(workerId, totalWorkers) {
    const { start, slice: instanceSlice } = instanceNonceRange();
    const workerSlice = instanceSlice / BigInt(totalWorkers);
    const base        = start + workerSlice * BigInt(workerId);
    const jitter      = BigInt(Math.floor(Math.random() * 999_999));
    return (base + jitter).toString();
  }

  function killAll(workers) {
    for (const w of workers) { try { w.terminate(); } catch (_) {} }
  }

  // ── CPU mine ────────────────────────────────────────────────────────────────
  function mineCPU(challenge, difficulty) {
    return new Promise((resolve, reject) => {
      const workers        = [];
      const workerAttempts = new Array(NUM_CORES).fill(0);
      let found            = false;
      let totalAttempts    = 0;
      let peakRate         = 0;
      const t0             = Date.now();

      const ticker = setInterval(() => {
        const secs = (Date.now() - t0) / 1000;
        const rate = Math.floor(totalAttempts / secs);
        if (rate > peakRate) peakRate = rate;
        process.stdout.write(
          `\r  \x1b[32m${rate.toLocaleString()}\x1b[0m H/s` +
          ` | ${(totalAttempts / 1e6).toFixed(1)}M hashes` +
          ` | peak ${peakRate.toLocaleString()} H/s` +
          ` | ${NUM_CORES} cores | inst-${INSTANCE_INDEX}/${INSTANCE_TOTAL} | ${secs.toFixed(0)}s   `
        );
      }, 1000);

      for (let i = 0; i < NUM_CORES; i++) {
        const w = new Worker(__filename, {
          workerData: {
            challenge, difficulty,
            startNonce: workerStartNonce(i, NUM_CORES),
            workerId: i
          }
        });
        w.on("message", (msg) => {
          if (msg.type === "progress") {
            totalAttempts += msg.attempts - workerAttempts[msg.workerId];
            workerAttempts[msg.workerId] = msg.attempts;
          }
          if (msg.type === "found" && !found) {
            found = true;
            clearInterval(ticker);
            killAll(workers);
            const secs = (Date.now() - t0) / 1000;
            const rate = Math.floor(totalAttempts / secs);
            process.stdout.write("\n");
            resolve({ nonce: msg.nonce, hash: msg.hash, secs: secs.toFixed(1), rate, totalAttempts });
          }
        });
        w.on("error", (err) => {
          if (!found) { found = true; clearInterval(ticker); killAll(workers); reject(err); }
        });
        workers.push(w);
      }
    });
  }

  // ── GPU OpenCL mine ─────────────────────────────────────────────────────────
  // Binary dipanggil: <challenge> <difficulty> <batchSize> <startNonce>
  function mineGPU(challenge, difficulty) {
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const { start: nonceStart } = instanceNonceRange();
      let totalHashes = 0;
      let peakRate    = 0;
      let resolved    = false;

      const proc = spawn(OPENCL_BIN, [
        challenge,
        difficulty,
        GPU_BATCH_SIZE.toString(),
        nonceStart.toString()     // ← offset nonce untuk instance ini
      ]);

      const ticker = setInterval(() => {
        const secs = (Date.now() - t0) / 1000;
        const rate = totalHashes / secs;
        if (rate > peakRate) peakRate = rate;
        process.stdout.write(
          `\r  \x1b[33m${(rate / 1e9).toFixed(3)}\x1b[0m GH/s` +
          ` | ${(totalHashes / 1e9).toFixed(2)} GH` +
          ` | peak ${(peakRate / 1e9).toFixed(3)} GH/s` +
          ` | GPU inst-${INSTANCE_INDEX}/${INSTANCE_TOTAL} | ${secs.toFixed(0)}s   `
        );
      }, 1000);

      let buffer = "";

      function parseLine(line) {
        line = line.trim();
        if (!line) return;

        const prog = line.match(/^progress:(\d+)$/);
        if (prog) { totalHashes = parseInt(prog[1]); return; }

        const ghps = line.match(/([\d.]+)\s*GH\/s/i);
        if (ghps) { peakRate = Math.max(peakRate, parseFloat(ghps[1]) * 1e9); return; }

        const hc = line.match(/(\d+)\s+hashes/i);
        if (hc) { totalHashes = parseInt(hc[1]); return; }

        const found = line.match(/^found:(\d+):(\S+)$/);
        if (found && !resolved) {
          resolved = true;
          clearInterval(ticker);
          proc.kill("SIGTERM");
          const secs = (Date.now() - t0) / 1000;
          process.stdout.write("\n");
          resolve({
            nonce: found[1],
            hash:  found[2],
            secs:  secs.toFixed(1),
            rate:  Math.floor(totalHashes / secs),
            totalAttempts: totalHashes
          });
        }
      }

      proc.stdout.on("data", (data) => {
        buffer += data.toString();
        const lines = buffer.split("\n");
        buffer = lines.pop();
        lines.forEach(parseLine);
      });
      proc.stderr.on("data", (data) => {
        data.toString().split("\n").forEach(parseLine);
      });
      proc.on("error", (err) => {
        clearInterval(ticker);
        if (!resolved) { resolved = true; reject(new Error(`GPU binary error: ${err.message}`)); }
      });
      proc.on("close", (code) => {
        clearInterval(ticker);
        if (buffer.trim()) parseLine(buffer);
        if (!resolved && code !== 0 && code !== null) {
          resolved = true;
          reject(new Error(`GPU binary exited code ${code}`));
        }
      });
    });
  }

  // ── Backend selector ────────────────────────────────────────────────────────
  async function mineRound(challenge, difficulty) {
    const gpuAvail = hasOpenCLBinary();
    if (MINER_BACKEND === "cpu") return mineCPU(challenge, difficulty);
    if (MINER_BACKEND === "opencl") {
      if (!gpuAvail) {
        log("⚠ GPU binary tidak ada, fallback CPU. Jalankan: bash scripts/build-opencl.sh");
        return mineCPU(challenge, difficulty);
      }
      return mineGPU(challenge, difficulty);
    }
    return gpuAvail ? mineGPU(challenge, difficulty) : mineCPU(challenge, difficulty);
  }

  function hasOpenCLBinary() {
    return fs.existsSync(OPENCL_BIN);
  }

  // ── Session stats ───────────────────────────────────────────────────────────
  let totalMints   = 0;
  let totalHashes  = 0;
  let peakHashrate = 0;
  const t0session  = Date.now();

  // ── Main loop ────────────────────────────────────────────────────────────────
  async function main() {
    checkEnv();

    const { start: nonceStart, end: nonceEnd } = instanceNonceRange();
    const provider = new ethers.JsonRpcProvider(RPC_URL);
    const wallet   = new ethers.Wallet(PRIVATE_KEY, provider);
    const contract = new ethers.Contract(CONTRACT_ADDRESS, ABI, wallet);

    const gpuAvail = fs.existsSync(OPENCL_BIN);
    let backendLabel;
    if (MINER_BACKEND === "opencl") {
      backendLabel = gpuAvail ? "GPU OpenCL" : "GPU OpenCL (binary tidak ada → CPU fallback)";
    } else if (MINER_BACKEND === "cpu") {
      backendLabel = `CPU multi-core (${NUM_CORES} cores)`;
    } else {
      backendLabel = gpuAvail ? "GPU OpenCL (auto)" : `CPU multi-core (auto) | ${NUM_CORES} cores`;
    }

    let hashMode = "ethers fallback";
    try { require("js-sha3");  hashMode = "js-sha3 (fast pure JS)"; } catch (_) {}
    try { require("keccak");   hashMode = "keccak native C (fastest)"; } catch (_) {}

    log("==========================================");
    log("  HASH256 Multi-Instance Miner v2");
    log("==========================================");
    log(`Wallet      : ${wallet.address}`);
    log(`Contract    : ${CONTRACT_ADDRESS}`);
    log(`Backend     : ${backendLabel}`);
    log(`Instance    : ${INSTANCE_INDEX + 1} / ${INSTANCE_TOTAL}`);
    log(`Nonce range : ...${nonceStart.toString().slice(0, 16)} → ...${nonceEnd.toString().slice(0, 16)}`);
    log(`CPU Cores   : ${NUM_CORES}`);
    log(`Hash mode   : ${hashMode}`);
    log(`GPU Batch   : ${GPU_BATCH_SIZE.toLocaleString()}`);
    log(`Priority fee: ${PRIORITY_FEE} gwei`);
    log(`Log file    : ${LOG_FILE}`);
    log("");

    let errors = 0;

    while (true) {
      try {
        const [state, challenge] = await Promise.all([
          contract.miningState(),
          contract.getChallenge(wallet.address),
        ]);

        const difficulty = state.difficulty.toString();
        const epochNow   = state.epoch.toString();
        const uptime     = ((Date.now() - t0session) / 60000).toFixed(1);

        log("------------------------------------------");
        log(`Era        : ${state.era}`);
        log(`Reward     : ${ethers.formatUnits(state.reward, 18)} HASH`);
        log(`Difficulty : ${difficulty}`);
        log(`Epoch      : ${epochNow} | Blok tersisa: ${state.epochBlocksLeft_}`);
        log(`Challenge  : ${challenge}`);
        log(`Session    : ${totalMints} mints | ${(totalHashes/1e9).toFixed(3)} GH | uptime ${uptime} mnt`);
        log("Mining...");

        const { nonce, hash, secs, rate, totalAttempts } = await mineRound(challenge, difficulty);
        totalHashes += totalAttempts;
        if (rate > peakHashrate) peakHashrate = rate;

        log(`Nonce found: ${nonce}`);
        log(`Hash       : ${hash}`);
        log(`Round      : ${secs}s | ${rate.toLocaleString()} H/s avg | peak ${peakHashrate.toLocaleString()} H/s`);

        // Cek epoch belum berubah
        const fresh = await contract.miningState();
        if (fresh.epoch.toString() !== epochNow) {
          log("⚠ Epoch berubah setelah mining — skip TX, ulang ronde...");
          errors = 0;
          continue;
        }

        // Estimasi gas
        let gas;
        try {
          gas = await contract.mine.estimateGas(BigInt(nonce));
        } catch (e) {
          log(`⚠ Gas estimate gagal: ${e.shortMessage || e.message} — skip`);
          continue;
        }

        // Submit TX
        log("Mengirim TX...");
        const feeData = await provider.getFeeData();
        const maxPrio = ethers.parseUnits(String(PRIORITY_FEE), "gwei");
        const maxFee  = feeData.maxFeePerGas ? feeData.maxFeePerGas + maxPrio : undefined;

        const tx = await contract.mine(BigInt(nonce), {
          gasLimit: gas + 20_000n,
          maxPriorityFeePerGas: maxPrio,
          ...(maxFee ? { maxFeePerGas: maxFee } : {})
        });
        log(`TX hash    : ${tx.hash}`);
        const receipt = await tx.wait();

        if (receipt.status === 1) {
          totalMints++;
          log(`✓ MINT #${totalMints} | Block: ${receipt.blockNumber} | Uptime: ${uptime} mnt`);
          log(`  Total: ${(totalHashes/1e9).toFixed(3)} GH | Peak: ${peakHashrate.toLocaleString()} H/s`);
          log(`  https://etherscan.io/tx/${tx.hash}`);
        } else {
          log("✗ TX reverted");
        }

        errors = 0;

      } catch (err) {
        errors++;
        log(`ERROR #${errors}: ${err.shortMessage || err.message}`);
        const wait = Math.min(3_000 * Math.pow(2, errors - 1), 60_000);
        log(`Retry dalam ${(wait/1000).toFixed(0)}s...`);
        await new Promise(r => setTimeout(r, wait));
      }
    }
  }

  process.on("SIGINT",  () => {
    log(`\nDihentikan. Mints: ${totalMints} | Peak: ${peakHashrate.toLocaleString()} H/s`);
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    log(`\nDihentikan. Mints: ${totalMints} | Peak: ${peakHashrate.toLocaleString()} H/s`);
    process.exit(0);
  });

  main().catch(err => {
    log(`FATAL: ${err.message}`);
    process.exit(1);
  });
}

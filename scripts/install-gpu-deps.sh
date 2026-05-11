#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# install-gpu-deps.sh
# Install dependensi OpenCL di Ubuntu/Debian
# Jalankan: bash scripts/install-gpu-deps.sh
# ─────────────────────────────────────────────────────────────────────────────
set -e

echo "======================================"
echo "  HASH256 GPU Dependency Installer"
echo "  Ubuntu / Debian"
echo "======================================"

# Deteksi GPU
GPU_TYPE="unknown"
if lspci 2>/dev/null | grep -qi nvidia; then
  GPU_TYPE="nvidia"
elif lspci 2>/dev/null | grep -qi amd\|radeon; then
  GPU_TYPE="amd"
elif lspci 2>/dev/null | grep -qi intel; then
  GPU_TYPE="intel"
fi

echo "GPU terdeteksi: $GPU_TYPE"
echo ""

# Install build tools + ICD loader
echo "[1/3] Install build tools & OpenCL ICD..."
sudo apt update -qq
sudo apt install -y build-essential ocl-icd-opencl-dev clinfo

echo ""
echo "[2/3] Install runtime GPU..."

case "$GPU_TYPE" in
  nvidia)
    echo "  NVIDIA GPU terdeteksi."
    echo "  Cek driver: nvidia-smi"
    if ! command -v nvidia-smi &>/dev/null; then
      echo "  Driver NVIDIA belum terinstall."
      echo "  Install: sudo apt install nvidia-driver-535 (atau versi terbaru)"
      echo "  Atau: https://www.nvidia.com/Download/index.aspx"
    else
      echo "  Driver NVIDIA sudah ada: $(nvidia-smi --query-gpu=driver_version --format=csv,noheader 2>/dev/null | head -1)"
      # Install OpenCL untuk NVIDIA
      sudo apt install -y nvidia-opencl-dev 2>/dev/null || true
    fi
    ;;
  amd)
    echo "  AMD GPU terdeteksi."
    echo "  Install ROCm/OpenCL:"
    echo "  https://rocm.docs.amd.com/projects/install-on-linux/en/latest/"
    echo ""
    echo "  Quick install ROCm:"
    echo "  wget https://repo.radeon.com/amdgpu-install/latest/ubuntu/jammy/amdgpu-install_*.deb"
    echo "  sudo apt install ./amdgpu-install_*.deb"
    echo "  sudo amdgpu-install --usecase=opencl"
    ;;
  intel)
    echo "  Intel GPU terdeteksi."
    sudo apt install -y intel-opencl-icd 2>/dev/null || {
      echo "  Coba install dari sumber lain:"
      echo "  sudo apt install intel-compute-runtime"
    }
    ;;
  *)
    echo "  GPU tidak terdeteksi atau tidak dikenal."
    echo "  Install OpenCL CPU fallback (Intel):"
    sudo apt install -y intel-opencl-icd 2>/dev/null || true
    ;;
esac

echo ""
echo "[3/3] Cek OpenCL devices..."
if command -v clinfo &>/dev/null; then
  clinfo | head -20
else
  echo "  clinfo tidak tersedia"
fi

echo ""
echo "======================================"
echo "  Selesai! Sekarang jalankan:"
echo "  bash scripts/build-opencl.sh"
echo "======================================"

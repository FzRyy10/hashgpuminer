require("dotenv").config();
const { ethers } = require("ethers");

const RPC_URL          = process.env.RPC_URL;
const PRIVATE_KEY      = process.env.PRIVATE_KEY;
const CONTRACT_ADDRESS = process.env.CONTRACT_ADDRESS || "0xAC7b5d06fa1e77D08aea40d46cB7C5923A87A0cc";

const ABI = [
  "function getChallenge(address miner) view returns (bytes32)",
  "function miningState() view returns (uint256 era,uint256 reward,uint256 difficulty,uint256 minted,uint256 remaining,uint256 epoch,uint256 epochBlocksLeft_)",
  "function balanceOf(address) view returns (uint256)"
];

async function main() {
  if (!RPC_URL || !PRIVATE_KEY) {
    console.error("Set RPC_URL dan PRIVATE_KEY di .env");
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const wallet   = new ethers.Wallet(PRIVATE_KEY, provider);
  const contract = new ethers.Contract(CONTRACT_ADDRESS, ABI, provider);

  const [state, challenge, ethBalance] = await Promise.all([
    contract.miningState(),
    contract.getChallenge(wallet.address),
    provider.getBalance(wallet.address),
  ]);

  let hashBalance = "N/A";
  try {
    hashBalance = ethers.formatUnits(await contract.balanceOf(wallet.address), 18);
  } catch (_) {}

  const diffNum  = BigInt(state.difficulty);
  const maxUint  = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF");
  const probPct  = Number((diffNum * 10000n) / maxUint) / 100;

  console.log("==========================================");
  console.log("  HASH256 Contract State");
  console.log("==========================================");
  console.log(`Wallet      : ${wallet.address}`);
  console.log(`ETH Balance : ${ethers.formatEther(ethBalance)} ETH`);
  console.log(`HASH Balance: ${hashBalance} HASH`);
  console.log("------------------------------------------");
  console.log(`Era         : ${state.era}`);
  console.log(`Reward      : ${ethers.formatUnits(state.reward, 18)} HASH per mint`);
  console.log(`Difficulty  : ${state.difficulty}`);
  console.log(`  Hit prob  : ~${probPct.toFixed(4)}% per hash`);
  console.log(`Epoch       : ${state.epoch}`);
  console.log(`Blok tersisa: ${state.epochBlocksLeft_}`);
  console.log(`Minted      : ${ethers.formatUnits(state.minted, 18)} HASH`);
  console.log(`Remaining   : ${ethers.formatUnits(state.remaining, 18)} HASH`);
  console.log(`Challenge   : ${challenge}`);
  console.log("==========================================");
}

main().catch(err => {
  console.error("Error:", err.shortMessage || err.message);
  process.exit(1);
});

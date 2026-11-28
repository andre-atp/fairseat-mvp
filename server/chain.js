// Blockchain access: contracts, signers and the payment oracle.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ROOT = path.join(__dirname, "..");
const artifact = (name) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, "artifacts", "contracts", `${name}.sol`, `${name}.json`), "utf8"));

// Hardhat's well-known local accounts #0 and #1 (only valid on the local chain).
const LOCAL_PLATFORM_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const LOCAL_ORACLE_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";

class Chain {
  async init() {
    this.rpcUrl = process.env.RPC_URL || "http://127.0.0.1:8545";
    this.provider = new ethers.JsonRpcProvider(this.rpcUrl, undefined, { cacheTimeout: -1 });
    const net = await this.provider.getNetwork();
    this.chainId = Number(net.chainId);
    this.isLocal = this.chainId === 31337;
    const platformKey = process.env.PLATFORM_PRIVATE_KEY || (this.isLocal ? LOCAL_PLATFORM_KEY : null);
    const oracleKey = process.env.ORACLE_PRIVATE_KEY || (this.isLocal ? LOCAL_ORACLE_KEY : null);
    if (!platformKey || !oracleKey) throw new Error("Set PLATFORM_PRIVATE_KEY and ORACLE_PRIVATE_KEY for this network");
    this.platform = new ethers.NonceManager(new ethers.Wallet(platformKey, this.provider));
    this.platformAddress = await this.platform.getAddress();
    this.oracle = new ethers.Wallet(oracleKey); // signs payment proofs only, never sends transactions
    this.registryArt = artifact("EventRegistry");
    this.eventArt = artifact("FairSeatEvent");
    this.eventIface = new ethers.Interface(this.eventArt.abi);
    this.deployFile = path.join(ROOT, "deployments", `${this.chainId}.json`);
    await this.ensureRegistry();
    return this;
  }

  async txOpts() {
    // Polygon Amoy rejects transactions with a priority fee below ~25 gwei.
    if (this.chainId === 80002) {
      const fee = await this.provider.getFeeData();
      const tip = ethers.parseUnits("30", "gwei");
      return { maxPriorityFeePerGas: tip, maxFeePerGas: (fee.maxFeePerGas || tip) + tip };
    }
    return {};
  }

  async ensureRegistry() {
    if (fs.existsSync(this.deployFile)) {
      const d = JSON.parse(fs.readFileSync(this.deployFile, "utf8"));
      const code = await this.provider.getCode(d.registry);
      if (code !== "0x") {
        this.registryAddress = d.registry;
        this.registryBlock = d.block || 0;
      }
    }
    if (!this.registryAddress) {
      const F = new ethers.ContractFactory(this.registryArt.abi, this.registryArt.bytecode, this.platform);
      const c = await F.deploy(this.platformAddress, this.oracle.address, await this.txOpts());
      const rc = await c.deploymentTransaction().wait();
      this.registryAddress = await c.getAddress();
      this.registryBlock = rc.blockNumber;
      fs.mkdirSync(path.dirname(this.deployFile), { recursive: true });
      fs.writeFileSync(this.deployFile, JSON.stringify({ registry: this.registryAddress, block: rc.blockNumber, platform: this.platformAddress, oracle: this.oracle.address }, null, 2));
      this.freshRegistry = true;
    }
    this.registry = new ethers.Contract(this.registryAddress, this.registryArt.abi, this.platform);
  }

  wallet(privateKey) {
    return new ethers.Wallet(privateKey, this.provider);
  }

  event(address, runner) {
    return new ethers.Contract(address, this.eventArt.abi, runner || this.provider);
  }

  async fund(address) {
    const amount = ethers.parseEther(process.env.FUND_AMOUNT || (this.isLocal ? "1" : "0.05"));
    const tx = await this.platform.sendTransaction({ to: address, value: amount, ...(await this.txOpts()) });
    await tx.wait();
  }

  async deployEvent(organizerWallet, cfg) {
    const F = new ethers.ContractFactory(this.eventArt.abi, this.eventArt.bytecode, organizerWallet);
    const c = await F.deploy(
      this.registryAddress, cfg.name, cfg.startsAt, cfg.resaleClosesAt, cfg.settlementDelay, cfg.sports,
      cfg.maxPerIdentity, cfg.categories.map((c) => c.name), cfg.categories.map((c) => BigInt(c.face)),
      cfg.categories.map((c) => c.capacity), cfg.categories.map((c) => !!c.half), await this.txOpts()
    );
    const rc = await c.deploymentTransaction().wait();
    const address = await c.getAddress();
    const reg = new ethers.Contract(this.registryAddress, this.registryArt.abi, organizerWallet);
    await (await reg.register(address, await this.txOpts())).wait();
    return { address, block: rc.blockNumber };
  }

  /** The payment oracle turns a PSP confirmation into an EIP-712 proof the contract can verify. */
  async signPayment(eventAddress, payment) {
    const domain = { name: "FairSeatEvent", version: "1", chainId: this.chainId, verifyingContract: eventAddress };
    const types = {
      Payment: [
        { name: "paymentId", type: "bytes32" },
        { name: "kind", type: "uint8" },
        { name: "buyer", type: "address" },
        { name: "identity", type: "bytes32" },
        { name: "ref", type: "uint256" },
        { name: "amount", type: "uint256" },
        { name: "deadline", type: "uint64" },
      ],
    };
    return this.oracle.signTypedData(domain, types, payment);
  }

  async now() {
    return (await this.provider.getBlock("latest")).timestamp;
  }

  decodeError(e) {
    const data = e?.data || e?.info?.error?.data || e?.error?.data;
    if (data && typeof data === "string") {
      try {
        const parsed = this.eventIface.parseError(data);
        if (parsed) return `${parsed.name}(${parsed.args.map((a) => a.toString()).join(", ")})`;
      } catch {}
    }
    return e?.shortMessage || e?.reason || e?.message || String(e);
  }
}

module.exports = { Chain, ethers };

// Tiny JSON-file database. Good enough for a demo; not for production.
const fs = require("fs");
const path = require("path");

const DATA_DIR = path.join(__dirname, "..", "data");

function fileFor(chainId) {
  return path.join(DATA_DIR, `db-${chainId}.json`);
}

const EMPTY = () => ({
  users: [],
  events: [],
  psp: { payments: [], escrow: {}, payouts: [], adjustments: [], attestations: [] },
  checkins: [],
});

class Store {
  constructor(chainId) {
    this.file = fileFor(chainId);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    this.data = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, "utf8")) : EMPTY();
  }
  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
  }
  reset() {
    this.data = EMPTY();
    this.save();
  }
}

module.exports = { Store };

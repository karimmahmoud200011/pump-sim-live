/* ENGINE-START
   Browser port of app.py + pumpfun_listen.py. Same borsh layouts, same offsets,
   same paper rules. Runs entirely in the page: no server, no build step. */
const ENGINE_SRC = true;
const now = () => Date.now() / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PUMP_PROGRAM_ID = "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P";
// api.mainnet-beta.solana.com refuses browser origins: its HTTP RPC answers 403
// and it closes the websocket. The public node that does accept a browser comes
// first, and the official endpoint stays as the fallback for non-browser runs.
const RPC_URLS = [
  "https://solana-rpc.publicnode.com",
  "https://api.mainnet-beta.solana.com"
];
const WSS_ENDPOINTS = [
  "wss://solana-rpc.publicnode.com",
  "wss://api.mainnet-beta.solana.com"
];

// str(Signature.default()) — the all-zero signature no landed tx carries.
const UNSIGNED = "1111111111111111111111111111111111111111111111111111111111111111";

// The two log lines the pump.fun program writes when it creates a coin.
const CREATE_LOG = "Program log: Instruction: Create";
const CREATE_V2_LOG = "Program log: Instruction: CreateV2";

// first 8 bytes of sha256("event:CreateEvent")
const CREATE_EVENT_DISCRIMINATOR = new Uint8Array([27, 114, 169, 77, 222, 235, 99, 118]);
// pumpfun TradeEvent discriminator, as in app.py
const TRADE_DISC = new Uint8Array([189, 219, 127, 211, 78, 230, 97, 238]);

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function b58encode(bytes) {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let num = 0n;
  for (let i = 0; i < bytes.length; i++) num = (num << 8n) + BigInt(bytes[i]);
  let out = "";
  while (num > 0n) { out = B58[Number(num % 58n)] + out; num /= 58n; }
  return "1".repeat(zeros) + out;
}

function b64decode(s) {
  const bin = atob(s);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

function b64prefix(bytes, n) {
  return btoa(String.fromCharCode.apply(null, bytes)).slice(0, n);
}

const CREATE_PREFIX = b64prefix(CREATE_EVENT_DISCRIMINATOR, 11);
const TRADE_PREFIX = b64prefix(TRADE_DISC, 11);

const CFG = {
  bankroll: 100.0,      // simulated USD
  position: 1.5,        // USD per trade
  sl: 0.085,            // max loss per position (8.5%)
  tp: 0.25,             // take profit on a pump
  trail: 0.12,          // trail from the high once past +12%
  max_hold: 40.0,       // seconds
  max_open: 8,
  entry_cost: 0.02,     // 1% pump fee + 1% slippage
  exit_cost: 0.01,      // 1% fee
  settle: 2.0,          // seconds of live trades before the arms decide
  check_spacing: 1.0,   // seconds between fully-checked coins
  min_liq_sol: 25.0,    // curve liquidity floor
  max_top_holder: 0.15  // top non-curve wallet share of supply
};

// _CREATE_EVENT_FIELDS from pumpfun_listen.py, in the same order.
const CREATE_EVENT_FIELDS = [
  ["name", "string"],
  ["symbol", "string"],
  ["uri", "string"],
  ["mint", "publicKey"],
  ["bondingCurve", "publicKey"],
  ["user", "publicKey"],
  ["creator", "publicKey"],
  ["timestamp", "i64"],
  ["virtual_token_reserves", "u64"],
  ["virtual_sol_reserves", "u64"],
  ["real_token_reserves", "u64"],
  ["token_total_supply", "u64"],
  ["token_program", "publicKey"],
  ["is_mayhem_mode", "bool"],
  ["is_cashback_enabled", "bool"]
];

const TD = new TextDecoder();

// Port of _parse_create_event: 8-byte discriminator, then the field list above.
function parseCreateEvent(data, tokenStandardHint) {
  if (data.length < 8) return null;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let off = 8;
  const p = {};
  try {
    for (const [name, type] of CREATE_EVENT_FIELDS) {
      if (type === "string") {
        if (off + 4 > data.length) throw new Error("short");
        const len = dv.getUint32(off, true);
        off += 4;
        if (off + len > data.length) throw new Error("short");
        p[name] = TD.decode(data.subarray(off, off + len));
        off += len;
      } else if (type === "publicKey") {
        if (off + 32 > data.length) throw new Error("short");
        p[name] = b58encode(data.subarray(off, off + 32));
        off += 32;
      } else if (type === "u64") {
        if (off + 8 > data.length) throw new Error("short");
        p[name] = Number(dv.getBigUint64(off, true));
        off += 8;
      } else if (type === "i64") {
        if (off + 8 > data.length) throw new Error("short");
        p[name] = Number(dv.getBigInt64(off, true));
        off += 8;
      } else if (type === "bool") {
        p[name] = off < data.length ? !!data[off] : false;
        off += 1;
      }
    }
    p.token_standard = tokenStandardHint;
    return p;
  } catch (e) {
    return null;
  }
}

class Engine {
  constructor() {
    this.t0 = now();
    this.cash = CFG.bankroll;
    this.coins = new Map();        // mint -> coin
    this.line = [];                // ordered mints, max 90
    this.positions = new Map();    // mint -> position
    this.trades = [];              // newest first, max 120
    this.equity = [[now(), this.cash]];
    this.feed = {
      status: "connecting", frames: 0, creates: 0, trades: 0, trade_watch: 0,
      last_event: 0.0, reconnects: 0, errs: 0, sub_ok: false, since: this.t0,
      endpoint: ""
    };
    this.stats = {
      detected: 0, skipped: 0, accepted: 0, rejected: 0, wins: 0, losses: 0,
      realised: 0.0, peak: this.cash, max_dd: 0.0, check_ms: []
    };
    this.sol_usd = 59.27;
    this.seen = new Map();
    this.done = new Set();
    this.pending = 0;
    this.check_gate = 0.0;
    this._sem = Promise.resolve();
    this._rpc_last = 0.0;
    this.rpc_calls = 0;
    this.rpc_errors = 0;
    this._epi = 0;
    this._fails = 0;
    this._retryT = null;
    this._started = false;
    this._sweeping = false;
  }

  // ---------- feed ----------
  firstTime(sig) {
    if (sig === UNSIGNED || this.seen.has(sig)) return false;
    this.seen.set(sig, null);
    if (this.seen.size > 20000) {
      const k = this.seen.keys().next().value;
      this.seen.delete(k);
    }
    return true;
  }

  start() {
    if (this._started) return;
    this._started = true;
    this.race();
    setInterval(() => this.sweepOnce(), 500);
    this.solPrice();
    // A public endpoint can accept the subscription and then go quiet without
    // closing the socket. Treat 30s of silence on a live feed as a dead feed.
    setInterval(() => {
      if (!this.ws) return;
      if (this.feed.status === 'live' && (now() - this.feed.last_event) > 30) {
        this.feed.status = 'reconnecting';
        this.feed.reconnects++;
        this._fails++;
        if (this._fails >= 2) { this._epi++; this._fails = 0; }
        try { this.ws.close(); } catch (e) {}
      }
    }, 5000);
  }

  subscribeMsg() {
    return JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "logsSubscribe",
      params: [{ mentions: [PUMP_PROGRAM_ID] }, { commitment: "processed" }]
    });
  }

  // Open every endpoint at once and keep whichever delivers a notification
  // first. A public endpoint can accept the subscription and then stay silent,
  // and the official one refuses some browser origins outright, so waiting on
  // one endpoint in turn can leave the page dead for a minute or more.
  race() {
    let settled = false;
    let pending = WSS_ENDPOINTS.length;
    this.feed.status = "connecting";
    WSS_ENDPOINTS.forEach((url) => {
      let ws;
      try { ws = new WebSocket(url); } catch (e) { pending--; return; }
      const timer = setTimeout(() => {
        if (!settled) { try { ws.close(); } catch (e) {} }
      }, 12000);
      ws.onopen = () => {
        try { ws.send(this.subscribeMsg()); } catch (e) {}
      };
      ws.onmessage = (ev) => {
        const raw = String(ev.data);
        if (settled) { try { ws.close(); } catch (e) {} return; }
        if (raw.indexOf("logsNotification") === -1) return;
        settled = true;
        clearTimeout(timer);
        this.feed.endpoint = url;
        this.feed.status = "live";
        this.feed.sub_ok = true;
        this._fails = 0;
        this.attach(ws);
        this.feed.frames++;
        this.feed.last_event = now();
        this.handleFrame(raw);
      };
      ws.onerror = () => { this.feed.errs++; };
      ws.onclose = () => {
        clearTimeout(timer);
        if (settled) return;
        pending--;
        if (pending <= 0) {
          this.feed.status = "reconnecting";
          this.feed.reconnects++;
          this.retry();
        }
      };
    });
  }

  // Wire a winning socket up for normal streaming and reconnects.
  attach(ws) {
    this.ws = ws;
    ws.onopen = () => {
      try { ws.send(this.subscribeMsg()); } catch (e) { this.feed.errs++; }
    };
    ws.onmessage = (ev) => {
      this.feed.frames++;
      this.feed.last_event = now();
      this.handleFrame(ev.data);
    };
    ws.onerror = () => { this.feed.errs++; };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.feed.sub_ok = false;
      this.feed.status = "reconnecting";
      this.feed.reconnects++;
      this._fails++;
      if (this._fails >= 2) { this._epi++; this._fails = 0; }
      this.retry();
    };
  }

  connect() {
    const url = WSS_ENDPOINTS[this._epi % WSS_ENDPOINTS.length];
    this.feed.endpoint = url;
    this.feed.status = this.feed.sub_ok ? "reconnecting" : "connecting";
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (e) {
      this.feed.errs++;
      this.feed.status = "reconnecting";
      this.retry();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({
          jsonrpc: "2.0", id: 1, method: "logsSubscribe",
          params: [{ mentions: [PUMP_PROGRAM_ID] }, { commitment: "processed" }]
        }));
      } catch (e) {
        this.feed.errs++;
      }
    };
    ws.onmessage = (ev) => {
      this.feed.frames++;
      this.feed.last_event = now();
      this.handleFrame(ev.data);
    };
    ws.onerror = () => {
      this.feed.errs++;
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.feed.sub_ok = false;
      this.feed.status = "reconnecting";
      this.feed.reconnects++;
      this._fails++;
      if (this._fails >= 2) { this._epi++; this._fails = 0; }
      this.retry();
    };
  }

  retry() {
    if (this._retryT) return;
    this._retryT = setTimeout(() => {
      this._retryT = null;
      this.connect();
    }, 3000);
  }

  handleFrame(raw) {
    let d;
    try { d = JSON.parse(raw); } catch (e) { return; }
    if (d.id === 1 && d.result !== undefined) {
      this.feed.sub_ok = true;
      this.feed.status = "live";
      this._fails = 0;
      return;
    }
    if (d.method !== "logsNotification") return;
    const val = d.params && d.params.result && d.params.result.value;
    if (!val) return;
    if (val.err !== null && val.err !== undefined) return;
    const logs = val.logs || [];
    let isCreate = logs.indexOf(CREATE_LOG) !== -1 || logs.indexOf(CREATE_V2_LOG) !== -1;
    const isV2 = logs.indexOf(CREATE_V2_LOG) !== -1;
    for (const line of logs) {
      if (line.indexOf("Program data:") === -1) continue;
      const parts = line.split("Program data: ");
      const enc = (parts[1] || "").trim();
      if (!enc) continue;
      if (isCreate && enc.indexOf(CREATE_PREFIX) === 0) {
        this.onCreate(enc, val.signature || "", isV2);
        isCreate = false;
      } else if (enc.indexOf(TRADE_PREFIX) === 0) {
        this.onTrade(enc);
      }
    }
    this.feed.last_event = now();
  }

  onCreate(enc, sig, isV2) {
    if (!this.firstTime(sig)) return;
    let p = null;
    try {
      p = parseCreateEvent(b64decode(enc), isV2 ? "token2022" : "legacy");
    } catch (e) {
      return;
    }
    if (!p || p.mint === undefined) return;
    const mint = p.mint;
    if (this.coins.has(mint) || this.done.has(mint)) return;
    const vsol = p.virtual_sol_reserves / 1e9;
    const vtok = p.virtual_token_reserves / 1e6;
    const price = vtok ? vsol / vtok : 0.0;
    const coin = {
      id: mint.slice(0, 6), mint: mint, symbol: (p.symbol || "?").slice(0, 12),
      name: (p.name || "?").slice(0, 28), creator: p.creator || "",
      curve: p.bondingCurve || "", std: p.token_standard || "legacy",
      mayhem: !!p.is_mayhem_mode, created: now(),
      vtok: vtok, vsol: vsol, supply: p.token_total_supply / 1e6,
      price0: price, price: price, liq: vsol,
      state: "incoming", verdict: null, reasons: [], arm: null,
      holders: {}, top_share: 0.0, checked_at: null, note: ""
    };
    this.coins.set(mint, coin);
    this.line.push(mint);
    if (this.line.length > 90) this.line.shift();
    this.stats.detected++;
    this.feed.creates++;
    this.inspect(coin);
  }

  onTrade(enc) {
    let b;
    try { b = b64decode(enc); } catch (e) { return; }
    if (b.length < 113) return;
    this.feed.trades++;
    const mint = b58encode(b.subarray(8, 40));
    const coin = this.coins.get(mint);
    if (!coin) return;
    this.feed.trade_watch++;
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const sol_amt = Number(dv.getBigUint64(40, true));
    const tok_amt = Number(dv.getBigUint64(48, true));
    const is_buy = b[56] !== 0;
    const user = b58encode(b.subarray(57, 89));
    const vsol = Number(dv.getBigUint64(97, true));
    const vtok = Number(dv.getBigUint64(105, true));
    if (vtok) {
      coin.price = (vsol / 1e9) / (vtok / 1e6);
      coin.liq = vsol / 1e9;
    }
    const h = coin.holders;
    const delta = is_buy ? tok_amt / 1e6 : -tok_amt / 1e6;
    h[user] = (h[user] || 0.0) + delta;
    if (coin.supply) {
      let top = 0.0;
      for (const k in h) { if (h[k] > top) top = h[k]; }
      coin.top_share = top / coin.supply;
    }
    const pos = this.positions.get(mint);
    if (pos) this.mark(pos, coin.price);
  }

  // ---------- arms ----------
  async inspect(coin) {
    if (this.pending >= 6) {
      coin.state = "skipped"; coin.verdict = "SKIP";
      coin.reasons = ["throughput cap: public RPC"];
      this.stats.skipped++;
      return;
    }
    this.pending++;
    try {
      await this._inspect(coin);
    } finally {
      this.pending--;
    }
  }

  lock(fn) {
    const prev = this._sem;
    let release;
    this._sem = new Promise((r) => (release = r));
    return prev.then(async () => {
      try { return await fn(); } finally { release(); }
    });
  }

  async _inspect(coin) {
    await this.lock(async () => {
      const gap = this.check_gate - now();
      if (gap > 0) await sleep(gap * 1000);
      this.check_gate = now() + CFG.check_spacing;
      coin.state = "inspecting";
      await sleep(CFG.settle * 1000);
      const t_start = now();
      const reasons = [];
      let arm = null;
      // Arm 1: liquidity
      if (coin.liq < CFG.min_liq_sol) {
        reasons.push("liquidity " + coin.liq.toFixed(1) + " SOL < " + CFG.min_liq_sol.toFixed(0));
        arm = arm || "liquidity";
      }
      // Arm 2: holder concentration, from live trades
      if (coin.top_share > CFG.max_top_holder) {
        reasons.push("top holder " + (coin.top_share * 100).toFixed(1) + "% > " + (CFG.max_top_holder * 100).toFixed(0) + "%");
        arm = arm || "holders";
      }
      // Arm 3: mint authority, from the mint account
      const mint_auth = await this.mintAuthority(coin.mint);
      if (mint_auth === null) {
        reasons.push("mint authority unreadable");
        arm = arm || "mint";
      } else if (mint_auth !== "revoked" && mint_auth !== PUMP_PROGRAM_ID) {
        reasons.push("mint authority still open");
        arm = arm || "mint";
      }
      coin.checked_at = now();
      this.stats.check_ms.push(Math.round((now() - t_start) * 1000));
      if (this.stats.check_ms.length > 50) this.stats.check_ms = this.stats.check_ms.slice(-50);
      if (reasons.length) {
        coin.state = "rejected"; coin.verdict = "REJECT";
        coin.reasons = reasons; coin.arm = arm;
        this.stats.rejected++;
      } else if (this.positions.size >= CFG.max_open) {
        coin.state = "skipped"; coin.verdict = "SKIP"; coin.reasons = ["slots full"];
        this.stats.skipped++;
      } else {
        coin.state = "accepted"; coin.verdict = "PASS"; coin.reasons = [];
        this.stats.accepted++;
        this.openPosition(coin);
      }
    });
  }

  async rpcCall(method, params, tries) {
    tries = tries || 3;
    const gap = now() - this._rpc_last;
    if (gap < 0.34) await sleep((0.34 - gap) * 1000);
    this._rpc_last = now();
    this.rpc_calls++;
    for (let u = 0; u < RPC_URLS.length; u++) {
      const url = RPC_URLS[u];
      for (let attempt = 0; attempt < tries; attempt++) {
        try {
          const ctl = new AbortController();
          const to = setTimeout(() => ctl.abort(), 12000);
          const r = await fetch(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: method, params: params }),
            signal: ctl.signal
          });
          clearTimeout(to);
          if (r.status === 403 || r.status === 401) break;
          const data = await r.json();
          if (data && data.error) {
            this.rpc_errors++;
            if (attempt < tries - 1) { await sleep(800 * (attempt + 1)); continue; }
            break;
          }
          return data ? data.result : null;
        } catch (e) {
          this.rpc_errors++;
          await sleep(500);
        }
      }
    }
    return null;
  }

  async mintAuthority(mint) {
    const res = await this.rpcCall("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
    if (!res || !res.value) return null;
    const info = ((((res.value.data || {}).parsed) || {}).info) || {};
    const auth = info.mintAuthority;
    return (auth === null || auth === undefined) ? "revoked" : auth;
  }

  // ---------- paper broker ----------
  openPosition(coin) {
    const size = Math.min(CFG.position, this.cash);
    if (size <= 0.5) {
      coin.state = "skipped"; coin.verdict = "SKIP"; coin.reasons = ["no cash"];
      return;
    }
    const price = coin.price || coin.price0;
    if (!price) {
      coin.state = "skipped"; coin.verdict = "SKIP"; coin.reasons = ["no price"];
      return;
    }
    this.cash -= size;
    const invested = size * (1 - CFG.entry_cost);
    const pos = {
      mint: coin.mint, symbol: coin.symbol, name: coin.name,
      entry: price, price: price, size: size, invested: invested,
      tokens: invested / price, opened: now(), high: price, low: price,
      value: invested, upnl: invested - size,
      upnl_pct: -CFG.entry_cost, mfe: 0.0
    };
    this.positions.set(coin.mint, pos);
    coin.state = "traded";
  }

  mark(pos, price) {
    pos.price = price;
    pos.high = Math.max(pos.high, price);
    pos.low = Math.min(pos.low, price);
    pos.value = pos.tokens * price;
    pos.upnl = pos.value - pos.size;
    pos.upnl_pct = pos.size ? pos.upnl / pos.size : 0.0;
    pos.mfe = Math.max(pos.mfe || 0.0, pos.upnl_pct);
  }

  close(pos, reason) {
    const gross = pos.tokens * pos.price;
    const net = gross * (1 - CFG.exit_cost);
    this.cash += net;
    const pnl = net - pos.size;
    this.stats.realised += pnl;
    if (pnl > 0) this.stats.wins++; else this.stats.losses++;
    this.trades.unshift({
      symbol: pos.symbol, mint: pos.mint.slice(0, 6), entry: pos.entry,
      exit: pos.price, size: pos.size, pnl: pnl,
      pnl_pct: pos.size ? pnl / pos.size : 0.0,
      reason: reason, held: now() - pos.opened,
      closed: now(), mfe: pos.mfe
    });
    if (this.trades.length > 120) this.trades.length = 120;
    this.positions.delete(pos.mint);
    this.done.add(pos.mint);
  }

  sweepOnce() {
    if (this._sweeping) return;
    this._sweeping = true;
    try {
      for (const pos of Array.from(this.positions.values())) {
        const c = this.coins.get(pos.mint);
        if (c && c.price && c.price !== pos.price) this.mark(pos, c.price);
        const age = now() - pos.opened;
        if (pos.upnl_pct <= -CFG.sl) this.close(pos, "stop");
        else if (pos.upnl_pct >= CFG.tp) this.close(pos, "target");
        else if (pos.mfe >= CFG.trail && pos.upnl_pct <= pos.mfe - CFG.trail) this.close(pos, "trail");
        else if (age >= CFG.max_hold) this.close(pos, "timeout");
      }
      let open_val = 0;
      for (const p of this.positions.values()) open_val += p.value;
      this.equity.push([now(), this.cash + open_val]);
      if (this.equity.length > 600) this.equity.shift();
      if (this.coins.size > 400) {
        const cutoff = now() - 600;
        for (const [m, c] of Array.from(this.coins.entries())) {
          if (c.created < cutoff && !this.positions.has(m)) this.coins.delete(m);
        }
      }
      const eq = this.equity[this.equity.length - 1][1];
      this.stats.peak = Math.max(this.stats.peak, eq);
      this.stats.max_dd = Math.max(this.stats.max_dd, (this.stats.peak - eq) / this.stats.peak);
    } finally {
      this._sweeping = false;
    }
  }

  async solPrice() {
    while (true) {
      try {
        const r = await fetch("https://api.coinbase.com/v2/prices/SOL-USD/spot", { cache: "no-store" });
        const d = await r.json();
        this.sol_usd = parseFloat(d.data.amount);
      } catch (e) {
        try {
          const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd", { cache: "no-store" });
          const d = await r.json();
          this.sol_usd = parseFloat(d.solana.usd);
        } catch (e2) { /* keep last */ }
      }
      await sleep(90000);
    }
  }

  // ---------- state ----------
  state() {
    let open_val = 0, unreal = 0;
    for (const p of this.positions.values()) { open_val += p.value; unreal += p.upnl; }
    const equity_now = this.cash + open_val;
    const line = [];
    for (const mint of this.line.slice(-40)) {
      const c = this.coins.get(mint);
      if (!c) continue;
      line.push({
        id: c.id, mint: c.mint, symbol: c.symbol, name: c.name,
        age: now() - c.created, state: c.state, verdict: c.verdict,
        reasons: c.reasons, arm: c.arm, liq: c.liq,
        top: c.top_share, price: c.price,
        change: c.price0 ? (c.price / c.price0 - 1) : 0.0,
        mayhem: c.mayhem
      });
    }
    const positions = Array.from(this.positions.values())
      .sort((a, b) => b.opened - a.opened)
      .map((p) => ({
        mint: p.mint, id: p.mint.slice(0, 6), symbol: p.symbol, name: p.name,
        entry: p.entry, price: p.price, size: p.size, value: p.value,
        upnl: p.upnl, upnl_pct: p.upnl_pct, age: now() - p.opened,
        mfe: p.mfe, tokens: p.tokens
      }));
    const trades = this.trades.slice(0, 40);
    const closed = this.stats.wins + this.stats.losses;
    const stats = {
      detected: this.stats.detected, skipped: this.stats.skipped,
      accepted: this.stats.accepted, rejected: this.stats.rejected,
      wins: this.stats.wins, losses: this.stats.losses,
      realised: this.stats.realised, peak: this.stats.peak, max_dd: this.stats.max_dd,
      bankroll: this.cash, equity: equity_now, unreal: unreal,
      pnl: equity_now - CFG.bankroll,
      pnl_pct: (equity_now - CFG.bankroll) / CFG.bankroll,
      closed: closed,
      win_rate: closed ? this.stats.wins / closed : 0.0,
      check_ms: this.stats.check_ms,
      avg_check_ms: this.stats.check_ms.length
        ? this.stats.check_ms.reduce((a, b) => a + b, 0) / this.stats.check_ms.length : 0,
      open: this.positions.size
    };
    return {
      now: now(), uptime: now() - this.t0, sol_usd: this.sol_usd,
      cfg: CFG, feed: this.feed, stats: stats,
      line: line, positions: positions, trades: trades,
      equity: this.equity.slice(-240).map((p) => [p[0], p[1]])
    };
  }
}
/* ENGINE-END */

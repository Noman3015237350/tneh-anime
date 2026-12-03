// Outbound proxy layer: your own proxy (PROXY_URL) OR an auto-refreshing pool of FREE proxies.
//
// Drop-in replacement for core/proxy.js — same exports (getProxyUrl, installGlobalProxy).
//
// MODES
//   1. PROXY_URL set      -> exactly like before: every request goes through that one proxy,
//                            fail-closed (no silent direct fallback).
//   2. PROXY_URL empty    -> FREE POOL mode (default). Public proxy lists are downloaded,
//                            each candidate is tested, and only working ones are kept.
//                            Requests rotate through the working proxies.
//                            If no working proxy exists (yet), requests go DIRECT so the API
//                            never goes down because of dead free proxies.
//   3. PROXY_FREE=false   -> no proxy at all (direct), unless PROXY_URL is set.
//
// ENV (all optional)
//   PROXY_URL          socks5://[user:pass@]host:port | http(s)://[user:pass@]host:port
//   PROXY_FREE         "false" to disable the free pool            (default: true)
//   PROXY_LIST         extra proxies, comma/space/newline separated (ip:port or full URL)
//   PROXY_LIST_URLS    extra list URLs (comma separated), one proxy per line
//   PROXY_POOL_SIZE    working proxies to keep                      (default: 10)
//   PROXY_MAX_TEST     max candidates tested per refresh            (default: 400)
//   PROXY_CONCURRENCY  parallel tests                               (default: 40)
//   PROXY_TEST_MS      timeout per proxy test in ms                 (default: 7000)
//   PROXY_REFRESH_MS   re-check / top-up interval in ms             (default: 600000 = 10 min)
//   PROXY_STARTUP_MS   max wait at boot for the first proxy         (default: 20000)
//   PROXY_TEST_URL     URL used to test proxies    (default: https://cp.cloudflare.com/generate_204)
//
// NOTES
//   - Free proxies are slow, flaky and shared. Many anime sites block datacenter/free IPs,
//     so some providers may fail through them. If a provider only breaks with the pool on,
//     set PROXY_FREE=false (direct) or use a paid/residential PROXY_URL.
//   - HTTPS traffic is tunnelled (CONNECT), so a free proxy cannot read it. Never send
//     passwords or API keys through free proxies.
//   - wreq-js sessions are created once and keep the proxy that was chosen at that moment.

const SOCKS = new Set(["socks5:", "socks5h:"]);
const HTTP = new Set(["http:", "https:"]);

const num = (name, def) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
};
const off = (v) => ["false", "0", "off", "no"].includes(String(v ?? "").trim().toLowerCase());

const TEST_URL = process.env.PROXY_TEST_URL || "https://cp.cloudflare.com/generate_204";
const POOL_SIZE = () => num("PROXY_POOL_SIZE", 10);
const MAX_TEST = () => num("PROXY_MAX_TEST", 400);
const CONCURRENCY = () => num("PROXY_CONCURRENCY", 40);
const TEST_MS = () => num("PROXY_TEST_MS", 7000);
const REFRESH_MS = () => num("PROXY_REFRESH_MS", 10 * 60 * 1000);
const STARTUP_MS = () => num("PROXY_STARTUP_MS", 20000);

// Public free proxy lists (plain text, one proxy per line). First field = default scheme.
const SOURCES = [
  ["http", "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt"],
  ["socks5", "https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt"],
  ["http", "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt"],
  ["socks5", "https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt"],
  ["http", "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt"],
  ["socks5", "https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt"],
  ["http", "https://raw.githubusercontent.com/ShiftyTR/Proxy-List/master/http.txt"],
  ["http", "https://api.proxyscrape.com/v2/?request=getproxies&protocol=http&timeout=8000&country=all&ssl=all&anonymity=all"],
  ["socks5", "https://api.proxyscrape.com/v2/?request=getproxies&protocol=socks5&timeout=8000&country=all"],
];

// ───────────────────────── single fixed proxy (PROXY_URL) ─────────────────────────

let cachedRaw;
let cachedUrl = null;

function fixedProxyUrl() {
  const raw = (process.env.PROXY_URL ?? "").trim();
  if (raw === cachedRaw) return cachedUrl;

  if (!raw) {
    cachedRaw = raw;
    cachedUrl = null;
    return null;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      "PROXY_URL is set but is not a valid URL. Expected socks5://host:port (or http(s)://host:port), optionally with user:pass@."
    );
  }
  if (!SOCKS.has(parsed.protocol) && !HTTP.has(parsed.protocol)) {
    throw new Error(
      `PROXY_URL must start with socks5://, http:// or https:// (got "${parsed.protocol}//"). SOCKS4 is not supported.`
    );
  }
  if (SOCKS.has(parsed.protocol) && (!parsed.hostname || !parsed.port)) {
    throw new Error("PROXY_URL must include a host and a port, e.g. socks5://host:1080.");
  }

  cachedRaw = raw;
  cachedUrl = raw.replace(/^socks5:\/\//i, "socks5h://");
  return cachedUrl;
}

// ───────────────────────────── free proxy pool ─────────────────────────────

const freeEnabled = () => !off(process.env.PROXY_FREE ?? "true");

/** @type {{url:string, ms:number}[]} */
let working = [];
let rr = 0;
let refreshing = null;
let timer = null;

const agents = new Map(); // proxy url -> undici dispatcher

const isSocks = (u) => /^socks5h?:\/\//i.test(u);
const normalise = (u) => u.replace(/^socks5:\/\//i, "socks5h://");

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function parseList(text, defaultScheme) {
  const out = [];
  for (let line of String(text).split(/[\r\n,\s]+/)) {
    line = line.trim();
    if (!line || line.startsWith("#")) continue;
    if (/^[a-z0-9]+:\/\//i.test(line)) {
      if (/^(https?|socks5h?):\/\//i.test(line)) out.push(normalise(line));
    } else if (/^\d{1,3}(\.\d{1,3}){3}:\d{2,5}$/.test(line)) {
      out.push(normalise(`${defaultScheme}://${line}`));
    }
  }
  return out;
}

async function download(url, direct) {
  const { request } = await import("undici");
  const res = await request(url, {
    dispatcher: direct,
    signal: AbortSignal.timeout(15000),
    headers: { "user-agent": "Mozilla/5.0" },
  });
  if (res.statusCode !== 200) {
    await res.body.dump();
    throw new Error(`HTTP ${res.statusCode}`);
  }
  return res.body.text();
}

async function collectCandidates(direct) {
  const set = new Set();

  // user-supplied proxies first (they are tested too, but get priority)
  for (const u of parseList(process.env.PROXY_LIST ?? "", "http")) set.add(u);
  const mine = [...set];

  const sources = [...SOURCES];
  for (const u of String(process.env.PROXY_LIST_URLS ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    sources.push(["http", u]);
  }

  const results = await Promise.allSettled(sources.map(([scheme, url]) => download(url, direct).then((t) => parseList(t, scheme))));
  const rest = new Set();
  for (const r of results) if (r.status === "fulfilled") for (const u of r.value) if (!set.has(u)) rest.add(u);

  return [...mine, ...shuffle([...rest])].slice(0, MAX_TEST());
}

async function makeAgent(url) {
  const { Agent, ProxyAgent } = await import("undici");
  if (isSocks(url)) return new Agent({ connect: await createSocksConnector(url) });
  return new ProxyAgent({ uri: url });
}

function getAgent(url) {
  let p = agents.get(url);
  if (!p) {
    p = makeAgent(url);
    agents.set(url, p);
    p.catch(() => agents.delete(url));
  }
  return p;
}

async function dropAgent(url) {
  const p = agents.get(url);
  agents.delete(url);
  if (p) {
    try {
      (await p).destroy();
    } catch {
      /* ignore */
    }
  }
}

// Returns round-trip ms if the proxy can fetch TEST_URL, otherwise null.
async function testProxy(url) {
  const { request } = await import("undici");
  let agent;
  const started = Date.now();
  try {
    agent = await makeAgent(url);
    const res = await request(TEST_URL, {
      dispatcher: agent,
      signal: AbortSignal.timeout(TEST_MS()),
      headersTimeout: TEST_MS(),
      bodyTimeout: TEST_MS(),
    });
    await res.body.dump();
    if (res.statusCode === 204 || res.statusCode === 200) return Date.now() - started;
    return null;
  } catch {
    return null;
  } finally {
    try {
      agent?.destroy();
    } catch {
      /* ignore */
    }
  }
}

async function refreshPool() {
  if (refreshing) return refreshing;

  refreshing = (async () => {
    const { Agent } = await import("undici");
    const direct = new Agent();
    try {
      // 1) drop proxies that stopped working
      const still = [];
      await Promise.all(
        working.map(async (p) => {
          const ms = await testProxy(p.url);
          if (ms != null) still.push({ url: p.url, ms });
          else await dropAgent(p.url);
        })
      );
      working = still.sort((a, b) => a.ms - b.ms);

      // 2) top up from the public lists
      if (working.length < POOL_SIZE()) {
        const have = new Set(working.map((p) => p.url));
        const queue = (await collectCandidates(direct)).filter((u) => !have.has(u));
        let i = 0;
        const worker = async () => {
          while (i < queue.length && working.length < POOL_SIZE()) {
            const url = queue[i++];
            const ms = await testProxy(url);
            if (ms != null && working.length < POOL_SIZE()) {
              working.push({ url, ms });
              working.sort((a, b) => a.ms - b.ms);
            }
          }
        };
        await Promise.all(Array.from({ length: CONCURRENCY() }, worker));
      }
      console.log(`Free proxy pool: ${working.length} working proxy(ies)${working.length ? "" : " — using direct connection"}`);
    } catch (err) {
      console.error(`Free proxy refresh failed: ${err.message}`);
    } finally {
      try {
        direct.destroy();
      } catch {
        /* ignore */
      }
      refreshing = null;
    }
  })();

  return refreshing;
}

function pickFree() {
  if (!working.length) return null;
  rr = (rr + 1) % working.length;
  return working[rr].url;
}

// ─────────────────────────── public: getProxyUrl ───────────────────────────

// Proxy URL for libraries that take a single proxy (wreq-js), or null for "direct".
export function getProxyUrl() {
  const fixed = fixedProxyUrl();
  if (fixed) return fixed;
  if (freeEnabled() && working.length) return working[0].url; // fastest one
  return null;
}

// ─────────────────────── SOCKS5 connector (undici) ───────────────────────

const decode = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

async function createSocksConnector(proxyUrl) {
  const { buildConnector } = await import("undici");
  const { SocksClient } = await import("socks");

  const parsed = new URL(proxyUrl);
  const proxy = {
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: Number(parsed.port),
    type: 5,
    ...(parsed.username ? { userId: decode(parsed.username), password: decode(parsed.password) } : {}),
  };

  const tlsConnect = buildConnector({});

  return (opts, callback) => {
    const isHttps = opts.protocol === "https:";
    const hostname = String(opts.hostname).replace(/^\[|\]$/g, "");
    const port = Number(opts.port) || (isHttps ? 443 : 80);

    SocksClient.createConnection({
      proxy,
      command: "connect",
      destination: { host: hostname, port },
      timeout: Math.min(TEST_MS() * 4, 30_000),
    })
      .then(({ socket }) => {
        if (!isHttps) return callback(null, socket);
        tlsConnect({ ...opts, httpSocket: socket }, (err, tlsSocket) => {
          if (err) socket.destroy();
          callback(err, tlsSocket);
        });
      })
      .catch((err) => callback(err));
  };
}

// ─────────────────────── public: installGlobalProxy ───────────────────────

function bypassHosts() {
  const hosts = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);
  try {
    const redis = process.env.UPSTASH_REDIS_REST_URL;
    if (redis) hosts.add(new URL(redis).hostname.toLowerCase());
  } catch {
    /* ignore a malformed Redis URL here; smartcache reports it */
  }
  return hosts;
}

let installing = null;

export function installGlobalProxy() {
  if (installing) return installing;

  installing = (async () => {
    const fixed = fixedProxyUrl();
    const free = !fixed && freeEnabled();
    if (!fixed && !free) return false;

    const { Agent, ProxyAgent, Dispatcher, setGlobalDispatcher } = await import("undici");

    let fixedAgent = null;
    if (fixed) {
      fixedAgent = isSocks(fixed) ? new Agent({ connect: await createSocksConnector(fixed) }) : new ProxyAgent(fixed);
    }

    class ProxyRouter extends Dispatcher {
      constructor(bypass) {
        super();
        this.direct = new Agent();
        this.bypass = bypass;
      }
      dispatch(opts, handler) {
        let host = "";
        try {
          host = new URL(String(opts.origin)).hostname.toLowerCase();
        } catch {
          /* unknown origin */
        }
        if (this.bypass.has(host)) return this.direct.dispatch(opts, handler);

        // Fixed proxy: fail-closed (never falls back to direct).
        if (fixedAgent) return fixedAgent.dispatch(opts, handler);

        // Free pool: rotate; direct when the pool is empty.
        const url = pickFree();
        if (!url) return this.direct.dispatch(opts, handler);
        // Agent not built yet on first use -> that one request goes direct.
        return dispatchVia(this.direct, url, opts, handler);
      }
      async close() {
        await this.direct.close();
        if (fixedAgent) await fixedAgent.close();
      }
      async destroy(err) {
        await this.direct.destroy(err);
        if (fixedAgent) await fixedAgent.destroy(err);
      }
    }

    // Agents are created asynchronously, so keep a sync map of ready agents.
    const ready = new Map();
    const dispatchVia = (direct, url, opts, handler) => {
      const a = ready.get(url);
      if (a) return a.dispatch(opts, handler);
      getAgent(url).then((agent) => ready.set(url, agent)).catch(() => {});
      return direct.dispatch(opts, handler);
    };

    setGlobalDispatcher(new ProxyRouter(bypassHosts()));

    if (fixed) {
      const u = new URL(fixed);
      console.log(`Outbound proxy enabled (${u.protocol}//…${u.port ? ":" + u.port : ""}) — credentials hidden`);
      return true;
    }

    // Free pool: build it now, wait briefly for the first working proxy, keep refreshing.
    const first = refreshPool().catch(() => {});
    await Promise.race([first, new Promise((r) => setTimeout(r, STARTUP_MS()))]);
    for (const p of working) getAgent(p.url).then((a) => ready.set(p.url, a)).catch(() => {});

    timer = setInterval(async () => {
      await refreshPool().catch(() => {});
      for (const p of working) getAgent(p.url).then((a) => ready.set(p.url, a)).catch(() => {});
      for (const url of [...ready.keys()]) if (!working.some((p) => p.url === url)) ready.delete(url);
    }, REFRESH_MS());
    timer.unref?.();

    // Also keep `ready` in sync as the pool grows after the startup wait.
    first.then(() => {
      for (const p of working) getAgent(p.url).then((a) => ready.set(p.url, a)).catch(() => {});
    });

    console.log("Free proxy mode ON (PROXY_FREE=false to disable; direct fallback when no proxy works)");
    return true;
  })();

  installing.catch(() => {
    installing = null;
  });
  return installing;
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GAMMA_BASE_URL = 'https://gamma-api.polymarket.com/markets';
const GAMMA_PAGE_SIZE = 100;
const GAMMA_MAX_MARKETS = 500;
const PREDICTED_TIMEOUT_MS = 30_000;
const GAMMA_TIMEOUT_MS = 15_000;
const MIN_LIQUIDITY = 20_000;
const MIN_VOLUME_24H = 20_000;
const MAX_SPREAD = 0.02;
const FALLBACK_MARK_PRICE = 0.99;
const MAX_DAILY_ATTEMPTS = 3;
const MAX_BACKOFF_SEC = 300;
const DAY_MS = 86_400_000;

function expandHome(filePath) {
  if (filePath === '~') return os.homedir();
  if (filePath.startsWith('~/')) return path.join(os.homedir(), filePath.slice(2));
  return filePath;
}

function parseNumberEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid numeric env ${name}: ${raw}`);
  }
  return num;
}

function loadConfig() {
  const apiKey = (process.env.CT_API_KEY ?? '').trim();
  if (!apiKey) {
    throw new Error('CT_API_KEY is required');
  }

  const commit8Raw = (process.env.RACE_COMMIT8 ?? '').trim();
  if (!/^[0-9a-f]{8}$/i.test(commit8Raw)) {
    throw new Error('RACE_COMMIT8 must match /^[0-9a-f]{8}$/i');
  }

  const predictedApiUrl = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const pollIntervalSec = Math.max(10, Math.floor(parseNumberEnv('POLL_INTERVAL_SEC', 60)));
  const statePath = expandHome(process.env.STATE_PATH || '~/.hana/moneyhunter/predictionsbot-state.json');
  const ordersLog = expandHome(process.env.ORDERS_LOG || '~/.hana/moneyhunter/predictionsbot-orders.jsonl');

  return {
    apiKey,
    commit8: commit8Raw.toLowerCase(),
    predictedApiUrl,
    pollIntervalSec,
    statePath,
    ordersLog,
    maxExposureFrac: parseNumberEnv('MAX_EXPOSURE_FRAC', 0.40),
    perPositionFrac: parseNumberEnv('PER_POSITION_FRAC', 0.03),
    minAsk: parseNumberEnv('MIN_ASK', 0.93),
    maxAsk: parseNumberEnv('MAX_ASK', 0.985),
    maxEndDays: parseNumberEnv('MAX_END_DAYS', 6),
    stopLossPrice: parseNumberEnv('STOP_LOSS_PRICE', 0.80),
    maxNewPerCycle: Math.max(0, Math.floor(parseNumberEnv('MAX_NEW_PER_CYCLE', 4))),
    once: process.env.ONCE === '1',
  };
}

function contractSymbol(slug, side, tokenId) {
  const name = String(slug || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  const suffix = `_${String(side).toUpperCase()}.POLYMARKET`;
  const full = `${name}${suffix}`;
  if (full.length <= 64) {
    return full;
  }
  const hash8 = crypto
    .createHash('sha256')
    .update(`${name}:${tokenId ?? ''}`)
    .digest('hex')
    .slice(0, 8)
    .toUpperCase();
  const maxPrefixLen = 64 - suffix.length - 1 - hash8.length;
  const prefix = name.slice(0, Math.max(0, maxPrefixLen)).replace(/_+$/g, '');
  return `${prefix}_${hash8}${suffix}`;
}

function floorQty(qty, decimals = 4) {
  if (!Number.isFinite(qty) || qty <= 0) return 0;
  const factor = 10 ** decimals;
  return Math.floor(qty * factor + 1e-12) / factor;
}

function parseTokenIds(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractMarketSides(market) {
  const tokenIds = parseTokenIds(market?.clobTokenIds);
  if (!tokenIds || tokenIds.length < 2) return null;

  const yesBid = Number(market.bestBid);
  const yesAsk = Number(market.bestAsk);
  if (
    !Number.isFinite(yesBid) ||
    !Number.isFinite(yesAsk) ||
    yesBid <= 0 ||
    yesAsk <= 0 ||
    yesBid > yesAsk ||
    yesAsk > 1
  ) {
    return null;
  }

  return [
    { side: 'YES', tokenId: String(tokenIds[0]), bid: yesBid, ask: yesAsk },
    { side: 'NO', tokenId: String(tokenIds[1]), bid: 1 - yesAsk, ask: 1 - yesBid },
  ];
}

function extractGammaEventId(market) {
  if (Array.isArray(market?.events) && market.events[0]?.id != null) {
    return String(market.events[0].id);
  }
  if (market?.event_id != null) {
    return String(market.event_id);
  }
  return '';
}

function normalizeOutcomeSide(rawSide, symbol) {
  const normalized = String(rawSide ?? '').trim().toUpperCase();
  if (normalized === 'YES' || normalized === 'NO') return normalized;
  const sym = String(symbol ?? '').toUpperCase();
  if (sym.endsWith('_YES.POLYMARKET')) return 'YES';
  if (sym.endsWith('_NO.POLYMARKET')) return 'NO';
  return null;
}

function hasOppositeHeldOutcome(candidate, heldEventSides) {
  if (!candidate?.eventId || !(heldEventSides instanceof Map)) return false;
  const heldSides = heldEventSides.get(String(candidate.eventId));
  if (!heldSides || heldSides.size === 0) return false;
  const candSide = normalizeOutcomeSide(candidate.outcome_side ?? candidate.side, candidate.symbol);
  if (!candSide) return false;
  const oppositeSide = candSide === 'YES' ? 'NO' : 'YES';
  return heldSides.has(oppositeSide);
}

function pickCandidates(markets, instrumentsBySymbol, config, nowMs) {
  const maxEndMs = nowMs + config.maxEndDays * DAY_MS;
  const rawCandidates = [];

  for (const market of markets) {
    const slug = market?.slug;
    if (!slug) continue;

    const endMs = Date.parse(market.endDate);
    if (!Number.isFinite(endMs) || endMs <= nowMs || endMs > maxEndMs) continue;

    const liquidityNum = Number(market.liquidityNum);
    const volume24hr = Number(market.volume24hr);
    if (!Number.isFinite(liquidityNum) || liquidityNum < MIN_LIQUIDITY) continue;
    if (!Number.isFinite(volume24hr) || volume24hr < MIN_VOLUME_24H) continue;

    const sides = extractMarketSides(market);
    if (!sides) continue;

    const chosen = sides[0].ask >= sides[1].ask ? sides[0] : sides[1];
    if (chosen.ask < config.minAsk || chosen.ask >= config.maxAsk) continue;
    if (chosen.ask - chosen.bid > MAX_SPREAD + 1e-9) continue;

    const symbol = contractSymbol(slug, chosen.side, chosen.tokenId);
    const inst = instrumentsBySymbol.get(symbol);
    if (!inst) continue;

    const gammaEventId = extractGammaEventId(market);
    const eventId = String(inst.event_id || gammaEventId || slug);
    const outcomeSide = normalizeOutcomeSide(inst.outcome_side ?? chosen.side, symbol);
    const minQtyRaw = Number(inst.min_qty ?? inst.minQty ?? 5);
    const minQty = Number.isFinite(minQtyRaw) && minQtyRaw > 0 ? minQtyRaw : 5;

    rawCandidates.push({
      symbol,
      slug,
      side: chosen.side,
      outcome_side: outcomeSide,
      tokenId: chosen.tokenId,
      bid: chosen.bid,
      ask: chosen.ask,
      endDate: market.endDate,
      endMs,
      liquidityNum,
      volume24hr,
      eventId,
      minQty,
    });
  }

  rawCandidates.sort((a, b) => a.endMs - b.endMs || b.liquidityNum - a.liquidityNum);

  const seenEvents = new Set();
  const seenSymbols = new Set();
  const selected = [];
  for (const cand of rawCandidates) {
    if (seenEvents.has(cand.eventId) || seenSymbols.has(cand.symbol)) continue;
    seenEvents.add(cand.eventId);
    seenSymbols.add(cand.symbol);
    selected.push(cand);
  }
  return selected;
}

function decideEntry(candidate, ctx) {
  if (!candidate || !ctx) return null;
  if (ctx.heldSymbols.has(candidate.symbol)) return null;
  if (hasOppositeHeldOutcome(candidate, ctx.heldEventSides)) return null;
  if ((ctx.dailyAttempts ?? 0) >= MAX_DAILY_ATTEMPTS) return null;
  if (!Number.isFinite(ctx.equity) || ctx.equity <= 0) return null;

  const maxExposure = ctx.equity * ctx.maxExposureFrac;
  const remaining = maxExposure - ctx.currentExposure;
  if (!Number.isFinite(remaining) || remaining <= 0) return null;

  const minQty = Number(candidate.minQty) > 0 ? Number(candidate.minQty) : 5;
  const minNotionalRaw = minQty * candidate.ask * 1.05;
  const minNotional = Math.ceil(minNotionalRaw * 100 - 1e-9) / 100;
  if (remaining + 1e-9 < minNotional) return null;

  const target = Math.max(ctx.equity * ctx.perPositionFrac, minNotional);
  const clamped = Math.min(target, remaining);
  const notionalNum = Math.floor(clamped * 100 + 1e-9) / 100;
  if (notionalNum < minNotional || notionalNum <= 0) return null;

  const estQty = floorQty(notionalNum / candidate.ask);
  if (estQty <= 0) return null;

  return {
    symbol: candidate.symbol,
    notional: notionalNum.toFixed(2),
    ask: candidate.ask,
    estQty,
  };
}

function decideExit(position, askPrice, stopLossPrice) {
  if (!position || !position.symbol) return null;
  const qtyNum = Number(position.qty);
  if (!Number.isFinite(qtyNum) || qtyNum <= 0) return null;
  if (askPrice === null || askPrice === undefined || !Number.isFinite(askPrice)) return null;
  if (askPrice >= stopLossPrice) return null;

  return {
    symbol: position.symbol,
    asset_class: position.asset_class || 'prediction',
    side: 'sell',
    type: 'market',
    qty: String(position.qty),
    position_effect: 'close',
    time_in_force: 'gtc',
  };
}

function normalizeStats(raw) {
  const cycles = Number.isInteger(raw?.cycles) && raw.cycles >= 0 ? raw.cycles : 0;
  const ordersAccepted = Number.isInteger(raw?.ordersAccepted) && raw.ordersAccepted >= 0 ? raw.ordersAccepted : 0;
  const orderRefused = Number.isInteger(raw?.orderRefused) && raw.orderRefused >= 0 ? raw.orderRefused : 0;
  const lastAt = typeof raw?.lastAt === 'string' && raw.lastAt.length > 0 ? raw.lastAt : null;
  return { cycles, ordersAccepted, orderRefused, lastAt };
}

function loadState(statePath) {
  const defaultSeq = Math.floor(Date.now() / 1000);
  if (!fs.existsSync(statePath)) {
    return { seq: defaultSeq, attempts: {}, stats: normalizeStats(null) };
  }
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    const seq = Number.isInteger(parsed?.seq) && parsed.seq > 0 ? parsed.seq : defaultSeq;
    const attempts = parsed?.attempts && typeof parsed.attempts === 'object' ? parsed.attempts : {};
    const stats = normalizeStats(parsed?.stats);
    return { seq, attempts, stats };
  } catch (err) {
    console.error(`[${new Date().toISOString()}] warn failed to read state (${err.message}), reinitializing`);
    return { seq: defaultSeq, attempts: {}, stats: normalizeStats(null) };
  }
}

function pruneOldAttempts(attempts, todayUtc) {
  const cleaned = {};
  if (attempts?.[todayUtc] && typeof attempts[todayUtc] === 'object') {
    cleaned[todayUtc] = { ...attempts[todayUtc] };
  }
  return cleaned;
}

function saveStateAtomic(statePath, state) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, statePath);
}

function appendOrderLog(ordersLogPath, entry) {
  const dir = path.dirname(ordersLogPath);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(ordersLogPath, `${JSON.stringify(entry)}\n`, 'utf8');
}

async function fetchJson(url, options = {}) {
  const { timeoutMs = PREDICTED_TIMEOUT_MS, headers = {}, method = 'GET', body } = options;
  const res = await fetch(url, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { raw: text };
    }
  }
  return { ok: res.ok, status: res.status, data, text };
}

async function predictedRequest(config, route, options = {}) {
  const url = `${config.predictedApiUrl}${route}`;
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };
  return fetchJson(url, { ...options, headers, timeoutMs: PREDICTED_TIMEOUT_MS });
}

async function fetchAllInstruments(config) {
  const allPolymarketBySymbol = new Map();
  const tradableBySymbol = new Map();
  const seenCursors = new Set();
  let cursor = null;

  while (true) {
    const qs = new URLSearchParams({
      asset_class: 'prediction',
      resolution_status: 'open',
      limit: '500',
    });
    if (cursor) qs.set('cursor', cursor);

    const res = await predictedRequest(config, `/v1/instruments?${qs.toString()}`);
    if (!res.ok) {
      throw new Error(`GET /v1/instruments failed (${res.status}): ${res.text?.slice(0, 200)}`);
    }

    const items = Array.isArray(res.data)
      ? res.data
      : res.data?.items ?? res.data?.instruments ?? res.data?.data ?? [];

    for (const inst of items) {
      if (!inst?.symbol) continue;
      if (inst.venue === 'POLYMARKET' && inst.instrument_type === 'binary') {
        allPolymarketBySymbol.set(inst.symbol, inst);
        if (inst.tradable && !inst.close_only && inst.status === 'active') {
          tradableBySymbol.set(inst.symbol, inst);
        }
      }
    }

    const nextCursor = res.data?.next_cursor ?? res.data?.nextCursor ?? null;
    if (!nextCursor || items.length === 0 || seenCursors.has(nextCursor) || res.data?.has_more === false) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = String(nextCursor);
  }

  return { allPolymarketBySymbol, tradableBySymbol };
}

async function fetchGammaMarkets() {
  const markets = [];
  for (let offset = 0; offset < GAMMA_MAX_MARKETS; offset += GAMMA_PAGE_SIZE) {
    const qs = new URLSearchParams({
      active: 'true',
      closed: 'false',
      order: 'volume24hr',
      ascending: 'false',
      limit: String(GAMMA_PAGE_SIZE),
      offset: String(offset),
    });
    const res = await fetchJson(`${GAMMA_BASE_URL}?${qs.toString()}`, { timeoutMs: GAMMA_TIMEOUT_MS });
    if (!res.ok) {
      throw new Error(`Gamma API failed (${res.status}): ${res.text?.slice(0, 200)}`);
    }
    const page = Array.isArray(res.data) ? res.data : res.data?.data ?? [];
    markets.push(...page);
    if (page.length < GAMMA_PAGE_SIZE) break;
  }
  return markets;
}

function buildQuoteMap(markets, knownSymbols) {
  const quoteBySymbol = new Map();
  for (const market of markets) {
    if (!market?.slug) continue;
    const sides = extractMarketSides(market);
    if (!sides) continue;
    const gammaEventId = extractGammaEventId(market) || market.slug;
    for (const s of sides) {
      const symbol = contractSymbol(market.slug, s.side, s.tokenId);
      if (knownSymbols.has(symbol)) {
        quoteBySymbol.set(symbol, { bid: s.bid, ask: s.ask, side: s.side, eventId: gammaEventId });
      }
    }
  }
  return quoteBySymbol;
}

function allocateClientOrderId(config, state) {
  state.seq += 1;
  saveStateAtomic(config.statePath, state);
  return `mf1.${config.commit8}.${state.seq}`;
}

async function submitOrder(config, payload) {
  const at = new Date().toISOString();
  const res = await predictedRequest(config, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify(payload),
  });

  if (res.status === 422) {
    console.error(
      `[${at}] order_refused (422) symbol=${payload.symbol} side=${payload.side} client_order_id=${payload.client_order_id} detail=${res.text?.slice(0, 300)}`
    );
    appendOrderLog(config.ordersLog, {
      at,
      side: payload.side,
      symbol: payload.symbol,
      client_order_id: payload.client_order_id,
      order_id: null,
      status: 'order_refused',
      ...(payload.notional !== undefined ? { notional: payload.notional } : { qty: payload.qty }),
    });
    return { accepted: false, refused: true };
  }

  if (!res.ok) {
    console.error(
      `[${at}] order_error (${res.status}) symbol=${payload.symbol} side=${payload.side} client_order_id=${payload.client_order_id} detail=${res.text?.slice(0, 300)}`
    );
    return { accepted: false, refused: false };
  }

  const orderObj = res.data?.order ?? res.data ?? {};
  const orderId = orderObj.id ?? null;
  const status = orderObj.status ?? 'accepted';

  appendOrderLog(config.ordersLog, {
    at,
    side: payload.side,
    symbol: payload.symbol,
    client_order_id: payload.client_order_id,
    order_id: orderId,
    status,
    ...(payload.notional !== undefined ? { notional: payload.notional } : { qty: payload.qty }),
  });
  console.log(
    `[${at}] order side=${payload.side} symbol=${payload.symbol} client_order_id=${payload.client_order_id} order_id=${orderId} status=${status}`
  );
  return { accepted: true, refused: false };
}

async function step(config, state) {
  state.stats = normalizeStats(state.stats);
  const todayUtc = new Date().toISOString().slice(0, 10);
  state.attempts = pruneOldAttempts(state.attempts, todayUtc);

  const accountRes = await predictedRequest(config, '/v1/account');
  if (!accountRes.ok) {
    throw new Error(`GET /v1/account failed (${accountRes.status}): ${accountRes.text?.slice(0, 200)}`);
  }
  const equity = Number(accountRes.data?.equity);
  if (!Number.isFinite(equity) || equity < 0) {
    throw new Error(`Invalid account equity: ${accountRes.data?.equity}`);
  }

  const positionsRes = await predictedRequest(config, '/v1/positions');
  if (!positionsRes.ok) {
    throw new Error(`GET /v1/positions failed (${positionsRes.status}): ${positionsRes.text?.slice(0, 200)}`);
  }
  const rawPositions = Array.isArray(positionsRes.data)
    ? positionsRes.data
    : positionsRes.data?.items ?? [];
  const positions = rawPositions.filter((p) => !p?.asset_class || p.asset_class === 'prediction');

  const { allPolymarketBySymbol, tradableBySymbol } = await fetchAllInstruments(config);
  const gammaMarkets = await fetchGammaMarkets();
  const quoteBySymbol = buildQuoteMap(gammaMarkets, allPolymarketBySymbol);

  let ordersPlaced = 0;
  let hadOrderFailure = false;
  const closedSymbols = new Set();

  for (const pos of positions) {
    const ask = quoteBySymbol.get(pos.symbol)?.ask;
    const exitDecision = decideExit(pos, ask, config.stopLossPrice);
    if (!exitDecision) continue;

    const clientOrderId = allocateClientOrderId(config, state);
    const outcome = await submitOrder(config, {
      client_order_id: clientOrderId,
      ...exitDecision,
    });
    if (outcome.accepted) {
      ordersPlaced += 1;
      state.stats.ordersAccepted += 1;
      closedSymbols.add(pos.symbol);
    } else {
      hadOrderFailure = true;
      if (outcome.refused) {
        state.stats.orderRefused += 1;
      }
    }
  }

  let exposure = 0;
  const heldSymbols = new Set();
  const heldEventSides = new Map();
  for (const pos of positions) {
    const qty = Number(pos.qty);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    heldSymbols.add(pos.symbol);
    const inst = allPolymarketBySymbol.get(pos.symbol);
    const quote = quoteBySymbol.get(pos.symbol);
    const eventId = String(pos.event_id || inst?.event_id || quote?.eventId || '');
    const outcomeSide = normalizeOutcomeSide(pos.outcome_side ?? inst?.outcome_side ?? quote?.side, pos.symbol);
    if (eventId && outcomeSide) {
      if (!heldEventSides.has(eventId)) heldEventSides.set(eventId, new Set());
      heldEventSides.get(eventId).add(outcomeSide);
    }
    if (closedSymbols.has(pos.symbol)) continue;
    const markAsk = quote?.ask ?? FALLBACK_MARK_PRICE;
    exposure += qty * markAsk;
  }

  const candidates = pickCandidates(gammaMarkets, tradableBySymbol, config, Date.now());
  let newPlaced = 0;

  for (const cand of candidates) {
    if (newPlaced >= config.maxNewPerCycle) break;
    if (hasOppositeHeldOutcome(cand, heldEventSides)) continue;

    const dailyAttempts = state.attempts[todayUtc]?.[cand.symbol] ?? 0;
    const entry = decideEntry(cand, {
      equity,
      currentExposure: exposure,
      heldSymbols,
      heldEventSides,
      dailyAttempts,
      maxExposureFrac: config.maxExposureFrac,
      perPositionFrac: config.perPositionFrac,
    });
    if (!entry) continue;

    state.attempts[todayUtc] = state.attempts[todayUtc] || {};
    state.attempts[todayUtc][cand.symbol] = dailyAttempts + 1;
    const clientOrderId = allocateClientOrderId(config, state);

    const outcome = await submitOrder(config, {
      client_order_id: clientOrderId,
      symbol: entry.symbol,
      asset_class: 'prediction',
      side: 'buy',
      type: 'market',
      notional: entry.notional,
      time_in_force: 'gtc',
    });

    if (outcome.accepted) {
      ordersPlaced += 1;
      newPlaced += 1;
      state.stats.ordersAccepted += 1;
      exposure += Number(entry.notional);
      heldSymbols.add(entry.symbol);
      const candSide = normalizeOutcomeSide(cand.outcome_side ?? cand.side, cand.symbol);
      if (cand.eventId && candSide) {
        if (!heldEventSides.has(cand.eventId)) heldEventSides.set(cand.eventId, new Set());
        heldEventSides.get(cand.eventId).add(candSide);
      }
    } else {
      hadOrderFailure = true;
      if (outcome.refused) {
        state.stats.orderRefused += 1;
      }
    }
  }

  console.log(
    `[${new Date().toISOString()}] cycle equity=${equity.toFixed(2)} exposure=${exposure.toFixed(2)} positions=${positions.length} orders_placed=${ordersPlaced} note=ok candidates=${candidates.length} new=${newPlaced}`
  );

  return { ok: !(hadOrderFailure && ordersPlaced === 0) };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main() {
  const config = loadConfig();
  const state = loadState(config.statePath);
  saveStateAtomic(config.statePath, state);

  let consecutiveFailures = 0;

  while (true) {
    state.stats = normalizeStats(state.stats);
    state.stats.cycles += 1;
    state.stats.lastAt = new Date().toISOString();
    try {
      const result = await step(config, state);
      if (result.ok) {
        consecutiveFailures = 0;
      } else {
        consecutiveFailures += 1;
      }
    } catch (err) {
      consecutiveFailures += 1;
      const nowIso = new Date().toISOString();
      console.error(`[${nowIso}] error ${err?.message || err}`);
      console.log(`[${nowIso}] cycle equity=na exposure=na positions=0 orders_placed=0 note=err candidates=0 new=0`);
    } finally {
      state.stats.lastAt = new Date().toISOString();
      saveStateAtomic(config.statePath, state);
    }

    if (config.once) break;

    let waitSec = config.pollIntervalSec;
    if (consecutiveFailures >= 3) {
      waitSec = Math.min(MAX_BACKOFF_SEC, config.pollIntervalSec * 2 ** (consecutiveFailures - 2));
      console.log(`[${new Date().toISOString()}] backoff consecutive_failures=${consecutiveFailures} wait_sec=${waitSec}`);
    }
    await sleep(waitSec * 1000);
  }
}

main().catch((err) => {
  console.error(`[${new Date().toISOString()}] fatal ${err?.message || err}`);
  process.exit(1);
});

/**
 * Antigravity (agy / IDE / Extension) data collector (pure JS).
 *
 * Reads per-generation protobuf metadata directly from Antigravity's local
 * SQLite conversation databases (no RPC or `antigravity sync` required):
 *   ~/.gemini/antigravity/conversations/*.db
 *   ~/.gemini/antigravity-cli/conversations/*.db
 *   ~/.gemini/antigravity-ide/conversations/*.db
 *   ~/.gemini/antigravity-backup/conversations/*.db
 *   ~/.gemini/antigravity-acp/conversations/*.db
 *   ~/.config/antigravity/conversations/*.db
 *   $ANTIGRAVITY_DATA_DIR (comma-separated roots or conversation dirs)
 *
 * Requires Node.js >= 22.5.0 (built-in node:sqlite).
 */

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { configuredPaths, envPathList } from '../collector-config.mjs';
import { calculateCost } from '../pricing.mjs';
import { cachedParse, flushCache } from './parse-cache.mjs';
import { canonicalProvider, inferProviderFromModel, localDateFromTimestamp, normalizeModelForGrouping } from './utils.mjs';

export const CLIENT_KEY = 'antigravity';
export const SOURCE_LABEL = 'Antigravity';
const CACHE_VERSION = 1;
const EVENT_HISTORY_DAYS = Number(process.env.TIME_USAGE_HISTORY_DAYS || Infinity);
const EVENT_CUTOFF_MS = Date.now() - EVENT_HISTORY_DAYS * 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;

const DEFAULT_ROOTS = [
  '.gemini/antigravity',
  '.gemini/antigravity-cli',
  '.gemini/antigravity-ide',
  '.gemini/antigravity-backup',
  '.gemini/antigravity-acp',
  '.config/antigravity'
];

// ---------------------------------------------------------------------------
// Path resolution
// ---------------------------------------------------------------------------

function resolveConversationDir(dir) {
  const nested = join(dir, 'conversations');
  return existsSync(nested) ? nested : dir;
}

export function getConversationDirs() {
  if (process.env.ANTIGRAVITY_DATA_DIR) {
    return envPathList(process.env.ANTIGRAVITY_DATA_DIR, []).map(resolveConversationDir);
  }
  const configured = configuredPaths('antigravity', 'roots', []);
  if (configured.length > 0) {
    return configured.map(resolveConversationDir);
  }
  const home = homedir();
  return [...new Set(DEFAULT_ROOTS.map((rel) => join(home, rel, 'conversations')))];
}

function collectDbFiles(dirs) {
  const seen = new Set();
  const files = [];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const full = join(dir, entry.name);
      let canonical = full;
      try {
        canonical = realpathSync(full);
      } catch {
        // Keep full path if realpath fails
      }
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      files.push(full);
    }
  }
  return files.sort();
}

// ---------------------------------------------------------------------------
// Minimal Protobuf wire-format reader
// ---------------------------------------------------------------------------

function readVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const byte = buf[pos++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return [result, pos];
    shift += 7n;
    if (shift > 63n) break;
  }
  return null;
}

function parseProtoFields(buf) {
  const fields = [];
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = readVarint(buf, pos);
    if (!tagRes) break;
    const [tag, nextPos] = tagRes;
    pos = nextPos;
    const fieldNo = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    if (wire === 0) {
      const val = readVarint(buf, pos);
      if (!val) break;
      fields.push({ fieldNo, wire, value: val[0] });
      pos = val[1];
    } else if (wire === 1) {
      if (pos + 8 > buf.length) break;
      fields.push({ fieldNo, wire, value: buf.subarray(pos, pos + 8) });
      pos += 8;
    } else if (wire === 2) {
      const lenRes = readVarint(buf, pos);
      if (!lenRes) break;
      const len = Number(lenRes[0]);
      pos = lenRes[1];
      if (len < 0 || pos + len > buf.length) break;
      fields.push({ fieldNo, wire, value: buf.subarray(pos, pos + len) });
      pos += len;
    } else if (wire === 5) {
      if (pos + 4 > buf.length) break;
      fields.push({ fieldNo, wire, value: buf.subarray(pos, pos + 4) });
      pos += 4;
    } else {
      break;
    }
  }
  return fields;
}

function findField(fields, fieldNo, wire) {
  return fields.find((f) => f.fieldNo === fieldNo && (wire === undefined || f.wire === wire));
}

function decodeTimestampMsg(buf) {
  const fields = parseProtoFields(buf);
  const seconds = findField(fields, 1, 0)?.value;
  if (seconds === undefined) return null;
  const nanos = findField(fields, 2, 0)?.value ?? 0n;
  const ms = Number(seconds) * 1000 + Math.floor(Number(nanos) / 1e6);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function scalarToEpochMs(raw) {
  if (raw <= 0n) return null;
  if (raw > 1_000_000_000_000_000_000n) return Number(raw / 1_000_000n); // ns
  if (raw > 1_000_000_000_000_000n) return Number(raw / 1_000n);        // us
  if (raw > 1_000_000_000_000n) return Number(raw);                     // ms
  if (raw > 1_000_000_000n) return Number(raw * 1000n);                 // s
  return null;
}

function decodeGenTimestamp(tsBuf, sessionCreatedAt, nowMs) {
  if (!tsBuf) return sessionCreatedAt;
  const fields = parseProtoFields(tsBuf);
  const ts4 = findField(fields, 4, 2);
  if (ts4) {
    const ms = decodeTimestampMsg(ts4.value);
    if (ms !== null) return ms;
  }
  // agy >= 1.1.18 stores 8-byte opaque scalar/timestamp in field #10 when #2 is -1 sentinel
  const ts10 = findField(fields, 10, 2);
  if (ts10 && sessionCreatedAt) {
    const minMs = sessionCreatedAt - ONE_HOUR_MS;
    const maxMs = nowMs + FIVE_MINUTES_MS;
    if (ts10.value.length === 8) {
      for (const raw of [ts10.value.readBigUInt64LE(0), ts10.value.readBigUInt64BE(0)]) {
        const ms = scalarToEpochMs(raw);
        if (ms !== null && ms >= minMs && ms <= maxMs) return ms;
      }
    }
    const nested = decodeTimestampMsg(ts10.value);
    if (nested !== null && nested >= minMs && nested <= maxMs) return nested;
  }
  return sessionCreatedAt;
}

function normalizeWorkspace(raw) {
  if (!raw) return null;
  let value = String(raw).trim();
  if (value.startsWith('file://')) {
    try {
      value = decodeURIComponent(value.slice('file://'.length));
    } catch {
      value = value.slice('file://'.length);
    }
  }
  return value || null;
}

function workspaceLabel(raw) {
  if (!raw) return null;
  const normalized = String(raw).replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.split('/').filter(Boolean).pop() || raw;
}

function pos(v) {
  const n = Number(v ?? 0n);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function zero() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
}

function addInto(agg, t) {
  agg.input += t.input;
  agg.output += t.output;
  agg.cacheRead += t.cacheRead;
  agg.cacheWrite += t.cacheWrite;
  agg.reasoning += t.reasoning;
}

// ---------------------------------------------------------------------------
// SQLite parser
// ---------------------------------------------------------------------------

export function parseAntigravityDb(filePath) {
  const sessionId = basename(filePath, '.db');
  let mtimeMs = Date.now();
  try {
    mtimeMs = Math.floor(statSync(filePath).mtimeMs) || mtimeMs;
  } catch {
    return [];
  }

  let db;
  try {
    db = new DatabaseSync(filePath, { readOnly: true });
    const hasGenTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gen_metadata'")
      .get();
    if (!hasGenTable) return [];

    let sessionCreatedAt = null;
    let workspace = null;

    const hasTrajTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trajectory_metadata_blob'")
      .get();
    if (hasTrajTable) {
      const trajRow = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
      if (trajRow?.data) {
        const trajFields = parseProtoFields(Buffer.from(trajRow.data));
        const wsContainer = findField(trajFields, 1, 2);
        if (wsContainer) {
          const wsStr = findField(parseProtoFields(wsContainer.value), 1, 2);
          if (wsStr) workspace = normalizeWorkspace(wsStr.value.toString('utf8'));
        }
        const createdMsg = findField(trajFields, 2, 2);
        if (createdMsg) {
          sessionCreatedAt = decodeTimestampMsg(createdMsg.value);
        }
      }
    }

    const fallbackTime = sessionCreatedAt || mtimeMs;
    const nowMs = Date.now();
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();

    const parsedRows = [];
    const labelToModel = new Map();
    let lastModel = null;

    for (const row of rows) {
      if (!row?.data) continue;
      const topFields = parseProtoFields(Buffer.from(row.data));
      const chatModel = findField(topFields, 1, 2);
      if (!chatModel) continue;

      const cmFields = parseProtoFields(chatModel.value);
      const responseModel = findField(cmFields, 19, 2)?.value?.toString('utf8')?.trim() || null;
      const label = findField(cmFields, 21, 2)?.value?.toString('utf8')?.trim() || null;
      const tsField = findField(cmFields, 9, 2);
      const usageField = findField(cmFields, 4, 2);
      if (!usageField) continue;

      const uFields = parseProtoFields(usageField.value);
      const input = pos(findField(uFields, 2, 0)?.value);
      const totalOutput = pos(findField(uFields, 3, 0)?.value);
      const cacheWrite = pos(findField(uFields, 4, 0)?.value);
      const cacheRead = pos(findField(uFields, 5, 0)?.value);
      const reasoning = pos(findField(uFields, 9, 0)?.value);
      const responseOutput = pos(findField(uFields, 10, 0)?.value);
      const responseId = findField(uFields, 11, 2)?.value?.toString('utf8')?.trim() || null;

      const output = responseOutput > 0 ? responseOutput : Math.max(0, totalOutput - reasoning);
      if (input + output + cacheRead + cacheWrite + reasoning === 0) continue;

      if (responseModel) {
        lastModel = responseModel;
        if (label) labelToModel.set(label, responseModel);
      }

      parsedRows.push({
        idx: row.idx,
        sessionId,
        workspace,
        responseModel,
        label,
        time: decodeGenTimestamp(tsField?.value, sessionCreatedAt, nowMs) || fallbackTime,
        responseId,
        tokens: { input, output, cacheRead, cacheWrite, reasoning }
      });
    }

    return parsedRows.map((item) => {
      const model =
        item.responseModel ||
        (item.label && labelToModel.get(item.label)) ||
        lastModel ||
        item.label ||
        'unknown';
      return {
        idx: item.idx,
        sessionId: item.sessionId,
        workspace: item.workspace,
        model,
        time: item.time,
        responseId: item.responseId,
        tokens: item.tokens
      };
    });
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
}

// ---------------------------------------------------------------------------
// Main collector
// ---------------------------------------------------------------------------

export async function collect(pricingData = null) {
  const filePaths = collectDbFiles(getConversationDirs());
  const dailyMap = new Map();
  const wmMap = new Map();
  const events = [];
  const seenKeys = new Set();

  for (const filePath of filePaths) {
    const records = await cachedParse(CLIENT_KEY, CACHE_VERSION, filePath, parseAntigravityDb);
    for (const { idx, sessionId, workspace, model, time, responseId, tokens } of records) {
      const resolvedModel = normalizeModelForGrouping(model || 'unknown');
      const eventKey = responseId ? `resp:${responseId}` : `${sessionId}:${idx}`;
      if (seenKeys.has(eventKey)) continue;
      seenKeys.add(eventKey);

      const workspaceKey = workspace || sessionId || 'unknown';
      const date = localDateFromTimestamp(time, 'unknown');
      const provider = inferProviderFromModel(resolvedModel) || 'google';
      const cost = calculateCost(resolvedModel, tokens, pricingData, provider);

      if (time >= EVENT_CUTOFF_MS) {
        events.push({
          client: CLIENT_KEY,
          eventKey,
          eventTime: new Date(time).toISOString(),
          usageDate: date,
          sessionId: sessionId || null,
          workspaceKey,
          workspaceLabel: workspaceLabel(workspaceKey),
          model: resolvedModel,
          tokens,
          cost
        });
      }

      const dk = `${date}::${resolvedModel}`;
      if (!dailyMap.has(dk)) dailyMap.set(dk, { date, model: resolvedModel, ...zero(), cost: 0 });
      addInto(dailyMap.get(dk), tokens);
      dailyMap.get(dk).cost += cost;

      const wmk = `${workspaceKey}::${resolvedModel}`;
      if (!wmMap.has(wmk)) {
        wmMap.set(wmk, {
          workspace: workspaceKey,
          workspaceLabel: workspaceLabel(workspaceKey),
          model: resolvedModel,
          provider: canonicalProvider(provider) || 'google',
          ...zero(),
          cost: 0
        });
      }
      addInto(wmMap.get(wmk), tokens);
      wmMap.get(wmk).cost += cost;
    }
  }

  await flushCache(CLIENT_KEY);
  return { ...buildOutput(dailyMap, wmMap), eventsJson: { events } };
}

function buildOutput(dailyMap, wmMap) {
  const byDate = new Map();
  for (const row of dailyMap.values()) {
    if (!byDate.has(row.date)) byDate.set(row.date, []);
    byDate.get(row.date).push(row);
  }

  const contributions = [...byDate.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, rows]) => ({
      date,
      clients: rows.map((row) => ({
        client: CLIENT_KEY,
        modelId: row.model,
        tokens: {
          input: row.input,
          output: row.output,
          cacheRead: row.cacheRead,
          cacheWrite: row.cacheWrite,
          reasoning: row.reasoning
        },
        cost: row.cost
      }))
    }));

  const entries = [...wmMap.values()].map((wm) => ({
    client: CLIENT_KEY,
    workspaceKey: wm.workspace,
    workspaceLabel: wm.workspaceLabel,
    model: wm.model,
    provider: wm.provider,
    input: wm.input,
    output: wm.output,
    cacheRead: wm.cacheRead,
    cacheWrite: wm.cacheWrite,
    reasoning: wm.reasoning,
    cost: wm.cost
  }));

  return { graphJson: { contributions }, modelsJson: { entries } };
}

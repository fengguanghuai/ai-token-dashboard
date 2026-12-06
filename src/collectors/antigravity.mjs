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
const CACHE_VERSION = 2;
const EVENT_HISTORY_DAYS = Number(process.env.TIME_USAGE_HISTORY_DAYS || Infinity);
const EVENT_CUTOFF_MS = Date.now() - EVENT_HISTORY_DAYS * 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const EXCLUDED_BRIDGE_RE = /(?:^|[\\/])magpie-agy-bridge(?:[\\/]|$)/i;

// Antigravity internal model IDs, orchestrator/worker routes, and placeholders
// aligned with upstream tokscale v3 (pricing/aliases.rs).
const ANTIGRAVITY_MODEL_ALIASES = {
  'model_placeholder_m26': 'claude-opus-4-6',
  'model_placeholder_m35': 'claude-sonnet-4-6',
  'model_placeholder_m36': 'gemini-3.1-pro',
  'model_placeholder_m37': 'gemini-3.1-pro',
  'model_placeholder_m16': 'gemini-3.1-pro',
  'model_placeholder_m18': 'gemini-3-flash-preview',
  'model_placeholder_m84': 'gemini-3-flash-preview',
  'model_placeholder_m47': 'gemini-3-flash-preview',
  'model_placeholder_m132': 'gemini-3.5-flash-high',
  'model_placeholder_m133': 'gemini-3.5-flash-high',
  'model_placeholder_m187': 'gemini-3.5-flash-extra-low',
  'model_placeholder_m20': 'gemini-3.5-flash-medium',
  'gemini-pro-default': 'gemini-3.1-pro',
  'gemini-pro-agent': 'gemini-3.1-pro',
  'gemini-3-flash-agent': 'gemini-3.5-flash-high',
  'gemini-3-flash-b': 'gemini-3.5-flash-high',
  'gemini-3.5-flash-low': 'gemini-3.5-flash-medium',
  'gemini-flash-worker-agy': 'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-g1-pro': 'gemini-4-argon',
  'gemini-pro-orchestrator-argon': 'gemini-4-argon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'model_placeholder_m669': 'gemini-4-hydrogen',
  'model_placeholder_m537': 'gemini-4-neon',
  'model_placeholder_m668': 'gemini-4-argon',
  'model_placeholder_m681': 'gemini-4-argon',
  'model_placeholder_m667': 'gemini-4-carbon',
  'model_placeholder_m532': 'gemini-4-neon',
  'model_placeholder_m533': 'gemini-4-neon',
  'model_placeholder_m534': 'gemini-4-neon',
  'model_placeholder_m535': 'gemini-4-neon',
  'model_placeholder_m525': 'gemini-4-hydrogen',
  'model_placeholder_m526': 'gemini-4-hydrogen',
  'model_placeholder_m527': 'gemini-4-hydrogen',
  'model_placeholder_m528': 'gemini-4-hydrogen',
  'model_placeholder_m427': 'gemini-4-carbon',
  'model_placeholder_m437': 'gemini-4-carbon',
  'model_placeholder_m438': 'gemini-4-carbon',
  'model_placeholder_m417': 'gemini-4-argon',
  'model_placeholder_m418': 'gemini-4-argon',
  'model_placeholder_m419': 'gemini-4-argon',
  'model_openai_gpt_oss_120b_medium': 'gpt-oss-120b-medium',
  'claude-opus-4-6-thinking': 'claude-opus-4-6'
};

const DISPLAY_LABEL_TO_MODEL_ID = {
  'Gemini 3.5 Flash (Low)': 'gemini-3.5-flash-extra-low',
  'Gemini 3.5 Flash (Medium)': 'gemini-3.5-flash-medium',
  'Gemini 3.5 Flash (High)': 'gemini-3.5-flash-high'
};

export function resolveAntigravityModelAlias(raw) {
  if (!raw) return raw;
  const trimmed = String(raw).trim();
  if (!trimmed) return trimmed;
  return ANTIGRAVITY_MODEL_ALIASES[trimmed.toLowerCase()] || trimmed;
}

function isRoutingLabel(model) {
  return typeof model === 'string' && model.trim().toLowerCase() === 'gemini-default';
}

function isExcludedBridgePath(filePath) {
  return typeof filePath === 'string' && EXCLUDED_BRIDGE_RE.test(filePath);
}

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
  let dirs;
  if (process.env.ANTIGRAVITY_DATA_DIR) {
    dirs = envPathList(process.env.ANTIGRAVITY_DATA_DIR, []).map(resolveConversationDir);
  } else {
    const configured = configuredPaths('antigravity', 'roots', []);
    if (configured.length > 0) {
      dirs = configured.map(resolveConversationDir);
    } else {
      const home = homedir();
      dirs = [...new Set(DEFAULT_ROOTS.map((rel) => join(home, rel, 'conversations')))];
    }
  }
  return dirs.filter((dir) => !isExcludedBridgePath(dir));
}

function collectDbFiles(dirs) {
  const seen = new Set();
  const files = [];
  for (const dir of dirs) {
    if (isExcludedBridgePath(dir) || !existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
      const full = join(dir, entry.name);
      if (isExcludedBridgePath(full)) continue;
      let canonical = full;
      try {
        canonical = realpathSync(full);
      } catch {
        // Keep full path if realpath fails
      }
      if (isExcludedBridgePath(canonical)) continue;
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
  if (!tsBuf) return null;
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
  return null;
}

/**
 * Read per-turn timestamps from the `steps` table (step_type = 15: PLANNER_RESPONSE).
 * In modern agy (1.1.18+), chatModel.#9 holds cache metadata rather than a turn timestamp;
 * matching steps.metadata by responseId (#9.#11) or generation index (#20.#3) restores
 * the true per-turn execution time for multi-day conversations.
 */
function readStepTimestamps(db) {
  const byResponseId = new Map();
  const byGenIdx = new Map();
  const hasStepsTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'")
    .get();
  if (!hasStepsTable) return { byResponseId, byGenIdx };

  let rows;
  try {
    rows = db
      .prepare('SELECT metadata FROM steps WHERE step_type = 15 AND metadata IS NOT NULL')
      .all();
  } catch {
    return { byResponseId, byGenIdx };
  }

  for (const row of rows) {
    if (!row?.metadata) continue;
    const fields = parseProtoFields(Buffer.from(row.metadata));
    const tsField = findField(fields, 1, 2);
    if (!tsField) continue;
    const tsMs = decodeTimestampMsg(tsField.value);
    if (tsMs === null || tsMs <= 0) continue;

    const meta9 = findField(fields, 9, 2);
    if (meta9) {
      const respId = findField(parseProtoFields(meta9.value), 11, 2)?.value?.toString('utf8')?.trim();
      if (respId) byResponseId.set(respId, tsMs);
    }

    const meta20 = findField(fields, 20, 2);
    if (meta20) {
      const genIdx = findField(parseProtoFields(meta20.value), 3, 0)?.value;
      if (genIdx !== undefined) {
        const idxNum = Number(genIdx);
        if (Number.isSafeInteger(idxNum) && idxNum >= 0) {
          byGenIdx.set(idxNum, tsMs);
        }
      }
    }
  }

  return { byResponseId, byGenIdx };
}

function buildSessionModels(parsedRows) {
  const byDisplayRaw = new Map();
  const distinct = new Set();
  const unresolvedLabels = [];

  for (const row of parsedRows) {
    const label = row.label;
    const model = row.responseModel;
    if (!model || isRoutingLabel(model)) {
      if (label) unresolvedLabels.push(label);
      continue;
    }

    const canon = resolveAntigravityModelAlias(model);
    distinct.add(canon);

    if (label) {
      if (!byDisplayRaw.has(label)) {
        byDisplayRaw.set(label, model);
      } else {
        const existing = byDisplayRaw.get(label);
        if (existing !== null && resolveAntigravityModelAlias(existing) !== canon) {
          byDisplayRaw.set(label, null);
        }
      }
    }
  }

  const byDisplay = new Map();
  for (const [label, model] of byDisplayRaw.entries()) {
    if (model !== null) byDisplay.set(label, model);
  }

  const everyLabelIdentified = unresolvedLabels.every((label) => byDisplay.has(label));
  const soleModel = distinct.size === 1 && everyLabelIdentified ? [...distinct][0] : null;
  return { byDisplay, soleModel };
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
    db = new DatabaseSync(filePath, { readOnly: true, timeout: 5000 });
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

    const stepTimestamps = readStepTimestamps(db);
    const fallbackTime = sessionCreatedAt || mtimeMs;
    const nowMs = Date.now();
    const rows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all();

    const parsedRows = [];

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

      const time =
        decodeGenTimestamp(tsField?.value, sessionCreatedAt, nowMs) ||
        (responseId && stepTimestamps.byResponseId.get(responseId)) ||
        stepTimestamps.byGenIdx.get(row.idx) ||
        fallbackTime;

      parsedRows.push({
        idx: row.idx,
        sessionId,
        workspace,
        responseModel,
        label,
        time,
        responseId,
        tokens: { input, output, cacheRead, cacheWrite, reasoning }
      });
    }

    const sessionModels = buildSessionModels(parsedRows);

    return parsedRows.map((item) => {
      const recovered = item.label
        ? sessionModels.byDisplay.get(item.label) || null
        : sessionModels.soleModel;
      const modelRaw =
        (item.responseModel && !isRoutingLabel(item.responseModel) ? item.responseModel : null) ||
        recovered ||
        (item.label && DISPLAY_LABEL_TO_MODEL_ID[item.label]) ||
        item.responseModel ||
        'unknown';
      const model = resolveAntigravityModelAlias(modelRaw);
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
    const records = await cachedParse(
      CLIENT_KEY,
      CACHE_VERSION,
      filePath,
      parseAntigravityDb,
      [`${filePath}-wal`, `${filePath}-shm`]
    );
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

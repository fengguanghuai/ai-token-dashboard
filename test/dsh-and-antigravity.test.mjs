import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect as collectDsh, isSessionFilename, parseSessionFile, sessionGeneration } from '../src/collectors/dsh.mjs';
import { collect as collectAntigravity, parseAntigravityDb, resolveAntigravityModelAlias } from '../src/collectors/antigravity.mjs';
import { localDateFromTimestamp, tokenTotal } from '../src/collectors/utils.mjs';

function encodeVarint(val) {
  let v = BigInt(val);
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}

function encodeFieldVarint(fieldNo, val) {
  return Buffer.concat([encodeVarint((BigInt(fieldNo) << 3n) | 0n), encodeVarint(val)]);
}

function encodeFieldBytes(fieldNo, buf) {
  const payload = typeof buf === 'string' ? Buffer.from(buf, 'utf8') : buf;
  return Buffer.concat([
    encodeVarint((BigInt(fieldNo) << 3n) | 2n),
    encodeVarint(payload.length),
    payload
  ]);
}

test('DSH sessionGeneration picks newest generation per directory without double-counting', async () => {
  assert.equal(sessionGeneration('session.jsonl'), 0);
  assert.equal(sessionGeneration('session.v4.jsonl.zstd'), 4);
  assert.equal(sessionGeneration('session.lock'), null);
  assert.equal(isSessionFilename('session.v12.jsonl'), true);
  assert.equal(isSessionFilename('notes.jsonl'), false);

  const root = mkdtempSync(join(tmpdir(), 'dsh-gen-test-'));
  const prevDshHome = process.env.DSH_HOME;
  const prevDshSessions = process.env.DSH_SESSIONS;
  try {
    const sessionDir = join(root, 'sessions', '--tmp-proj--', 'session-abc');
    mkdirSync(sessionDir, { recursive: true });
    const v3 = [
      JSON.stringify({ type: 'session', id: 'session-abc', createdAt: 1795000000000, cwd: '/tmp/proj' }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: 1795000001000, data: { turn: 1, step: 1, message: { id: 'm1', source: { provider: 'deepseek', model: 'deepseek-chat' } }, usage: { inputTokens: 100, outputTokens: 20 } } })
    ].join('\n') + '\n';
    const v4 = [
      JSON.stringify({ type: 'session', id: 'session-abc', createdAt: 1795000000000, cwd: '/tmp/proj' }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: 1795000002000, data: { turn: 1, step: 1, message: { id: 'm1-v4', source: { provider: 'deepseek', model: 'deepseek-chat' } }, usage: { inputTokens: 150, outputTokens: 30 } } })
    ].join('\n') + '\n';
    writeFileSync(join(sessionDir, 'session.v3.jsonl'), v3);
    writeFileSync(join(sessionDir, 'session.v4.jsonl'), v4);

    process.env.DSH_HOME = root;
    delete process.env.DSH_SESSIONS;
    const result = await collectDsh(null);
    assert.equal(result.eventsJson.events.length, 1);
    assert.equal(result.eventsJson.events[0].tokens.input, 150);
    assert.equal(result.eventsJson.events[0].tokens.output, 30);
  } finally {
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    if (prevDshSessions === undefined) delete process.env.DSH_SESSIONS;
    else process.env.DSH_SESSIONS = prevDshSessions;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity parser decodes SQLite gen_metadata, propagates model, and avoids double-counting reasoning', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-test-'));
  const prevEnv = process.env.ANTIGRAVITY_DATA_DIR;
  try {
    const convDir = join(root, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'conv-123.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);

    const createdSec = Math.floor((Date.now() - 3600_000) / 1000);
    const trajBlob = Buffer.concat([
      encodeFieldBytes(1, encodeFieldBytes(1, 'file:///Users/test/repo')),
      encodeFieldBytes(2, encodeFieldVarint(1, createdSec))
    ]);
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', trajBlob);

    const turn1Ts = Buffer.concat([encodeFieldBytes(4, encodeFieldVarint(1, createdSec + 60))]);
    const turn1Usage = Buffer.concat([
      encodeFieldVarint(2, 1000), // input
      encodeFieldVarint(3, 300),  // total output = 200 reasoning + 100 response
      encodeFieldVarint(4, 50),   // cacheWrite
      encodeFieldVarint(5, 400),  // cacheRead
      encodeFieldVarint(9, 200),  // reasoning
      encodeFieldVarint(10, 100), // response output
      encodeFieldBytes(11, 'resp-1')
    ]);
    const turn1Chat = Buffer.concat([
      encodeFieldBytes(19, 'gemini-4-hydrogen'),
      encodeFieldBytes(21, 'Gemini 4 Hydrogen (Medium)'),
      encodeFieldBytes(9, turn1Ts),
      encodeFieldBytes(4, turn1Usage)
    ]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, encodeFieldBytes(1, turn1Chat));

    // Turn 2: omits #19 responseModel (propagated via #21 label) and uses agy 1.1.18 #9.#10 8-byte ns timestamp
    const turn2Ns = Buffer.alloc(8);
    turn2Ns.writeBigUInt64LE(BigInt(createdSec + 120) * 1_000_000_000n, 0);
    const turn2Ts = Buffer.concat([encodeFieldVarint(2, 0xffffffffffffffffn), encodeFieldBytes(10, turn2Ns)]);
    const turn2Usage = Buffer.concat([
      encodeFieldVarint(2, 500),
      encodeFieldVarint(3, 120),
      encodeFieldVarint(9, 40),
      encodeFieldVarint(10, 80),
      encodeFieldBytes(11, 'resp-2')
    ]);
    const turn2Chat = Buffer.concat([
      encodeFieldBytes(21, 'Gemini 4 Hydrogen (Medium)'),
      encodeFieldBytes(9, turn2Ts),
      encodeFieldBytes(4, turn2Usage)
    ]);
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, encodeFieldBytes(1, turn2Chat));
    db.close();

    const parsed = parseAntigravityDb(dbPath);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].workspace, '/Users/test/repo');
    assert.equal(parsed[0].model, 'gemini-4-hydrogen');
    assert.equal(parsed[1].model, 'gemini-4-hydrogen');
    assert.equal(parsed[1].time, (createdSec + 120) * 1000);
    assert.equal(tokenTotal(parsed[0].tokens, 'antigravity'), 1000 + 100 + 400 + 50 + 200);

    process.env.ANTIGRAVITY_DATA_DIR = root;
    const collected = await collectAntigravity(null);
    assert.equal(collected.eventsJson.events.length, 2);
    assert.equal(collected.modelsJson.entries[0].workspaceLabel, 'repo');
  } finally {
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
    else process.env.ANTIGRAVITY_DATA_DIR = prevEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity collector invalidates parse cache when SQLite WAL grows without main .db changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-wal-test-'));
  const prevEnv = process.env.ANTIGRAVITY_DATA_DIR;
  let db;
  try {
    const convDir = join(root, 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, 'wal-conv.db');
    db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    `);

    const createdSec = Math.floor((Date.now() - 3600_000) / 1000);
    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      Buffer.concat([
        encodeFieldBytes(1, encodeFieldBytes(1, 'file:///Users/test/wal-repo')),
        encodeFieldBytes(2, encodeFieldVarint(1, createdSec))
      ])
    );

    const makeGen = (respId, inputTokens, tsSec) => encodeFieldBytes(
      1,
      Buffer.concat([
        encodeFieldBytes(19, 'gemini-4-neon'),
        encodeFieldBytes(21, 'Gemini 4 Neon (Medium)'),
        encodeFieldBytes(9, encodeFieldBytes(4, encodeFieldVarint(1, tsSec))),
        encodeFieldBytes(
          4,
          Buffer.concat([
            encodeFieldVarint(2, inputTokens),
            encodeFieldVarint(3, 100),
            encodeFieldVarint(10, 100),
            encodeFieldBytes(11, respId)
          ])
        )
      ])
    );

    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(0, makeGen('wal-resp-1', 1000, createdSec + 60));

    process.env.ANTIGRAVITY_DATA_DIR = root;
    const first = await collectAntigravity(null);
    assert.equal(first.eventsJson.events.length, 1);

    // Append second turn into WAL while keeping main .db uncheckpointed
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(1, makeGen('wal-resp-2', 2000, createdSec + 120));
    const second = await collectAntigravity(null);
    assert.equal(second.eventsJson.events.length, 2, 'WAL write must invalidate Antigravity parse cache');

    // Checkpoint and truncate WAL
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const third = await collectAntigravity(null);
    assert.equal(third.eventsJson.events.length, 2);
  } finally {
    try { db?.close(); } catch {}
    if (prevEnv === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
    else process.env.ANTIGRAVITY_DATA_DIR = prevEnv;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity backfills cross-day timestamps from steps table and resolves Gemini 4 aliases', () => {
  assert.equal(resolveAntigravityModelAlias('gemini-pro-orchestrator-neon'), 'gemini-4-neon');
  assert.equal(resolveAntigravityModelAlias('gemini-flash-worker-agy'), 'gemini-4-hydrogen');
  assert.equal(resolveAntigravityModelAlias('gemini-pro-orchestrator-argon'), 'gemini-4-argon');
  assert.equal(resolveAntigravityModelAlias('gemini-pro-orchestrator-g1-pro'), 'gemini-4-argon');
  assert.equal(resolveAntigravityModelAlias('gemini-pro-orchestrator'), 'gemini-4-carbon');
  assert.equal(resolveAntigravityModelAlias('MODEL_PLACEHOLDER_M537'), 'gemini-4-neon');
  assert.equal(resolveAntigravityModelAlias('MODEL_PLACEHOLDER_M669'), 'gemini-4-hydrogen');
  assert.equal(resolveAntigravityModelAlias('MODEL_PLACEHOLDER_M26'), 'claude-opus-4-6');

  const root = mkdtempSync(join(tmpdir(), 'agy-steps-ts-'));
  try {
    const dbPath = join(root, 'c71ccfa1-fixture.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER NOT NULL DEFAULT 0, metadata BLOB);
    `);

    const day1Sec = Math.floor(Date.UTC(2026, 11, 4, 10, 41, 5) / 1000);
    const day3Sec = Math.floor(Date.UTC(2026, 11, 6, 1, 30, 0) / 1000); // 2026-12-06 UTC (and +08:00)

    db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run(
      'main',
      Buffer.concat([
        encodeFieldBytes(1, encodeFieldBytes(1, 'file:///Users/test/orca')),
        encodeFieldBytes(2, encodeFieldVarint(1, day1Sec))
      ])
    );

    // Modern agy #9 carries -1 sentinel and non-timestamp opaque cache bytes in #10
    const opaqueGen9 = Buffer.concat([
      encodeFieldVarint(2, 0xffffffffffffffffn),
      encodeFieldBytes(10, Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))
    ]);

    const makeUsage = (input, respId) => {
      const parts = [
        encodeFieldVarint(2, input),
        encodeFieldVarint(3, 100),
        encodeFieldVarint(10, 100)
      ];
      if (respId) parts.push(encodeFieldBytes(11, respId));
      return Buffer.concat(parts);
    };

    // Row 0: missing #19, recovered from later Row 1 via shared label; timestamp from steps by responseId (day 1)
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      0,
      encodeFieldBytes(
        1,
        Buffer.concat([
          encodeFieldBytes(21, 'Orchestrator (Neon)'),
          encodeFieldBytes(9, opaqueGen9),
          encodeFieldBytes(4, makeUsage(100, 'resp-day1'))
        ])
      )
    );
    // Row 1: orchestrator-neon, timestamp from steps by responseId (day 3: 2026-12-06)
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      1,
      encodeFieldBytes(
        1,
        Buffer.concat([
          encodeFieldBytes(19, 'gemini-pro-orchestrator-neon'),
          encodeFieldBytes(21, 'Orchestrator (Neon)'),
          encodeFieldBytes(9, opaqueGen9),
          encodeFieldBytes(4, makeUsage(200, 'resp-day3'))
        ])
      )
    );
    // Row 2: flash-worker-agy without responseId, timestamp from steps by gen_idx (#20.#3) (day 3: 2026-12-06)
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      2,
      encodeFieldBytes(
        1,
        Buffer.concat([
          encodeFieldBytes(19, 'gemini-flash-worker-agy'),
          encodeFieldBytes(21, 'Gemini 4 Hydrogen (Orchestrator)'),
          encodeFieldBytes(9, opaqueGen9),
          encodeFieldBytes(4, makeUsage(300, null))
        ])
      )
    );

    const makeStepMeta = (tsSec, respId, genIdx) => {
      const parts = [encodeFieldBytes(1, encodeFieldVarint(1, tsSec))];
      if (respId) parts.push(encodeFieldBytes(9, encodeFieldBytes(11, respId)));
      if (genIdx != null) parts.push(encodeFieldBytes(20, encodeFieldVarint(3, genIdx)));
      return Buffer.concat(parts);
    };
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(1, 15, makeStepMeta(day1Sec + 30, 'resp-day1', 0));
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(2, 15, makeStepMeta(day3Sec, 'resp-day3', 1));
    db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)').run(3, 15, makeStepMeta(day3Sec + 45, null, 2));
    db.close();

    const parsed = parseAntigravityDb(dbPath);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].model, 'gemini-4-neon');
    assert.equal(localDateFromTimestamp(parsed[0].time), '2026-12-04');
    assert.equal(parsed[1].model, 'gemini-4-neon');
    assert.equal(parsed[1].time, day3Sec * 1000);
    assert.equal(localDateFromTimestamp(parsed[1].time), '2026-12-06');
    assert.equal(parsed[2].model, 'gemini-4-hydrogen');
    assert.equal(parsed[2].time, (day3Sec + 45) * 1000);
    assert.equal(localDateFromTimestamp(parsed[2].time), '2026-12-06');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH supports assistant/attempt, retry-started, reasoning overlap, request/context, and session/end-seed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-compat-test-'));
  const prevDshSessions = process.env.DSH_SESSIONS;
  try {
    const dir = join(root, 'proj', 'sess-1');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'session.v4.jsonl');
    const t0 = Date.UTC(2026, 11, 5, 10, 0, 0);
    const lines = [
      { type: 'session', id: 'sess-1', cwd: '/tmp/proj', isSeeded: true },
      { type: 'assistant/message', seq: 1, time: t0, data: { turn: 0, step: 0, usage: { inputTokens: 999, outputTokens: 99 } } },
      { type: 'session/end-seed', seq: 2, time: t0 + 1000, data: { inherited: true } },
      { type: 'request/context', seq: 3, time: t0 + 2000, data: { provider: 'deepseek', model: 'deepseek-reasoner' } },
      // Failed attempt with usage inside data.stream
      {
        type: 'assistant/attempt',
        seq: 4,
        time: t0 + 3000,
        data: {
          turn: 1,
          step: 1,
          attemptId: 'att-1',
          stream: [
            { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 40, reasoningTokens: 15 } } },
            { type: 'chunk', chunk: { type: 'usage', usage: { inputTokens: 100, outputTokens: 60, reasoningTokens: 25 } } }
          ]
        }
      },
      { type: 'llm/retry-started', seq: 5, time: t0 + 4000, data: { turn: 1, step: 1 } },
      // Successful retry on the same (turn, step)
      {
        type: 'assistant/message',
        seq: 6,
        time: t0 + 5000,
        data: {
          turn: 1,
          step: 1,
          message: { id: 'msg-retry-ok', source: { provider: 'deepseek', model: 'deepseek-reasoner' } },
          usage: { inputTokens: 120, outputTokens: 80, reasoningTokens: 30, cacheReadTokens: 50 }
        }
      }
    ];
    writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

    const records = await parseSessionFile(file, 'sess-1');
    assert.equal(records.length, 2, 'seed must be excluded and both failed attempt and retried message kept');
    assert.deepEqual(records[0].tokens, { input: 100, output: 35, cacheRead: 0, cacheWrite: 0, reasoning: 25 });
    assert.deepEqual(records[1].tokens, { input: 120, output: 50, cacheRead: 50, cacheWrite: 0, reasoning: 30 });

    process.env.DSH_SESSIONS = root;
    const collected = await collectDsh(null);
    assert.equal(collected.eventsJson.events.length, 2);
  } finally {
    if (prevDshSessions === undefined) delete process.env.DSH_SESSIONS;
    else process.env.DSH_SESSIONS = prevDshSessions;
    rmSync(root, { recursive: true, force: true });
  }
});

test('Antigravity and DSH both exclude ~/.local/state/magpie-agy-bridge/ paths', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bridge-excl-'));
  const prevAgy = process.env.ANTIGRAVITY_DATA_DIR;
  const prevDsh = process.env.DSH_SESSIONS;
  try {
    const bridgeAgy = join(root, '.local', 'state', 'magpie-agy-bridge', 'accounts', 'acc1', '.gemini', 'antigravity-cli', 'conversations');
    const bridgeDsh = join(root, '.local', 'state', 'magpie-agy-bridge', 'sessions', 'proj', 's1');
    mkdirSync(bridgeAgy, { recursive: true });
    mkdirSync(bridgeDsh, { recursive: true });

    const db = new DatabaseSync(join(bridgeAgy, 'bridge.db'));
    db.exec('CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);');
    db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(
      0,
      encodeFieldBytes(1, Buffer.concat([encodeFieldBytes(19, 'gemini-4-neon'), encodeFieldBytes(4, encodeFieldVarint(2, 500))]))
    );
    db.close();

    writeFileSync(
      join(bridgeDsh, 'session.jsonl'),
      JSON.stringify({ type: 'session', id: 's1', cwd: '/tmp' }) + '\n' +
      JSON.stringify({ type: 'assistant/message', seq: 1, time: Date.now(), data: { turn: 1, step: 1, usage: { inputTokens: 500, outputTokens: 50 } } }) + '\n'
    );

    process.env.ANTIGRAVITY_DATA_DIR = bridgeAgy;
    process.env.DSH_SESSIONS = bridgeDsh;
    const agyRes = await collectAntigravity(null);
    const dshRes = await collectDsh(null);
    assert.equal(agyRes.eventsJson.events.length, 0, 'Antigravity must exclude magpie-agy-bridge');
    assert.equal(dshRes.eventsJson.events.length, 0, 'DSH must exclude magpie-agy-bridge');
  } finally {
    if (prevAgy === undefined) delete process.env.ANTIGRAVITY_DATA_DIR;
    else process.env.ANTIGRAVITY_DATA_DIR = prevAgy;
    if (prevDsh === undefined) delete process.env.DSH_SESSIONS;
    else process.env.DSH_SESSIONS = prevDsh;
    rmSync(root, { recursive: true, force: true });
  }
});

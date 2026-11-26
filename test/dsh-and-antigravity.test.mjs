import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { collect as collectDsh, isSessionFilename, sessionGeneration } from '../src/collectors/dsh.mjs';
import { collect as collectAntigravity, parseAntigravityDb } from '../src/collectors/antigravity.mjs';
import { tokenTotal } from '../src/collectors/utils.mjs';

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

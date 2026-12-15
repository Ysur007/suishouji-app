import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { Store } from '../server/store.js';
import type { Op } from '../server/types.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'suishouji-test-'));
}

const hlc = (ts: number, counter = 0) =>
  `${String(ts).padStart(16, '0')}-${String(counter).padStart(4, '0')}-test-device`;

function memoOp(id: string, entityId: string, ts: number, text = 'hello'): Op {
  return {
    id,
    entityId,
    clientId: 'test-device',
    hlc: hlc(ts),
    entity: 'memo',
    kind: 'put',
    data: { id: entityId, text, images: [], folderId: null, pinned: false, createdAt: ts, updatedAt: ts },
  };
}

describe('db.json 损坏处理', () => {
  test('文件不存在 = 首次启动空库', () => {
    const store = new Store(tempDir());
    assert.equal(store.userCount, 0);
    assert.equal(store.recordCount, 0);
  });

  test('JSON 损坏拒绝启动并保留坏文件，不静默重置', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'db.json'), '{"v":3,"users":{');
    assert.throws(() => new Store(dir), /数据文件损坏/);
    assert.equal(fs.existsSync(path.join(dir, 'db.json')), false);
    const kept = fs.readdirSync(dir).filter((n) => n.startsWith('db.json.corrupt-'));
    assert.equal(kept.length, 1);
    assert.match(fs.readFileSync(path.join(dir, kept[0]), 'utf8'), /"v":3/);
  });

  test('结构不正确（users 不是对象）同样拒绝启动', () => {
    const dir = tempDir();
    fs.writeFileSync(
      path.join(dir, 'db.json'),
      JSON.stringify({ v: 3, seq: 0, users: [], records: {}, tokens: {}, groups: {}, ops: [] }),
    );
    assert.throws(() => new Store(dir), /结构不正确/);
  });

  test('未知版本拒绝启动', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify({ v: 99, users: {}, records: {} }));
    assert.throws(() => new Store(dir), /未知的数据版本/);
  });
});

describe('落盘与备份轮转', () => {
  test('flush 写 db.json 并保留 .bak 与按天备份，旧按天备份只留 3 份', () => {
    const dir = tempDir();
    const store = new Store(dir);
    const reg = store.register('alice', 'secret1');
    assert.equal(reg.ok, true);
    assert.equal(store.flush(), true);
    assert.equal(fs.existsSync(path.join(dir, 'db.json')), true);

    // 预置 4 份旧按天备份，下一次写入应轮转到只剩最近 3 份（含今天）
    for (const day of ['2026-01-01', '2026-01-02', '2026-01-03', '2026-01-04']) {
      fs.writeFileSync(path.join(dir, `db.json.bak-${day}`), '{}');
    }
    const login = store.login('alice', 'secret1');
    assert.equal(login.ok, true);
    assert.equal(store.flush(), true);

    assert.equal(fs.existsSync(path.join(dir, 'db.json.bak')), true);
    const dailies = fs.readdirSync(dir).filter((n) => /^db\.json\.bak-\d{4}-\d{2}-\d{2}$/.test(n));
    assert.equal(dailies.length, 3);
    // .bak 是上一次写入前的内容：只有一个 token（注册那个），还没有登录的新 token
    const bak = JSON.parse(fs.readFileSync(path.join(dir, 'db.json.bak'), 'utf8'));
    assert.equal(Object.keys(bak.tokens).length, 1);
    const current = JSON.parse(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'));
    assert.equal(Object.keys(current.tokens).length, 2);
  });
});

describe('token 哈希存储与迁移', () => {
  test('新 token 落库只有哈希', () => {
    const dir = tempDir();
    const store = new Store(dir);
    const reg = store.register('bob', 'secret1');
    assert.equal(reg.ok, true);
    if (!reg.ok) return;
    store.flush();
    const raw = fs.readFileSync(path.join(dir, 'db.json'), 'utf8');
    assert.equal(raw.includes(reg.token), false);
    const expected = crypto.createHash('sha256').update(reg.token).digest('hex');
    assert.equal(raw.includes(expected), true);
    assert.equal(store.userByToken(reg.token)?.username, 'bob');
  });

  test('旧库明文 token 键迁移为哈希，会话不掉线', () => {
    const dir = tempDir();
    const plainToken = crypto.randomBytes(32).toString('hex');
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync('secret1', salt, 64).toString('hex');
    fs.writeFileSync(
      path.join(dir, 'db.json'),
      JSON.stringify({
        v: 3,
        seq: 0,
        minSeq: 0,
        users: { u_1: { id: 'u_1', username: 'carol', salt, hash, createdAt: 1 } },
        tokens: { [plainToken]: { userId: 'u_1', createdAt: 1 } },
        groups: {},
        records: {},
        ops: [],
      }),
    );
    const store = new Store(dir);
    assert.equal(store.userByToken(plainToken)?.username, 'carol');
    store.flush();
    const raw = fs.readFileSync(path.join(dir, 'db.json'), 'utf8');
    assert.equal(raw.includes(plainToken), false);
    // 重新加载后会话仍有效
    const reopened = new Store(dir);
    assert.equal(reopened.userByToken(plainToken)?.username, 'carol');
    // 改密码保留当前会话、作废其他会话（哈希键下同样成立）
    const login = reopened.login('carol', 'secret1');
    assert.equal(login.ok, true);
    if (!login.ok) return;
    const changed = reopened.changePassword('u_1', 'secret1', 'secret2', login.token);
    assert.equal(changed.ok, true);
    assert.equal(reopened.userByToken(plainToken), null);
    assert.equal(reopened.userByToken(login.token)?.username, 'carol');
  });
});

describe('Op 校验', () => {
  function setup() {
    const store = new Store(tempDir());
    const reg = store.register('dave', 'secret1');
    assert.equal(reg.ok, true);
    if (!reg.ok) throw new Error('register failed');
    return { store, userId: reg.user.id };
  }

  test('合法 Op 接受，重复与被覆盖的 ack 不拒绝', () => {
    const { store, userId } = setup();
    const now = Date.now();
    const first = store.applyManyDetailed([memoOp('op1', 'm1', now)], userId);
    assert.equal(first.accepted.length, 1);
    assert.deepEqual(first.ackIds, ['op1']);
    // 重复投递
    const dup = store.applyManyDetailed([memoOp('op1', 'm1', now)], userId);
    assert.equal(dup.accepted.length, 0);
    assert.deepEqual(dup.ackIds, ['op1']);
    assert.equal(dup.rejected.length, 0);
    // 旧 HLC 被覆盖
    const stale = store.applyManyDetailed([memoOp('op2', 'm1', now - 60_000, 'old')], userId);
    assert.equal(stale.accepted.length, 0);
    assert.deepEqual(stale.ackIds, ['op2']);
    assert.equal(store.allRecords(userId)[0].text, 'hello');
  });

  test('未来 HLC、未知实体、超长文本、坏格式逐条拒绝且不影响同批合法 Op', () => {
    const { store, userId } = setup();
    const now = Date.now();
    const future = memoOp('bad-future', 'm2', now + 60 * 60_000);
    const badEntity = { ...memoOp('bad-entity', 'm3', now), entity: 'evil' } as unknown as Op;
    const longText = memoOp('bad-text', 'm4', now, 'x'.repeat(100_001));
    const badHlc = { ...memoOp('bad-hlc', 'm5', now), hlc: 'not-a-hlc' };
    const good = memoOp('good', 'm6', now);
    const result = store.applyManyDetailed([future, badEntity, longText, badHlc, good], userId);
    assert.deepEqual(result.accepted.map((o) => o.id), ['good']);
    assert.deepEqual(
      result.rejected.map((r) => r.id),
      ['bad-future', 'bad-entity', 'bad-text', 'bad-hlc'],
    );
    assert.match(result.rejected[0].error, /HLC/);
    // 被拒的未来 Op 没有锁死记录：正常编辑随后能写进去
    const after = store.applyManyDetailed([memoOp('op-after', 'm2', now + 1000, '正常')], userId);
    assert.equal(after.accepted.length, 1);
  });

  test('单消息超过 500 条，尾部拒绝', () => {
    const { store, userId } = setup();
    const now = Date.now();
    const ops = Array.from({ length: 505 }, (_, i) => memoOp(`op-${i}`, `m-${i}`, now + i));
    const result = store.applyManyDetailed(ops, userId);
    assert.equal(result.accepted.length, 500);
    assert.equal(result.rejected.length, 5);
    assert.match(result.rejected[0].error, /500/);
  });

  test('无权空间的 Op 被拒绝', () => {
    const { store, userId } = setup();
    const op = { ...memoOp('op-x', 'm-x', Date.now()), spaceId: 'u:someone-else' };
    const result = store.applyManyDetailed([op], userId);
    assert.equal(result.accepted.length, 0);
    assert.equal(result.rejected.length, 1);
  });
});

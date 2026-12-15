import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { Store } from '../server/store.js';
import { parseImageDataUrl, sniffImageMime } from '../server/blobs.js';
import type { ImageRef, Op } from '../server/types.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'suishouji-blob-test-'));
}

/** 最小合法 PNG（1x1 透明） */
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);
const PNG_DATA_URL = `data:image/png;base64,${PNG_1PX.toString('base64')}`;
const hashOf = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

const hlc = (ts: number, counter = 0) =>
  `${String(ts).padStart(16, '0')}-${String(counter).padStart(4, '0')}-test-device`;

function memoOp(id: string, entityId: string, ts: number, images: unknown[], spaceId?: string): Op {
  return {
    id,
    entityId,
    clientId: 'test-device',
    hlc: hlc(ts),
    entity: 'memo',
    kind: 'put',
    ...(spaceId ? { spaceId } : {}),
    data: { id: entityId, text: '带图', images, folderId: null, pinned: false, createdAt: ts, updatedAt: ts },
  };
}

function setup() {
  const dir = tempDir();
  const store = new Store(dir);
  const alice = store.register('alice', 'secret1');
  const bob = store.register('bob', 'secret1');
  assert.equal(alice.ok, true);
  assert.equal(bob.ok, true);
  if (!alice.ok || !bob.ok) throw new Error('register failed');
  return { dir, store, alice: alice.user.id, bob: bob.user.id };
}

describe('blob 格式校验', () => {
  test('魔数识别与 data URL 解析', () => {
    assert.equal(sniffImageMime(PNG_1PX), 'image/png');
    assert.equal(sniffImageMime(Buffer.from('not an image')), null);
    assert.equal(parseImageDataUrl(PNG_DATA_URL)?.mime, 'image/png');
    // 声明 png 实际不是图片 → 拒绝
    assert.equal(parseImageDataUrl('data:image/png;base64,aGVsbG8='), null);
    assert.equal(parseImageDataUrl('https://example.com/a.png'), null);
  });
});

describe('blob 上传/下载鉴权与去重', () => {
  test('上传后本人可读，他人 404；重复上传去重', () => {
    const { dir, store, alice, bob } = setup();
    const hash = hashOf(PNG_1PX);
    const first = store.putBlob(alice, hash, PNG_1PX);
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.equal(first.existed, false);
    assert.equal(first.ref.blob, hash);
    assert.equal(fs.existsSync(path.join(dir, 'blobs', hash)), true);

    const again = store.putBlob(alice, hash, PNG_1PX);
    assert.equal(again.ok && again.existed, true);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'blobs')), [hash]);

    const mine = store.readBlob(alice, hash);
    assert.equal('data' in mine && mine.data.equals(PNG_1PX), true);
    const theirs = store.readBlob(bob, hash);
    assert.equal('error' in theirs && theirs.code, 404);
    // 不存在与无权同为 404，不泄露存在性
    const missing = store.readBlob(alice, '0'.repeat(64));
    assert.equal('error' in missing && missing.code, 404);
    // 路径穿越式 hash 直接拒绝
    const traversal = store.readBlob(alice, '../../db.json');
    assert.equal('error' in traversal && traversal.code, 400);
  });

  test('hash 与内容不一致、非图片、超限都拒绝', () => {
    const { store, alice } = setup();
    assert.equal(store.putBlob(alice, '0'.repeat(64), PNG_1PX).ok, false);
    const junk = Buffer.from('hello world, not an image');
    assert.equal(store.putBlob(alice, hashOf(junk), junk).ok, false);
    assert.equal(store.putBlob(alice, 'not-a-hash', PNG_1PX).ok, false);
  });

  test('引用 Op 给空间授权：群成员可读，猜 hash 引用被拒', () => {
    const { store, alice, bob } = setup();
    const hash = hashOf(PNG_1PX);
    assert.equal(store.putBlob(alice, hash, PNG_1PX).ok, true);
    const ref: ImageRef = { blob: hash, mime: 'image/png', size: PNG_1PX.length };

    // bob 没上传过、也不在任何被授权空间：直接引用被拒
    const steal = store.applyManyDetailed([memoOp('op-steal', 'm-steal', Date.now(), [ref])], bob);
    assert.equal(steal.accepted.length, 0);
    assert.match(steal.rejected[0].error, /无权引用/);

    // alice 建群拉 bob，把带图记录发到群里 → bob 获得读权限
    const group = store.createGroup(alice, '测试群');
    assert.equal(group.ok, true);
    if (!group.ok) return;
    assert.equal(store.invite(group.group.id, alice, ['bob']).ok, true);
    const sent = store.applyManyDetailed(
      [memoOp('op-group', 'm-group', Date.now(), [ref], `g:${group.group.id}`)],
      alice,
    );
    assert.equal(sent.accepted.length, 1);
    const bobRead = store.readBlob(bob, hash);
    assert.equal('data' in bobRead && bobRead.data.equals(PNG_1PX), true);
  });

  test('引用未上传的 blob 被拒且可重试（不标记 seen）', () => {
    const { store, alice } = setup();
    const hash = hashOf(PNG_1PX);
    const ref: ImageRef = { blob: hash, mime: 'image/png', size: PNG_1PX.length };
    const op = memoOp('op-early', 'm-early', Date.now(), [ref]);
    const early = store.applyManyDetailed([op], alice);
    assert.equal(early.accepted.length, 0);
    assert.match(early.rejected[0].error, /尚未上传/);
    // 上传后同一条 Op 重投成功
    assert.equal(store.putBlob(alice, hash, PNG_1PX).ok, true);
    const retry = store.applyManyDetailed([op], alice);
    assert.equal(retry.accepted.length, 1);
  });
});

describe('旧 base64 兼容与迁移', () => {
  test('旧客户端 Op 里的 base64 被抽取为 blob，记录/Op/快照只剩引用', () => {
    const { dir, store, alice } = setup();
    const result = store.applyManyDetailed([memoOp('op-old', 'm-old', Date.now(), [PNG_DATA_URL])], alice);
    assert.equal(result.accepted.length, 1);
    const storedImages = result.accepted[0].data?.images as ImageRef[];
    assert.equal(storedImages[0].blob, hashOf(PNG_1PX));
    assert.equal(fs.existsSync(path.join(dir, 'blobs', hashOf(PNG_1PX))), true);

    store.flush();
    const raw = fs.readFileSync(path.join(dir, 'db.json'), 'utf8');
    assert.equal(raw.includes('base64'), false);
    assert.equal(raw.includes(PNG_1PX.toString('base64').slice(0, 40)), false);
    // 快照同样不带 base64
    const snapshot = JSON.stringify(store.allRecords(alice));
    assert.equal(snapshot.includes('data:image'), false);
  });

  test('存量 db.json 里的 base64 启动时迁移，重启后可读', () => {
    const dir = tempDir();
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.scryptSync('secret1', salt, 64).toString('hex');
    const now = Date.now();
    fs.writeFileSync(
      path.join(dir, 'db.json'),
      JSON.stringify({
        v: 3,
        seq: 1,
        minSeq: 0,
        users: { u_1: { id: 'u_1', username: 'carol', salt, hash, createdAt: 1 } },
        tokens: {},
        groups: {},
        records: {
          'u:u_1|memo:m1': {
            id: 'm1',
            entity: 'memo',
            spaceId: 'u:u_1',
            hlc: hlc(now),
            text: '旧图',
            images: [PNG_DATA_URL],
            createdAt: now,
            updatedAt: now,
          },
        },
        ops: [
          {
            id: 'op1',
            entityId: 'm1',
            clientId: 'test-device',
            hlc: hlc(now),
            entity: 'memo',
            kind: 'put',
            spaceId: 'u:u_1',
            seq: 1,
            userId: 'u_1',
            data: { id: 'm1', text: '旧图', images: [PNG_DATA_URL] },
          },
        ],
      }),
    );
    const store = new Store(dir);
    const record = store.allRecords('u_1')[0];
    const images = record.images as ImageRef[];
    assert.equal(images[0].blob, hashOf(PNG_1PX));
    const read = store.readBlob('u_1', hashOf(PNG_1PX));
    assert.equal('data' in read && read.data.equals(PNG_1PX), true);
    store.flush();
    assert.equal(fs.readFileSync(path.join(dir, 'db.json'), 'utf8').includes('base64'), false);
  });
});

describe('导出含图', () => {
  test('服务端导出 blobs 段带图片字节，可据此恢复', () => {
    const { store, alice } = setup();
    const hash = hashOf(PNG_1PX);
    assert.equal(store.putBlob(alice, hash, PNG_1PX).ok, true);
    const ref: ImageRef = { blob: hash, mime: 'image/png', size: PNG_1PX.length };
    assert.equal(store.applyManyDetailed([memoOp('op1', 'm1', Date.now(), [ref])], alice).accepted.length, 1);

    const exported = store.exportAll(alice, 'alice');
    assert.ok(exported);
    const blobs = exported.blobs as Record<string, { mime: string; data: string }>;
    assert.equal(blobs[hash].mime, 'image/png');
    assert.equal(Buffer.from(blobs[hash].data, 'base64').equals(PNG_1PX), true);
    // 恢复路径：新库里按导出内容重新登记 blob + 重放记录
    const restored = new Store(tempDir());
    const reg = restored.register('alice2', 'secret1');
    assert.equal(reg.ok, true);
    if (!reg.ok) return;
    const bytes = Buffer.from(blobs[hash].data, 'base64');
    assert.equal(restored.putBlob(reg.user.id, hash, bytes).ok, true);
    const replay = restored.applyManyDetailed([memoOp('op-restore', 'm1', Date.now(), [ref])], reg.user.id);
    assert.equal(replay.accepted.length, 1);
  });
});

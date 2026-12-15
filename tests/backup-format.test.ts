import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { buildManifest, planImport, validateBackup } from '../src/lib/backup-format';

const hlc = (ts: number) => `${String(ts).padStart(16, '0')}-0000-dev1`;
const imgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const imgHash = createHash('sha256').update(imgBytes).digest('hex');

async function makeBackup() {
  const records = [
    { id: 'm1', entity: 'memo', text: '你好', hlc: hlc(1000), images: [{ blob: imgHash, mime: 'image/jpeg', size: imgBytes.length }] },
    { id: 'f1', entity: 'folder', name: '文件夹', hlc: hlc(1000) },
  ];
  const blobs = { [imgHash]: { mime: 'image/jpeg', size: imgBytes.length, data: imgBytes.toString('base64') } };
  const manifest = await buildManifest({ records, blobs, groups: [] }, '2026-12-15T00:00:00.000Z', []);
  return { version: 2, exportedAt: manifest.exportedAt, records, blobs, manifest };
}

test('新备份校验通过并给出预览计数', async () => {
  const backup = await makeBackup();
  const r = await validateBackup(backup, new Map());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.preview.total, 2);
  assert.equal(r.preview.images, 1);
  assert.equal(r.preview.added, 2);
  assert.equal(r.preview.legacy, false);
});

test('校验和被篡改整份拒绝', async () => {
  const backup = await makeBackup();
  backup.records[0].text = '被改过';
  const r = await validateBackup(backup, new Map());
  assert.equal(r.ok, false);
  if (!r.ok) assert.match(r.error, /校验和不符/);
});

test('图片 hash 不符：新格式拒绝，旧格式跳过坏图', async () => {
  const backup = await makeBackup();
  backup.blobs[imgHash].data = Buffer.from('nope').toString('base64');
  // 重算清单让校验和通过，单独暴露图片 hash 问题
  backup.manifest = await buildManifest(backup, backup.exportedAt, []);
  const strict = await validateBackup(backup, new Map());
  assert.equal(strict.ok, false);

  const legacy = { version: 1, records: backup.records, blobs: backup.blobs };
  const r = await validateBackup(legacy, new Map());
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.preview.legacy, true);
  assert.deepEqual(r.preview.badBlobs, [imgHash]);
  assert.deepEqual(r.preview.missingBlobs, [imgHash]);
});

test('旧格式备份（无清单、内嵌 base64）可导入', async () => {
  const legacy = {
    version: 1,
    records: [{ id: 'old1', entity: 'memo', text: '旧记录', images: ['data:image/jpeg;base64,/9j/'] }],
  };
  const r = await validateBackup(legacy, new Map());
  assert.equal(r.ok, true);
  if (r.ok) assert.equal(r.preview.added, 1);
});

test('重复导入幂等：同 HLC 全跳过，更新的 HLC 才更新', () => {
  const records = [
    { id: 'm1', entity: 'memo', hlc: hlc(1000) },
    { id: 'm2', entity: 'memo', hlc: hlc(2000) },
    { id: 'm3', entity: 'memo', hlc: hlc(500) },
  ];
  const existing = new Map([['m1', hlc(1000)], ['m2', hlc(1000)], ['m3', hlc(1000)]]);
  const plan = planImport(records, existing);
  assert.equal(plan.added, 0);
  assert.equal(plan.updated, 1);
  assert.equal(plan.skipped, 2);
  // 第二次导入同一份：更新过的 m2 本机 HLC 已推进，全部跳过
  const again = planImport(records, new Map([['m1', hlc(1000)], ['m2', hlc(3000)], ['m3', hlc(1000)]]));
  assert.equal(again.accepted.length, 0);
  assert.equal(again.skipped, 3);
});

test('结构损坏与未知版本拒绝', async () => {
  assert.equal((await validateBackup({ records: [{ entity: 'memo' }] }, new Map())).ok, false);
  assert.equal((await validateBackup({ records: 'x' }, new Map())).ok, false);
  const backup = await makeBackup();
  (backup.manifest as { formatVersion: number }).formatVersion = 99;
  assert.equal((await validateBackup(backup, new Map())).ok, false);
});

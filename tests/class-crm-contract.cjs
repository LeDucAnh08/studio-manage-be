const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.TS_NODE_PROJECT = path.join(__dirname, '../tsconfig.json');
require('ts-node/register/transpile-only');

const {
  CLASS_AFTER_SHOOT_STAGES,
  CLASS_NEXT_STAGE,
  CLASS_PIPELINE_STAGES,
  buildClassContractData,
  numberToVietnameseWords,
  resolveStageTransition,
} = require('../src/services/classCrm');

test('numberToVietnameseWords converts contract totals accurately', () => {
  assert.equal(numberToVietnameseWords(0), 'Không đồng');
  assert.equal(numberToVietnameseWords(500000), 'Năm trăm nghìn đồng');
  assert.equal(
    numberToVietnameseWords(17787000),
    'Mười bảy triệu bảy trăm tám mươi bảy nghìn đồng',
  );
  assert.equal(
    numberToVietnameseWords(1505000),
    'Một triệu năm trăm lẻ năm nghìn đồng',
  );
});

test('buildClassContractData computes package subtotal, extra services, crew size, and deposit balance', () => {
  const contract = buildClassContractData({
    classRecord: {
      className: 'Test',
      school: 'THCS Lê Lợi',
      contactAddress: 'Hà Nội',
      total: 33,
      totalMale: 19,
      totalFemale: 14,
      depositAmount: 500000,
      depositDate: '2026-12-08T00:00:00.000Z',
    },
    pkg: {
      _id: 'pkg-vip1',
      name: 'Vip 1',
      pricePerMember: 539000,
      duration: 'full_day',
      editingScope: 'full',
      deliveryDays: 14,
      studentsPerCrew: 15,
      costumes: [{ name: 'Cử nhân' }, { name: 'Áo dài' }],
      printGift: {
        enabled: true,
        quantity: 2,
        sizeName: '13x18cm',
        materialName: 'ép lụa',
        includeFrame: false,
        includeGlass: false,
      },
    },
    input: {
      shootDate: '2026-12-09',
      extraServices: [{ name: 'Flycam', quantity: 1, unitPrice: 500000, note: 'Toàn trường' }],
    },
    actorName: 'Lại Trần Hiếu',
  });

  assert.equal(contract.total, 33);
  assert.equal(contract.recommendedPhotographers, 3); // ceil(33 / 15) = 3
  assert.equal(contract.packageSubtotal, 33 * 539000);
  assert.equal(contract.extraServicesTotal, 500000);
  assert.equal(contract.totalAmount, 33 * 539000 + 500000);
  assert.equal(contract.depositAmount, 500000);
  assert.equal(contract.remainingAmount, 33 * 539000);
  assert.match(contract.printGiftSummary || '', /2 ảnh in ép lụa size 13x18cm/);
  assert.equal(CLASS_PIPELINE_STAGES.length, 10);
  assert.equal(CLASS_NEXT_STAGE.contacted, 'deposited');
});

test('resolveStageTransition auto-advances deposited->not_shot, shot->printing_pending, and replaces lost with deposit_cancelled', () => {
  // Deposited auto-advances to Chưa chụp
  const afterDeposit = resolveStageTransition({
    fromStage: 'contacted',
    requestedStage: 'deposited',
    isOverride: false,
    note: 'Đã nhận cọc',
  });
  assert.equal(afterDeposit.finalStage, 'not_shot');
  assert.equal(afterDeposit.autoNextFrom, 'deposited');

  // Shot auto-advances to Chưa trả ảnh in
  const afterShot = resolveStageTransition({
    fromStage: 'not_shot',
    requestedStage: 'shot',
    isOverride: false,
    note: 'Đã chụp xong',
  });
  assert.equal(afterShot.finalStage, 'printing_pending');
  assert.equal(afterShot.autoNextFrom, 'shot');

  // Pre-deposit allows lost, rejects deposit_cancelled
  assert.equal(
    resolveStageTransition({
      fromStage: 'contacting',
      requestedStage: 'lost',
      isOverride: false,
      note: '',
    }).finalStage,
    'lost',
  );
  assert.throws(() =>
    resolveStageTransition({
      fromStage: 'contacted',
      requestedStage: 'deposit_cancelled',
      isOverride: false,
      note: 'Huỷ',
    }),
  );

  // Post-deposit before shoot allows deposit_cancelled, rejects lost
  assert.equal(
    resolveStageTransition({
      fromStage: 'not_shot',
      requestedStage: 'deposit_cancelled',
      isOverride: false,
      note: 'Lớp xin huỷ lịch đã cọc',
    }).finalStage,
    'deposit_cancelled',
  );
  assert.throws(() =>
    resolveStageTransition({
      fromStage: 'not_shot',
      requestedStage: 'lost',
      isOverride: false,
      note: 'Không chốt',
    }),
  );

  // At or after shoot rejects deposit_cancelled (both normal & override)
  for (const stage of ['shot', 'printing_pending', 'completed']) {
    assert.throws(() =>
      resolveStageTransition({
        fromStage: stage,
        requestedStage: 'deposit_cancelled',
        isOverride: false,
        note: 'Huỷ cọc sau chụp',
      }),
    );
    assert.throws(() =>
      resolveStageTransition({
        fromStage: stage,
        requestedStage: 'deposit_cancelled',
        isOverride: true,
        note: 'Override huỷ cọc sau chụp',
      }),
    );
  }

  assert.equal(CLASS_AFTER_SHOOT_STAGES.has('shot'), true);
  assert.equal(CLASS_AFTER_SHOOT_STAGES.has('printing_pending'), true);
  assert.equal(CLASS_AFTER_SHOOT_STAGES.has('completed'), true);
  assert.equal(CLASS_AFTER_SHOOT_STAGES.has('not_shot'), false);
  assert.equal(CLASS_AFTER_SHOOT_STAGES.has('deposited'), false);
  assert.equal(CLASS_AFTER_SHOOT_STAGES.has('deposit_cancelled'), false);
});

test('yearbookClass jumps web-deposited class straight to not_shot and defaults assigned_sale_id to superadmin', async () => {
  const { yearbookClass } = require('../src/mysql/yearbookRoster');
  const inserted = [];
  const updated = [];
  const fakeUnit = {
    one: async (sql) => {
      if (sql.includes('FROM payments')) {
        return { net: 1500000, last_at: new Date('2026-12-08T10:00:00.000Z') };
      }
      if (sql.includes('FROM users WHERE username=?')) {
        return { id: '1', name: 'Super Admin', username: 'superadmin' };
      }
      if (sql.includes('FROM studentYearbook')) {
        return { total: 35, total_male: 17, total_female: 18 };
      }
      return null;
    },
    insert: async (table, data) => {
      inserted.push({ table, data });
      return '99';
    },
    update: async (table, key, id, data) => {
      updated.push({ table, key, id, data });
    },
    execute: async () => 1,
    external: async (_t, id) => `ext-${id}`,
  };
  const row = {
    id: '501',
    class_id: null,
    class_name: '12A1 Web',
    school: 'THPT Chu Văn An',
    contact_name: 'Minh',
    phone: '0901234567',
    location: 'Hà Nội',
    note: 'Đặt trên web',
    package_id: '7',
    packageSnapshot: { name: 'Vip 1' },
    agreement_snapshot: '{"packageId":"pkg-vip1"}',
    client_id: '42',
    requested_start_at: new Date('2026-12-20T00:00:00.000Z'),
  };

  const classId = await yearbookClass(fakeUnit, row);
  assert.equal(classId, '99');
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0].table, 'classYearbook');
  assert.equal(inserted[0].data.pipeline_stage, 'not_shot');
  assert.equal(inserted[0].data.assigned_sale_id, '1');
  assert.equal(inserted[0].data.selected_package_id, '7');
  assert.equal(inserted[0].data.deposit_amount, 1500000);
  const logs = JSON.parse(inserted[0].data.activity_logs);
  assert.equal(logs[0].toStage, 'not_shot');
  assert.ok(updated.some((u) => u.table === 'yearbook_orders' && u.data.class_id === '99'));
});

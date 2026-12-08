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

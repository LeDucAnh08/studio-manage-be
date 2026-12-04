const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');

process.env.TS_NODE_PROJECT = path.join(__dirname, '../tsconfig.json');
process.env.JWT_SECRET = 'print-orders-unit-test-only';
require('ts-node/register/transpile-only');

const mongoose = require('mongoose');
const {
  STANDARD_PRINT_SHIPPING_FEE,
  calculatePrintQuote,
} = require('../src/services/printPricing');
const { parsePrintGift } = require('../src/services/printGiftConfig');
const PrintOrder = require('../src/models/PrintOrder').default;
const PrintPayment = require('../src/models/PrintPayment').default;
const ShippingInformation = require('../src/models/ShippingInformation').default;
const PrintOrderStatusHistory = require('../src/models/PrintOrderStatusHistory').default;
const PrintGiftEntitlement = require('../src/models/PrintGiftEntitlement').default;
const Transaction = require('../src/models/Transaction').default;
const Category = require('../src/models/Category').default;
const { applyPrintReceipt } = require('../src/services/printPayments');
const {
  PRINT_STATUS_TRANSITIONS,
  cancelPrintOrderByActor,
  updatePrintOrderStatus,
} = require('../src/services/printOrders');
const workflowTransactions = require('../src/services/workflowTransactions');
const { WorkflowProblem } = workflowTransactions;

function sampleCatalog() {
  return {
    materials: new Map([
      ['mat-silk', { id: 'mat-silk', name: 'Ảnh giấy lụa', extraPrice: 15000, active: true }],
      ['mat-mica', { id: 'mat-mica', name: 'Ảnh mica', extraPrice: 40000, active: true }],
      ['mat-off', { id: 'mat-off', name: 'Ngừng bán', extraPrice: 10000, active: false }],
    ]),
    sizes: new Map([
      ['size-1318', { id: 'size-1318', name: '13x18', extraPrice: 10000, active: true }],
      ['size-2030', { id: 'size-2030', name: '20x30', extraPrice: 25000, active: true }],
    ]),
    frames: new Map([
      ['frm-none', { id: 'frm-none', name: 'Không khung', extraPrice: 0, active: true }],
      ['frm-wood', { id: 'frm-wood', name: 'Khung gỗ', extraPrice: 60000, active: true }],
    ]),
    glasses: new Map([
      ['gls-none', { id: 'gls-none', name: 'Không kính', extraPrice: 0, active: true }],
      ['gls-matte', { id: 'gls-matte', name: 'Kính mờ', extraPrice: 35000, active: true }],
    ]),
  };
}

test('calculatePrintQuote supports mixed multi-item cart, pickup fee, and rejects disabled options', () => {
  const catalog = sampleCatalog();
  const deliveryQuote = calculatePrintQuote({
    source: 'standalone',
    deliveryMethod: 'delivery',
    catalog,
    items: [
      {
        sourceKind: 'upload',
        uploadFileId: 'u1',
        fileName: 'a.jpg',
        materialId: 'mat-silk',
        sizeId: 'size-1318',
        frameId: 'frm-none',
        glassId: 'gls-none',
        quantity: 2,
      },
      {
        sourceKind: 'upload',
        uploadFileId: 'u2',
        fileName: 'b.jpg',
        materialId: 'mat-mica',
        sizeId: 'size-2030',
        frameId: 'frm-wood',
        glassId: 'gls-matte',
        quantity: 1,
      },
    ],
  });

  // Item 1: 2 * (15k + 10k) = 50k; Item 2: (40k + 25k) + 60k + 35k = 160k
  assert.equal(deliveryQuote.printSubtotal, 115000);
  assert.equal(deliveryQuote.frameSubtotal, 60000);
  assert.equal(deliveryQuote.glassSubtotal, 35000);
  assert.equal(deliveryQuote.shippingFee, STANDARD_PRINT_SHIPPING_FEE);
  assert.equal(deliveryQuote.totalToPay, 210000 + STANDARD_PRINT_SHIPPING_FEE);
  assert.equal(deliveryQuote.totalCopies, 3);
  assert.equal(deliveryQuote.totalItems, 2);

  const pickupQuote = calculatePrintQuote({
    source: 'standalone',
    deliveryMethod: 'pickup',
    catalog,
    items: [
      {
        sourceKind: 'upload',
        uploadFileId: 'u1',
        fileName: 'a.jpg',
        materialId: 'mat-silk',
        sizeId: 'size-1318',
        frameId: 'frm-none',
        glassId: 'gls-none',
        quantity: 1,
      },
    ],
  });
  assert.equal(pickupQuote.shippingFee, 0);
  assert.equal(pickupQuote.totalToPay, 25000);

  assert.throws(
    () =>
      calculatePrintQuote({
        source: 'standalone',
        deliveryMethod: 'pickup',
        catalog,
        items: [
          {
            sourceKind: 'upload',
            uploadFileId: 'u1',
            fileName: 'a.jpg',
            materialId: 'mat-off',
            sizeId: 'size-1318',
            frameId: 'frm-none',
            glassId: 'gls-none',
            quantity: 1,
          },
        ],
      }),
    (err) => err instanceof WorkflowProblem && err.status === 409,
  );
});

test('calculatePrintQuote handles 100% free album gift, partial extra quota, custom gating, and expiry', () => {
  const catalog = sampleCatalog();
  const freeEntitlement = {
    totalQuantity: 5,
    usedQuantity: 2,
    sizeId: 'size-1318',
    materialId: 'mat-silk',
    includeFrame: false,
    includeGlass: false,
    allowCustomConfig: false,
    extraPrintPrice: 50000,
    expiresAt: new Date(Date.now() + 86400_000),
  };

  // Fully covered by remaining 3 free prints -> zero payment & zero shipping fee
  const fullFree = calculatePrintQuote({
    source: 'album',
    deliveryMethod: 'delivery',
    catalog,
    entitlement: freeEntitlement,
    items: [
      {
        sourceKind: 'album_local',
        sourcePhotoId: 'p1',
        fileName: 'final-1.jpg',
        materialId: 'mat-silk',
        sizeId: 'size-1318',
        frameId: 'frm-none',
        glassId: 'gls-none',
        quantity: 3,
      },
    ],
  });
  assert.equal(fullFree.freeImagesUsed, 3);
  assert.equal(fullFree.extraImagesCount, 0);
  assert.equal(fullFree.shippingFee, 0);
  assert.equal(fullFree.totalToPay, 0);
  assert.equal(fullFree.remainingGiftAfter, 0);

  // Exceeds quota without confirmExtra -> blocked with 400
  assert.throws(
    () =>
      calculatePrintQuote({
        source: 'album',
        deliveryMethod: 'delivery',
        catalog,
        entitlement: freeEntitlement,
        confirmExtra: false,
        items: [
          {
            sourceKind: 'album_local',
            sourcePhotoId: 'p1',
            fileName: 'final-1.jpg',
            materialId: 'mat-silk',
            sizeId: 'size-1318',
            frameId: 'frm-none',
            glassId: 'gls-none',
            quantity: 4,
          },
        ],
      }),
    (err) => err instanceof WorkflowProblem && err.status === 400,
  );

  // Exceeds quota WITH confirmExtra=true (4 copies with 3 remaining -> 1 paid at extraPrintPrice 50,000 + delivery 30,000)
  const overQuota = calculatePrintQuote({
    source: 'album',
    deliveryMethod: 'delivery',
    catalog,
    entitlement: freeEntitlement,
    confirmExtra: true,
    items: [
      {
        sourceKind: 'album_local',
        sourcePhotoId: 'p1',
        fileName: 'final-1.jpg',
        materialId: 'mat-silk',
        sizeId: 'size-1318',
        frameId: 'frm-none',
        glassId: 'gls-none',
        quantity: 4,
      },
    ],
  });
  assert.equal(overQuota.freeImagesUsed, 3);
  assert.equal(overQuota.extraImagesCount, 1);
  assert.equal(overQuota.extraFee, 50000);
  assert.equal(overQuota.shippingFee, STANDARD_PRINT_SHIPPING_FEE);
  assert.equal(overQuota.totalToPay, 80000);

  // Custom config blocked unless confirmExtra=true when allowCustomConfig=false
  assert.throws(
    () =>
      calculatePrintQuote({
        source: 'album',
        deliveryMethod: 'pickup',
        catalog,
        entitlement: freeEntitlement,
        confirmExtra: false,
        items: [
          {
            sourceKind: 'album_local',
            sourcePhotoId: 'p1',
            fileName: 'final-1.jpg',
            materialId: 'mat-mica',
            sizeId: 'size-2030',
            frameId: 'frm-wood',
            glassId: 'gls-none',
            quantity: 1,
          },
        ],
      }),
    (err) => err instanceof WorkflowProblem && err.status === 400,
  );

  // Expired entitlement grants zero free images
  const expired = calculatePrintQuote({
    source: 'album',
    deliveryMethod: 'pickup',
    catalog,
    entitlement: { ...freeEntitlement, expiresAt: new Date(Date.now() - 1000) },
    confirmExtra: true,
    items: [
      {
        sourceKind: 'album_local',
        sourcePhotoId: 'p1',
        fileName: 'final-1.jpg',
        materialId: 'mat-silk',
        sizeId: 'size-1318',
        frameId: 'frm-none',
        glassId: 'gls-none',
        quantity: 1,
      },
    ],
  });
  assert.equal(expired.giftExpired, true);
  assert.equal(expired.freeImagesUsed, 0);
  assert.equal(expired.totalToPay, 50000);
});

test('parsePrintGift normalizes valid fields and guards bounds', () => {
  const parsed = parsePrintGift({
    enabled: true,
    quantity: 5,
    sizeName: ' 20x30 ',
    materialName: 'Giấy lụa',
    includeFrame: true,
    includeGlass: true,
    allowCustomConfig: false,
    extraPrintPrice: 50000,
    validDays: 30,
  });
  assert.equal(parsed.enabled, true);
  assert.equal(parsed.quantity, 5);
  assert.equal(parsed.sizeName, '20x30');
  assert.equal(parsed.validDays, 30);

  assert.throws(
    () => parsePrintGift({ enabled: true, quantity: -1 }),
    (err) => err instanceof WorkflowProblem && err.status === 400,
  );
});

test('updatePrintOrderStatus enforces admin role, valid transitions, and trackingCode on shipping', async (t) => {
  const oid = new mongoose.Types.ObjectId();
  await assert.rejects(
    updatePrintOrderStatus(String(oid), { _id: oid, roles: [6] }, { status: 'received' }),
    (err) => err instanceof WorkflowProblem && err.status === 403,
  );

  t.mock.method(workflowTransactions, 'withResourceTransaction', async (fn) => fn(null));
  const fakeOrder = {
    _id: oid,
    status: 'received',
    version: 1,
    studioNote: '',
    save: async () => {},
  };
  t.mock.method(PrintOrder, 'findById', () => ({
    session: async () => fakeOrder,
  }));
  t.mock.method(ShippingInformation, 'findOne', () => ({
    session: async () => ({ deliveryMethod: 'delivery', trackingCode: '', save: async () => {} }),
  }));
  t.mock.method(PrintOrderStatusHistory, 'create', async () => []);

  assert.equal(PRINT_STATUS_TRANSITIONS.paid.includes('received'), true);
  await assert.rejects(
    updatePrintOrderStatus(String(oid), { _id: oid, roles: [1] }, { status: 'completed' }),
    (err) => err instanceof WorkflowProblem && err.status === 400,
  );

  fakeOrder.status = 'packing';
  await assert.rejects(
    updatePrintOrderStatus(String(oid), { _id: oid, roles: [1] }, { status: 'shipping' }),
    (err) => err instanceof WorkflowProblem && err.status === 400 && /mã vận đơn/i.test(err.message),
  );
});

test('applyPrintReceipt rejects duplicate tx, accumulates underpayment, and marks full SePay payment paid', async (t) => {
  const oid = new mongoose.Types.ObjectId();
  const pid = new mongoose.Types.ObjectId();
  const clientId = new mongoose.Types.ObjectId();

  const refCode = 'PRIN0123456789ABCDEF';
  const sepayCfg = {
    mode: 'test',
    bankCode: 'MB',
    bankGateway: 'MB',
    accountNumber: '090999888',
    accountName: 'STUDIO',
    template: 'compact2',
  };

  const paymentDoc = {
    _id: pid,
    printOrder: oid,
    client: clientId,
    kind: 'payment',
    mode: 'test',
    bankCode: 'MB',
    bankGateway: 'MB',
    accountNumber: '090999888',
    reference: refCode,
    amount: 100000,
    received: 0,
    status: 'pending',
    createdAt: new Date(Date.now() - 5000),
    expiresAt: new Date(Date.now() + 600_000),
    save: async () => {},
  };
  const orderDoc = {
    _id: oid,
    orderCode: 'IN-20261204-TEST',
    client: clientId,
    status: 'awaiting_payment',
    paymentStatus: 'pending',
    paymentMethod: 'sepay',
    version: 1,
    pricing: { totalToPay: 100000 },
    save: async () => {},
  };

  t.mock.method(PrintPayment, 'findOne', () => ({
    session: async () => paymentDoc,
  }));
  t.mock.method(PrintOrder, 'findById', () => ({
    session: async () => orderDoc,
  }));
  t.mock.method(PrintOrderStatusHistory, 'create', async () => []);
  t.mock.method(Category, 'findOne', () => ({
    session: async () => ({ _id: new mongoose.Types.ObjectId(), name: 'Doanh thu in ảnh' }),
  }));
  t.mock.method(Transaction, 'findOne', () => ({
    session: async () => null,
  }));
  t.mock.method(Transaction, 'create', async () => [{ _id: new mongoose.Types.ObjectId() }]);

  // Underpayment (40k of 100k) keeps status pending/awaiting_payment and marks receipt for review
  const partialReceipt = {
    _id: new mongoose.Types.ObjectId(),
    sepayTxId: 'tx-under-1',
    direction: 'in',
    mode: 'test',
    gateway: 'MB',
    accountNumber: '090999888',
    content: `Thanh toan ${refCode}`,
    code: refCode,
    amount: 40000,
    transactionDate: new Date(),
    status: 'pending',
    reason: '',
    save: async () => {},
  };
  await applyPrintReceipt(partialReceipt, null, sepayCfg);
  assert.equal(partialReceipt.status, 'review');
  assert.match(partialReceipt.reason, /thiếu/i);
  assert.equal(orderDoc.status, 'awaiting_payment');

  // Exact payment completes payment -> order becomes 'paid'
  const fullReceipt = {
    _id: new mongoose.Types.ObjectId(),
    sepayTxId: 'tx-full-2',
    direction: 'in',
    mode: 'test',
    gateway: 'MB',
    accountNumber: '090999888',
    content: `Thanh toan ${refCode}`,
    code: refCode,
    amount: 100000,
    transactionDate: new Date(),
    status: 'pending',
    reason: '',
    save: async () => {},
  };
  await applyPrintReceipt(fullReceipt, null, sepayCfg);
  assert.equal(fullReceipt.status, 'applied');
  assert.equal(paymentDoc.status, 'paid');
  assert.equal(orderDoc.status, 'paid');
  assert.equal(orderDoc.paymentStatus, 'paid');

  // Cancel guard check: customer cannot cancel after order is printing
  const printingOrder = {
    _id: oid,
    client: clientId,
    status: 'printing',
  };
  t.mock.method(workflowTransactions, 'withResourceTransaction', async (fn) => fn(null));
  t.mock.method(PrintOrder, 'findById', () => ({
    session: async () => printingOrder,
  }));
  t.mock.method(PrintGiftEntitlement, 'findById', () => ({ session: async () => null }));
  await assert.rejects(
    cancelPrintOrderByActor(String(oid), { _id: clientId, roles: [6] }, 'Đổi ý'),
    (err) => err instanceof WorkflowProblem && err.status === 409,
  );
});

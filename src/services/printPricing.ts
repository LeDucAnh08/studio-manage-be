import { WorkflowProblem } from './workflowTransactions';

export const STANDARD_PRINT_SHIPPING_FEE = 30_000;

export interface CatalogOptionRecord {
  id: string;
  name: string;
  extraPrice: number;
  active: boolean;
  deletedAt?: Date | string | null;
}

export interface PrintCatalogLookup {
  materials: Map<string, CatalogOptionRecord>;
  sizes: Map<string, CatalogOptionRecord>;
  frames: Map<string, CatalogOptionRecord>;
  glasses: Map<string, CatalogOptionRecord>;
}

export interface GiftEntitlementInput {
  totalQuantity: number;
  usedQuantity: number;
  sizeId?: string;
  materialId?: string;
  includeFrame: boolean;
  includeGlass: boolean;
  allowCustomConfig: boolean;
  extraPrintPrice: number;
  expiresAt?: Date | string | null;
}

export interface QuoteItemInput {
  sourceKind: 'upload' | 'album_drive' | 'album_local';
  uploadFileId?: string;
  sourcePhotoId?: string;
  fileName: string;
  materialId: string;
  sizeId: string;
  frameId: string;
  glassId: string;
  quantity: number;
  note?: string;
}

export interface PricedPrintItem extends QuoteItemInput {
  materialName: string;
  sizeName: string;
  frameName: string;
  glassName: string;
  freeUnits: number;
  paidUnits: number;
  unitPrintPrice: number;
  unitFramePrice: number;
  unitGlassPrice: number;
  printSubtotal: number;
  frameSubtotal: number;
  glassSubtotal: number;
  giftDiscount: number;
  lineTotal: number;
}

export interface PrintQuoteResult {
  items: PricedPrintItem[];
  remainingGiftBefore: number;
  freeImagesUsed: number;
  remainingGiftAfter: number;
  extraImagesCount: number;
  printSubtotal: number;
  frameSubtotal: number;
  glassSubtotal: number;
  shippingFee: number;
  giftDiscount: number;
  extraFee: number;
  totalAmount: number;
  totalToPay: number;
  totalCopies: number;
  totalItems: number;
  giftExpired: boolean;
}

function activeOption(
  map: Map<string, CatalogOptionRecord>,
  id: string,
  label: string,
): CatalogOptionRecord {
  const option = map.get(String(id));
  if (!option || option.deletedAt || !option.active) {
    throw new WorkflowProblem(409, `${label} không tồn tại hoặc đã ngừng kinh doanh.`);
  }
  return option;
}

export function calculatePrintQuote(params: {
  source: 'standalone' | 'album';
  items: QuoteItemInput[];
  deliveryMethod: 'delivery' | 'pickup';
  catalog: PrintCatalogLookup;
  entitlement?: GiftEntitlementInput | null;
  confirmExtra?: boolean;
  now?: Date;
}): PrintQuoteResult {
  const { source, items, deliveryMethod, catalog, entitlement, confirmExtra = false } = params;
  const now = params.now ?? new Date();
  if (!Array.isArray(items) || items.length === 0 || items.length > 200) {
    throw new WorkflowProblem(400, 'Chọn ít nhất 1 ảnh (tối đa 200 mục) để in.');
  }

  const giftExpired = Boolean(entitlement?.expiresAt && +new Date(entitlement.expiresAt) <= +now);
  const remainingGiftBefore =
    source === 'album' && entitlement && !giftExpired
      ? Math.max(0, entitlement.totalQuantity - entitlement.usedQuantity)
      : 0;
  let remainingGift = remainingGiftBefore;

  let freeImagesUsed = 0;
  let extraImagesCount = 0;
  let printSubtotal = 0;
  let frameSubtotal = 0;
  let glassSubtotal = 0;
  let giftDiscount = 0;
  let totalCopies = 0;

  const pricedItems: PricedPrintItem[] = items.map((item) => {
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 500) {
      throw new WorkflowProblem(400, 'Số lượng bản in mỗi ảnh phải từ 1 đến 500.');
    }
    const material = activeOption(catalog.materials, item.materialId, 'Chất liệu in');
    const size = activeOption(catalog.sizes, item.sizeId, 'Kích thước ảnh');
    const frame = activeOption(catalog.frames, item.frameId, 'Viền/khung');
    const glass = activeOption(catalog.glasses, item.glassId, 'Lớp kính ép');

    const basePrintUnit = material.extraPrice + size.extraPrice;
    const paidExtraUnit =
      source === 'album' && entitlement && entitlement.extraPrintPrice > 0
        ? entitlement.extraPrintPrice
        : basePrintUnit;
    const unitFramePrice = frame.extraPrice;
    const unitGlassPrice = glass.extraPrice;

    let freeUnits = 0;
    if (source === 'album' && entitlement && remainingGift > 0) {
      const matchesSize = !entitlement.sizeId || entitlement.sizeId === size.id;
      const matchesMaterial = !entitlement.materialId || entitlement.materialId === material.id;
      const matchesFrame = entitlement.includeFrame || unitFramePrice === 0;
      const matchesGlass = entitlement.includeGlass || unitGlassPrice === 0;
      const matchesAll = matchesSize && matchesMaterial && matchesFrame && matchesGlass;

      if (!entitlement.allowCustomConfig && !matchesAll) {
        if (!confirmExtra) {
          throw new WorkflowProblem(
            400,
            'Gói chụp không cho phép chọn cấu hình khác quyền lợi được tặng trừ khi xác nhận phần phát sinh.',
          );
        }
      } else if (entitlement.allowCustomConfig || matchesAll) {
        freeUnits = Math.min(item.quantity, remainingGift);
        remainingGift -= freeUnits;
      }
    }

    const paidUnits = item.quantity - freeUnits;
    const itemPrintCost = paidUnits * paidExtraUnit;
    const itemFrameCost =
      source === 'album' && entitlement?.includeFrame
        ? paidUnits * unitFramePrice
        : item.quantity * unitFramePrice;
    const itemGlassCost =
      source === 'album' && entitlement?.includeGlass
        ? paidUnits * unitGlassPrice
        : item.quantity * unitGlassPrice;
    const itemDiscount =
      freeUnits * Math.max(basePrintUnit, paidExtraUnit) +
      (source === 'album' && entitlement?.includeFrame ? freeUnits * unitFramePrice : 0) +
      (source === 'album' && entitlement?.includeGlass ? freeUnits * unitGlassPrice : 0);
    const lineTotal = itemPrintCost + itemFrameCost + itemGlassCost;

    freeImagesUsed += freeUnits;
    extraImagesCount += paidUnits;
    printSubtotal += itemPrintCost;
    frameSubtotal += itemFrameCost;
    glassSubtotal += itemGlassCost;
    giftDiscount += itemDiscount;
    totalCopies += item.quantity;

    return {
      ...item,
      materialName: material.name,
      sizeName: size.name,
      frameName: frame.name,
      glassName: glass.name,
      freeUnits,
      paidUnits,
      unitPrintPrice: paidExtraUnit,
      unitFramePrice,
      unitGlassPrice,
      printSubtotal: itemPrintCost,
      frameSubtotal: itemFrameCost,
      glassSubtotal: itemGlassCost,
      giftDiscount: itemDiscount,
      lineTotal,
    };
  });

  const extraFee = printSubtotal + frameSubtotal + glassSubtotal;
  const completelyFreeGift = source === 'album' && extraImagesCount === 0 && extraFee === 0;
  const shippingFee =
    deliveryMethod === 'pickup' || completelyFreeGift ? 0 : STANDARD_PRINT_SHIPPING_FEE;
  const totalToPay = extraFee + shippingFee;
  const totalAmount = totalToPay + giftDiscount;

  if (source === 'album' && totalToPay > 0 && !confirmExtra) {
    throw new WorkflowProblem(
      400,
      'Đơn in vượt quá quyền lợi miễn phí hoặc có phụ kiện tính phí. Vui lòng xác nhận chi phí phát sinh.',
    );
  }

  return {
    items: pricedItems,
    remainingGiftBefore,
    freeImagesUsed,
    remainingGiftAfter: remainingGift,
    extraImagesCount,
    printSubtotal,
    frameSubtotal,
    glassSubtotal,
    shippingFee,
    giftDiscount,
    extraFee,
    totalAmount,
    totalToPay,
    totalCopies,
    totalItems: pricedItems.length,
    giftExpired,
  };
}

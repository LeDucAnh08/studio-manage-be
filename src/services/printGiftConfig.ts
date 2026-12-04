import { defaultPrintGift, type PrintGiftConfig } from '../models/printGiftSchema';
import { WorkflowProblem } from './workflowTransactions';

const textField = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : undefined;

export function parsePrintGift(raw: unknown): PrintGiftConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new WorkflowProblem(400, 'Cấu hình ảnh in được tặng không hợp lệ.');
  }
  const input = raw as Record<string, unknown>;
  const enabled = input.enabled === true;
  if (!enabled) {
    return defaultPrintGift();
  }
  const quantity = Number(input.quantity ?? 0);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 500) {
    throw new WorkflowProblem(400, 'Số lượng ảnh in được tặng phải là số nguyên từ 1 đến 500.');
  }
  const extraPrintPrice = Number(input.extraPrintPrice ?? 0);
  if (!Number.isSafeInteger(extraPrintPrice) || extraPrintPrice < 0 || extraPrintPrice > 100_000_000) {
    throw new WorkflowProblem(400, 'Phí ảnh in thêm phải là số nguyên không âm.');
  }
  let validDays: number | null = null;
  if (input.validDays !== undefined && input.validDays !== null && input.validDays !== '') {
    const parsedDays = Number(input.validDays);
    if (!Number.isSafeInteger(parsedDays) || parsedDays < 1 || parsedDays > 3650) {
      throw new WorkflowProblem(400, 'Thời hạn sử dụng quyền lợi ảnh in phải từ 1 đến 3650 ngày.');
    }
    validDays = parsedDays;
  }
  return {
    enabled: true,
    quantity,
    sizeId: textField(input.sizeId, 80),
    sizeName: textField(input.sizeName, 120),
    materialId: textField(input.materialId, 80),
    materialName: textField(input.materialName, 120),
    includeFrame: input.includeFrame === true,
    includeGlass: input.includeGlass === true,
    allowCustomConfig: input.allowCustomConfig === true,
    extraPrintPrice,
    validDays,
  };
}

import { randomUUID } from 'node:crypto';
import { WorkflowProblem } from './workflowTransactions';

export const CLASS_PIPELINE_STAGES = [
  'not_started',
  'contacting',
  'contacted',
  'deposited',
  'not_shot',
  'shot',
  'printing_pending',
  'completed',
  'lost',
  'deposit_cancelled',
] as const;

export type ClassPipelineStage = (typeof CLASS_PIPELINE_STAGES)[number];

export const CLASS_PIPELINE_LABELS: Record<ClassPipelineStage, string> = {
  not_started: 'Chưa làm việc',
  contacting: 'Bắt đầu liên hệ',
  contacted: 'Đã liên hệ',
  deposited: 'Đã cọc',
  not_shot: 'Chưa chụp',
  shot: 'Đã chụp',
  printing_pending: 'Chưa trả ảnh in',
  completed: 'Hoàn thành',
  lost: 'Không chốt',
  deposit_cancelled: 'Lớp huỷ cọc',
};

export const CLASS_PRE_DEPOSIT_STAGES: ReadonlySet<ClassPipelineStage> = new Set([
  'not_started',
  'contacting',
  'contacted',
]);

export const CLASS_POST_DEPOSIT_STAGES: ReadonlySet<ClassPipelineStage> = new Set([
  'deposited',
  'not_shot',
  'shot',
  'printing_pending',
  'completed',
]);

export const CLASS_DEPOSIT_CANCELLABLE_STAGES: ReadonlySet<ClassPipelineStage> = new Set([
  'deposited',
  'not_shot',
]);

export const CLASS_AFTER_SHOOT_STAGES: ReadonlySet<ClassPipelineStage> = new Set([
  'shot',
  'printing_pending',
  'completed',
]);

export const CLASS_NEXT_STAGE: Partial<Record<ClassPipelineStage, ClassPipelineStage>> = {
  not_started: 'contacting',
  contacting: 'contacted',
  contacted: 'deposited',
  deposited: 'not_shot',
  not_shot: 'shot',
  shot: 'printing_pending',
  printing_pending: 'completed',
};

export const CONTRACT_ELIGIBLE_STAGES: ReadonlySet<ClassPipelineStage> = new Set([
  'deposited',
  'not_shot',
  'shot',
  'printing_pending',
  'completed',
]);

export interface ClassActivityEntry {
  _id: string;
  type: 'created' | 'stage_change' | 'note' | 'folder_created' | 'contract_created' | 'updated';
  fromStage?: ClassPipelineStage;
  toStage?: ClassPipelineStage;
  note?: string;
  actorId?: string;
  actorName: string;
  at: string;
}

export interface ContractExtraService {
  name: string;
  quantity: number;
  unitPrice: number;
  total: number;
  note?: string;
}

export interface ClassContractData {
  contractNumber: string;
  signedDate: string;
  packageId?: string;
  packageName: string;
  pricePerMember: number;
  shootDate?: string | null;
  location?: string;
  total: number;
  totalMale: number;
  totalFemale: number;
  studentsPerCrew?: number | null;
  recommendedPhotographers: number;
  photographerCount: number;
  videographerCount: number;
  durationLabel: string;
  editingScopeLabel: string;
  deliveryDays?: number | null;
  costumeSummary?: string[];
  printGiftSummary?: string;
  extraServices: ContractExtraService[];
  extraServicesTotal: number;
  packageSubtotal: number;
  totalAmount: number;
  totalAmountInWords: string;
  depositAmount: number;
  depositDate?: string | null;
  remainingAmount: number;
  depositMethodText: string;
  partyB: {
    companyName: string;
    address: string;
    representative: string;
    role: string;
    cccd: string;
    phone: string;
    bankAccountName: string;
    bankAccountNumber: string;
    bankName: string;
  };
  createdAt: string;
  createdByName: string;
}

const DIGITS = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
const SCALES = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ', 'triệu tỷ'];

function readThreeDigits(num: number, full: boolean): string {
  const hundred = Math.floor(num / 100);
  const ten = Math.floor((num % 100) / 10);
  const unit = num % 10;
  const parts: string[] = [];

  if (hundred > 0 || full) {
    parts.push(`${DIGITS[hundred]} trăm`);
  }
  if (ten > 1) {
    parts.push(`${DIGITS[ten]} mươi`);
    if (unit === 1) parts.push('mốt');
    else if (unit === 4) parts.push('tư');
    else if (unit === 5) parts.push('lăm');
    else if (unit > 0) parts.push(DIGITS[unit]);
  } else if (ten === 1) {
    parts.push('mười');
    if (unit === 5) parts.push('lăm');
    else if (unit > 0) parts.push(DIGITS[unit]);
  } else if (unit > 0) {
    if (hundred > 0 || full) parts.push('lẻ');
    parts.push(DIGITS[unit]);
  }
  return parts.join(' ').trim();
}

export function numberToVietnameseWords(amount: number): string {
  const n = Math.round(Number(amount) || 0);
  if (n <= 0) return 'Không đồng';
  const groups: number[] = [];
  let remainder = n;
  while (remainder > 0) {
    groups.push(remainder % 1000);
    remainder = Math.floor(remainder / 1000);
  }
  const words: string[] = [];
  for (let i = groups.length - 1; i >= 0; i--) {
    const val = groups[i];
    if (val === 0) continue;
    const hasHigherNonZero = i < groups.length - 1;
    const chunk = readThreeDigits(val, hasHigherNonZero);
    const scale = SCALES[i] || '';
    words.push(scale ? `${chunk} ${scale}` : chunk);
  }
  const sentence = words.join(' ').replace(/\s+/g, ' ').trim();
  return `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)} đồng`;
}

export function normalizePipelineStage(value: unknown): ClassPipelineStage {
  if (typeof value === 'string' && (CLASS_PIPELINE_STAGES as readonly string[]).includes(value)) {
    return value as ClassPipelineStage;
  }
  throw new WorkflowProblem(400, 'Trạng thái quy trình chăm sóc lớp không hợp lệ.');
}

export function resolveStageTransition(params: {
  fromStage: ClassPipelineStage;
  requestedStage: ClassPipelineStage;
  isOverride: boolean;
  note: string;
}): {
  finalStage: ClassPipelineStage;
  autoNextFrom?: ClassPipelineStage;
} {
  const { fromStage, requestedStage, isOverride, note } = params;
  if (!isOverride && requestedStage !== 'lost' && !note.trim()) {
    throw new WorkflowProblem(400, 'Vui lòng nhập ghi chú khi chuyển trạng thái.');
  }

  if (requestedStage === 'deposit_cancelled') {
    if (CLASS_AFTER_SHOOT_STAGES.has(fromStage)) {
      throw new WorkflowProblem(400, 'Lớp đã chụp không thể sử dụng chức năng Lớp huỷ cọc.');
    }
    if (!CLASS_DEPOSIT_CANCELLABLE_STAGES.has(fromStage)) {
      throw new WorkflowProblem(400, 'Chỉ áp dụng Lớp huỷ cọc cho lớp đã cọc và chưa chụp.');
    }
    return { finalStage: 'deposit_cancelled' };
  }

  if (!isOverride) {
    if (requestedStage === 'lost') {
      if (!CLASS_PRE_DEPOSIT_STAGES.has(fromStage)) {
        throw new WorkflowProblem(
          400,
          'Lớp đã cọc không thể chuyển sang Không chốt; vui lòng dùng Lớp huỷ cọc.',
        );
      }
      return { finalStage: 'lost' };
    }
    if (requestedStage !== fromStage) {
      const expectedNext = CLASS_NEXT_STAGE[fromStage];
      if (expectedNext !== requestedStage) {
        throw new WorkflowProblem(
          400,
          `Chỉ có thể chuyển tuần tự sang "${expectedNext ? CLASS_PIPELINE_LABELS[expectedNext] : 'bước tiếp theo'}" (hoặc dùng Đặt trạng thái cho Admin).`,
        );
      }
    }
  }

  if (!isOverride && requestedStage === 'deposited') {
    return { finalStage: 'not_shot', autoNextFrom: 'deposited' };
  }
  if (!isOverride && requestedStage === 'shot') {
    return { finalStage: 'printing_pending', autoNextFrom: 'shot' };
  }
  return { finalStage: requestedStage };
}

const DURATION_LABELS: Record<string, string> = {
  full_day: '1 ngày',
  half_day: '1/2 ngày',
  two_thirds_day: '2/3 ngày',
};

export function buildClassContractData(params: {
  classRecord: {
    className: string;
    school?: string;
    contactAddress?: string;
    total: number;
    totalMale: number;
    totalFemale: number;
    depositAmount?: number;
    depositDate?: Date | string | null;
  };
  pkg?: {
    _id?: string;
    name?: string;
    pricePerMember?: number;
    duration?: string;
    editingScope?: string;
    deliveryDays?: number | null;
    studentsPerCrew?: number | null;
    costumes?: Array<{ name?: string } | string>;
    printGift?: {
      enabled?: boolean;
      quantity?: number;
      sizeName?: string;
      materialName?: string;
      includeFrame?: boolean;
      includeGlass?: boolean;
    };
  } | null;
  input: Record<string, any>;
  actorName: string;
}): ClassContractData {
  const { classRecord, pkg, input, actorName } = params;
  const total = Math.max(0, Math.round(Number(input.total ?? classRecord.total ?? 0)));
  const totalMale = Math.max(0, Math.round(Number(input.totalMale ?? classRecord.totalMale ?? 0)));
  const totalFemale = Math.max(
    0,
    Math.round(Number(input.totalFemale ?? classRecord.totalFemale ?? 0)),
  );
  if (total <= 0) {
    throw new WorkflowProblem(400, 'Tổng sĩ số để tạo hợp đồng phải lớn hơn 0.');
  }

  const pricePerMember = Math.max(
    0,
    Math.round(Number(input.pricePerMember ?? pkg?.pricePerMember ?? 0)),
  );
  const packageName =
    (typeof input.packageName === 'string' && input.packageName.trim()) ||
    pkg?.name ||
    'Gói chụp kỷ yếu';
  const studentsPerCrew = pkg?.studentsPerCrew ? Number(pkg.studentsPerCrew) : 15;
  const recommendedPhotographers = Math.max(1, Math.ceil(total / Math.max(1, studentsPerCrew)));
  const photographerCount = Math.max(
    1,
    Math.round(Number(input.photographerCount ?? recommendedPhotographers)),
  );
  const videographerCount = Math.max(0, Math.round(Number(input.videographerCount ?? 0)));

  const rawExtras = Array.isArray(input.extraServices) ? input.extraServices : [];
  const extraServices: ContractExtraService[] = rawExtras
    .filter((item: any) => item && typeof item.name === 'string' && item.name.trim())
    .map((item: any) => {
      const quantity = Math.max(1, Math.round(Number(item.quantity || 1)));
      const unitPrice = Math.max(0, Math.round(Number(item.unitPrice || 0)));
      return {
        name: String(item.name).trim().slice(0, 255),
        quantity,
        unitPrice,
        total: quantity * unitPrice,
        note: typeof item.note === 'string' ? item.note.trim().slice(0, 500) : '',
      };
    });

  const extraServicesTotal = extraServices.reduce((sum, item) => sum + item.total, 0);
  const packageSubtotal = total * pricePerMember;
  const totalAmount = packageSubtotal + extraServicesTotal;
  const depositAmount = Math.max(
    0,
    Math.round(Number(input.depositAmount ?? classRecord.depositAmount ?? 0)),
  );
  const remainingAmount = Math.max(0, totalAmount - depositAmount);

  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const contractNumber =
    (typeof input.contractNumber === 'string' && input.contractNumber.trim()) ||
    `${y}${m}${d}/YUME STUDIO`;

  const depositDateRaw = input.depositDate ?? classRecord.depositDate ?? null;
  const depositDate = depositDateRaw ? new Date(depositDateRaw).toISOString() : null;

  const printGift = pkg?.printGift;
  const printGiftSummary = printGift?.enabled
    ? `Mỗi bạn ${printGift.quantity || 1} ảnh in ${printGift.materialName || 'ép lụa'} size ${
        printGift.sizeName || '13x18cm'
      }${printGift.includeFrame ? ', kèm khung' : ''}${printGift.includeGlass ? ', kèm kính' : ''}.`
    : undefined;

  const rawPartyB = (
    input.partyB && typeof input.partyB === 'object' ? input.partyB : {}
  ) as Record<string, unknown>;

  return {
    contractNumber,
    signedDate: now.toISOString(),
    packageId: pkg?._id ? String(pkg._id) : input.packageId ? String(input.packageId) : undefined,
    packageName,
    pricePerMember,
    shootDate: input.shootDate ? new Date(input.shootDate).toISOString() : null,
    location:
      typeof input.location === 'string' && input.location.trim()
        ? input.location.trim()
        : classRecord.contactAddress || '',
    total,
    totalMale,
    totalFemale,
    studentsPerCrew,
    recommendedPhotographers,
    photographerCount,
    videographerCount,
    durationLabel:
      (pkg?.duration && DURATION_LABELS[pkg.duration]) ||
      (typeof input.durationLabel === 'string' && input.durationLabel) ||
      '1 ngày',
    editingScopeLabel:
      pkg?.editingScope === 'partial'
        ? 'Chỉnh sửa một phần file ảnh'
        : 'Chỉnh sửa toàn bộ file ảnh',
    deliveryDays: pkg?.deliveryDays ?? 14,
    costumeSummary: Array.isArray(pkg?.costumes)
      ? pkg.costumes.map((c) => (typeof c === 'string' ? c : c?.name || '')).filter(Boolean)
      : [],
    printGiftSummary,
    extraServices,
    extraServicesTotal,
    packageSubtotal,
    totalAmount,
    totalAmountInWords: numberToVietnameseWords(totalAmount),
    depositAmount,
    depositDate,
    remainingAmount,
    depositMethodText:
      (typeof input.depositMethodText === 'string' && input.depositMethodText.trim()) ||
      'Chuyển khoản',
    partyB: {
      companyName: String(rawPartyB.companyName || '').trim() || 'YUME STUDIO – CHỤP ẢNH KỶ YẾU',
      address:
        String(rawPartyB.address || '').trim() ||
        'Căn 14TM5-5, KĐT The Manor Central Park, Nguyễn Xiển, Hoàng Mai, Hà Nội.',
      representative: String(rawPartyB.representative || '').trim() || actorName || 'Yume Studio',
      role: String(rawPartyB.role || '').trim() || 'Đại diện Studio',
      cccd: String(rawPartyB.cccd || '').trim() || '002206000116',
      phone: String(rawPartyB.phone || '').trim() || '0818.321.871',
      bankAccountName: String(rawPartyB.bankAccountName || '').trim() || 'Lê Đức Anh',
      bankAccountNumber: String(rawPartyB.bankAccountNumber || '').trim() || '3598702147',
      bankName: String(rawPartyB.bankName || '').trim() || 'MBBank - Ngân hàng TMCP Quân Đội',
    },
    createdAt: now.toISOString(),
    createdByName: actorName,
  };
}

export function appendActivity(
  logs: ClassActivityEntry[] | undefined,
  entry: Omit<ClassActivityEntry, '_id'>,
): ClassActivityEntry[] {
  const next: ClassActivityEntry = { _id: randomUUID(), ...entry };
  return [next, ...(Array.isArray(logs) ? logs : [])].slice(0, 100);
}

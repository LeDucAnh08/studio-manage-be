import { Router, type Request } from 'express';
import { sqlProtect, lockActor } from './accounts';
import { actor, roles, handle } from './http';
import { integer, SqlProblem, readSql, transaction, type SqlUnit } from './database';
import { text } from './catalog';
import { staffPage, staffDate, classRow, classDto, staffPerson } from './staffData';
import { sendResponse } from '../utils/response';

function financeType(value: unknown) {
  if (!['income', 'expense'].includes(String(value)))
    throw new SqlProblem(400, 'Loại thu chi không hợp lệ.');
  return String(value);
}
export async function categoryDto(unit: SqlUnit, row: Record<string, any>) {
  return {
    _id: await unit.external('finance_categories', row.id, 'categories'),
    name: row.name,
    type: row.type,
    isDefault: !!row.is_default,
    createdBy: row.created_by ? await unit.external('users', row.created_by, 'users') : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
async function categoryRow(unit: SqlUnit, value: unknown, lock = false) {
  const id = await unit.resolve('finance_categories', value, ['categories']),
    row = await unit.one(
      `SELECT * FROM finance_categories WHERE id=?${lock ? ' FOR UPDATE' : ''}`,
      [id],
    );
  if (!row) throw new SqlProblem(404, 'Không tìm thấy danh mục.');
  return row;
}
export async function transactionDto(unit: SqlUnit, row: Record<string, any>, populate = true) {
  const cls = row.class_id
      ? await unit.one('SELECT * FROM classYearbook WHERE id=?', [row.class_id])
      : null,
    cat = await unit.one('SELECT * FROM finance_categories WHERE id=?', [row.category_id]),
    order = row.order_id
      ? await unit.one('SELECT service_type FROM orders WHERE id=?', [row.order_id])
      : null;
  const service = order?.service_type,
    paymentField =
      service === 'yearbook'
        ? 'workflowPayment'
        : service === 'rental'
          ? 'rentalPayment'
          : 'conceptPayment',
    orderField =
      service === 'yearbook'
        ? 'workflowBooking'
        : service === 'rental'
          ? 'rentalOrder'
          : 'conceptOrder';
  return {
    _id: await unit.external('finance_transactions', row.id, 'transactions'),
    customer: cls
      ? populate
        ? await classDto(unit, cls)
        : await unit.external('classYearbook', row.class_id, 'classes')
      : null,
    type: row.type,
    amount: integer(row.amount),
    categoryId: cat
      ? populate
        ? await categoryDto(unit, cat)
        : await unit.external('finance_categories', cat.id, 'categories')
      : null,
    description: row.description,
    date: row.transaction_at,
    createdBy: populate
      ? await staffPerson(unit, row.created_by)
      : row.created_by
        ? await unit.external('users', row.created_by, 'users')
        : undefined,
    accountantRefunded: !!row.refund_processed,
    paymentSource: row.payment_source,
    providerReceipt: row.provider_receipt_id
      ? await unit.external('sepay_receipts', row.provider_receipt_id, 'sepayreceipts')
      : undefined,
    ...(row.order_id
      ? {
          [orderField]: await unit.external(
            'orders',
            row.order_id,
            service === 'yearbook'
              ? 'bookings'
              : service === 'rental'
                ? 'rentalorders'
                : 'conceptorders',
          ),
        }
      : {}),
    ...(row.payment_id ? { [paymentField]: await unit.external('payments', row.payment_id) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
async function financeFilter(unit: SqlUnit, req: Request) {
  const where: string[] = ['1=1'],
    args: any[] = [];
  for (const [input, column, table, collections] of [
    ['customer', 'class_id', 'classYearbook', ['classes', 'customers']],
    ['categoryId', 'category_id', 'finance_categories', ['categories']],
    ['createdBy', 'created_by', 'users', ['users']],
  ] as const)
    if (req.query[input]) {
      where.push(`${column}=?`);
      args.push(await unit.resolve(table, req.query[input], [...collections]));
    }
  if (req.query.type) {
    where.push('type=?');
    args.push(financeType(req.query.type));
  }
  if (req.query.search) {
    where.push("LOCATE(?,COALESCE(description,''))>0");
    args.push(text(req.query.search, 200));
  }
  if (req.query.refundStatus) {
    if (!['refunded', 'unrefunded'].includes(String(req.query.refundStatus)))
      throw new SqlProblem(400, 'Trạng thái hoàn tiền không hợp lệ.');
    where.push("type='expense' AND refund_processed=?");
    args.push(req.query.refundStatus === 'refunded');
  }
  if (req.query.dateFrom) {
    where.push('transaction_at>=?');
    args.push(
      staffDate(
        /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dateFrom))
          ? req.query.dateFrom + 'T00:00:00+07:00'
          : req.query.dateFrom,
      ),
    );
  }
  if (req.query.dateTo) {
    where.push('transaction_at<?');
    args.push(
      /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dateTo))
        ? new Date(+staffDate(req.query.dateTo + 'T00:00:00+07:00') + 86400000)
        : new Date(+staffDate(req.query.dateTo) + 1),
    );
  }
  return { where: where.join(' AND '), args };
}
async function transactionInput(unit: SqlUnit, body: any) {
  const row: Record<string, any> = {};
  if ('customer' in body)
    row.class_id = body.customer ? (await classRow(unit, body.customer)).id : null;
  if ('type' in body) row.type = financeType(body.type);
  if ('amount' in body) row.amount = integer(body.amount, 'Số tiền', 0, 1000000000000);
  if ('categoryId' in body) row.category_id = (await categoryRow(unit, body.categoryId)).id;
  if ('description' in body) row.description = text(body.description, 10000, false);
  if ('date' in body) row.transaction_at = staffDate(body.date);
  if ('accountantRefunded' in body) {
    if (typeof body.accountantRefunded !== 'boolean')
      throw new SqlProblem(400, 'Trạng thái hoàn tiền không hợp lệ.');
    row.refund_processed = body.accountantRefunded;
  }
  if ('createdBy' in body) {
    row.created_by = body.createdBy ? await unit.resolve('users', body.createdBy, ['users']) : null;
    if (row.created_by && !(await unit.one('SELECT id FROM users WHERE id=?', [row.created_by])))
      throw new SqlProblem(400, 'Không tìm thấy người tạo.');
  }
  return row;
}
export function financeRoutes() {
  const categories = Router(),
    transactions = Router();
  categories.use(sqlProtect, roles(0, 1));
  transactions.use(sqlProtect, roles(0, 1));
  categories.get(
    '/',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const type = req.query.type ? financeType(req.query.type) : null,
            rows = await unit.rows(
              `SELECT * FROM finance_categories${type ? ' WHERE type=?' : ''} ORDER BY type,name,id`,
              type ? [type] : [],
            );
          return Promise.all(rows.map((row) => categoryDto(unit, row)));
        }),
      ),
    ),
  );
  categories.post(
    '/',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1]),
          id = await unit.insert('finance_categories', {
            name: text(req.body.name, 255),
            type: financeType(req.body.type),
            is_default: req.body.isDefault === true,
            created_by: user.sqlId,
            created_at: new Date(),
            updated_at: new Date(),
          });
        return categoryDto(unit, await categoryRow(unit, id));
      });
      sendResponse(res, 201, true, 'Tạo danh mục thành công', result);
    }),
  );
  categories.put(
    '/:id',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const row = await categoryRow(unit, req.params.id, true),
          update: Record<string, any> = { updated_at: new Date() };
        if ('name' in req.body) update.name = text(req.body.name, 255);
        if ('type' in req.body) update.type = financeType(req.body.type);
        if ('isDefault' in req.body) update.is_default = req.body.isDefault === true;
        await unit.update('finance_categories', 'id', row.id, update);
        return categoryDto(unit, await categoryRow(unit, row.id));
      });
      sendResponse(res, 200, true, 'Cập nhật thành công', result);
    }),
  );
  categories.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const row = await categoryRow(unit, req.params.id, true);
        if (
          await unit.one('SELECT id FROM finance_transactions WHERE category_id=? LIMIT 1', [
            row.id,
          ])
        )
          throw new SqlProblem(409, 'Danh mục đang có giao dịch nên không thể xóa.');
        await unit.execute('DELETE FROM finance_categories WHERE id=?', [row.id]);
      });
      sendResponse(res, 200, true, 'Đã xóa danh mục');
    }),
  );
  transactions.get(
    '/summary',
    handle(async (req, res) => {
      const rows = await readSql(async (unit) => {
        const { where, args } = await financeFilter(unit, req),
          totals = await unit.rows(
            `SELECT class_id AS id,SUM(IF(type='income',amount,0)) AS income,SUM(IF(type='expense',amount,0)) AS expense FROM finance_transactions WHERE ${where} GROUP BY class_id`,
            args,
          );
        return Promise.all(
          totals.map(async (row) => {
            const cls = row.id
              ? await unit.one('SELECT * FROM classYearbook WHERE id=?', [row.id])
              : null;
            return {
              _id: cls ? await unit.external('classYearbook', cls.id, 'classes') : null,
              customer: cls ? await classDto(unit, cls) : undefined,
              income: Number(row.income),
              expense: Number(row.expense),
              profit: Number(row.income) - Number(row.expense),
            };
          }),
        );
      });
      sendResponse(res, 200, true, 'OK', rows);
    }),
  );
  transactions.get(
    '/',
    handle(async (req, res) => {
      const paging = staffPage(req),
        result = await readSql(async (unit) => {
          const { where, args } = await financeFilter(unit, req),
            sort = req.query.sort === 'date_asc' ? 'ASC' : 'DESC',
            summary = await unit.one(
              `SELECT COUNT(*) AS total,COALESCE(SUM(IF(type='income',amount,0)),0) AS income,COALESCE(SUM(type='income'),0) AS incomeCount,COALESCE(SUM(IF(type='expense',amount,0)),0) AS expense,COALESCE(SUM(type='expense'),0) AS expenseCount,COALESCE(SUM(IF(type='expense' AND refund_processed=0,amount,0)),0) AS unrefundedAmount,COALESCE(SUM(type='expense' AND refund_processed=0),0) AS unrefundedCount FROM finance_transactions WHERE ${where}`,
              args,
            ),
            rows = await unit.rows(
              `SELECT * FROM finance_transactions WHERE ${where} ORDER BY transaction_at ${sort},id ${sort} LIMIT ? OFFSET ?`,
              [...args, paging.limit, paging.offset],
            ),
            totals = Object.fromEntries(
              Object.entries(summary!)
                .filter(([key]) => key !== 'total')
                .map(([key, value]) => [key, Number(value)]),
            );
          return {
            data: await Promise.all(rows.map((row) => transactionDto(unit, row))),
            pagination: {
              total: Number(summary!.total),
              page: paging.page,
              limit: paging.limit,
              totals: { ...totals, profit: totals.income - totals.expense },
            },
          };
        });
      sendResponse(res, 200, true, 'OK', result.data, result.pagination);
    }),
  );
  const load = async (unit: SqlUnit, value: unknown, lock = false) => {
    const id = await unit.resolve('finance_transactions', value, ['transactions']),
      row = await unit.one(
        `SELECT * FROM finance_transactions WHERE id=?${lock ? ' FOR UPDATE' : ''}`,
        [id],
      );
    if (!row) throw new SqlProblem(404, 'Không tìm thấy giao dịch.');
    return row;
  };
  transactions.get(
    '/:id',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => transactionDto(unit, await load(unit, req.params.id))),
      ),
    ),
  );
  transactions.post(
    '/',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1]),
          row = await transactionInput(unit, req.body);
        for (const key of ['type', 'amount', 'category_id', 'transaction_at'])
          if (row[key] === undefined)
            throw new SqlProblem(400, 'Vui lòng nhập đầy đủ thông tin giao dịch.');
        const id = await unit.insert('finance_transactions', {
          ...row,
          created_by: row.created_by ?? user.sqlId,
          refund_processed: row.refund_processed || false,
          created_at: new Date(),
          updated_at: new Date(),
        });
        return transactionDto(unit, await load(unit, id), false);
      });
      sendResponse(res, 201, true, 'Tạo giao dịch thành công', result);
    }),
  );
  for (const method of ['put', 'delete'] as const)
    transactions[method](
      '/:id',
      handle(async (req, res) => {
        const result = await transaction(async (unit) => {
          await lockActor(unit, actor(req), [0, 1]);
          const row = await load(unit, req.params.id, true);
          if (row.payment_id)
            throw new SqlProblem(409, 'Bản ghi thanh toán phải thay đổi qua luồng của đơn.');
          if (method === 'delete') {
            await unit.execute('DELETE FROM finance_transactions WHERE id=?', [row.id]);
            return null;
          }
          await unit.update('finance_transactions', 'id', row.id, {
            ...(await transactionInput(unit, req.body)),
            updated_at: new Date(),
          });
          return transactionDto(unit, await load(unit, row.id), false);
        });
        sendResponse(
          res,
          200,
          true,
          method === 'delete' ? 'Đã xóa giao dịch' : 'Cập nhật thành công',
          result,
        );
      }),
    );
  return { categories, transactions };
}

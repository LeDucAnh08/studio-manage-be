import { Router } from 'express';
import { sqlProtect } from './accounts';
import { actor, roles, handle } from './http';
import { readSql, readJson, integer, SqlProblem, type SqlUnit } from './database';
import { shootRows } from './shootFeed';
import { scheduleDto } from './staffSchedules';
import {
  photographerDashboard,
  dashboardMetrics,
  dashboardRange,
  type DashboardPeriod,
  type DashboardMetric,
  type DashboardOrder,
} from './analyticsPhotographer';
import { loadYearbook, yearbookQuote, yearbookPayments, yearbookChanges } from './yearbookStore';
import { loadRental, rentalCharge, netRental, dayString, DAY } from './rentalStore';
import { sendResponse } from '../utils/response';

const VN = 25200000;
export function analyticsRange(from: unknown, to: unknown, now = new Date()) {
  const today = dayString(now),
    parse = (value: unknown, fallback: string) => {
      const text = value === undefined ? fallback : value;
      if (typeof text !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(text))
        throw new SqlProblem(400, 'Ngày phải theo định dạng YYYY-MM-DD.');
      const date = new Date(text + 'T00:00:00+07:00');
      if (!Number.isFinite(+date) || dayString(date) !== text)
        throw new SqlProblem(400, 'Ngày không hợp lệ.');
      return date;
    };
  const start = parse(from, today.slice(0, 8) + '01'),
    end = parse(to, today),
    days = (+end - +start) / DAY + 1;
  if (days < 1 || days > 366) throw new SqlProblem(400, 'Khoảng báo cáo phải từ 1 đến 366 ngày.');
  return {
    from: dayString(start),
    to: dayString(end),
    start,
    end,
    until: new Date(+end + DAY),
    days,
  };
}
export async function sqlDashboardUsers(unit: SqlUnit, now = new Date()) {
  const local = new Date(+now + VN),
    start = (offset: number) =>
      new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + offset, 1) - VN),
    currentStart = start(0),
    previousStart = start(-1),
    previousEnd = new Date(Math.min(+currentStart, +previousStart + +now - +currentStart));
  const counts = await unit.one(
    `SELECT COUNT(*) AS total,SUM(created_at>=? AND created_at<=?) AS current,SUM(created_at>=? AND created_at<?) AS previous FROM users`,
    [currentStart, now, previousStart, previousEnd],
  );
  const current = Number(counts!.current || 0),
    previous = Number(counts!.previous || 0),
    monthly = await unit.rows(
      "SELECT DATE_FORMAT(DATE_ADD(created_at,INTERVAL 7 HOUR),'%Y-%m') AS label,COUNT(*) AS count FROM users WHERE created_at>=? AND created_at<=? GROUP BY label",
      [start(-5), now],
    );
  return {
    asOf: now.toISOString(),
    total: Number(counts!.total),
    current,
    previous,
    difference: current - previous,
    percent: previous ? Math.round(((current - previous) / previous) * 1000) / 10 : null,
    currentFrom: currentStart.toISOString(),
    previousFrom: previousStart.toISOString(),
    previousTo: previousEnd.toISOString(),
    monthly: Array.from({ length: 6 }, (_, index) => {
      const label = new Date(+start(index - 5) + VN).toISOString().slice(0, 7);
      return { label, count: Number(monthly.find((row) => row.label === label)?.count || 0) };
    }),
  };
}
async function businessRows(unit: SqlUnit) {
  const ids = await unit.rows(
      "SELECT o.id,o.service_type FROM orders o JOIN quotes q ON q.order_id=o.id AND q.is_current=1 WHERE o.service_type IN ('yearbook','rental') AND q.accepted_at IS NOT NULL",
    ),
    result: Record<string, any>[] = [];
  for (const item of ids) {
    let fee: number,
      target: number,
      net: number,
      security = 0,
      pending = false,
      canRefund = false,
      valueAt: any,
      status: string,
      service: string,
      id: string,
      cancelled = false;
    if (item.service_type === 'yearbook') {
      const row = await loadYearbook(unit, String(item.id)),
        quote = await yearbookQuote(unit, String(item.id)),
        payments = await yearbookPayments(unit, String(item.id)),
        changes = await yearbookChanges(unit, String(item.id));
      const change = changes.current;
      fee =
        change?.status === 'applied' && change.finalPayable !== undefined
          ? change.finalPayable
          : quote.current?.total || 0;
      target = fee;
      net = payments.netReceived;
      canRefund = change?.status === 'applied';
      status = row.lifecycle;
      cancelled = status === 'cancelled';
      valueAt = cancelled ? change?.accepted_at : row.accepted_at;
      service = 'photography';
      id = await unit.external('orders', item.id, 'bookings');
    } else {
      const row = await loadRental(unit, String(item.id));
      status = row.status;
      cancelled = status === 'cancelled';
      fee = cancelled
        ? Number(row.change?.finalFee || 0)
        : row.settlement?.acceptedAt
          ? row.settlement.total
          : row.quote.fee;
      net = netRental(row);
      target = cancelled ? fee : row.returnedAt ? fee : rentalCharge(row.quote);
      security =
        cancelled || row.returnedAt || row.quote.depositKind === 'advance' ? 0 : row.quote.deposit;
      pending = !!row.returnedAt && !row.settlement?.acceptedAt;
      canRefund = cancelled || !!row.settlement?.acceptedAt;
      valueAt = cancelled ? row.change?.acceptedAt : row.settlement?.acceptedAt;
      service = 'rental';
      id = row._id;
    }
    result.push({
      _id: id,
      referenceId: id,
      service,
      status,
      fee,
      netReceived: net,
      target,
      due: Math.max(0, target - net),
      refundDue: canRefund ? Math.max(0, net - target) : 0,
      depositHeld: Math.min(security, Math.max(0, net)),
      unsettledSurplus: pending ? Math.max(0, net - fee) : 0,
      valueAt,
      valueKind: cancelled ? 'cancellation' : 'service',
    });
  }
  return result;
}
export function analyticsRoutes() {
  const dashboard = Router(),
    reports = Router();
  dashboard.use(sqlProtect);
  reports.use(sqlProtect, roles(0, 1));
  dashboard.get(
    '/photographer',
    roles(3),
    handle(async (req, res) => {
      const period = String(req.query.period || 'month'),
        service = String(req.query.service || ''),
        metric = req.query.metric === undefined ? undefined : String(req.query.metric);
      if (
        !['month', 'previous', 'quarter', 'year'].includes(period) ||
        !['', 'concept', 'yearbook'].includes(service) ||
        (metric && !(dashboardMetrics as readonly string[]).includes(metric))
      )
        throw new SqlProblem(400, 'Bộ lọc thống kê không hợp lệ.');
      const page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        group = integer(req.query.group ?? 0, 'Nhóm', 0, 4),
        now = Date.now(),
        range = dashboardRange(period as DashboardPeriod, now);
      const rows = await readSql((unit) =>
        shootRows(unit, actor(req), service, true, '', 1, 20, range),
      );
      sendResponse(
        res,
        200,
        true,
        'OK',
        photographerDashboard(
          rows.data as DashboardOrder[],
          period as DashboardPeriod,
          now,
          metric as DashboardMetric | undefined,
          group,
          page,
        ),
      );
    }),
  );
  dashboard.get(
    '/',
    roles(0, 1, 3),
    handle(async (req, res) => {
      const user = actor(req),
        admin = user.roles.some((role) => role === 0 || role === 1),
        months = integer(req.query.months ?? 12, 'Số tháng', 1, 24),
        now = new Date(),
        local = new Date(+now + VN);
      const start = new Date(
          Date.UTC(local.getUTCFullYear(), local.getUTCMonth() - months, local.getUTCDate()) - VN,
        ),
        until = new Date(
          Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - VN,
        );
      const result = await readSql(async (unit) => {
        const selected = admin
          ? req.query.userId
            ? await unit.resolve('users', req.query.userId, ['users'])
            : null
          : user.sqlId;
        const rows = await unit.rows(
          "SELECT DATE_FORMAT(DATE_ADD(transaction_at,INTERVAL 7 HOUR),'%Y-%m-%d') AS label,type,SUM(amount) AS amount FROM finance_transactions WHERE transaction_at>=? AND transaction_at<? AND (? IS NULL OR created_by=?) GROUP BY label,type ORDER BY label",
          [start, until, selected, selected],
        );
        const income = rows
            .filter((row) => row.type === 'income')
            .reduce((sum, row) => sum + integer(row.amount), 0),
          expense = rows
            .filter((row) => row.type === 'expense')
            .reduce((sum, row) => sum + integer(row.amount), 0);
        const daily = [...new Set(rows.map((row) => row.label))].map((label) => ({
          label,
          income: integer(
            rows.find((row) => row.label === label && row.type === 'income')?.amount || 0,
          ),
          expense: integer(
            rows.find((row) => row.label === label && row.type === 'expense')?.amount || 0,
          ),
        }));
        const classes = await unit.one(
          'SELECT COUNT(*) AS count FROM classYearbook WHERE created_at>=? AND created_at<? AND (? IS NULL OR created_by=?)',
          [start, until, selected, selected],
        );
        const scope =
          '(? IS NULL OR EXISTS(SELECT 1 FROM schedule_crew crew WHERE crew.schedule_id=s.id AND crew.user_id=?))';
        const count = await unit.one(
          'SELECT COUNT(*) AS count FROM schedules s WHERE s.shoot_date>=? AND s.shoot_date<? AND ' +
            scope,
          [dayString(start), dayString(until), selected, selected],
        );
        const upcoming = await unit.rows(
          'SELECT s.* FROM schedules s WHERE s.shoot_date>=? AND ' +
            scope +
            ' ORDER BY s.shoot_date,s.id LIMIT 10',
          [dayString(now), selected, selected],
        );
        return {
          totals: { income, expense, profit: income - expense },
          daily,
          customerCount: Number(classes!.count),
          scheduleCount: Number(count!.count),
          showSchedules: true,
          upcomingSchedules: await Promise.all(upcoming.map((row) => scheduleDto(unit, row))),
          ...(admin ? { users: await sqlDashboardUsers(unit, now) } : {}),
        };
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  reports.get(
    '/finance',
    handle(async (req, res) => {
      const range = analyticsRange(req.query.from, req.query.to),
        page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        view = String(req.query.view || 'cash'),
        service = String(req.query.service || 'all');
      if (
        !['cash', 'agreed', 'due', 'refund'].includes(view) ||
        !['all', 'photography', 'rental', 'unclassified'].includes(service)
      )
        throw new SqlProblem(400, 'Bộ lọc báo cáo không hợp lệ.');
      const result = await readSql(async (unit) => {
        const cashRaw = await unit.rows(
          'SELECT t.*,o.service_type FROM finance_transactions t LEFT JOIN orders o ON o.id=t.order_id WHERE t.transaction_at>=? AND t.transaction_at<? ORDER BY t.transaction_at DESC,t.id DESC',
          [range.start, range.until],
        );
        const cashRows = await Promise.all(
          cashRaw.map(async (row) => ({
            _id: await unit.external('finance_transactions', row.id, 'transactions'),
            date: row.transaction_at,
            type: row.type,
            amount: integer(row.amount),
            service:
              row.service_type === 'yearbook'
                ? 'photography'
                : row.service_type === 'rental'
                  ? 'rental'
                  : 'unclassified',
            referenceId:
              row.order_id && row.service_type !== 'concept'
                ? await unit.external(
                    'orders',
                    row.order_id,
                    row.service_type === 'rental' ? 'rentalorders' : 'bookings',
                  )
                : undefined,
          })),
        );
        const cash = [...new Set(cashRows.map((row) => row.service))].map((name) => ({
          _id: name,
          count: cashRows.filter((row) => row.service === name).length,
          income: cashRows
            .filter((row) => row.service === name && row.type === 'income')
            .reduce((sum, row) => sum + row.amount, 0),
          expense: cashRows
            .filter((row) => row.service === name && row.type === 'expense')
            .reduce((sum, row) => sum + row.amount, 0),
        }));
        const business = await businessRows(unit),
          inPeriod = (row: any) =>
            row.valueAt &&
            +new Date(row.valueAt) >= +range.start &&
            +new Date(row.valueAt) < +range.until;
        const snapshot = ['photography', 'rental']
          .filter((name) => business.some((row) => row.service === name))
          .map((name) => {
            const rows = business.filter((row) => row.service === name);
            return {
              _id: name,
              count: rows.length,
              ...Object.fromEntries(
                ['agreedValue', 'due', 'refundDue', 'depositHeld', 'unsettledSurplus'].map(
                  (key) => [
                    key,
                    rows.reduce((sum, row) => sum + row[key === 'agreedValue' ? 'fee' : key], 0),
                  ],
                ),
              ),
            };
          });
        const accepted = ['photography', 'rental']
          .filter((name) => business.some((row) => row.service === name && inPeriod(row)))
          .map((name) => {
            const rows = business.filter((row) => row.service === name && inPeriod(row));
            return {
              _id: name,
              count: rows.length,
              serviceValue: rows
                .filter((row) => row.valueKind === 'service')
                .reduce((sum, row) => sum + row.fee, 0),
              cancellationValue: rows
                .filter((row) => row.valueKind === 'cancellation')
                .reduce((sum, row) => sum + row.fee, 0),
            };
          });
        const rows = (
          view === 'cash'
            ? cashRows
            : business.filter((row) =>
                view === 'agreed'
                  ? inPeriod(row)
                  : view === 'due'
                    ? row.due > 0
                    : row.refundDue > 0,
              )
        ).filter((row) => service === 'all' || row.service === service);
        if (view !== 'cash')
          rows.sort((a: any, b: any) =>
            view === 'agreed'
              ? +new Date(b.valueAt || 0) - +new Date(a.valueAt || 0)
              : view === 'due'
                ? b.due - a.due
                : b.refundDue - a.refundDue,
          );
        return {
          cash,
          snapshot,
          accepted,
          rows: rows.slice((page - 1) * 20, page * 20),
          total: rows.length,
        };
      });
      sendResponse(
        res,
        200,
        true,
        'OK',
        {
          range: { from: range.from, to: range.to, days: range.days },
          generatedAt: new Date(),
          cash: result.cash,
          snapshot: result.snapshot,
          accepted: result.accepted,
          rows: result.rows,
          view,
          service,
        },
        { page, limit: 20, total: result.total },
      );
    }),
  );
  reports.get(
    '/inventory',
    handle(async (req, res) => {
      const range = analyticsRange(req.query.from, req.query.to),
        page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        q = String(req.query.q || '');
      if (q.length > 100) throw new SqlProblem(400, 'Tên mẫu tìm kiếm không hợp lệ.');
      const result = await readSql(async (unit) => {
        const costumes = await unit.rows(
          'SELECT c.id,c.name,i.size,i.`condition`,i.quantity FROM costumes c LEFT JOIN costume_inventory i ON i.costume_id=c.id WHERE LOCATE(?,c.name)>0 ORDER BY c.id,i.id',
          [q.trim()],
        );
        const rows = new Map<string, { row: Record<string, any>; days: number[] }>(),
          rowFor = (id: string, name: string, size: string) => {
            const key = id + ':' + size;
            if (!rows.has(key))
              rows.set(key, {
                row: {
                  costumeSqlId: id,
                  name,
                  size,
                  good: 0,
                  photographyDays: 0,
                  rentalDays: 0,
                  peak: 0,
                  overCapacityDays: 0,
                  unknownSchedules: 0,
                  invalidIntervals: 0,
                  utilization: null,
                  missingCostume: false,
                },
                days: Array(range.days).fill(0),
              });
            return rows.get(key)!;
          };
        for (const costume of costumes)
          if (costume.size) {
            const entry = rowFor(String(costume.id), costume.name, costume.size);
            if (costume.condition === 'good') entry.row.good += Number(costume.quantity);
          }
        const reservations = await unit.rows(
          `SELECT r.*,c.name,o.service_type,ro.status AS rental_status,ro.checked_out_at,ro.returned_at FROM costume_reservations r JOIN costumes c ON c.id=r.costume_id LEFT JOIN orders o ON o.id=r.order_id LEFT JOIN rental_orders ro ON ro.order_id=r.order_id WHERE r.status NOT IN ('transferred','expired','released','temporary','held') AND LOCATE(?,c.name)>0 AND (r.phase='schedule' OR (r.phase='rental' AND ro.status IN ('confirmed','checked_out','returned','completed')))`,
          [q.trim()],
        );
        const overdue = new Set<string>();
        for (const reservation of reservations) {
          const rental = reservation.phase === 'rental',
            historical = rental && ['returned', 'completed'].includes(reservation.rental_status),
            late =
              rental &&
              reservation.rental_status === 'checked_out' &&
              reservation.return_date < dayString(new Date());
          const receive = historical
              ? dayString(reservation.checked_out_at)
              : reservation.receive_date,
            returned = historical
              ? dayString(reservation.returned_at)
              : late
                ? range.to
                : reservation.return_date;
          const first = Math.max(0, (+new Date(receive + 'T00:00:00+07:00') - +range.start) / DAY),
            last = Math.min(
              range.days - 1,
              (+new Date(returned + 'T00:00:00+07:00') - +range.start) / DAY,
            );
          if (last < first) continue;
          const entry = rowFor(String(reservation.costume_id), reservation.name, reservation.size),
            quantity = integer(reservation.quantity);
          entry.row[rental ? 'rentalDays' : 'photographyDays'] += quantity * (last - first + 1);
          for (let index = first; index <= last; index++) entry.days[index] += quantity;
          if (late) overdue.add(String(reservation.order_id));
        }
        const unknown = await unit.rows(
          "SELECT c.costume_id,COUNT(*) AS count FROM schedule_costumes c JOIN schedules s ON s.id=c.schedule_id JOIN costumes x ON x.id=c.costume_id WHERE s.status IN ('pending','confirmed','completed') AND s.shoot_date>=? AND s.shoot_date<=? AND LOCATE(?,x.name)>0 AND NOT EXISTS(SELECT 1 FROM costume_reservations r WHERE r.schedule_id=s.id AND r.costume_id=c.costume_id) GROUP BY c.costume_id",
          [range.from, range.to, q.trim()],
        );
        for (const item of unknown)
          if (
            ![...rows.values()].some((value) => value.row.costumeSqlId === String(item.costume_id))
          ) {
            const costume = costumes.find((c) => String(c.id) === String(item.costume_id));
            rowFor(
              String(item.costume_id),
              costume?.name || 'Mẫu không còn trong kho',
              'Chưa rõ size',
            );
          }
        const data: Record<string, any>[] = [];
        for (const entry of rows.values()) {
          const row = entry.row;
          row.unknownSchedules = Number(
            unknown.find((item) => String(item.costume_id) === row.costumeSqlId)?.count || 0,
          );
          row.peak = Math.max(...entry.days);
          row.overCapacityDays = entry.days.filter((count) => count > row.good).length;
          row.utilization =
            row.good && !row.unknownSchedules
              ? ((row.photographyDays + row.rentalDays) / (row.good * range.days)) * 100
              : null;
          const { costumeSqlId, ...publicRow } = row;
          data.push({
            ...publicRow,
            costumeId: await unit.external('costumes', costumeSqlId, 'costumes'),
          });
        }
        data.sort(
          (a, b) =>
            b.overCapacityDays - a.overCapacityDays ||
            b.peak - a.peak ||
            a.name.localeCompare(b.name, 'vi') ||
            a.size.localeCompare(b.size),
        );
        return {
          rows: data.slice((page - 1) * 20, page * 20),
          total: data.length,
          summary: {
            good: data.reduce((sum, row) => sum + row.good, 0),
            photographyDays: data.reduce((sum, row) => sum + row.photographyDays, 0),
            rentalDays: data.reduce((sum, row) => sum + row.rentalDays, 0),
            conflictRows: data.filter((row) => row.overCapacityDays > 0).length,
            unknownSchedules: unknown.reduce((sum, row) => sum + Number(row.count), 0),
            missingCostumes: 0,
            invalidIntervals: 0,
            overdueOrders: overdue.size,
          },
        };
      });
      sendResponse(
        res,
        200,
        true,
        'OK',
        {
          range: { from: range.from, to: range.to, days: range.days },
          generatedAt: new Date(),
          rows: result.rows,
          summary: result.summary,
        },
        { page, limit: 20, total: result.total },
      );
    }),
  );
  return { dashboard, reports };
}

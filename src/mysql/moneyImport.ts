import { integer, json } from './database';
import { sourceTime, type ImportPlan, type ImportRef } from './importPlan';
import { sourceId } from './preflight';
import type { SourceSnapshot } from './sourceSnapshot';

export function addMoneyImport(plan: ImportPlan, snapshot: SourceSnapshot) {
  const all = (name: string) => snapshot.collections[name] || [];
  const ref = (collection: string, value: any, table: string, path = '') =>
    plan.ref(collection, value, table, path);
  const order = (row: any) =>
    row.workflowBooking || row.booking
      ? ref('bookings', row.workflowBooking || row.booking, 'orders')
      : row.conceptOrder
        ? ref('conceptorders', row.conceptOrder, 'orders')
        : row.rentalOrder
          ? ref('rentalorders', row.rentalOrder, 'orders')
          : null;
  for (const row of all('sepayreceipts'))
    plan.add('sepayreceipts', row, 'sepay_receipts', {
      mode: row.mode,
      provider_transaction_id: row.providerTransactionId,
      bank_reference: row.bankReference ?? null,
      gateway: row.gateway,
      account_number: row.accountNumber,
      content: row.content,
      code: row.code ?? null,
      amount: row.amount,
      direction: row.direction,
      transaction_at: sourceTime(row.transactionDate),
      order_id: order(row),
      status: row.status,
      reason: row.reason ?? null,
      has_conflict: !!row.hasConflict,
      conflicts: json(row.conflicts || []),
      payload_hash: row.payloadHash,
      resolved_by: ref('users', row.resolvedBy, 'users'),
      resolution_note: row.resolutionNote ?? null,
      resolved_at: sourceTime(row.resolvedAt),
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  const embeddedPayments = new Map<
    string,
    { target: ImportRef; amount: number; kind: string; order: ImportRef }
  >();
  for (const collection of ['bookingworkflows', 'conceptorders', 'rentalorders'])
    for (const row of all(collection)) {
      const orderId = ref(
        collection === 'bookingworkflows' ? 'bookings' : collection,
        collection === 'bookingworkflows' ? row.booking : row._id,
        'orders',
      )!;
      const requestRows: { source: any; target: ImportRef; received: number }[] = [];
      const requests =
        collection === 'bookingworkflows' && row.depositPayment
          ? [{ ...row.depositPayment, kind: 'deposit' }]
          : row.paymentRequests || [];
      for (const [index, request] of requests.entries()) {
        const amount = integer(request.amount, 'Source request amount', 1);
        let status = request.status;
        if (collection === 'bookingworkflows') {
          const net = (row.payments || []).reduce(
            (sum: number, p: any) => sum + (p.kind === 'refund' ? -p.amount : p.amount),
            0,
          );
          status =
            net >= amount && row.resources?.schedule && row.lifecycle !== 'cancelled'
              ? 'paid'
              : row.packageReservation?.status === 'held' && row.lifecycle === 'awaiting_deposit'
                ? 'pending'
                : 'void';
        }
        if (!['pending', 'paid', 'void'].includes(status))
          throw new Error('Unsupported source payment request status');
        const target = plan.add(
          collection,
          row,
          'payment_requests',
          {
            order_id: orderId,
            kind: request.kind,
            reference: request.reference,
            amount,
            provider: request.provider ?? (request.mode ? 'sepay' : null),
            mode: request.mode ?? null,
            bank_code: request.bankCode ?? null,
            bank_gateway: request.bankGateway ?? null,
            bank_name: request.bankName ?? null,
            account_number: request.accountNumber ?? null,
            account_name: request.accountName ?? null,
            status,
            expires_at: sourceTime(request.expiresAt),
            created_at: sourceTime(request.createdAt || row.createdAt),
          },
          'paymentRequest:' + index,
        );
        if (request._id) plan.alias(target, collection, sourceId(request), 'payment_requests');
        plan.alias(
          target,
          collection,
          sourceId(row),
          'payment_requests',
          'paymentRequestReference:' + request.reference,
        );
        requestRows.push({ source: request, target, received: 0 });
      }
      for (const [index, payment] of (row.payments || []).entries()) {
        const amount = integer(payment.amount, 'Source payment amount', 1);
        const source =
          payment.source ??
          (payment.receipt || payment.providerReceipt
            ? 'sepay'
            : payment.actor || payment.recordedBy
              ? 'manual'
              : null);
        if (source === null) throw new Error('Source payment lacks provider/actor provenance');
        let request: (typeof requestRows)[number] | undefined;
        if (!['refund', 'unallocated'].includes(payment.kind)) {
          const sameKind = requestRows.filter((value) => value.source.kind === payment.kind);
          const exact = sameKind.filter((value) => value.source.reference === payment.reference);
          if (exact.length === 1) request = exact[0];
          else if (exact.length === 0 && sameKind.length === 1) request = sameKind[0];
          else if (sameKind.length > 0)
            throw new Error('Ambiguous source payment/request relation');
          if (request) {
            request.received += amount;
            if (request.received > integer(request.source.amount))
              throw new Error('Source request credited above original amount');
          }
        }
        const target = plan.add(
          collection,
          row,
          'payments',
          {
            order_id: orderId,
            request_id: request?.target ?? null,
            kind: payment.kind,
            amount,
            method: payment.method ?? null,
            reference: payment.reference ?? null,
            source,
            provider_receipt_id: ref(
              'sepayreceipts',
              payment.providerReceipt || payment.receipt,
              'sepay_receipts',
            ),
            recorded_by: ref('users', payment.recordedBy || payment.actor, 'users'),
            received_at: sourceTime(payment.receivedAt || payment.at),
          },
          'payment:' + index,
        );
        const id = sourceId(payment);
        if (!id) throw new Error('Source embedded payment lacks identity');
        plan.alias(target, collection, id, 'payments');
        if (embeddedPayments.has(id)) throw new Error('Duplicate embedded payment identity');
        embeddedPayments.set(id, { target, amount, kind: payment.kind, order: orderId });
      }
      for (const request of requestRows) {
        if (
          request.source.received !== undefined &&
          integer(request.source.received) !== request.received
        )
          throw new Error('Source request received amount does not match payment ledger');
        if (request.source.status === 'paid' && request.received !== integer(request.source.amount))
          throw new Error('Paid source request does not match payment ledger');
      }
    }
  const linked = new Set<string>();
  for (const row of all('transactions')) {
    const paymentId = sourceId(row.workflowPayment || row.conceptPayment || row.rentalPayment),
      payment = paymentId ? embeddedPayments.get(paymentId) : undefined;
    if (paymentId && !payment)
      throw new Error('Finance transaction points to missing embedded payment');
    if (payment) {
      if (linked.has(paymentId)) throw new Error('Multiple finance transactions for one payment');
      if (
        integer(row.amount) !== payment.amount ||
        (row.type === 'expense') !== (payment.kind === 'refund')
      )
        throw new Error('Payment/finance amount or direction mismatch');
      const linkedOrder = order(row);
      if (!linkedOrder || plan.target(linkedOrder) !== plan.target(payment.order))
        throw new Error('Payment/finance order mismatch');
      linked.add(paymentId);
    }
    plan.add('transactions', row, 'finance_transactions', {
      order_id: order(row),
      payment_id: payment?.target ?? null,
      class_id: ref('classes', row.customer, 'classYearbook'),
      category_id: ref('categories', row.categoryId, 'finance_categories'),
      type: row.type,
      amount: integer(row.amount),
      description: row.description ?? null,
      transaction_at: sourceTime(row.date),
      created_by: ref('users', row.createdBy, 'users'),
      refund_processed: !!row.accountantRefunded,
      payment_source: row.paymentSource ?? null,
      provider_receipt_id: ref('sepayreceipts', row.providerReceipt, 'sepay_receipts'),
      created_at: sourceTime(row.createdAt),
      updated_at: sourceTime(row.updatedAt),
    });
  }
  if (linked.size !== embeddedPayments.size)
    throw new Error(
      'Source payment lacks its finance transaction; explicit reconciliation required',
    );
}

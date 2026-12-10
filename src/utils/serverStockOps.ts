/**
 * Stock operations performed by the local warehouse server.
 *
 * Each function here mirrors one of the atomic helpers in
 * atomicStockTransactions.ts, but instead of running a client-side Firestore
 * transaction it posts to an endpoint that does the whole thing inside a single
 * SQLite transaction. That is the point of the local backend: the decision to
 * allow or refuse a stock movement is made where the data is, not across a
 * network round trip.
 *
 * Return shapes match the Firestore versions, so callers do not change.
 */

import { local } from '../data/store';
import { peekActiveIdempotencyKey } from './idempotency';
import { Inward, Outward, Product, UserRole } from '../types';

function post<T = any>(path: string, body: any): Promise<T> {
  // Fall back to the key of the enclosing runIdempotent scope when the caller
  // did not pass one. Read synchronously, before any await.
  const idempotencyKey = body.idempotencyKey || peekActiveIdempotencyKey() || undefined;
  return local.request<T>(`/api/stock/${path}`, {
    method: 'POST',
    body: { ...body, idempotencyKey },
    timeoutMs: 30000
  });
}

/** Reads a document out of the local mirror, for fields the caller expects back. */
function mirrored(collection: string, id: string): any {
  return local.readDoc(collection, id) || {};
}

export async function postInward(inward: Omit<Inward, 'id'>, barcode: string, idempotencyKey?: string) {
  const result = await post<{ inwardId: string; movementId: string }>('inward', {
    inward,
    barcode,
    idempotencyKey
  });
  return {
    inwardId: result.inwardId,
    movementId: result.movementId,
    stockDocId: `${inward.warehouseId}_${inward.itemCode}`
  };
}

export async function postOutward(outward: Omit<Outward, 'id'>, barcode: string, idempotencyKey?: string) {
  const result = await post<{ outwardId: string; movementId: string }>('outward', {
    outward,
    barcode,
    idempotencyKey
  });
  return {
    outwardId: result.outwardId,
    movementId: result.movementId,
    stockDocId: `${outward.warehouseId}_${outward.itemCode}`
  };
}

export async function updateTransferStatus(params: {
  id: string;
  nextStatus: string;
  remarks?: string;
  receiptDetails?: any;
  productBarcodes?: Record<string, string>;
  idempotencyKey?: string;
}) {
  const result = await post<{ success: boolean; oldStatus: string; nextStatus: string }>(
    'transfer-status',
    params
  );
  return { success: true, oldStatus: result.oldStatus, nextStatus: result.nextStatus };
}

export async function undoTransfer(params: {
  transferId: string;
  targetStatus: 'Pending Approval' | 'Draft';
  productBarcodes?: Record<string, string>;
  idempotencyKey?: string;
}) {
  const transfer = mirrored('transfers', params.transferId);
  const result = await post<{ success: boolean; transferNumber: string }>('undo-transfer', params);
  return {
    success: true,
    transferNumber: result.transferNumber || transfer.transferNumber || ''
  };
}

export async function postAdjustment(adj: {
  itemCode: string;
  itemName: string;
  warehouseId: string;
  warehouseName: string;
  barcode: string;
  type: string;
  qty: number;
  reason: string;
  remarks: string;
  idempotencyKey?: string;
}) {
  const result = await post<{ overrideDocNo: string; movementId: string }>('adjustment', adj);
  return {
    movementId: result.movementId,
    overrideDocNo: result.overrideDocNo,
    stockDocId: `${adj.warehouseId}_${adj.itemCode}`
  };
}

export async function reverseMovement(params: {
  movementId: string;
  reason?: string;
  barcode?: string;
  idempotencyKey?: string;
}) {
  const result = await post<{ revRef: string; movementId: string }>('reverse-movement', params);
  return { reversalMovementId: result.movementId, revRef: result.revRef };
}

export async function deleteInward(inwardId: string, barcode?: string, idempotencyKey?: string) {
  const inward = mirrored('inwards', inwardId);
  await post('delete-inward', { inwardId, barcode, idempotencyKey });
  return { success: true, grnNumber: inward.grnNumber || '' };
}

export async function deleteOutward(outwardId: string, barcode?: string, idempotencyKey?: string) {
  const outward = mirrored('outwards', outwardId);
  await post('delete-outward', { outwardId, barcode, idempotencyKey });
  return { success: true, dispatchNumber: outward.dispatchNumber || '' };
}

export async function deleteOutwardGroup(
  dispatchNumber: string,
  productBarcodes?: Record<string, string>,
  idempotencyKey?: string
) {
  const result = await post<{ lines: number }>('delete-outward-group', {
    dispatchNumber,
    productBarcodes,
    idempotencyKey
  });
  return { success: true, dispatchNumber, deletedCount: result.lines };
}

export async function editOutwardGroup(params: {
  dispatchNumber: string;
  updatedVoucher: any;
  updatedItems: Array<{ itemCode: string; itemName: string; qty: number }>;
  productBarcodes?: Record<string, string>;
  idempotencyKey?: string;
}) {
  const result = await post<{ updatedItemCount: number }>('edit-outward-group', params);
  return {
    success: true,
    dispatchNumber: params.dispatchNumber,
    updatedItemCount: result.updatedItemCount
  };
}

export async function deleteTransfer(
  transferId: string,
  productBarcodes?: Record<string, string>,
  idempotencyKey?: string
) {
  const transfer = mirrored('transfers', transferId);
  await post('delete-transfer', { transferId, productBarcodes, idempotencyKey });
  return { success: true, transferNumber: transfer.transferNumber || '' };
}

export async function addProductWithInitialStock(params: {
  product: Product;
  openingStock?: number;
  openingWarehouseId?: string;
  warehouseName?: string;
  idempotencyKey?: string;
}) {
  const result = await post<{ productId: string }>('add-product', params);
  return {
    productId: result.productId,
    stockDocId:
      params.openingWarehouseId && params.openingStock
        ? `${params.openingWarehouseId}_${params.product.itemCode}`
        : undefined
  };
}

/** Recomputes balances against the ledger. One statement on the server. */
export async function reconcile() {
  return local.request('/api/stock/reconcile');
}

/**
 * Writes an audit entry server-side.
 *
 * The server stamps the acting user from the session, so an entry cannot claim
 * to be somebody else — which the Firestore version could not prevent.
 */
export async function writeAudit(action: string, module: string, details: string) {
  return local.request('/api/audit', { method: 'POST', body: { action, module, details } });
}

export type { UserRole };

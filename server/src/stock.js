/**
 * Atomic stock operations.
 *
 * Every exported operation runs inside one SQLite transaction: either all of
 * its writes land (stock buckets, ledger entries, the document itself and the
 * change-log rows) or none do. SQLite serialises writers, so two terminals
 * posting against the same SKU cannot interleave.
 *
 * The business rules here are ported from src/utils/atomicStockTransactions.ts
 * so that behaviour does not change when the backend does.
 */

import crypto from 'node:crypto';
import { getDb, recordChange, stockRowToDoc, movementRowToDoc } from './db.js';

const BUCKETS = {
  availableQty: 'available_qty',
  reservedQty: 'reserved_qty',
  inTransitQty: 'in_transit_qty',
  damagedQty: 'damaged_qty'
};

export function newId(prefix) {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(5).toString('hex')}`;
}

export function stockDocId(warehouseId, itemCode) {
  return `${warehouseId}_${itemCode}`;
}

function nowParts() {
  const now = new Date();
  return {
    iso: now.toISOString(),
    date: now.toISOString().slice(0, 10),
    time: now.toTimeString().slice(0, 8)
  };
}

/**
 * Locates the stock row for a warehouse/item pair.
 *
 * The warehouse is matched on id first and on name second, because the legacy
 * Firestore data keyed some stock rows by warehouse code and others by name.
 */
function findStockRow(warehouseId, itemCode, warehouseName) {
  const db = getDb();
  let row = db
    .prepare(`SELECT * FROM stocks WHERE warehouse_id = ? AND item_code = ?`)
    .get(warehouseId, itemCode);
  if (row) return row;

  if (warehouseName) {
    row = db
      .prepare(
        `SELECT * FROM stocks
          WHERE lower(warehouse_name) = lower(?) AND item_code = ?
          LIMIT 1`
      )
      .get(warehouseName, itemCode);
    if (row) return row;
  }
  return null;
}

/**
 * Applies a signed delta to one inventory bucket, creating the stock row if it
 * does not exist. Refuses to drive any bucket negative, with the same message
 * shape the client already shows operators.
 */
function applyStockDelta(ctx, { warehouseId, warehouseName, itemCode, itemName, barcode, field, delta }) {
  const column = BUCKETS[field];
  if (!column) throw new Error(`Unknown inventory bucket: ${field}`);

  const db = getDb();
  const existing = findStockRow(warehouseId, itemCode, warehouseName);
  const { iso } = nowParts();

  const current = {
    available_qty: existing?.available_qty ?? 0,
    reserved_qty: existing?.reserved_qty ?? 0,
    in_transit_qty: existing?.in_transit_qty ?? 0,
    damaged_qty: existing?.damaged_qty ?? 0
  };

  const next = { ...current, [column]: current[column] + delta };

  if (next[column] < 0) {
    const labels = {
      available_qty: 'available',
      reserved_qty: 'reserved',
      in_transit_qty: 'in-transit',
      damaged_qty: 'damaged'
    };
    throw new StockError(
      `Insufficient ${labels[column]} stock for SKU ${itemCode} in ${warehouseName || warehouseId}. ` +
        `Current ${labels[column]}: ${current[column]}, requested reduction: ${Math.abs(delta)}.`
    );
  }

  const total =
    next.available_qty + next.reserved_qty + next.in_transit_qty + next.damaged_qty;

  const id = existing?.id || stockDocId(warehouseId, itemCode);

  if (existing) {
    db.prepare(
      `UPDATE stocks
          SET available_qty = ?, reserved_qty = ?, in_transit_qty = ?, damaged_qty = ?,
              total_qty = ?, item_name = COALESCE(NULLIF(item_name, ''), ?),
              barcode = COALESCE(NULLIF(barcode, ''), ?),
              warehouse_name = COALESCE(NULLIF(warehouse_name, ''), ?),
              updated_at = ?
        WHERE id = ?`
    ).run(
      next.available_qty,
      next.reserved_qty,
      next.in_transit_qty,
      next.damaged_qty,
      total,
      itemName || '',
      barcode || '',
      warehouseName || '',
      iso,
      id
    );
  } else {
    db.prepare(
      `INSERT INTO stocks
         (id, warehouse_id, warehouse_name, item_code, item_name, barcode,
          available_qty, reserved_qty, in_transit_qty, damaged_qty, total_qty, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      warehouseId,
      warehouseName || '',
      itemCode,
      itemName || '',
      barcode || '',
      next.available_qty,
      next.reserved_qty,
      next.in_transit_qty,
      next.damaged_qty,
      total,
      iso
    );
  }

  const row = db.prepare(`SELECT * FROM stocks WHERE id = ?`).get(id);
  const doc = stockRowToDoc(row);
  recordChange('stocks', id, 'set', doc, ctx.uid);
  return doc;
}

function appendMovement(ctx, movement) {
  const db = getDb();
  const { iso, date, time } = nowParts();
  const id = movement.id || newId('mvt');

  db.prepare(
    `INSERT INTO movements
       (id, date, time, item_code, item_name, warehouse_id, warehouse_name,
        qty, transaction_type, reference_number, user, remarks, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    id,
    movement.date || date,
    movement.time || time,
    movement.itemCode,
    movement.itemName || '',
    movement.warehouseId,
    movement.warehouseName || '',
    movement.qty,
    movement.transactionType,
    movement.referenceNumber || '',
    movement.user || ctx.userName || '',
    movement.remarks || '',
    iso
  );

  const row = db.prepare(`SELECT * FROM movements WHERE id = ?`).get(id);
  const doc = movementRowToDoc(row);
  recordChange('movements', id, 'set', doc, ctx.uid);
  return doc;
}

function putDoc(ctx, collection, id, data) {
  const db = getDb();
  const { iso } = nowParts();
  const docId = id || newId(collection.slice(0, 3));
  const payload = { ...data, id: docId };
  db.prepare(
    `INSERT INTO docs (collection, id, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(collection, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`
  ).run(collection, docId, JSON.stringify(payload), iso);
  recordChange(collection, docId, 'set', payload, ctx.uid);
  return payload;
}

function readDoc(collection, id) {
  const row = getDb()
    .prepare(`SELECT data FROM docs WHERE collection = ? AND id = ?`)
    .get(collection, id);
  return row ? JSON.parse(row.data) : null;
}

function removeDoc(ctx, collection, id) {
  getDb().prepare(`DELETE FROM docs WHERE collection = ? AND id = ?`).run(collection, id);
  recordChange(collection, id, 'delete', null, ctx.uid);
}

/** Business-rule failure, as opposed to a bug: surfaced to the operator as 409. */
export class StockError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StockError';
    this.status = 409;
  }
}

/* ------------------------------------------------------------- idempotency */

/**
 * Claims a key, runs the operation, and stores its result.
 *
 * A replayed request returns the original result rather than repeating the
 * work. The UNIQUE primary key does the mutual exclusion, so unlike the
 * Firestore implementation there is no lease to expire and no stale lock to
 * take over.
 */
export function runIdempotent(key, ctx, operation) {
  const db = getDb();
  if (!key) return operation();

  const existing = db.prepare(`SELECT * FROM idempotency_keys WHERE key = ?`).get(key);
  if (existing) {
    if (existing.status === 'completed') {
      return { ...(existing.result ? JSON.parse(existing.result) : {}), replayed: true };
    }
    if (existing.status === 'in_flight') {
      const err = new Error('This transaction is already being processed. Please wait.');
      err.status = 409;
      throw err;
    }
    // A previously failed attempt may be retried.
    db.prepare(`DELETE FROM idempotency_keys WHERE key = ?`).run(key);
  }

  db.prepare(
    `INSERT INTO idempotency_keys (key, status, uid, created_at) VALUES (?, 'in_flight', ?, ?)`
  ).run(key, ctx.uid || null, Date.now());

  let result;
  try {
    result = operation();
  } catch (err) {
    // Record the failure outside the rolled-back transaction so the key is
    // released and the operator can correct the input and retry.
    db.prepare(
      `INSERT INTO idempotency_keys (key, status, uid, error, created_at)
       VALUES (?, 'failed', ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET status = 'failed', error = excluded.error`
    ).run(key, ctx.uid || null, String(err.message || err), Date.now());
    throw err;
  }

  db.prepare(
    `UPDATE idempotency_keys SET status = 'completed', result = ?, completed_at = ? WHERE key = ?`
  ).run(JSON.stringify(result ?? {}), Date.now(), key);

  return result;
}

/* --------------------------------------------------------------- operations */

export function postInward(ctx, { inward, barcode }) {
  return getDb().transaction(() => {
    if (!inward?.itemCode || !inward?.warehouseId) {
      throw new StockError('Inward requires an item code and a warehouse.');
    }
    const qty = Number(inward.qty);
    if (!(qty > 0)) throw new StockError('Inward quantity must be greater than zero.');

    applyStockDelta(ctx, {
      warehouseId: inward.warehouseId,
      warehouseName: inward.warehouseName,
      itemCode: inward.itemCode,
      itemName: inward.itemName,
      barcode,
      field: 'availableQty',
      delta: qty
    });

    const doc = putDoc(ctx, 'inwards', inward.id, { ...inward, qty, createdAt: inward.createdAt || nowParts().iso });

    const movement = appendMovement(ctx, {
      date: inward.date,
      itemCode: inward.itemCode,
      itemName: inward.itemName,
      warehouseId: inward.warehouseId,
      warehouseName: inward.warehouseName,
      qty,
      transactionType: 'Inward (GRN)',
      referenceNumber: inward.grnNumber,
      user: ctx.userName,
      remarks:
        `Posted via supplier invoice ${inward.invoiceNumber || 'N/A'}. ` +
        `Batch: ${inward.batchNumber || 'N/A'}. ${inward.remarks || ''}`.trim()
    });

    return { inwardId: doc.id, movementId: movement.id };
  })();
}

export function postOutward(ctx, { outward, barcode }) {
  return getDb().transaction(() => {
    if (!outward?.itemCode || !outward?.warehouseId) {
      throw new StockError('Dispatch requires an item code and a warehouse.');
    }
    const qty = Number(outward.qty);
    if (!(qty > 0)) throw new StockError('Dispatch quantity must be greater than zero.');

    applyStockDelta(ctx, {
      warehouseId: outward.warehouseId,
      warehouseName: outward.warehouseName,
      itemCode: outward.itemCode,
      itemName: outward.itemName,
      barcode,
      field: 'availableQty',
      delta: -qty
    });

    const doc = putDoc(ctx, 'outwards', outward.id, { ...outward, qty, createdAt: outward.createdAt || nowParts().iso });

    const movement = appendMovement(ctx, {
      date: outward.date,
      itemCode: outward.itemCode,
      itemName: outward.itemName,
      warehouseId: outward.warehouseId,
      warehouseName: outward.warehouseName,
      qty: -qty,
      transactionType: 'Outward (Dispatch)',
      referenceNumber: outward.dispatchNumber,
      user: ctx.userName,
      remarks:
        `Dispatched via vehicle ${outward.vehicleNumber || 'N/A'}. ` +
        `Carrier: ${outward.transportName || 'N/A'}.` +
        (outward.invoiceNumber && outward.invoiceNumber !== 'N/A'
          ? ` Invoice No: ${outward.invoiceNumber}.`
          : '') +
        ` ${outward.remarks || ''}`.trimEnd()
    });

    return { outwardId: doc.id, movementId: movement.id };
  })();
}

export function postAdjustment(ctx, params) {
  return getDb().transaction(() => {
    const { itemCode, itemName, warehouseId, warehouseName, barcode, type, qty, reason, remarks } = params;
    const amount = Number(qty);
    if (!(amount > 0)) throw new StockError('Adjustment quantity must be greater than zero.');
    if (!itemCode || !warehouseId) throw new StockError('Adjustment requires an item code and a warehouse.');

    // 'Increase'/'Decrease' move availableQty; 'Damage' moves units from
    // available into the damaged bucket without changing the total.
    let delta;
    let field = 'availableQty';
    let txType;
    if (type === 'Increase') {
      delta = amount;
      txType = 'Adjustment (Increase)';
    } else if (type === 'Decrease') {
      delta = -amount;
      txType = 'Adjustment (Decrease)';
    } else if (type === 'Damage') {
      txType = 'Adjustment (Damage)';
    } else {
      throw new StockError(`Unknown adjustment type: ${type}`);
    }

    if (type === 'Damage') {
      applyStockDelta(ctx, {
        warehouseId, warehouseName, itemCode, itemName, barcode,
        field: 'availableQty', delta: -amount
      });
      applyStockDelta(ctx, {
        warehouseId, warehouseName, itemCode, itemName, barcode,
        field: 'damagedQty', delta: amount
      });
    } else {
      applyStockDelta(ctx, {
        warehouseId, warehouseName, itemCode, itemName, barcode, field, delta
      });
    }

    const overrideDocNo = params.overrideDocNo || newId('ADJ').toUpperCase();

    const movement = appendMovement(ctx, {
      itemCode,
      itemName,
      warehouseId,
      warehouseName,
      qty: type === 'Increase' ? amount : -amount,
      transactionType: txType,
      referenceNumber: overrideDocNo,
      user: ctx.userName,
      remarks: `${reason || 'Manual adjustment'}. ${remarks || ''}`.trim()
    });

    const adjustment = putDoc(ctx, 'adjustments', null, {
      date: nowParts().date,
      time: nowParts().time,
      itemCode,
      itemName,
      warehouseId,
      warehouseName,
      type,
      qty: amount,
      reason: reason || '',
      remarks: remarks || '',
      referenceNumber: overrideDocNo,
      movementId: movement.id,
      user: ctx.userName,
      createdAt: nowParts().iso
    });

    return { overrideDocNo, movementId: movement.id, adjustmentId: adjustment.id };
  })();
}

/**
 * Reverses a single ledger entry by posting its mirror image.
 *
 * The original entry is never altered: the ledger is append-only, so a
 * correction is a new entry that cancels the old one. That is also what keeps
 * the audit trail honest.
 */
export function reverseMovement(ctx, { movementId, reason, barcode }) {
  return getDb().transaction(() => {
    const row = getDb().prepare(`SELECT * FROM movements WHERE id = ?`).get(movementId);
    if (!row) throw new StockError(`Ledger entry ${movementId} not found.`);

    const original = movementRowToDoc(row);
    const isDamage = /Damage/i.test(original.transactionType);

    if (isDamage) {
      applyStockDelta(ctx, {
        warehouseId: original.warehouseId, warehouseName: original.warehouseName,
        itemCode: original.itemCode, itemName: original.itemName, barcode,
        field: 'damagedQty', delta: -Math.abs(original.qty)
      });
      applyStockDelta(ctx, {
        warehouseId: original.warehouseId, warehouseName: original.warehouseName,
        itemCode: original.itemCode, itemName: original.itemName, barcode,
        field: 'availableQty', delta: Math.abs(original.qty)
      });
    } else {
      applyStockDelta(ctx, {
        warehouseId: original.warehouseId, warehouseName: original.warehouseName,
        itemCode: original.itemCode, itemName: original.itemName, barcode,
        field: 'availableQty', delta: -original.qty
      });
    }

    const revRef = `REV-${original.referenceNumber || original.id}`;
    const movement = appendMovement(ctx, {
      itemCode: original.itemCode,
      itemName: original.itemName,
      warehouseId: original.warehouseId,
      warehouseName: original.warehouseName,
      qty: -original.qty,
      transactionType: `Reversal (${original.transactionType})`,
      referenceNumber: revRef,
      user: ctx.userName,
      remarks: `Reversal of ledger entry ${original.id}. ${reason || ''}`.trim()
    });

    return { revRef, movementId: movement.id, reversedId: original.id };
  })();
}

/**
 * Transfer state transitions.
 *
 * Dispatched: source available -> source in-transit.
 * Received:   source in-transit released, destination available credited with
 *             what actually arrived, and any shortfall recorded in the ledger.
 */
export function updateTransferStatus(ctx, params) {
  return getDb().transaction(() => {
    const { id, nextStatus, remarks, receiptDetails, productBarcodes = {} } = params;
    const tr = readDoc('transfers', id);
    if (!tr) throw new StockError(`Transfer order ${id} not found.`);

    const oldStatus = tr.status;
    if (oldStatus === nextStatus) return { success: true, oldStatus, nextStatus, noop: true };

    // Re-posting a transition that already moved stock must not move it twice.
    const terminalForDispatch = new Set(['Dispatched', 'In Transit', 'Received', 'Closed']);
    if (nextStatus === 'Dispatched' && terminalForDispatch.has(oldStatus)) {
      return { success: true, oldStatus, nextStatus, noop: true };
    }
    if (nextStatus === 'Received' && (oldStatus === 'Received' || oldStatus === 'Closed')) {
      return { success: true, oldStatus, nextStatus, noop: true };
    }

    const items =
      Array.isArray(tr.items) && tr.items.length > 0
        ? tr.items
        : [{ itemCode: tr.itemCode, itemName: tr.itemName, qty: tr.qty }];

    const { iso } = nowParts();
    const updatedItems = [...items];
    let totalShortQty = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const qty = Number(item.qty);
      const barcode = productBarcodes[item.itemCode] || `BAR-${item.itemCode}`;

      if (nextStatus === 'Dispatched') {
        applyStockDelta(ctx, {
          warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
          itemCode: item.itemCode, itemName: item.itemName, barcode,
          field: 'availableQty', delta: -qty
        });
        applyStockDelta(ctx, {
          warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
          itemCode: item.itemCode, itemName: item.itemName, barcode,
          field: 'inTransitQty', delta: qty
        });
        appendMovement(ctx, {
          itemCode: item.itemCode,
          itemName: item.itemName,
          warehouseId: tr.sourceWarehouseId,
          warehouseName: tr.sourceWarehouseName,
          qty: -qty,
          transactionType: 'Transfer Out',
          referenceNumber: tr.transferNumber,
          user: ctx.userName,
          remarks: `Dispatched to warehouse ${tr.destWarehouseName}. Marked In-Transit.`
        });
      }

      if (nextStatus === 'Received') {
        const receipt = receiptDetails?.items?.find(r => r.itemCode === item.itemCode);
        const received = receipt && receipt.receivedQty !== undefined ? Number(receipt.receivedQty) : qty;
        const shortQty =
          receipt && receipt.shortQty !== undefined
            ? Number(receipt.shortQty)
            : Math.max(0, qty - received);
        const shortReason = receipt?.shortReason || '';

        if (received < 0) throw new StockError('Received quantity cannot be negative.');
        if (received > qty) {
          throw new StockError(
            `Received quantity (${received}) exceeds dispatched quantity (${qty}) for ${item.itemCode}.`
          );
        }

        totalShortQty += shortQty;
        updatedItems[i] = { ...item, receivedQty: received, shortQty, shortReason };

        // Release the full dispatched quantity from in-transit.
        applyStockDelta(ctx, {
          warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
          itemCode: item.itemCode, itemName: item.itemName, barcode,
          field: 'inTransitQty', delta: -qty
        });
        // Credit the destination with what actually arrived.
        applyStockDelta(ctx, {
          warehouseId: tr.destWarehouseId, warehouseName: tr.destWarehouseName,
          itemCode: item.itemCode, itemName: item.itemName, barcode,
          field: 'availableQty', delta: received
        });

        appendMovement(ctx, {
          itemCode: item.itemCode,
          itemName: item.itemName,
          warehouseId: tr.destWarehouseId,
          warehouseName: tr.destWarehouseName,
          qty: received,
          transactionType: 'Transfer In',
          referenceNumber: tr.transferNumber,
          user: ctx.userName,
          remarks: `Received ${received} Pcs into destination warehouse inventory. ${remarks || ''}`.trim()
        });

        if (shortQty > 0) {
          appendMovement(ctx, {
            itemCode: item.itemCode,
            itemName: item.itemName,
            warehouseId: tr.destWarehouseId,
            warehouseName: tr.destWarehouseName,
            qty: -shortQty,
            transactionType: 'Transfer Shortage',
            referenceNumber: tr.transferNumber,
            user: ctx.userName,
            remarks:
              `Short material received: ${shortQty} Pcs missing out of ${qty} Pcs dispatched. ` +
              `Reason: ${shortReason || 'Quantity Mismatch'}`
          });
        }
      }
    }

    const update = {
      ...tr,
      status: nextStatus,
      items: updatedItems,
      updatedAt: iso,
      updatedBy: ctx.userName
    };

    if (nextStatus === 'Approved') {
      update.approvedBy = ctx.userName;
      update.approvedAt = iso;
    } else if (nextStatus === 'Dispatched') {
      update.dispatchedBy = ctx.userName;
      update.dispatchedAt = iso;
    } else if (nextStatus === 'Received') {
      update.receivedBy = ctx.userName;
      update.receivedAt = iso;
      update.hasShortage = totalShortQty > 0;
      update.totalShortQty = totalShortQty;
      if (receiptDetails?.receivingRemarks) update.receivingRemarks = receiptDetails.receivingRemarks;
    }

    putDoc(ctx, 'transfers', id, update);
    return { success: true, oldStatus, nextStatus, totalShortQty };
  })();
}

/**
 * Deletes a posted dispatch and returns its quantity to stock.
 * The ledger keeps both the original entry and the restoring entry.
 */
export function deleteOutward(ctx, { outwardId, barcode }) {
  return getDb().transaction(() => {
    const out = readDoc('outwards', outwardId);
    if (!out) throw new StockError(`Dispatch record ${outwardId} not found.`);

    applyStockDelta(ctx, {
      warehouseId: out.warehouseId, warehouseName: out.warehouseName,
      itemCode: out.itemCode, itemName: out.itemName, barcode,
      field: 'availableQty', delta: Number(out.qty)
    });

    appendMovement(ctx, {
      itemCode: out.itemCode,
      itemName: out.itemName,
      warehouseId: out.warehouseId,
      warehouseName: out.warehouseName,
      qty: Number(out.qty),
      transactionType: 'Dispatch Reversal',
      referenceNumber: out.dispatchNumber,
      user: ctx.userName,
      remarks: `Dispatch ${out.dispatchNumber} deleted; ${out.qty} Pcs restored to stock.`
    });

    removeDoc(ctx, 'outwards', outwardId);
    return { outwardId, restoredQty: Number(out.qty) };
  })();
}

export function deleteOutwardGroup(ctx, { dispatchNumber, productBarcodes = {} }) {
  return getDb().transaction(() => {
    const rows = getDb()
      .prepare(
        `SELECT id, data FROM docs
          WHERE collection = 'outwards'
            AND json_extract(data, '$.dispatchNumber') = ?`
      )
      .all(dispatchNumber);

    if (rows.length === 0) throw new StockError(`No dispatch lines found for ${dispatchNumber}.`);

    let restored = 0;
    for (const row of rows) {
      const out = JSON.parse(row.data);
      applyStockDelta(ctx, {
        warehouseId: out.warehouseId, warehouseName: out.warehouseName,
        itemCode: out.itemCode, itemName: out.itemName,
        barcode: productBarcodes[out.itemCode],
        field: 'availableQty', delta: Number(out.qty)
      });
      appendMovement(ctx, {
        itemCode: out.itemCode,
        itemName: out.itemName,
        warehouseId: out.warehouseId,
        warehouseName: out.warehouseName,
        qty: Number(out.qty),
        transactionType: 'Dispatch Reversal',
        referenceNumber: out.dispatchNumber,
        user: ctx.userName,
        remarks: `Dispatch order ${dispatchNumber} deleted; ${out.qty} Pcs restored to stock.`
      });
      removeDoc(ctx, 'outwards', row.id);
      restored += Number(out.qty);
    }

    return { dispatchNumber, lines: rows.length, restoredQty: restored };
  })();
}

export function deleteInward(ctx, { inwardId, barcode }) {
  return getDb().transaction(() => {
    const inw = readDoc('inwards', inwardId);
    if (!inw) throw new StockError(`GRN record ${inwardId} not found.`);

    // Refuses rather than clamps: if the received goods have already moved on,
    // deleting the GRN would make the ledger lie.
    applyStockDelta(ctx, {
      warehouseId: inw.warehouseId, warehouseName: inw.warehouseName,
      itemCode: inw.itemCode, itemName: inw.itemName, barcode,
      field: 'availableQty', delta: -Number(inw.qty)
    });

    appendMovement(ctx, {
      itemCode: inw.itemCode,
      itemName: inw.itemName,
      warehouseId: inw.warehouseId,
      warehouseName: inw.warehouseName,
      qty: -Number(inw.qty),
      transactionType: 'GRN Reversal',
      referenceNumber: inw.grnNumber,
      user: ctx.userName,
      remarks: `GRN ${inw.grnNumber} deleted; ${inw.qty} Pcs removed from stock.`
    });

    removeDoc(ctx, 'inwards', inwardId);
    return { inwardId, removedQty: Number(inw.qty) };
  })();
}

/**
 * Deletes a transfer, unwinding whatever stock movement its current status
 * implies. A Draft or Pending transfer has moved nothing; a Dispatched one has
 * stock sitting in in-transit that must come back.
 */
export function deleteTransfer(ctx, { transferId, productBarcodes = {} }) {
  return getDb().transaction(() => {
    const tr = readDoc('transfers', transferId);
    if (!tr) throw new StockError(`Transfer ${transferId} not found.`);

    const items =
      Array.isArray(tr.items) && tr.items.length > 0
        ? tr.items
        : [{ itemCode: tr.itemCode, itemName: tr.itemName, qty: tr.qty }];

    const inTransit = tr.status === 'Dispatched' || tr.status === 'In Transit';
    const settled = tr.status === 'Received' || tr.status === 'Closed';

    if (settled) {
      throw new StockError(
        `Transfer ${tr.transferNumber} has already been received. A completed transfer cannot be ` +
          `deleted; reverse it with a stock adjustment so the ledger keeps both sides.`
      );
    }

    for (const item of items) {
      if (!inTransit) continue;
      const qty = Number(item.qty);
      const barcode = productBarcodes[item.itemCode] || `BAR-${item.itemCode}`;
      applyStockDelta(ctx, {
        warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
        itemCode: item.itemCode, itemName: item.itemName, barcode,
        field: 'inTransitQty', delta: -qty
      });
      applyStockDelta(ctx, {
        warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
        itemCode: item.itemCode, itemName: item.itemName, barcode,
        field: 'availableQty', delta: qty
      });
      appendMovement(ctx, {
        itemCode: item.itemCode,
        itemName: item.itemName,
        warehouseId: tr.sourceWarehouseId,
        warehouseName: tr.sourceWarehouseName,
        qty,
        transactionType: 'Transfer Cancelled',
        referenceNumber: tr.transferNumber,
        user: ctx.userName,
        remarks: `Transfer ${tr.transferNumber} cancelled; ${qty} Pcs returned to source availability.`
      });
    }

    removeDoc(ctx, 'transfers', transferId);
    return { transferId, unwound: inTransit };
  })();
}

export function addProductWithInitialStock(ctx, params) {
  return getDb().transaction(() => {
    const { product, openingStock, openingWarehouseId, warehouseName } = params;
    if (!product?.itemCode) throw new StockError('A product needs an item code.');

    const existing = getDb()
      .prepare(
        `SELECT id FROM docs WHERE collection = 'products'
           AND json_extract(data, '$.itemCode') = ?`
      )
      .get(product.itemCode);
    if (existing) throw new StockError(`SKU ${product.itemCode} already exists.`);

    const doc = putDoc(ctx, 'products', product.id || product.itemCode, product);

    if (openingStock && Number(openingStock) > 0 && openingWarehouseId) {
      applyStockDelta(ctx, {
        warehouseId: openingWarehouseId,
        warehouseName,
        itemCode: product.itemCode,
        itemName: product.name,
        barcode: product.barcode,
        field: 'availableQty',
        delta: Number(openingStock)
      });
      appendMovement(ctx, {
        itemCode: product.itemCode,
        itemName: product.name,
        warehouseId: openingWarehouseId,
        warehouseName,
        qty: Number(openingStock),
        transactionType: 'Opening Stock',
        referenceNumber: `OPN-${product.itemCode}`,
        user: ctx.userName,
        remarks: `Opening balance recorded on product creation.`
      });
    }

    return { productId: doc.id };
  })();
}

/* ------------------------------------------------------------ reconciliation */

/**
 * Recomputes every balance from the ledger and reports disagreements.
 *
 * The ledger tracks *availability*, not the total. A Transfer Out records -qty
 * at the source even though the units are still owned by that warehouse and
 * merely sitting in in-transit, so the ledger sum must be compared against
 * availableQty rather than totalQty.
 *
 * 'Transfer Shortage' entries are excluded: they record goods lost between two
 * warehouses, so no balance ever moved for them. They are a loss record, not a
 * stock movement, and counting them would make every short receipt look like a
 * discrepancy forever.
 *
 * On the Firestore backend this check had to page whole collections through the
 * client; here it is one statement.
 */
export const NON_BALANCE_MOVEMENTS = ['Transfer Shortage'];

export function reconcile() {
  const placeholders = NON_BALANCE_MOVEMENTS.map(() => '?').join(',');
  const rows = getDb()
    .prepare(
      `SELECT s.id, s.warehouse_id AS warehouseId, s.warehouse_name AS warehouseName,
              s.item_code AS itemCode, s.item_name AS itemName,
              s.available_qty AS availableQty, s.in_transit_qty AS inTransitQty,
              s.damaged_qty AS damagedQty, s.total_qty AS totalQty,
              COALESCE(m.ledger_qty, 0) AS ledgerQty
         FROM stocks s
         LEFT JOIN (
           SELECT warehouse_id, item_code, SUM(qty) AS ledger_qty
             FROM movements
            WHERE transaction_type NOT IN (${placeholders})
            GROUP BY warehouse_id, item_code
         ) m ON m.warehouse_id = s.warehouse_id AND m.item_code = s.item_code`
    )
    .all(...NON_BALANCE_MOVEMENTS);

  const discrepancies = rows
    .map(r => ({ ...r, difference: Number((r.availableQty - r.ledgerQty).toFixed(6)) }))
    .filter(r => Math.abs(r.difference) > 0.000001);

  // Stock recorded as in transit with no transfer still open points at a
  // transfer that was interrupted between dispatch and receipt.
  const strandedInTransit = getDb()
    .prepare(
      `SELECT s.id, s.warehouse_id AS warehouseId, s.item_code AS itemCode,
              s.in_transit_qty AS inTransitQty
         FROM stocks s
        WHERE s.in_transit_qty > 0
          AND NOT EXISTS (
            SELECT 1 FROM docs d
             WHERE d.collection = 'transfers'
               AND json_extract(d.data, '$.sourceWarehouseId') = s.warehouse_id
               AND json_extract(d.data, '$.status') IN ('Dispatched','In Transit')
          )`
    )
    .all();

  return {
    checked: rows.length,
    healthy: rows.length - discrepancies.length,
    discrepancies,
    strandedInTransit
  };
}

/**
 * Reverts a transfer to Draft or Pending Approval, unwinding whatever stock it
 * had already moved. Super Admin only — enforced at the route.
 */
export function undoTransfer(ctx, { transferId, targetStatus = 'Pending Approval', productBarcodes = {} }) {
  return getDb().transaction(() => {
    const tr = readDoc('transfers', transferId);
    if (!tr) throw new StockError(`Transfer order ${transferId} not found.`);

    const items =
      Array.isArray(tr.items) && tr.items.length > 0
        ? tr.items
        : [{ itemCode: tr.itemCode, itemName: tr.itemName, qty: tr.qty, receivedQty: tr.qty, shortQty: 0 }];

    const status = tr.status;
    const wasInTransit = status === 'Dispatched' || status === 'In Transit';
    const wasSettled = status === 'Received' || status === 'Closed';

    for (const item of items) {
      const qty = Number(item.qty);
      const barcode = productBarcodes[item.itemCode] || `BAR-${item.itemCode}`;
      const common = { itemCode: item.itemCode, itemName: item.itemName, barcode };

      if (wasInTransit) {
        // Units are sitting in the source's in-transit bucket: put them back.
        applyStockDelta(ctx, {
          ...common,
          warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
          field: 'inTransitQty', delta: -qty
        });
        applyStockDelta(ctx, {
          ...common,
          warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
          field: 'availableQty', delta: qty
        });
      } else if (wasSettled) {
        // The destination already took delivery. Pull back exactly what it was
        // credited with, and restore the full dispatched quantity at source —
        // including any shortfall, which is being un-written along with the
        // receipt that recorded it.
        const received = Number(item.receivedQty !== undefined ? item.receivedQty : qty);
        applyStockDelta(ctx, {
          ...common,
          warehouseId: tr.destWarehouseId, warehouseName: tr.destWarehouseName,
          field: 'availableQty', delta: -received
        });
        applyStockDelta(ctx, {
          ...common,
          warehouseId: tr.sourceWarehouseId, warehouseName: tr.sourceWarehouseName,
          field: 'availableQty', delta: qty
        });
      }

      if (wasInTransit || wasSettled) {
        appendMovement(ctx, {
          ...common,
          warehouseId: tr.sourceWarehouseId,
          warehouseName: tr.sourceWarehouseName,
          qty,
          transactionType: 'Transfer Undo',
          referenceNumber: tr.transferNumber,
          user: ctx.userName,
          remarks:
            `Transfer ${tr.transferNumber} reverted from "${status}" to "${targetStatus}". ` +
            `${qty} Pcs returned to source availability.`
        });
      }
    }

    const { iso } = nowParts();
    const reverted = {
      ...tr,
      status: targetStatus,
      updatedAt: iso,
      updatedBy: ctx.userName,
      revertedFrom: status,
      revertedAt: iso
    };
    // Clear the stage markers that no longer apply.
    delete reverted.dispatchedBy;
    delete reverted.dispatchedAt;
    delete reverted.receivedBy;
    delete reverted.receivedAt;
    delete reverted.hasShortage;
    delete reverted.totalShortQty;
    delete reverted.receivingRemarks;
    if (targetStatus === 'Draft') {
      delete reverted.approvedBy;
      delete reverted.approvedAt;
    }

    putDoc(ctx, 'transfers', transferId, reverted);
    return { success: true, transferNumber: tr.transferNumber, revertedFrom: status };
  })();
}

/**
 * Rewrites the line items of a posted dispatch voucher.
 *
 * Computes the net stock delta per SKU between the old and new line sets, so
 * only the difference moves. The voucher number itself is never changed: a
 * posted document number is a permanent reference.
 */
export function editOutwardGroup(ctx, { dispatchNumber, updatedVoucher = {}, updatedItems = [], productBarcodes = {} }) {
  return getDb().transaction(() => {
    if (!updatedItems.length) {
      throw new StockError('A dispatch voucher must contain at least one line item.');
    }

    const rows = getDb()
      .prepare(
        `SELECT id, data FROM docs
          WHERE collection = 'outwards' AND json_extract(data, '$.dispatchNumber') = ?`
      )
      .all(dispatchNumber);
    if (rows.length === 0) {
      throw new StockError(`No dispatch records found for "${dispatchNumber}".`);
    }

    const existing = rows.map(r => ({ id: r.id, data: JSON.parse(r.data) }));
    const warehouseId = updatedVoucher.warehouseId || existing[0].data.warehouseId;
    const warehouseName = updatedVoucher.warehouseName || existing[0].data.warehouseName;

    // Net change per SKU: previously dispatched minus newly dispatched. A
    // positive figure returns stock, a negative figure takes more.
    const before = {};
    for (const o of existing) {
      before[o.data.itemCode] = (before[o.data.itemCode] || 0) + Number(o.data.qty);
    }
    const after = {};
    const names = {};
    for (const item of updatedItems) {
      const qty = Number(item.qty);
      if (!(qty > 0)) throw new StockError(`Line quantity for ${item.itemCode} must be greater than zero.`);
      after[item.itemCode] = (after[item.itemCode] || 0) + qty;
      names[item.itemCode] = item.itemName;
    }

    for (const code of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const delta = (before[code] || 0) - (after[code] || 0);
      if (Math.abs(delta) < 0.000001) continue;
      applyStockDelta(ctx, {
        warehouseId,
        warehouseName,
        itemCode: code,
        itemName: names[code] || existing.find(o => o.data.itemCode === code)?.data.itemName || '',
        barcode: productBarcodes[code],
        field: 'availableQty',
        delta
      });
      appendMovement(ctx, {
        itemCode: code,
        itemName: names[code] || '',
        warehouseId,
        warehouseName,
        qty: delta,
        transactionType: 'Dispatch Amendment',
        referenceNumber: dispatchNumber,
        user: ctx.userName,
        remarks:
          `Dispatch ${dispatchNumber} amended: line quantity changed from ` +
          `${before[code] || 0} to ${after[code] || 0} Pcs.`
      });
    }

    // Replace the line documents. The voucher number is preserved.
    for (const o of existing) removeDoc(ctx, 'outwards', o.id);

    const createdAt = existing[0].data.createdAt || nowParts().iso;
    updatedItems.forEach((item, index) => {
      putDoc(ctx, 'outwards', null, {
        dispatchNumber,
        lineId: `L${index + 1}`,
        date: updatedVoucher.date || existing[0].data.date,
        customerId: updatedVoucher.customerId ?? existing[0].data.customerId,
        customerName: updatedVoucher.customerName ?? existing[0].data.customerName,
        warehouseId,
        warehouseName,
        itemCode: item.itemCode,
        itemName: item.itemName,
        qty: Number(item.qty),
        vehicleNumber: updatedVoucher.vehicleNumber ?? existing[0].data.vehicleNumber,
        driverName: updatedVoucher.driverName ?? existing[0].data.driverName,
        transportName: updatedVoucher.transportName ?? existing[0].data.transportName,
        invoiceNumber: updatedVoucher.invoiceNumber ?? existing[0].data.invoiceNumber,
        remarks: updatedVoucher.remarks ?? existing[0].data.remarks,
        createdAt,
        amendedAt: nowParts().iso,
        amendedBy: ctx.userName
      });
    });

    return { success: true, dispatchNumber, updatedItemCount: updatedItems.length };
  })();
}

import { verifiedCustomer, verifiedLineProfile } from "./return-security.js";

const noticeIdPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const delayTag = "[延後]";

function reject(res, status, error) {
  return res.status(status).json({success: false, error});
}

async function readNotice(conn, noticeId, userId, lock) {
  const [notices] = await conn.execute(`
    SELECT n.order_ids, n.customer_name, n.delayed_at
    FROM shipping_line_notices n
    JOIN members m ON m.member_id = n.member_id
      AND BINARY m.line_user_id = BINARY n.line_user_id
      AND LOWER(TRIM(m.customer_name)) = LOWER(TRIM(n.customer_name))
    WHERE n.notice_id = ? AND BINARY n.line_user_id = BINARY ?
      AND n.sent_at IS NOT NULL
    ${lock ? "FOR UPDATE" : ""}
  `, [noticeId, userId]);
  return notices[0];
}

function validOrderIds(ids) {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= 500 &&
    ids.every(id => Number.isSafeInteger(id) && id > 0) &&
    new Set(ids).size === ids.length;
}

async function eligibleNoticeOrders(conn, notice, {delaying, currentScope, expected}) {
  const ids = currentScope ? (delaying ? expected : null) : JSON.parse(notice.order_ids);
  if ((!currentScope || delaying) && !validOrderIds(ids)) throw new Error("Invalid notice items");
  const placeholders = ids?.map(() => "?").join(",");
  const ownerCheck = currentScope
    ? "CAST(LOWER(TRIM(o.customer_name)) AS BINARY) = CAST(LOWER(TRIM(?)) AS BINARY)"
    : "BINARY o.customer_name = BINARY ?";
  if (delaying) {
    await conn.execute(
      `SELECT o.order_id FROM orders o WHERE ${ownerCheck}
       AND o.order_id IN (${placeholders}) ORDER BY o.order_id FOR UPDATE`,
      [notice.customer_name, ...ids]
    );
  }
  const [rows] = await conn.execute(`
    SELECT o.order_id, o.weight_kg, o.remarks
    FROM orders o WHERE ${ownerCheck}
      ${ids ? `AND o.order_id IN (${placeholders})` : ""}
      AND COALESCE(o.is_returned, 0) = 0
      AND COALESCE(o.order_status, '正常') <> '取消'
      AND COALESCE(o.is_arrived, 0) = 1
      AND NOT EXISTS (
        SELECT 1 FROM customer_return_request_items i
        JOIN customer_return_requests r ON r.request_id = i.request_id
        WHERE i.order_id = o.order_id AND r.status IN ('pending', 'processed')
        ${delaying ? "FOR UPDATE" : ""}
      )
    ORDER BY o.order_id ${delaying ? "FOR UPDATE" : ""}
  `, [notice.customer_name, ...(ids || [])]);
  // The current preview shows orders that still need a delay tag. Retrying a
  // confirmation for the same eligible orders remains safe if they were tagged.
  return currentScope && !delaying
    ? rows.filter(order => !String(order.remarks || "").includes(delayTag))
    : rows;
}

export async function handleLineArrival(conn, req, res) {
  const action = req.body?.action;
  const memberScope = action === "preview_member_delay" || action === "confirm_member_delay";
  const delaying = action === "delay_notice" || action === "confirm_member_delay";
  const expected = req.body?.order_ids;
  const currentScope = memberScope || req.body?.scope === "current";
  const scope = memberScope ? "member" : currentScope ? "current" : "notice";
  const noticeId = String(req.body?.notice || "");
  if (!memberScope && !noticeIdPattern.test(noticeId)) {
    return reject(res, 404, "這則通知無法使用，請至會員中心查看目前包裹。");
  }
  if (delaying && !validOrderIds(expected)) {
    return reject(res, 409, "請重新確認要延後的包裹。");
  }
  // The member flow is authorized only by the verified LINE member. It does
  // not read or use any notification ID or saved package snapshot.
  const customer = memberScope ? await verifiedCustomer(conn, req) : null;
  const userId = memberScope ? null : (await verifiedLineProfile(req)).userId;
  if (delaying) await conn.beginTransaction();
  let committed = false;
  try {
    const notice = memberScope
      ? {customer_name: customer}
      : await readNotice(conn, noticeId, userId, delaying);
    if (!notice) {
      return reject(res, 404, "這則通知無法使用，或不屬於目前登入的會員。");
    }
    if (delaying && !currentScope && notice.delayed_at) {
      return res.status(200).json({success: true, delayed: true, scope});
    }

    const rows = await eligibleNoticeOrders(conn, notice, {delaying, currentScope, expected});
    const ids = rows.map(row => Number(row.order_id));
    if (ids.length > 500) {
      return reject(res, 422, "包裹筆數超過單次延後上限，請聯絡客服。");
    }
    const count = rows.filter(row => Number(row.weight_kg) > 0).length;
    const weight = rows.reduce((sum, row) => sum + Math.max(0, Number(row.weight_kg || 0)), 0);
    if (!delaying) {
      return res.status(200).json({
        success: true, order_ids: ids, count, weight, scope,
        delayed: !currentScope && Boolean(notice.delayed_at),
      });
    }
    const approved = new Set(expected);
    if (!count || ids.length !== approved.size || ids.some(id => !approved.has(id))) {
      return reject(res, 409, "部分包裹狀態已變更，請重新確認後再延後。");
    }
    for (const order of rows) {
      const remarks = String(order.remarks || "");
      if (remarks.includes(delayTag)) continue;
      await conn.execute("UPDATE orders SET remarks = ? WHERE order_id = ?",
        [`${remarks} ${delayTag}`.trim(), order.order_id]);
    }
    if (!currentScope) {
      await conn.execute(
        "UPDATE shipping_line_notices SET delayed_at = CURRENT_TIMESTAMP WHERE notice_id = ?", [noticeId]
      );
    }
    await conn.commit();
    committed = true;
    return res.status(200).json({success: true, delayed: true, scope});
  } finally {
    if (delaying && !committed) await conn.rollback();
  }
}

import { verifiedLineProfile } from "./return-security.js";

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

async function eligibleNoticeOrders(conn, notice, lock) {
  const ids = JSON.parse(notice.order_ids);
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 ||
      ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error("Invalid notice items");
  const placeholders = ids.map(() => "?").join(",");
  if (lock) {
    await conn.execute(
      `SELECT order_id FROM orders WHERE order_id IN (${placeholders}) ORDER BY order_id FOR UPDATE`,
      ids
    );
  }
  const [rows] = await conn.execute(`
    SELECT o.order_id, o.weight_kg, o.remarks
    FROM orders o WHERE o.order_id IN (${placeholders})
      AND BINARY o.customer_name = BINARY ?
      AND COALESCE(o.is_returned, 0) = 0
      AND COALESCE(o.order_status, '正常') <> '取消'
      AND COALESCE(o.is_arrived, 0) = 1
      AND NOT EXISTS (
        SELECT 1 FROM customer_return_request_items i
        JOIN customer_return_requests r ON r.request_id = i.request_id
        WHERE i.order_id = o.order_id AND r.status IN ('pending', 'processed')
        ${lock ? "FOR UPDATE" : ""}
      )
    ORDER BY o.order_id ${lock ? "FOR UPDATE" : ""}
  `, [...ids, notice.customer_name]);
  return rows;
}

export async function handleLineArrival(conn, req, res) {
  const action = req.body?.action;
  const noticeId = String(req.body?.notice || "");
  if (!noticeIdPattern.test(noticeId)) {
    return reject(res, 404, "這則通知無法使用，請至會員中心查看目前包裹。");
  }
  const {userId} = await verifiedLineProfile(req);
  const delaying = action === "delay_notice";
  const expected = req.body?.order_ids;
  if (delaying && (!Array.isArray(expected) || !expected.length || expected.length > 500 ||
      expected.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(expected).size !== expected.length)) {
    return reject(res, 409, "請重新查看通知中的包裹。");
  }
  if (delaying) await conn.beginTransaction();
  let committed = false;
  try {
    const notice = await readNotice(conn, noticeId, userId, delaying);
    if (!notice) {
      return reject(res, 404, "這則通知無法使用，或不屬於目前登入的會員。");
    }
    if (delaying && notice.delayed_at) {
      return res.status(200).json({success: true, delayed: true});
    }

    const rows = await eligibleNoticeOrders(conn, notice, delaying);
    const ids = rows.map(row => Number(row.order_id));
    const count = rows.filter(row => Number(row.weight_kg) > 0).length;
    const weight = rows.reduce((sum, row) => sum + Math.max(0, Number(row.weight_kg || 0)), 0);
    if (!delaying) {
      return res.status(200).json({
        success: true, order_ids: ids, count, weight, delayed: Boolean(notice.delayed_at),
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
    await conn.execute(
      "UPDATE shipping_line_notices SET delayed_at = CURRENT_TIMESTAMP WHERE notice_id = ?", [noticeId]
    );
    await conn.commit();
    committed = true;
    return res.status(200).json({success: true, delayed: true});
  } finally {
    if (delaying && !committed) await conn.rollback();
  }
}

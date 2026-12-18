import mysql from "mysql2/promise";
import nodemailer from "nodemailer";
import { verifiedCustomer, validateRecipient, encryptionKey, encryptRecipient, ReturnInputError } from "../lib/return-security.js";

function dbConfig() {
  return {
    host: process.env.MYSQLHOST,
    port: process.env.MYSQLPORT,
    user: process.env.MYSQLUSER,
    password: process.env.MYSQLPASSWORD,
    database: process.env.MYSQLDATABASE
  };
}

function normalizeShippingRates(values = {}) {
  const rate = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0.01 && n <= 100000 &&
      Math.abs(n * 100 - Math.round(n * 100)) < 1e-7 ? n : fallback;
  };
  return {
    purchase_shipping_rate: rate(values?.purchase_shipping_rate, 70),
    forwarding_shipping_rate: rate(values?.forwarding_shipping_rate, 90)
  };
}

function calculateShippingEstimate(orders, deliveryType, values = {}) {
  const rates = normalizeShippingRates(values);
  let forwardingGrams = 0;
  let purchaseGrams = 0;
  for (const order of orders) {
    const weight = Number(order.weight_kg || 0);
    if (!Number.isFinite(weight) || weight <= 0) continue;
    // 訂單重量最多三位小數；使用整數克避免 0.5 kg 邊界的浮點誤差。
    const grams = Math.round(weight * 1000);
    if (order.platform === "集運") forwardingGrams += grams;
    else purchaseGrams += grams;
  }
  const steps = (grams, minimum) =>
    grams > 0 ? Math.max(minimum, Math.ceil(grams / 500)) : 0;
  // 每一級距 = 0.5 kg；集運至少 1 kg，代購至少 0.5 kg。
  let forwardingSteps = steps(forwardingGrams, 2);
  let purchaseSteps = steps(purchaseGrams, 1);
  if (deliveryType === "home_delivery") {
    // 宅配：有實重的單一分類至少 2 kg；混合兩分類且計費不足
    // 2 kg 時，各以 1 kg 計費。集運仍保留原本的 1 kg 最低。
    if (forwardingSteps && purchaseSteps) {
      if (forwardingSteps + purchaseSteps < 4) {
        forwardingSteps = 2;
        purchaseSteps = 2;
      }
    } else if (forwardingSteps) {
      forwardingSteps = Math.max(4, forwardingSteps);
    } else if (purchaseSteps) {
      purchaseSteps = Math.max(4, purchaseSteps);
    }
  }
  // 費率以分計算，最後一次四捨五入至台幣整元。
  const halfCents =
    forwardingSteps * Math.round(rates.forwarding_shipping_rate * 100) +
    purchaseSteps * Math.round(rates.purchase_shipping_rate * 100);
  return {
    forwardingBill: forwardingSteps / 2,
    purchaseBill: purchaseSteps / 2,
    fee: Math.round(halfCents / 200)
  };
}

async function readShippingRates(conn) {
  const [rows] = await conn.execute(`
    SELECT setting_key, setting_value
    FROM site_settings
    WHERE setting_key IN ('purchase_shipping_rate', 'forwarding_shipping_rate')
  `);
  return normalizeShippingRates(Object.fromEntries(
    rows.map(row => [row.setting_key, row.setting_value])
  ));
}

function deliveryLabel(value) {
  return value === "shop_delivery" ? "賣貨便" : "宅配";
}

function taipeiTimeText() {
  return new Intl.DateTimeFormat("zh-TW", {
    timeZone: "Asia/Taipei",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  }).format(new Date());
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

async function sendReturnRequestNotification({
  requestId,
  customerName,
  selectedShippingBatch,
  deliveryMethod,
  totalCount,
  totalWeight,
  estimatedFee,
  orders
}) {
  const smtpUser = String(process.env.SMTP_USER || "").trim();
  const smtpPassword = String(process.env.SMTP_PASSWORD || "").trim();
  const notifyEmail = String(
    process.env.NOTIFY_EMAIL || smtpUser
  ).trim();

  if (!smtpUser || !smtpPassword || !notifyEmail) {
    console.warn(
      "Return request email skipped: SMTP_USER / SMTP_PASSWORD / NOTIFY_EMAIL not configured."
    );
    return false;
  }

  const host = String(
    process.env.SMTP_HOST || "smtp.gmail.com"
  ).trim();

  const port = Number(process.env.SMTP_PORT || 465);
  const secure = String(
    process.env.SMTP_SECURE || (port === 465 ? "true" : "false")
  ).toLowerCase() === "true";

  const transporter = nodemailer.createTransport({
    host,
    port,
    secure,
    auth: {
      user: smtpUser,
      pass: smtpPassword
    }
  });

  const rows = orders.map(order => `
    <tr>
      <td style="padding:8px;border-bottom:1px solid #eee;">#${escapeHtml(order.order_id)}</td>
      <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(order.platform || "—")}</td>
      <td style="padding:8px;border-bottom:1px solid #eee;">${escapeHtml(order.tracking_number || "—")}</td>
      <td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">${Number(order.weight_kg || 0).toFixed(2)} kg</td>
    </tr>
  `).join("");

  const subject =
    `[橘貓代購] 新運回申請 #${requestId}｜${customerName}`;

  const text = [
    `橘貓代購收到新的前台運回申請`,
    ``,
    `申請編號：#${requestId}`,
    `客戶：${customerName}`,
    `申請時間（台灣）：${taipeiTimeText()}`,
    `台灣端寄送：${deliveryMethod}`,
    `船班 / 時效：${selectedShippingBatch}`,
    `件數：${totalCount}`,
    `總重量：${Number(totalWeight || 0).toFixed(2)} kg`,
    `預估國際運費：NT$${Math.round(Number(estimatedFee || 0))}`,
    ``,
    `訂單：`,
    ...orders.map(
      order =>
        `#${order.order_id}｜${order.platform || "—"}｜${order.tracking_number || "—"}｜${Number(order.weight_kg || 0).toFixed(2)} kg`
    )
  ].join("\n");

  const html = `
    <div style="font-family:Arial,'Microsoft JhengHei',sans-serif;color:#262626;line-height:1.6;">
      <h2 style="margin:0 0 16px;color:#f08300;">新的前台運回申請</h2>
      <table style="border-collapse:collapse;width:100%;max-width:680px;">
        <tr><td style="padding:6px 0;color:#888;width:150px;">申請編號</td><td><strong>#${requestId}</strong></td></tr>
        <tr><td style="padding:6px 0;color:#888;">客戶</td><td>${escapeHtml(customerName)}</td></tr>
        <tr><td style="padding:6px 0;color:#888;">申請時間（台灣）</td><td>${escapeHtml(taipeiTimeText())}</td></tr>
        <tr><td style="padding:6px 0;color:#888;">台灣端寄送</td><td>${escapeHtml(deliveryMethod)}</td></tr>
        <tr><td style="padding:6px 0;color:#888;">船班 / 時效</td><td>${escapeHtml(selectedShippingBatch)}</td></tr>
        <tr><td style="padding:6px 0;color:#888;">件數</td><td>${totalCount} 件</td></tr>
        <tr><td style="padding:6px 0;color:#888;">總重量</td><td>${Number(totalWeight || 0).toFixed(2)} kg</td></tr>
        <tr><td style="padding:6px 0;color:#888;">預估國際運費</td><td><strong>NT$${Math.round(Number(estimatedFee || 0))}</strong></td></tr>
      </table>

      <h3 style="margin:22px 0 8px;">申請包裹</h3>
      <table style="border-collapse:collapse;width:100%;max-width:680px;border:1px solid #eee;">
        <thead>
          <tr style="background:#fafafa;">
            <th style="padding:8px;text-align:left;">訂單</th>
            <th style="padding:8px;text-align:left;">平台</th>
            <th style="padding:8px;text-align:left;">快遞單號</th>
            <th style="padding:8px;text-align:right;">重量</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;

  await transporter.sendMail({
    from: `"橘貓代購" <${smtpUser}>`,
    to: notifyEmail,
    subject,
    text,
    html
  });

  return true;
}

// 台灣時間 UTC+8；禁止申請今天或過去的運回日期。
function taipeiTomorrowISO() {
  return new Date(Date.now() + (8 + 24) * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
}

function parseHomeShipDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value + "T00:00:00.000Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    return null;
  }
  return date;
}

function homeShippingBatchText(value) {
  const date = parseHomeShipDate(value);
  if (!date) throw new Error("請選擇有效宅配日期");
  const arrival = (days) => {
    const arrivalDate = new Date(date.getTime() + days * 86400000);
    return `${arrivalDate.getUTCMonth() + 1}/${arrivalDate.getUTCDate()}`;
  };
  // 儲存完整 ISO 日期快照；後台 v3.28.11 會顯示精簡的 M/D 船班。
  return `${value} 船班｜預計 ${arrival(4)}～${arrival(6)} 到貨`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  res.setHeader("Cache-Control", "no-store");

  const orderIds = Array.isArray(req.body?.order_ids)
    ? [...new Set(
        req.body.order_ids
          .map(value => Number(value))
          .filter(value => Number.isInteger(value) && value > 0)
      )]
    : [];

  const rawBatchId = req.body?.shipping_batch_id;
  const batchId =
    rawBatchId === null || rawBatchId === undefined || rawBatchId === ""
      ? null
      : Number(rawBatchId);

  const deliveryType =
    String(req.body?.delivery_type || "").trim();

  if (!orderIds.length || orderIds.length > 2000) {
    return res.status(400).json({
      success: false,
      error: "請至少選擇一筆包裹"
    });
  }

  if (!["home_delivery", "shop_delivery"].includes(deliveryType)) {
    return res.status(400).json({
      success: false,
      error: "請選擇有效寄送方式"
    });
  }

  const minReturnDate = taipeiTomorrowISO();
  const homeShipDate = String(req.body?.home_ship_date || "").trim();

  if (deliveryType === "home_delivery") {
    if (!parseHomeShipDate(homeShipDate) || homeShipDate < minReturnDate) {
      return res.status(400).json({
        success: false,
        error: "宅配運回日期最早為明天，請重新選擇"
      });
    }
  } else if (!Number.isInteger(batchId) || batchId <= 0) {
    return res.status(400).json({
      success: false,
      error: "請選擇有效船班"
    });
  }

  let conn;

  try {
    const recipient = validateRecipient(req.body?.recipient, deliveryType);
    const key = encryptionKey();
    conn = await mysql.createConnection(dbConfig());
    const customerName = await verifiedCustomer(conn, req);
    await conn.beginTransaction();

    let selectedShippingBatch;

    if (deliveryType === "home_delivery") {
      // 每天皆有宅配船班，完全不依賴 shipping_batches。
      selectedShippingBatch = homeShippingBatchText(homeShipDate);
    } else {
      // 賣貨便僅可選擇後台已設定、啟用且最早為明天的船班。
      const [batchRows] = await conn.execute(
        `
        SELECT batch_id, batch_text
        FROM shipping_batches
        WHERE batch_id = ?
          AND is_active = 1
          AND delivery_type = 'shop_delivery'
          AND ship_date IS NOT NULL
          AND ship_date >= ?
        LIMIT 1
        FOR UPDATE
        `,
        [batchId, minReturnDate]
      );

      if (!batchRows.length) {
        throw new Error("所選船班已過期或停用（最早可選明天），請重新選擇");
      }
      selectedShippingBatch = batchRows[0].batch_text;
    }

    const placeholders =
      orderIds.map(() => "?").join(",");

    const [orders] = await conn.execute(
      `
      SELECT
        o.order_id,
        o.platform,
        o.tracking_number,
        o.weight_kg
      FROM orders o
      WHERE o.order_id IN (${placeholders})
        AND LOWER(TRIM(o.customer_name)) = LOWER(TRIM(?))
        AND COALESCE(o.is_returned, 0) = 0
        AND COALESCE(o.order_status, '正常') <> '取消'
        AND COALESCE(o.is_arrived, 0) = 1
        AND NOT EXISTS (
          SELECT 1
          FROM customer_return_request_items ri
          INNER JOIN customer_return_requests rr
            ON rr.request_id = ri.request_id
          WHERE ri.order_id = o.order_id
            AND rr.status IN ('pending','processed')
        )
      FOR UPDATE
      `,
      [...orderIds, customerName]
    );

    if (orders.length !== orderIds.length) {
      throw new Error(
        "部分包裹已不符合運回條件，請重新整理後再申請"
      );
    }

    const totalWeight = orders.reduce(
      (sum, order) =>
        sum + Math.max(0, Number(order.weight_kg || 0)),
      0
    );

    const shippingRates = await readShippingRates(conn);
    const estimatedFee = calculateShippingEstimate(orders, deliveryType, shippingRates).fee;

    const [insertResult] = await conn.execute(
      `
      INSERT INTO customer_return_requests (
        customer_name,
        selected_shipping_batch,
        delivery_method,
        total_count,
        total_weight,
        estimated_fee,
        status
      )
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
      `,
      [
        customerName,
        selectedShippingBatch,
        deliveryLabel(deliveryType),
        orders.length,
        totalWeight.toFixed(3),
        estimatedFee
      ]
    );

    const requestId = insertResult.insertId;
    await conn.execute(
      "INSERT INTO customer_return_recipients (request_id, recipient_ciphertext) VALUES (?, ?)",
      [requestId, encryptRecipient(recipient, requestId, key)]
    );

    for (const order of orders) {
      await conn.execute(
        `
        INSERT INTO customer_return_request_items (
          request_id,
          order_id,
          tracking_number,
          platform,
          weight_kg
        )
        VALUES (?, ?, ?, ?, ?)
        `,
        [
          requestId,
          order.order_id,
          order.tracking_number || null,
          order.platform || null,
          Number(order.weight_kg || 0)
        ]
      );
    }

    await conn.commit();

    let notificationSent = false;

    try {
      notificationSent = await sendReturnRequestNotification({
        requestId,
        customerName,
        selectedShippingBatch,
        deliveryMethod: deliveryLabel(deliveryType),
        totalCount: orders.length,
        totalWeight,
        estimatedFee,
        orders
      });
    } catch (mailErr) {
      console.error("return request email notification failed:", mailErr);
    }

    return res.status(200).json({
      success: true,
      request_id: requestId,
      total_count: orders.length,
      total_weight: totalWeight,
      estimated_fee: estimatedFee,
      notification_sent: notificationSent
    });

  } catch (err) {
    if (conn) {
      try {
        await conn.rollback();
      } catch {}
    }

    console.error("submit-return-request error:", err.code || err.name);

    return res.status(400).json({
      success: false,
      error: err instanceof ReturnInputError || (!err.code && ["所選船班已過期或停用（最早可選明天），請重新選擇","部分包裹已不符合運回條件，請重新整理後再申請"].includes(err.message)) ? err.message : "運回申請未送出，請稍後再試"
    });
  } finally {
    if (conn) await conn.end();
  }
}

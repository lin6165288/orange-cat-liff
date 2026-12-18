import mysql from "mysql2/promise";
import { verifiedCustomer, ReturnInputError } from "../lib/return-security.js";
import { searchStores } from "../lib/store-directory.js";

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

// 台灣時間 UTC+8；先換算為台灣日期，再取明天。
function taipeiTomorrowISO() {
  return new Date(Date.now() + (8 + 24) * 60 * 60 * 1000)
    .toISOString().slice(0, 10);
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      success: false,
      error: "Method not allowed"
    });
  }

  res.setHeader("Cache-Control", "no-store");
  // Reuse this existing Vercel function for search (keeps the function count unchanged).
  if (req.body?.action === "search_stores") {
    try {
      const stores = await searchStores(String(req.body?.query || ""));
      return res.status(200).json({success:true, stores});
    } catch {
      return res.status(503).json({success:false,error:"門市查詢暫時無法使用，請使用官方查詢備援"});
    }
  }
  let conn;
  try {
    conn = await mysql.createConnection(dbConfig());
    const customerName = await verifiedCustomer(conn, req);

    // Keep every arrived, unreturned order visible. Match submission's
    // order-level guard and never expose another customer's request details.
    const [rows] = await conn.execute(
      `
      SELECT o.order_id, o.order_time, o.platform, o.tracking_number,
             o.weight_kg, o.is_early_returned,
             CASE WHEN active_req.request_id IS NULL THEN NULL
                  WHEN LOWER(TRIM(active_req.customer_name)) = LOWER(TRIM(o.customer_name))
                  THEN active_req.status ELSE 'review' END AS request_status,
             CASE WHEN LOWER(TRIM(active_req.customer_name)) = LOWER(TRIM(o.customer_name))
                  THEN active_req.request_id ELSE NULL END AS request_id
      FROM orders o
      LEFT JOIN customer_return_requests active_req ON active_req.request_id = (
        SELECT rr.request_id
        FROM customer_return_request_items ri
        INNER JOIN customer_return_requests rr ON rr.request_id = ri.request_id
        WHERE ri.order_id = o.order_id
          AND rr.status IN ('pending','processed')
        ORDER BY rr.request_id DESC
        LIMIT 1
      )
      WHERE LOWER(TRIM(o.customer_name)) = LOWER(TRIM(?))
        AND COALESCE(o.is_returned, 0) = 0
        AND COALESCE(o.order_status, '正常') <> '取消'
        AND COALESCE(o.is_arrived, 0) = 1
      ORDER BY o.order_id DESC
      `,
      [customerName]
    );
    const orders = rows.filter(row => !row.request_status);
    const requestedOrders = rows.filter(row => row.request_status);
    if (req.body?.action === "return_summary") {
      return res.status(200).json({
        success: true,
        available_ids: orders.map(row => row.order_id),
        requested_ids: requestedOrders.map(row => row.order_id)
      });
    }

    const minReturnDate = taipeiTomorrowISO();
    const shippingRates = await readShippingRates(conn);
    const [batches] = await conn.execute(`
      SELECT
        batch_id,
        batch_text,
        DATE_FORMAT(ship_date, '%c/%e') AS ship_date_label,
        DATE_FORMAT(ship_date, '%Y-%m-%d') AS ship_date_iso,
        delivery_type,
        sort_order
      FROM shipping_batches
      WHERE is_active = 1
        AND delivery_type = 'shop_delivery'
          AND ship_date IS NOT NULL
        AND ship_date >= ?
      ORDER BY
        delivery_type ASC,
        sort_order ASC,
        batch_id DESC
    `, [minReturnDate]);

    const [pendingRequests] = await conn.execute(
      `
      SELECT
        request_id,
        selected_shipping_batch,
        delivery_method,
        total_count,
        total_weight,
        estimated_fee,
        created_at
      FROM customer_return_requests
      WHERE LOWER(TRIM(customer_name)) = LOWER(TRIM(?))
        AND status = 'pending'
      ORDER BY created_at DESC, request_id DESC
      LIMIT 20
      `,
      [customerName]
    );

    return res.status(200).json({
      success: true,
      min_return_date: minReturnDate,
      shipping_rates: shippingRates,
      batches,
      orders,
      requested_orders: requestedOrders,
      pending_requests: pendingRequests
    });

  } catch (err) {
    console.error("get-return-options error:", err.code || err.name);

    return res.status(err instanceof ReturnInputError ? 401 : 500).json({
      success: false,
      error: err instanceof ReturnInputError ? err.message : "運回資料讀取失敗，請稍後再試"
    });
  } finally {
    if (conn) await conn.end();
  }
}

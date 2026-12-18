import { verifiedLineProfile, ReturnInputError } from "../lib/return-security.js";
import mysql from "mysql2/promise";
import { createHash } from "node:crypto";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({success:false});
  const name = typeof req.body?.customer_name === "string" ? req.body.customer_name.trim() : "";
  if (!name || name.length > 255) return res.status(400).json({success:false,error:"請確認會員姓名"});
  let conn, lock, open = false;
  const conflict = () => res.status(409).json({
    success:false, error:"無法綁定，請確認姓名。若已綁定或需要更換 LINE，請聯絡客服。"
  });
  try {
    const {userId, displayName} = await verifiedLineProfile(req);
    conn = await mysql.createConnection({
      host:process.env.MYSQLHOST, port:Number(process.env.MYSQLPORT || 3306),
      user:process.env.MYSQLUSER,password:process.env.MYSQLPASSWORD,database:process.env.MYSQLDATABASE,
      charset:"utf8mb4"
    });
    // Serialize simultaneous first binds for the same LINE ID even on legacy tables
    // without a unique LINE index. The target member is also locked and conditionally updated.
    const key = "oc:bind:" + createHash("sha256").update(userId).digest("hex").slice(0,48);
    const [held] = await conn.execute("SELECT GET_LOCK(?, 5) AS acquired",[key]);
    if (Number(held[0]?.acquired) !== 1)
      return res.status(503).json({success:false,error:"綁定作業忙碌中，請稍後再試"});
    lock = key;
    await conn.beginTransaction();
    open = true;
    const [members] = await conn.execute(
      "SELECT member_id, line_user_id FROM members WHERE LOWER(TRIM(customer_name)) = LOWER(TRIM(?)) LIMIT 2 FOR UPDATE",
      [name]
    );
    if (members.length !== 1) return conflict();
    const member = members[0];
    const previous = String(member.line_user_id ?? "").trim();
    if (previous && previous !== userId) return conflict();
    const [others] = await conn.execute(
      "SELECT member_id FROM members WHERE CAST(TRIM(line_user_id) AS BINARY) = CAST(? AS BINARY) AND member_id <> ? LIMIT 1 FOR UPDATE",
      [userId,member.member_id]
    );
    if (others.length) return conflict();
    if (!previous) {
      const [result] = await conn.execute(
        "UPDATE members SET line_user_id = ?, line_name = ? WHERE member_id = ? AND (line_user_id IS NULL OR TRIM(line_user_id) = '')",
        [userId,displayName,member.member_id]
      );
      if (result.affectedRows !== 1) return conflict();
    }
    await conn.commit();
    open = false;
    return res.status(200).json({success:true,already_bound:Boolean(previous),affectedRows:previous ? 0 : 1});
  } catch (err) {
    if (err instanceof ReturnInputError) return res.status(401).json({success:false,error:err.message});
    if (err.code === "ER_DUP_ENTRY") return conflict();
    console.error("bind-line",err.code || err.name);
    return res.status(500).json({success:false,error:"目前無法完成綁定，請稍後再試"});
  } finally {
    if (conn) {
      if (open) { try { await conn.rollback(); } catch {} }
      if (lock) { try { await conn.execute("SELECT RELEASE_LOCK(?)",[lock]); } catch {} }
      try { await conn.end(); } catch {}
    }
  }
}

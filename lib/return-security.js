import { createCipheriv, randomBytes } from "node:crypto";

export class ReturnInputError extends Error {}

// Verify the LIFF access token against the application's existing LINE Login channel.
export async function verifiedLineProfile(req) {
  const token = String(req.headers?.authorization || "").match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token || token.length > 4096) throw new ReturnInputError("請由官方 LINE 重新登入後再試");
  const channel = process.env.LINE_LOGIN_CHANNEL_ID || "2010286756";
  try {
    const verify = await fetch("https://api.line.me/oauth2/v2.1/verify?" +
      new URLSearchParams({access_token:token}), {signal:AbortSignal.timeout(5000)});
    if (!verify.ok) throw new Error();
    const claims = await verify.json();
    if (String(claims.client_id) !== channel || !(Number(claims.expires_in) > 0)) throw new Error();
    const profile = await fetch("https://api.line.me/v2/profile", {
      headers:{Authorization:"Bearer "+token}, signal:AbortSignal.timeout(5000)
    });
    if (!profile.ok) throw new Error();
    const {userId, displayName} = await profile.json();
    if (typeof userId !== "string" || !userId.trim() || userId.length > 100) throw new Error();
    return {userId, displayName: Array.from(String(displayName || "LINE 使用者")).slice(0,100).join("")};
  } catch {
    throw new ReturnInputError("LINE 驗證失敗，請從官方 LINE 重新開啟後再試");
  }
}

export async function verifiedCustomer(conn, req) {
  const {userId} = await verifiedLineProfile(req);
  const [rows] = await conn.execute(
    "SELECT customer_name FROM members WHERE CAST(line_user_id AS BINARY) = CAST(? AS BINARY) LIMIT 2", [userId]
  );
  const name = String(rows[0]?.customer_name || "").trim();
  if (rows.length !== 1 || !name) throw new ReturnInputError("無法確認會員綁定，請聯絡客服");
  return name;
}

export function validateRecipient(input, type) {
  const clean = (v) => typeof v === "string" ? v.trim() : "";
  const name = clean(input?.name);
  const phone = clean(input?.phone).replace(/[ -]/g,"");
  if (name.length < 2 || name.length > 50 || /[\d\x00-\x1f\x7f~!`@#$%^&*()/\\|,.<>?'";:_+=[\]{}-]/u.test(name)) {
    throw new ReturnInputError("請填寫正確收件人姓名（2～50 字，不含數字或特殊符號）");
  }
  if (!/^09\d{8}$/.test(phone)) throw new ReturnInputError("請填寫 09 開頭的 10 碼手機號碼");
  if (input?.consent !== true) throw new ReturnInputError("請勾選「我確認收件資料正確」。");
  if (type === "home_delivery") {
    const id = clean(input?.id_number).toUpperCase();
    const address = clean(input?.address);
    // 只檢查格式，不驗證是否為真實身分證，也兼容新版居留證格式。
    if (!/^[A-Z][1289]\d{8}$/.test(id)) throw new ReturnInputError("請填寫正確的身分證／居留證字號格式");
    if (address.length < 6 || address.length > 250 || /[\x00-\x1f\x7f]/.test(address))
      throw new ReturnInputError("請填寫完整收件地址（縣市、區、路街及門牌）");
    return {name,phone,id_number:id,address,consent_version:"return-accuracy-v2"};
  }
  const store_code = clean(input?.store_code);
  const store_name = clean(input?.store_name).slice(0,100);
  const store_address = clean(input?.store_address).slice(0,250);
  if (!/^\d{6}$/.test(store_code)) throw new ReturnInputError("請選擇門市或填入六碼店號");
  return {name,phone,store_code,store_name,store_address,store_manual:input?.store_manual === true,consent_version:"return-accuracy-v2"};
}

export function encryptionKey() {
  const value = String(process.env.RETURN_RECIPIENT_KEY || "").trim();
  if (!/^[a-fA-F0-9]{64}$/.test(value))
    throw new ReturnInputError("收件資料加密尚未設定，請聯絡客服");
  return Buffer.from(value,"hex");
}

export function encryptRecipient(recipient, requestId, key) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from("return-recipient:"+requestId));
  const data = Buffer.concat([cipher.update(JSON.stringify(recipient),"utf8"),cipher.final(),cipher.getAuthTag()]);
  return "v1."+nonce.toString("hex")+"."+data.toString("hex");
}

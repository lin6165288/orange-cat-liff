// 7-ELEVEN's public electronic-map search (not a contractually supported API).
// Cache a successful directory for six hours in each warm server instance.
// Never fabricate stores. If the provider fails, the UI offers official lookup + manual code.
let stores = [], expires = 0, retryAfter = 0, pending;
const normalize = value => String(value || "").normalize("NFKC").toLowerCase().replaceAll("臺","台").replace(/\s+/g,"");
const decode = value => String(value || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1")
  .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    if (entity[0] === "#") {
      const n = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2),16) : Number(entity.slice(1));
      return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return {amp:"&",lt:"<",gt:">",quot:'"',apos:"'"}[entity.toLowerCase()] || "";
  }).trim();
export function parseStores(xml) {
  const rows = [];
  for (const match of xml.matchAll(/<GeoPosition(?:\s[^>]*)?>([\s\S]*?)<\/GeoPosition>/gi)) {
    const field = tag => decode(match[1].match(new RegExp("<"+tag+">(.*?)</"+tag+">","is"))?.[1]);
    const rawCode=field("POIID"), name=field("POIName"), address=field("Address");
    if (/^\d{1,6}$/.test(rawCode) && name && address) rows.push({code:rawCode.padStart(6,"0"),name,address});
  }
  return [...new Map(rows.map(row=>[row.code,row])).values()];
}
async function loadDirectory() {
  if (stores.length && Date.now() < expires) return stores;
  if (!pending && Date.now() < retryAfter) throw new Error("門市資料暫時無法取得");
  if (!pending) pending = (async()=>{
    const params = new URLSearchParams({commandid:"SearchStore",StoreName:"%"});
    // New official map host and the historical public endpoint. Limit total wait.
    for (const origin of ["https://emap.unipcsc.com.tw","https://emap.pcsc.com.tw"]) {
      try {
        const res = await fetch(origin+"/EMapSDK.aspx?"+params,
          {signal:AbortSignal.timeout(4000),headers:{Accept:"application/xml,text/xml,*/*"}});
        if (!res.ok) continue;
        const rows = parseStores(await res.text());
        if (rows.length < 1000) continue;
        stores=rows; expires=Date.now()+21600000;
        return stores;
      } catch {}
    }
    retryAfter=Date.now()+60000;
    throw new Error("門市資料暫時無法取得或不完整");
  })().finally(()=>{pending=null;});
  return pending;
}
export async function searchStores(query) {
  const q=normalize(query).replace(/門市$/,"");
  if (q.length<2 || q.length>40) return [];
  const all = await loadDirectory();
  const matching = all.filter(s=>normalize(s.code).includes(q)||normalize(s.name).includes(q)||normalize(s.address).includes(q));
  matching.sort((a,b)=>(a.code===q?-2:normalize(a.name)===q?-1:0)-(b.code===q?-2:normalize(b.name)===q?-1:0));
  return matching.slice(0,30);
}

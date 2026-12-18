// Orange Cat v4.38. Store lookup only: this does not verify pickup eligibility.
// The query stays on this server. Only fixed directory URLs are fetched.
// Sources: 7-ELEVEN E-Map and Cojad/Taiwan-Convenience-Stores-List (ibon).
const HOUR = 3600_000;
const directory = "Cojad/Taiwan-Convenience-Stores-List";
const feeds = [
  ["github", "https://raw.githubusercontent.com/" + directory + "/master/stores-711.json", "json"],
  ["cdn", "https://cdn.jsdelivr.net/gh/" + directory + "@master/stores-711.json", "json"],
  ["emap", "https://emap.pcsc.com.tw/EMapSDK.aspx?commandid=SearchStore&StoreName=%25", "xml"],
  ["emap-alt", "https://emap.unipcsc.com.tw/EMapSDK.aspx?commandid=SearchStore&StoreName=%25", "xml"]
];
let cache, loading, retryAfter = 0;
const normalize = value => String(value ?? "").normalize("NFKC")
  .toLowerCase().replaceAll("臺","台").replace(/\s+/gu,"");
const decode = value => String(value ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1")
  .replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_,entity) => {
    if (entity[0] === "#") {
      const n = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2),16) : Number(entity.slice(1));
      return n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    }
    return {amp:"&",lt:"<",gt:">",quot:'"',apos:"'"}[entity.toLowerCase()] || "";
  }).trim();

function append(rows, raw, name, address) {
  const id = String(raw ?? "").trim();
  if (!/^\d{1,6}$/.test(id) || typeof name !== "string" || typeof address !== "string") return;
  name = name.trim();
  address = address.trim();
  if (!name || !address || name.length > 100 || address.length > 250 ||
      /[<>\x00-\x1f\x7f]/.test(name + address)) return;
  const code = id.padStart(6,"0");
  if (code !== "000000") rows.set(code,{code,name,address});
}

export function parseStores(xml) {
  const rows = new Map();
  for (const match of xml.matchAll(/<GeoPosition(?:\s[^>]*)?>([\s\S]*?)<\/GeoPosition>/gi)) {
    const field = tag => decode(match[1].match(new RegExp("<"+tag+">(.*?)</"+tag+">","is"))?.[1]);
    append(rows,field("POIID"),field("POIName"),field("Address"));
  }
  return [...rows.values()];
}

export function parseStoreJSON(text) {
  const obj = JSON.parse(text.replace(/^\uFEFF/,""));
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return [];
  const rows = new Map();
  for (const [id, item] of Object.entries(obj)) {
    if (/^\d{6}$/.test(id)) append(rows,id,item?.store,item?.address);
  }
  return [...rows.values()];
}

async function readFeed([label,url,type],signal) {
  const response = await fetch(url,{
    signal, headers:{Accept:type === "json" ? "application/json,text/plain,*/*" : "application/xml,text/xml,*/*"}
  });
  if (!response.ok) throw new Error("HTTP_"+response.status);
  const max = type === "json" ? 3500000 : 24000000;
  if (Number(response.headers?.get("content-length")) > max) throw new Error("oversize");
  const body = await response.text();
  if (body.length > max) throw new Error("oversize");
  const rows = type === "json" ? parseStoreJSON(body) : parseStores(body);
  // These are nationwide feeds. Do not promote a partial file to the main cache.
  if (rows.length < 1000) throw new Error("incomplete_"+rows.length);
  return {label, rows:rows.map(s=>({...s,n:normalize(s.name).replace(/門市$/,""),a:normalize(s.address)}))};
}

async function refresh() {
  // One request on a healthy first lookup. A different provider starts if needed.
  for (const pair of [[feeds[0],feeds[2]],[feeds[1],feeds[3]]]) {
    const ctrl = new AbortController();
    const timer = setTimeout(()=>ctrl.abort(), 3250);
    try {
      const attempt = async feed => {
        try { return await readFeed(feed,ctrl.signal); }
        catch (error) {
          if (!ctrl.signal.aborted) {
            const reason = /^(HTTP_\d{3}|oversize|incomplete_\d+)$/.test(error?.message)
              ? error.message : error?.name || "unavailable";
            console.warn("stores-438", feed[0], reason);
          }
          throw error;
        }
      };
      const first = attempt(pair[0]);
      const backup = (async()=>{
        let pause;
        try {
          const ready = await Promise.race([first.catch(()=>null),new Promise(resolve=>{pause=setTimeout(resolve,850)})]);
          if (ready) return ready;
        } finally { clearTimeout(pause); }
        if (ctrl.signal.aborted) throw new Error("done");
        return attempt(pair[1]);
      })();
      const result = await Promise.any([first,backup]);
      cache = {...result, saved:Date.now()};
      retryAfter = 0;
      return cache.rows;
    } catch {
      console.warn("stores-438",pair[0][0],pair[1][0],"unavailable");
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
  }
  retryAfter = Date.now()+30000;
  if (cache && Date.now()-cache.saved < 24*HOUR) return cache.rows;
  throw new Error("Store directory unavailable");
}

async function loadDirectory() {
  const now=Date.now();
  if (cache && now-cache.saved < 6*HOUR) return cache.rows;
  if (now < retryAfter) {
    if (cache && now-cache.saved < 24*HOUR) return cache.rows;
    throw new Error("Store directory unavailable");
  }
  if (!loading) loading=refresh().finally(()=>{loading=null});
  return loading;
}

export async function searchStores(query) {
  const q=normalize(query).replace(/門市$/,"");
  if (q.length<2 || q.length>40) return [];
  const all=await loadDirectory();
  const matches=all.filter(s=>s.code.includes(q)||s.n.includes(q)||s.a.includes(q));
  const rank=s=>s.code===q ? 0 : s.n===q ? 1 : s.n.startsWith(q) ? 2 : s.n.includes(q) ? 3 : 4;
  matches.sort((a,b)=>rank(a)-rank(b)||a.code.localeCompare(b.code));
  return matches.slice(0,30).map(({code,name,address})=>({code,name,address}));
}

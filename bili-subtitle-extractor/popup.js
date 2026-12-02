/* B站字幕提取器 1.0.0 - 无第三方依赖，仅读取当前视频已有字幕 */
'use strict';

const $ = id => document.getElementById(id);
let video = null;
let tracks = [];
let cues = [];
let currentTrack = null;
const bvidPattern = /\/video\/(BV[a-zA-Z0-9]{10})(?:\/|\?|$)/;
const MIXIN_TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];

function status(msg, type='') { $('status').textContent = msg; $('status').className = `status ${type}`; }
function sanitizeName(s) { return String(s).replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim().slice(0, 80) || 'bilibili-subtitles'; }
function normalizeUrl(s) {
  if (typeof s !== 'string') return '';
  if (s.startsWith('//')) return `https:${s}`;
  if (s.startsWith('/')) return `https://www.bilibili.com${s}`;
  return s;
}
function trustedSubtitleUrl(s) {
  try {
    const u = new URL(normalizeUrl(s));
    return u.protocol === 'https:' &&
      (u.hostname.endsWith('.hdslb.com') || u.hostname === 'subtitle.bilibili.com' || u.hostname === 'api.bilibili.com') &&
      /\/((bfs\/)?(?:ai_)?subtitle)\//i.test(u.pathname);
  } catch { return false; }
}
function toTrack(raw, source) {
  const url = normalizeUrl(raw.subtitle_url || raw.url || '');
  if (!trustedSubtitleUrl(url)) return null;
  return {url, lan: String(raw.lan || ''), name: String(raw.lan_doc || raw.label || raw.lan || '字幕'), ai: raw.ai_type === 1 || /ai|自动/i.test(`${raw.lan || ''} ${raw.lan_doc || ''}`), source};
}
function pickBestTrack(list) {
  const score = t => (/ai-zh/i.test(t.lan) ? 8 : 0) + (/中文|zh-hans|zh-cn|zh-/i.test(`${t.name} ${t.lan}`) ? 4 : 0) + (t.ai ? 1 : 0);
  return [...list].sort((a,b) => score(b) - score(a))[0];
}
function addTracks(next) {
  const seen = new Set(tracks.map(x => x.url));
  for (const x of next) { if (x && !seen.has(x.url)) { tracks.push(x); seen.add(x.url); } }
}
async function getJSON(url, opts={}) {
  const res = await fetch(url, {credentials:'include', cache:'no-store', signal:AbortSignal.timeout(14000), ...opts});
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const json = await res.json();
  if (typeof json.code === 'number' && json.code !== 0) throw new Error(`接口错误 ${json.code}${json.message ? `：${json.message}` : ''}`);
  return json;
}
function basenameKey(url) {
  const filename = new URL(url).pathname.split('/').pop() || '';
  return filename.split('.')[0];
}
// RFC 1321 MD5, 用于生成 B 站 WBI 签名；输入是 ASCII 查询字符串。
function md5(message) {
  const bytes = new TextEncoder().encode(message);
  const length = Math.ceil((bytes.length + 9) / 64) * 64;
  const buff = new Uint8Array(length);
  buff.set(bytes);
  buff[bytes.length] = 0x80;
  const view = new DataView(buff.buffer);
  const bitLength = BigInt(bytes.length) * 8n;
  view.setUint32(length - 8, Number(bitLength & 0xffffffffn), true);
  view.setUint32(length - 4, Number((bitLength >> 32n) & 0xffffffffn), true);
  const shifts = [7,12,17,22,5,9,14,20,4,11,16,23,6,10,15,21];
  const K = Array.from({length:64}, (_,i) => Math.floor(Math.abs(Math.sin(i+1)) * 2**32) >>> 0);
  let a0=0x67452301, b0=0xefcdab89, c0=0x98badcfe, d0=0x10325476;
  for (let o=0; o<length; o+=64) {
    let a=a0, b=b0, c=c0, d=d0;
    const X = Array.from({length:16}, (_,i)=>view.getUint32(o+4*i,true));
    for (let i=0; i<64; i++) {
      let f, g, shift;
      if (i<16) { f=(b&c)|(~b&d); g=i; shift=shifts[i%4]; }
      else if (i<32) { f=(d&b)|(~d&c); g=(5*i+1)%16; shift=shifts[4+i%4]; }
      else if (i<48) { f=b^c^d; g=(3*i+5)%16; shift=shifts[8+i%4]; }
      else { f=c^(b|~d); g=(7*i)%16; shift=shifts[12+i%4]; }
      const z=(a+f+K[i]+X[g])|0;
      const rot=(z<<shift)|(z>>>(32-shift));
      a=d; d=c; c=b; b=(b+rot)|0;
    }
    a0=(a0+a)|0; b0=(b0+b)|0; c0=(c0+c)|0; d0=(d0+d)|0;
  }
  return [a0,b0,c0,d0].map(v=>[0,8,16,24].map(n=>((v>>>n)&255).toString(16).padStart(2,'0')).join('')).join('');
}
async function fetchSignedTracks(aid,cid) {
  // 未登录时 nav 可能返回 -101，但仍携带可用于 WBI 签名的 wbi_img。
  const navRes = await fetch('https://api.bilibili.com/x/web-interface/nav', {credentials:'include', cache:'no-store', signal:AbortSignal.timeout(14000)});
  if (!navRes.ok) throw Error(`WBI 配置请求 HTTP ${navRes.status}`);
  const nav = await navRes.json();
  const wbi = nav?.data?.wbi_img;
  if (!wbi?.img_url || !wbi?.sub_url) throw new Error('未获取到 WBI 签名密钥');
  const seed = basenameKey(wbi.img_url) + basenameKey(wbi.sub_url);
  const mix = MIXIN_TAB.map(i => seed[i] || '').join('').slice(0,32);
  if (mix.length !== 32) throw new Error('WBI 密钥不完整');
  const params = {aid:String(aid),cid:String(cid),wts:String(Math.floor(Date.now()/1000))};
  const query = Object.entries(params).sort(([a],[b])=>a.localeCompare(b)).map(([key,value])=>`${encodeURIComponent(key)}=${encodeURIComponent(value.replace(/[!'()*]/g,''))}`).join('&');
  const signature = md5(query+mix);
  const json = await getJSON(`https://api.bilibili.com/x/player/wbi/v2?${query}&w_rid=${signature}`);
  return (json?.data?.subtitle?.subtitles || []).map(x=>toTrack(x,'签名接口')).filter(Boolean);
}
function getFields(bytes,start,end) {
  const result=[];
  let index=start;
  while (index<end) {
    let shift=0,tag=0;
    while(true) { if(index>=end || shift>35) throw Error('Protobuf 标签格式异常'); const b=bytes[index++]; tag+= (b&127)*2**shift; if(!(b&128))break; shift+=7; }
    const field=tag>>>3, wire=tag&7;
    if (wire===2) {
      let size=0; shift=0;
      while(true) { if(index>=end || shift>35) throw Error('Protobuf 长度格式异常'); const b=bytes[index++]; size+=(b&127)*2**shift; if(!(b&128))break; shift+=7; }
      const from=index,to=index+size;
      if(to>end) throw Error('Protobuf 内容截断');
      result.push({field,wire,from,to}); index=to;
    } else if (wire===0) {
      const from=index;
      do { if(index>=end) throw Error('Protobuf varint 截断'); } while(bytes[index++]&128);
      result.push({field,wire,from,to:index});
    } else if (wire===1 || wire===5) {
      const size=wire===1?8:4; if(index+size>end) throw Error('Protobuf 定长字段截断');
      result.push({field,wire,from:index,to:index+size}); index+=size;
    } else { throw Error(`不支持的 Protobuf 字段类型 ${wire}`); }
  }
  return result;
}
function parseSubtitleProto(buffer) {
  const bytes = new Uint8Array(buffer), decoder=new TextDecoder();
  const root=getFields(bytes,0,bytes.length).find(x=>x.field===1&&x.wire===2);
  if(!root) return [];
  const data=getFields(bytes,root.from,root.to), out=[];
  for(const item of data.filter(x=>x.field===3&&x.wire===2)) {
    const entry={};
    for(const f of getFields(bytes,item.from,item.to)) {
      if(f.wire!==2)continue;
      const str=decoder.decode(bytes.slice(f.from,f.to));
      if(f.field===3)entry.lan=str;
      if(f.field===4)entry.lan_doc=str;
      if(f.field===5)entry.subtitle_url=str;
    }
    const track=toTrack(entry,'新版字幕接口');
    if(track)out.push(track);
  }
  return out;
}
async function fetchProtoTracks(aid,cid) {
  const u = new URL('https://api.bilibili.com/x/v2/subtitle/web/view');
  for (const [k,v] of Object.entries({oid:String(cid),pid:String(aid),type:'1',context_ext:'{"video_type":1}',cur_production_type:'0',playlist_switch:'0'})) u.searchParams.set(k,v);
  const response = await fetch(u, {credentials:'include',cache:'no-store',signal:AbortSignal.timeout(14000)});
  if (!response.ok) throw Error(`新版字幕接口 HTTP ${response.status}`);
  if((response.headers.get('content-type')||'').includes('json')) {
    const obj=await response.json();
    throw Error(`新版字幕接口 ${obj.code ?? '错误'}`);
  }
  return parseSubtitleProto(await response.arrayBuffer());
}
async function collectPageState(tabId) {
  const results = await chrome.scripting.executeScript({target:{tabId},world:'MAIN',func:() => {
    const state = window.__INITIAL_STATE__?.videoData;
    const resources = performance.getEntriesByType('resource').map(x=>x.name)
      .filter(x=>/\/(?:bfs\/)?(?:ai_)?subtitle\//i.test(x))
      .slice(-120);
    return {video: state ? {
      bvid:state.bvid,aid:state.aid,cid:state.cid,title:state.title,
      pages:Array.isArray(state.pages) ? state.pages.map(p=>({cid:p.cid,page:p.page,part:p.part})) : []
    } : null, title:document.title, resources};
  }});
  return results?.[0]?.result || {};
}
async function fetchView(bvid) {
  const json = await getJSON(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  if (!json?.data?.bvid || json.data.bvid.toLowerCase() !== bvid.toLowerCase()) throw new Error('视频 BV 号校验失败');
  return json.data;
}
function fromPerformance(resources,aid,cid) {
  // 不猜测当前视频归属：只有 URL 内嵌 aid/cid 时才接受。
  const cidStr=String(cid), aidStr=String(aid);
  return (resources||[]).filter(s=>trustedSubtitleUrl(s) && (s.includes(cidStr) || s.includes(aidStr+cidStr)))
    .map(s=>toTrack({url:s,lan:'ai-zh',lan_doc:'播放器已加载的字幕（请确认内容）'},'播放器资源')).filter(Boolean);
}
async function loadMetadata(tab) {
  const m=tab.url.match(bvidPattern);
  if(!m) throw Error('当前标签页不是 B 站视频页；请先打开要提取的视频。');
  const bvid=m[1], url=new URL(tab.url), p=Number(url.searchParams.get('p')||'1');
  const page=await collectPageState(tab.id);
  let raw;
  try { raw=await fetchView(bvid); }
  catch(e) {
    if(page.video?.bvid?.toLowerCase()!==bvid.toLowerCase()) throw Error(`无法确认视频信息：${e.message}。请刷新视频页面后重试。`);
    raw=page.video;
  }
  const pages=raw.pages||[];
  const pageInfo=pages.find(item=>Number(item.page)===p) || (p===1 ? null : undefined);
  if(p>1 && !pageInfo) throw Error(`无法确认第 ${p} P 对应的 cid，请刷新视频页面后重试。`);
  const cid=pageInfo?.cid || raw.cid;
  if(!raw.aid || !cid) throw Error('未获取到当前视频的 aid/cid。');
  return {bvid,aid:raw.aid,cid,title:raw.title || page.title.replace(/_哔哩哔哩.*$/,''),page:p,resources:page.resources||[]};
}
async function fetchCues(url) {
  if(!trustedSubtitleUrl(url)) throw Error('字幕 URL 不在允许的 B 站域名内');
  const doc=await getJSON(url,{credentials:'omit'});
  if(!Array.isArray(doc.body)) throw Error('字幕 JSON 中没有 body 数组');
  const rows=doc.body.map(x=>({from:Number(x.from),to:Number(x.to),content:String(x.content||'').trim()}))
    .filter(x=>x.content && Number.isFinite(x.from) && Number.isFinite(x.to) && x.from>=0 && x.to>=x.from)
    .sort((a,b)=>a.from-b.from || a.to-b.to);
  const set=new Set();
  return rows.filter(x=>{const key=`${x.from}|${x.to}|${x.content}`; if(set.has(key))return false;set.add(key);return true;});
}
function time(sec,srt=false) {
  const millis=Math.round(sec*1000);const h=Math.floor(millis/3600000),m=Math.floor((millis%3600000)/60000),s=Math.floor((millis%60000)/1000),ms=millis%1000;
  const p=n=>String(n).padStart(2,'0');
  return srt ? `${p(h)}:${p(m)}:${p(s)},${String(ms).padStart(3,'0')}` : `${p(h)}:${p(m)}:${p(s)}`;
}
function linesText(rows) { return rows.map(x=>x.content).join('\n'); }
function articleText(rows) {
  // 避免删除原字幕中的汉字，不擅自改写内容；只合并换行，末尾句号可划分段落。
  let result='';
  for(const row of rows) {
    const next=row.content;
    if(!next)continue;
    if(!result){result=next;continue;}
    const insertSpace=/[A-Za-z0-9]$/.test(result) && /^[A-Za-z0-9]/.test(next);
    const insertParagraph=/[。！？!?]$/.test(result.trimEnd()) && result.split('\n\n').at(-1).length>80;
    result+=(insertParagraph?'\n\n':insertSpace?' ':'')+next;
  }
  return result;
}
function formatText(format) {
  if(format==='lines')return linesText(cues);
  if(format==='timestamp')return cues.map(x=>`[${time(x.from)}] ${x.content}`).join('\n');
  return articleText(cues);
}
function srtText() {return cues.map((x,i)=>`${i+1}\n${time(x.from,true)} --> ${time(x.to,true)}\n${x.content}\n`).join('\n');}
function markdownText() {return `# ${video?.title||'B站视频字幕'}\n\n- 视频：https://www.bilibili.com/video/${video.bvid}/${video.page>1?`?p=${video.page}`:''}\n- 字幕：${currentTrack?.name||'未知'}\n\n${$('preview').value}\n`;}
function downloadFile(text,extension) {
  const filename=`${sanitizeName(video?.title||video?.bvid||'subtitle')}${video?.page>1?`-P${video.page}`:''}.${extension}`;
  const blob=new Blob(['\ufeff',text],{type:'text/plain;charset=utf-8'});
  const url=URL.createObjectURL(blob),a=document.createElement('a');
  a.href=url;a.download=filename;a.click();
  setTimeout(()=>URL.revokeObjectURL(url),30000);
  status(`已请求下载：${filename}`,'success');
}
function refreshPreview() {
  $('preview').value=formatText($('format').value);
  $('cueCount').textContent=`${cues.length} 条字幕`;
  $('charCount').textContent=`文案 ${$('preview').value.length} 字符`;
}
async function switchTrack() {
  currentTrack=tracks[Number($('track').value)];
  if(!currentTrack)return;
  status(`正在下载「${currentTrack.name}」字幕…`);
  try {
    cues=await fetchCues(currentTrack.url);
    if(!cues.length)throw Error('字幕文件没有有效条目');
    refreshPreview(); status(`读取成功：${cues.length} 条字幕。请检查开头内容与视频是否一致。`,'success');
  }catch(err){ cues=[]; $('preview').value=''; status(`字幕正文读取失败：${err.message}。可以重新读取字幕列表。`,'error'); }
}
async function read() {
  $('readBtn').disabled=true;
  $('result').hidden=true;
  tracks=[];cues=[];
  try {
    status('正在识别当前 B 站视频…');
    const [tab]=await chrome.tabs.query({active:true,currentWindow:true});
    if(!tab)throw Error('没有找到当前标签页。');
    video=await loadMetadata(tab);
    $('videoTitle').textContent=video.title;
    $('videoId').textContent=`${video.bvid} · P${video.page} · cid ${video.cid}`;
    status('正在读取带签名的字幕列表…');
    let signedError='';
    try { addTracks(await fetchSignedTracks(video.aid,video.cid)); }
    catch(err) { signedError=err.message; }
    if(!tracks.length) {
      status('签名接口没有返回字幕，尝试新版字幕接口…');
      try { addTracks(await fetchProtoTracks(video.aid,video.cid)); }
      catch(err) { signedError += `；新版接口：${err.message}`; }
    }
    if(!tracks.length) {
      status('尝试识别播放器已经加载的字幕文件…');
      addTracks(fromPerformance(video.resources,video.aid,video.cid));
    }
    if(!tracks.length)throw Error('没有找到可确认属于当前视频的字幕。请确认登录、开启「中文 AI」字幕，播放几秒后重试。'+(signedError?`（接口信息：${signedError}）`:''));
    $('track').replaceChildren();
    tracks.forEach((t,i)=>{const o=document.createElement('option');o.value=String(i);o.textContent=`${t.name} · ${t.source}`;$('track').append(o);});
    const best=pickBestTrack(tracks);
    $('track').value=String(tracks.indexOf(best));
    $('result').hidden=false;
    await switchTrack();
  } catch(err) {status(`提取失败：${err.message}`,'error');}
  finally { $('readBtn').disabled=false; }
}
$('readBtn').addEventListener('click',read);
$('track').addEventListener('change',switchTrack);
$('format').addEventListener('change',refreshPreview);
$('copyBtn').addEventListener('click',async()=>{
  try {await navigator.clipboard.writeText($('preview').value);status('已复制预览框中的文案。','success');}
  catch(e){$('preview').focus();$('preview').select();status('自动复制失败，已选中文本，请按 Ctrl+C。','error');}
});
$('txtBtn').addEventListener('click',()=>{if(cues.length)downloadFile($('preview').value,'txt');});
$('mdBtn').addEventListener('click',()=>{if(cues.length)downloadFile(markdownText(),'md');});
$('srtBtn').addEventListener('click',()=>{if(cues.length)downloadFile(srtText(),'srt');});
chrome.tabs.query({active:true,currentWindow:true}).then(([tab])=>{
  const m=tab?.url?.match(bvidPattern);
  if(m){$('videoTitle').textContent=tab.title?.replace(/_哔哩哔哩.*$/,'') || 'B 站视频';$('videoId').textContent=m[1];status('已识别 B 站视频。点击「读取当前视频字幕」。');}
  else {$('videoTitle').textContent='请先打开 B 站视频页面';status('此工具只能在 bilibili.com/video/BV… 页面使用。');}
}).catch(e=>status(`无法读取标签页：${e.message}`,'error'));

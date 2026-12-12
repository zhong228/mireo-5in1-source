/**
 * Mireo Open Source API v1 — 七平台聚合音源（Cloudflare Workers 单文件实现）
 *
 * 支持频道：网易云(wy) / 酷狗(kg) / 酷我(kw) / QQ(tx) / 咪咕(mg) / 5sing(fs) / Audius(ad)
 * 实现能力：L1 全量（manifest / search / stream）+ L2 lyrics
 *
 * 部署：wrangler deploy  或 直接把本文件贴进 Cloudflare 控制台的 Worker 编辑器
 * 可选环境变量：API_KEY（设置后启用 X-API-Key 鉴权；不设则完全公开）
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
/** 酷狗移动端接口认移动 UA */
const UA_MOBILE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1';
const PAGE_SIZE = 30;
const TIMEOUT = 6000;

/* ------------------------------------------------------------------ */
/* 基础工具                                                            */
/* ------------------------------------------------------------------ */

const CORS = { 'access-control-allow-origin': '*' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });

const fail = (code, message, status = 400) => json({ error: { code, message } }, status);

const noContent = () => new Response(null, { status: 204, headers: CORS });

const clean = (s) =>
  String(s == null ? '' : s)
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();

const b64url = (str) => {
  const bytes = new TextEncoder().encode(String(str));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

const unb64url = (s) => {
  const norm = String(s).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm + '='.repeat((4 - (norm.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder().decode(bytes);
};

/** 拆分咪咕 raw ID：<版权号>_<b64url歌名>。注意 parseTrackId 已去掉 mg_ 前缀；b64url 含 '_'，只切第一个下划线 */
function parseMiguId(raw) {
  const i = String(raw).indexOf('_');
  const copyrightId = i < 0 ? String(raw) : String(raw).slice(0, i);
  const enc = i < 0 ? '' : String(raw).slice(i + 1); // b64url 里的 '_' 原样保留
  return { copyrightId, name: enc ? unb64url(enc) : '' };
}

// 咪咕解析上游（oiapi）对连续请求会限流，缓存成功结果 5 分钟，减少重复打上游
const MG_CACHE = new Map();
const MG_CACHE_TTL = 5 * 60 * 1000;

// 酷我车机版全曲接口（mobie.kuwo.cn 的车机 source）：同一 rid 有时给 flac 全曲、有时给试听片段，
// 波动较大，缓存确认过的全曲结果 10 分钟，避免反复探测、稳定音质。
const KW_CAR_CACHE = new Map();
const KW_CAR_CACHE_TTL = 10 * 60 * 1000;

// 通用取流直链缓存：热门歌曲重复点播秒返回，避免每次都打上游。
// key 用 source+songmid+音质，TTL 5 分钟（网易云 CDN 直链有效期约 20 分钟，5 分钟安全）。
const STREAM_CACHE = new Map();
const STREAM_CACHE_TTL = 5 * 60 * 1000;

// 诊断日志：写入 KV 持久化（CF 多实例内存不共享，必须用 KV 才能跨实例查询）
function diagPush(env, obj) {
  try {
    if (!env || !env.LX_DIAG) return;
    const rec = { t: Date.now(), ...obj };
    // 不 await：诊断写入不阻塞主响应，失败不影响取流
    env.LX_DIAG.put('last', JSON.stringify(rec)).catch(() => {});
    env.LX_DIAG.put('list:' + Date.now() + ':' + Math.random().toString(36).slice(2), JSON.stringify(rec)).catch(() => {});
  } catch {}
}
async function diagRead(env) {
  try {
    if (!env || !env.LX_DIAG) return { ok: false, reason: 'no_kv' };
    // key 形如 list:<毫秒时间戳>:<随机>。KV 的 list(reverse) 在部分版本不生效，
    // 改用 cursor 分页尽量多取，再按 key 内时间戳内存倒序，确保拿到最新记录。
    let list, all = [];
    do {
      list = await env.LX_DIAG.list({ limit: 1000, cursor: list ? list.cursor : undefined });
      all = all.concat(list.keys);
    } while (list.list_complete === false && all.length < 5000);
    // 按 key 中的时间戳倒序，只取最近 60 个
    all.sort((a, b) => {
      const ta = Number(a.name.split(':')[1]) || 0;
      const tb = Number(b.name.split(':')[1]) || 0;
      return tb - ta;
    });
    const items = [];
    for (const k of all.slice(0, 60)) {
      if (!k.name.startsWith('list:')) continue;
      const v = await env.LX_DIAG.get(k.name);
      if (v) { try { items.push(JSON.parse(v)); } catch {} }
    }
    items.sort((a, b) => (a.t || 0) - (b.t || 0));
    const results = items.filter((x) => x.result);
    return { ok: true, count: items.length, results: results.slice(-20), log: items.slice(-15) };
  } catch (e) { return { ok: false, reason: e.message }; }
}

/** 酷狗 ID 里编码歌名+歌手：解析接口在 Cloudflare 出口常被限流，需要自解释以便跨平台回退 */
const kgId = (hash, title, artist) => `kg_${hash}_${b64url(`${clean(title)}|${clean(artist)}`)}`;

/** 5sing ID：fs_{songid}_{typeEname}，typeEname ∈ yc(原创)/fc(翻唱)/bz(伴奏) */
const fsId = (songid, typeEname) => `fs_${songid}_${typeEname || 'yc'}`;
function parseFsId(raw) {
  const i = String(raw).lastIndexOf('_');
  return {
    songid: i < 0 ? String(raw) : String(raw).slice(0, i),
    songtype: i < 0 ? 'yc' : String(raw).slice(i + 1) || 'yc',
  };
}
/* ---------------- 汽水音乐（抖音系，火山引擎搜索 + 抖音 luna 取流） ----------------
 * 参考 MusicFree 开源插件 qishui.js（鸿蒙），接口为其实际调用的两个官方端点，
 * 免登录、无需签名，实测稳定。音频在 douyinvod CDN，返回 m4a（higher≈128k）。 */
const QS_SEARCH_API = 'https://api-vehicle.volcengine.com/v2/search/type';
const QS_TRACK_API = 'https://beta-luna.douyin.com/luna/h5/seo_track';
const QS_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
/** 汽水曲目映射：item_id 作为 ID，cover_url 已是完整 https */
function qsTrack(t) {
  return {
    id: `qs_${t?.item_id || ''}`,
    title: clean(t?.title),
    artist: clean(t?.author_info?.name),
    album: null,
    duration: Number(t?.duration) ? Number(t.duration) : null,
    artworkUrl: httpsUrl(t?.cover_url),
    albumId: null,
  };
}
/** 汽水逐字歌词 → LRC：源格式 [行起始ms,行时长ms]<字偏移ms,字时长ms>字... */
function qsLyricToLrc(content) {
  if (!content) return '';
  const lines = String(content).split('\n');
  const out = [];
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  for (const line of lines) {
    const head = line.match(/^\[(\d+)\s*,\s*\d+\]/);
    if (!head) continue;
    const ms = Number(head[1]);
    const text = line.slice(head[0].length).replace(/<\d+\s*,\s*\d+\s*,\s*\d+>/g, '');
    if (!text) continue;
    const t = Math.floor(ms / 1000);
    const mm = pad(Math.floor(t / 60));
    const ss = pad(t % 60);
    const cs = pad(Math.floor((ms % 1000) / 10));
    out.push(`[${mm}:${ss}.${cs}]${text}`);
  }
  return out.join('\n');
}

/* ---- 汽水发现页：官方榜单 / 推荐歌单（参考 qishui.js 的 getTopListDetail / getRecommendSheetsByTag） ---- */
const QS_CHART_API = 'https://api5-lf.qishui.com/luna/charts';
const QS_MIX_API = 'https://api5-lq.qishui.com/luna/discover/mix';
const QS_PLAYLIST_API = 'https://api5-lq.qishui.com/luna/playlist/detail';
// 汽水官方榜单 → 发现页分区。截图里的「热门单曲/新歌速递/电台推荐单曲」分别映射到热歌/新歌/欧美榜。
const QS_RANKS = {
  recommendedSongs: '7036274230471712007', // 每日推荐 → 热歌榜
  hotSongs: '7036274230471712007',          // 热门单曲 → 热歌榜
  newSongs: '7060812597884869927',          // 新歌速递 → 新歌榜
  soaringSongs: '7061475546400005410',      // 飙升 → 欧美榜（汽水榜单目录无飙升榜，用欧美榜区分内容）
};
// 汽水封面对象 {uri, urls[], template_prefix} → 完整 URL
function qsCover(cv, size = 300) {
  if (!cv) return null;
  if (typeof cv === 'string') return httpsUrl(cv);
  const base = (cv.urls && cv.urls[0]) || 'https://p3-luna.douyinpic.com/img/';
  const uri = cv.uri || '';
  if (!uri) return null;
  const tpl = cv.template_prefix ? `~${cv.template_prefix}-resize:${size}:${size}.png` : '';
  return httpsUrl(String(base).replace(/\/$/, '') + '/' + uri + tpl);
}
// 榜单曲目映射：track.id 作为取流 ID，artists[] 拼歌手，duration 毫秒→秒
function qsChartTrack(rankItem) {
  const t = rankItem?.track || {};
  const artists = (t.artists || []).map((a) => clean(a?.name)).filter(Boolean);
  return {
    id: `qs_${t.id || rankItem?.rank?.track_id || ''}`,
    title: clean(t.name),
    artist: artists.join(' / '),
    album: clean(t.album?.name),
    duration: Number(t.duration) ? Math.round(Number(t.duration) / 1000) : null,
    artworkUrl: qsCover(t.album?.url_cover),
    albumId: null,
  };
}
// 推荐歌单映射：entity.playlist
function qsPlaylist(res) {
  const p = res?.entity?.playlist || res?.playlist || {};
  return {
    id: `qs_pl_${p.id || res?.resource_id || ''}`,
    title: clean(p.title || p.public_title),
    artist: clean(p.creator?.name || p.user?.name),
    coverUrl: qsCover(p.url_cover || p.cover_url, 400),
    description: clean(p.desc),
    trackCount: Number(p.count_tracks || p.resource_cnt?.track_cnt) || null,
  };
}
// 歌单曲目映射：playlist/detail 的 media_resources[].entity.track_wrapper.track
function qsPlaylistTrack(item) {
  const t = item?.entity?.track_wrapper?.track || item?.track || item?.media_resource?.track || {};
  const artists = (t.artists || []).map((a) => clean(a?.name)).filter(Boolean);
  return {
    id: `qs_${t.id || item?.id || ''}`,
    title: clean(t.name || t.title),
    artist: artists.join(' / '),
    album: clean(t.album?.name),
    duration: Number(t.duration) ? Math.round(Number(t.duration) / 1000) : null,
    artworkUrl: qsCover(t.album?.url_cover),
    albumId: null,
  };
}

/** Audius 公开 API（去中心化音乐平台，免登录、音频在 Cloudflare R2 上，支持 Range 206） */
const AD_API = 'https://api.audius.co/v1';
const AD_APP = 'mireo';
/** Audius 曲目映射：duration 是秒，artwork 给 150/480/1000 三档完整 https URL */
function adTrack(t) {
  const art = t?.artwork || {};
  return {
    id: `ad_${t.id}`,
    title: clean(t.title),
    artist: clean(t.user?.name),
    album: null,
    duration: Number(t.duration) ? Number(t.duration) : null,
    artworkUrl: httpsUrl(art['480x480'] || art['150x150']),
    albumId: null,
  };
}

/** 5sing 接口只支持 http（https 返回空），沿用项目既有 http 子请求方式 */
const FS_SEARCH = 'http://search.5sing.kugou.com/home/json';
const FS_API = 'http://mobileapi.5sing.kugou.com/song';
const FS_RANK = 'http://mobileapi.5sing.kugou.com/rank';
/** 5sing 榜单曲目映射：SN=歌名、SK=yc/fc/bz 类型、user.NN=歌手、user.I=头像（均无时长字段） */
function fsRankTrack(s) {
  return {
    id: fsId(s.ID, s.SK || 'yc'),
    title: clean(s.SN),
    artist: clean(s.user?.NN),
    album: null,
    duration: null,
    artworkUrl: httpsUrl(s.user?.I),
    albumId: null,
  };
}

async function req(url, opt = {}, timeout = TIMEOUT) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeout);
  try {
    return await fetch(url, {
      ...opt,
      signal: ac.signal,
      headers: { 'User-Agent': UA, ...(opt.headers || {}) },
    });
  } finally {
    clearTimeout(timer);
  }
}

async function jget(url, opt = {}, timeout = TIMEOUT) {
  const r = await req(url, opt, timeout);
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`上游返回非 JSON (HTTP ${r.status})`);
  }
}

/** POST + JSON 解析（汽水推荐歌单/歌单详情用） */
async function jpost(url, body, opt = {}, timeout = TIMEOUT) {
  const r = await req(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(opt.headers || {}) },
    body: JSON.stringify(body || {}),
  }, timeout);
  const text = await r.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`上游返回非 JSON (HTTP ${r.status})`);
  }
}

/** 宽松解析酷我那种单引号伪 JSON（逐字符扫描，避免正则误伤） */
function looseParse(text) {
  try {
    return JSON.parse(text);
  } catch {}

  let out = '';
  let inStr = false;
  let buf = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === '\\') {
        buf += c + (text[i + 1] || '');
        i++;
      } else if (c === "'") {
        out += JSON.stringify(buf);
        buf = '';
        inStr = false;
      } else {
        buf += c;
      }
    } else if (c === "'") {
      inStr = true;
    } else {
      out += c;
    }
  }
  if (inStr) out += JSON.stringify(buf);

  try {
    return JSON.parse(out);
  } catch {
    throw new Error('酷我响应解析失败');
  }
}

const MIME = {
  mp3: 'audio/mpeg',
  flac: 'audio/flac',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  ape: 'audio/x-ape',
};

function extOf(url) {
  try {
    const p = new URL(url).pathname;
    const m = p.match(/\.([A-Za-z0-9]{2,5})$/);
    return m ? m[1].toLowerCase() : 'mp3';
  } catch {
    return 'mp3';
  }
}

function streamDesc(url, quality) {
  const ext = extOf(url);
  // 上游偶尔「要 flac 给 mp3」，如实回报实际音质
  const actual = quality === 'flac' && ext !== 'flac' ? '320k' : quality;
  return {
    url,
    quality: actual,
    mimeType: MIME[ext] || 'audio/mpeg',
    fileExtension: MIME[ext] ? ext : 'mp3',
    requiresAuth: false,
  };
}

/** 上游 CDN 是第三方域名 → requiresAuth 必须 false（Mireo 硬约束） */
const QFALLBACK = {
  flac: ['flac', '320k', '128k'],
  '320k': ['320k', '128k'],
  '128k': ['128k'],
  hires: ['hires', 'flac', '320k', '128k'],
  original: ['original', 'flac', '320k', '128k'],
};

/** 封面统一走 https：iOS 的 ATS 会拦掉 http 图片，上游基本都支持 https */
function httpsUrl(u) {
  if (!u) return null;
  const s = String(u);
  return s.startsWith('http://') ? `https://${s.slice(7)}` : s;
}

/** QQ 曲目统一映射（搜索结果与歌单曲目字段结构一致） */
function txTrack(s) {
  return {
    id: `tx_${s.mid || s.songmid}`,
    title: clean(s.title || s.name),
    artist: (s.singer || []).map((a) => clean(a.name)).join(' / '),
    album: clean(s.album?.name),
    duration: s.interval || null,
    artworkUrl: httpsUrl(
      s.album?.mid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.album.mid}.jpg` : null
    ),
    albumId: s.album?.mid ? `tx_${s.album.mid}` : null,
  };
}

/** 网易云曲目映射（搜索接口用 artists/album，歌单接口用 ar/al） */
function wyTrack(s) {
  const artists = s.ar || s.artists || [];
  const album = s.al || s.album || {};
  const ms = s.dt || s.duration || 0;
  return {
    id: `wy_${s.id}`,
    title: clean(s.name),
    artist: artists.map((a) => clean(a.name)).join(' / '),
    album: clean(album.name),
    duration: ms ? Math.round(ms / 1000) : null,
    artworkUrl: httpsUrl(album.picUrl || album.artist?.img1v1Url),
    albumId: album.id ? `wy_${album.id}` : null,
  };
}

/** 酷我曲目映射（搜索用大写字段，歌单用小写字段） */
function kwTrack(s) {
  const rid = String(s.id || s.MUSICRID || s.DC_TARGETID || '').replace(/^MUSIC_/, '');
  const pic = s.albumpic || null;
  const short = s.web_albumpic_short;
  const kwTitle = clean(s.name || s.SONGNAME);
  const kwArtist = clean(s.artist || s.ARTIST);
  return {
    // 后缀编码歌名|歌手：酷我官方取流在 Cloudflare 出口被拒（407/限流），
    // 失败时用歌名跨平台回退到网易云官方接口（ID 自解释，不依赖上游元数据）。
    id: `kw_${rid}_${b64url(`${kwTitle}|${kwArtist}`)}`,
    title: kwTitle,
    artist: kwArtist,
    album: clean(s.album || s.ALBUM),
    // 榜单接口的 duration 是垃圾值（1/5 秒），真实时长在 song_duration
    duration: Number(s.song_duration || s.duration || s.DURATION || 0) || null,
    artworkUrl: httpsUrl(
      pic || (short ? `https://img2.kuwo.cn/star/albumcover/${String(short).replace(/^\//, '')}` : null)
    ),
    albumId: s.albumid && String(s.albumid) !== '0' ? `kw_${s.albumid}` : null,
  };
}

/** 酷狗歌单曲目映射：该接口只给 filename「歌手 - 歌名」 */
function kgPlaylistTrack(s) {
  const raw = String(s.filename || '');
  const i = raw.indexOf(' - ');
  const artist = i > 0 ? raw.slice(0, i) : '';
  const title = i > 0 ? raw.slice(i + 3) : raw;
  const niceTitle = clean(title) || clean(raw);
  const niceArtist = clean(artist);
  return {
    id: kgId(s.hash, niceTitle, niceArtist),
    title: niceTitle,
    artist: niceArtist,
    album: '',
    duration: s.duration || null,
    artworkUrl: null,
  };
}

/** QQ 榜单曲目映射（fcg_v8_toplist_cp 的老格式，字段名与搜索接口不同） */
function txChartTrack(s) {
  return {
    id: `tx_${s.songmid}`,
    title: clean(s.songname),
    artist: (s.singer || []).map((a) => clean(a.name)).join(' / '),
    album: clean(s.albumname),
    duration: s.interval || null,
    artworkUrl: httpsUrl(
      s.albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.albummid}.jpg` : null
    ),
    albumId: s.albummid ? `tx_${s.albummid}` : null,
  };
}

/** 酷狗榜单曲目映射（rank/song 字段：songname + authors[] + album_sizable_cover） */
function kgRankTrack(s) {
  const cover = s.album_sizable_cover || s.album_cover;
  const title = clean(s.songname);
  const artist = (s.authors || []).map((a) => clean(a.author_name)).join(' / ');
  return {
    id: kgId(s.hash, title, artist),
    title,
    artist,
    album: clean(s.album_name),
    duration: s.duration || null,
    artworkUrl: httpsUrl(cover ? String(cover).replace('{size}', '240') : null),
    albumId: s.album_id && String(s.album_id) !== '0' ? `kg_${s.album_id}` : null,
  };
}

/** 咪咕曲目映射：榜单/歌单接口字段与搜索接口不同，统一成 ID=mg_{copyrightId}_{b64url(歌名)} */
function mgTrack(s) {
  const title = clean(s.songName || s.name || s.txt);
  const artists = s.singerList || s.singers || [];
  const artist = artists.map((a) => clean(a.name || a.artist)).filter(Boolean).join(' / ');
  const cover = s.img1 || s.img2 || s.img3 || s.img || '';
  // 歌单接口的图片是 /data/oss/... 相对路径，补成完整域名
  const artwork = cover.startsWith('/') ? `https://d.musicapp.migu.cn${cover}` : cover;
  return {
    id: `mg_${s.copyrightId || s.contentId || ''}_${b64url(title)}`,
    title,
    artist,
    album: clean(s.album),
    duration: Number(s.duration) ? Number(s.duration) : null,
    artworkUrl: httpsUrl(artwork),
    albumId: s.albumId ? `mg_${s.albumId}` : null,
  };
}

/** 已映射好的曲目数组 → 按条目偏移切片翻页 */
function pageOf(tracks, cursor) {
  const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
  const slice = tracks.slice(begin, begin + PAGE_SIZE);
  return {
    tracks: slice,
    nextCursor: begin + slice.length < tracks.length ? String(begin + slice.length) : null,
  };
}

/** 随机分区：从已拉全的池子里随机取一页，不提供翻页 */
function randomPageOf(tracks) {
  if (!tracks.length) return { tracks: [], nextCursor: null };
  const span = Math.max(1, tracks.length - PAGE_SIZE + 1);
  const start = Math.floor(Math.random() * span);
  return { tracks: tracks.slice(start, start + PAGE_SIZE), nextCursor: null };
}

/** 随机条目偏移（上游按 offset 取数、但没拉全池子时用） */
function randomOffset(total) {
  const span = Math.max(1, total - PAGE_SIZE + 1);
  return Math.floor(Math.random() * span);
}

/* ------------------------------------------------------------------ */
/* 各平台：搜索 + 解析                                                  */
/* ------------------------------------------------------------------ */

const WY_REF = { Referer: 'https://music.163.com/', Cookie: 'appver=2.0.2' };
const QQ_REF = { Referer: 'https://y.qq.com/' };
const KG_REF = { Referer: 'https://www.kugou.com/' };
const MG_REF = {
  'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36',
  Referer: 'https://music.migu.cn/',
};

const PLATFORMS = {
  /* ---------------- 网易云 ---------------- */
  wy: {
    name: '网易云音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      const offset = (page - 1) * PAGE_SIZE;
      const d = await jget(
        `https://music.163.com/api/search/get?s=${encodeURIComponent(q)}&type=1&limit=${PAGE_SIZE}&offset=${offset}`,
        { headers: WY_REF }
      );
      const list = d?.result?.songs || [];
      const total = Number(d?.result?.songCount || 0);
      return {
        tracks: list.map(wyTrack),
        nextPage: offset + list.length < total && list.length ? page + 1 : null,
      };
    },

    /** 推荐歌单：网易云歌单广场（全部分类 × 最热） */
    async discoverPlaylists(cursor) {
      const offset = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        `https://music.163.com/api/playlist/list?cat=${encodeURIComponent(
          '全部'
        )}&order=hot&offset=${offset}&total=true&limit=${PAGE_SIZE}`,
        { headers: WY_REF }
      );
      const list = d?.playlists || [];
      return {
        playlists: list.map((p) => ({
          id: `wy_${p.id}`,
          title: clean(p.name),
          curator: clean(p.creator?.nickname),
          description: p.description ? clean(p.description) : null,
          trackCount: p.trackCount != null ? Number(p.trackCount) : null,
          artworkUrl: httpsUrl(p.coverImgUrl),
        })),
        nextCursor: d?.more && list.length ? String(offset + list.length) : null,
      };
    },

    /** 歌单曲目：一次拉全（n=1000），本地切片翻页，保证游标稳定 */
    async playlistTracks(id, cursor) {
      const d = await jget(`https://music.163.com/api/v6/playlist/detail?id=${id}&n=1000&s=0`, {
        headers: WY_REF,
      });
      const all = d?.playlist?.tracks;
      if (!all) throw new Error('歌单不存在');
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const slice = all.slice(begin, begin + PAGE_SIZE);
      return {
        tracks: slice.map(wyTrack),
        nextCursor: begin + slice.length < all.length ? String(begin + slice.length) : null,
      };
    },

    /**
     * 榜单类分区（网易云官方榜）：
     *   hotSongs        → 热歌榜（200 首）
     *   newSongs        → 新歌榜（100 首）
     *   soaringSongs    → 飙升榜（100 首）
     *   recommendedSongs→ 原创榜（100 首）
     *   randomSongs     → 热歌榜随机 30 首
     * 榜单是一次性拉全（n=1000）再本地切片，游标稳定、不受上游分页限制。
     */
    async discoverSongs(section, cursor) {
      const WY_CHART = {
        hotSongs: 3778678,
        newSongs: 3779629,
        soaringSongs: 19723756,
        recommendedSongs: 2884035,
      };
      const chartId = WY_CHART[section] || WY_CHART.hotSongs;
      const d = await jget(
        `https://music.163.com/api/v6/playlist/detail?id=${chartId}&n=1000`,
        { headers: WY_REF },
        15000
      );
      const all = (d?.playlist?.tracks || []).map(wyTrack);
      if (!all.length) throw new Error('榜单为空');
      return section === 'randomSongs' ? randomPageOf(all) : pageOf(all, cursor);
    },

    async stream(id, quality) {
      // 并发取流：官方接口（免费曲快）+ Meting（能解版权曲）同时发起，谁先拿到直链用谁，
      // 显著降低首包延迟。两条都失败才抛错。旧中转 yy.zddyr.top 已停服，不再白等。
      const brMap = { '128k': 128000, '320k': 320000, flac: 320000 };
      const br = brMap[quality] || 320000;

      const viaOfficial = (async () => {
        const d = await jget(
          'https://music.163.com/api/song/enhance/player/url',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Referer: 'https://music.163.com',
              Cookie: 'appver=2.0.2',
            },
            body: `ids=${encodeURIComponent(`[${id}]`)}&br=${br}`,
          },
          12000
        );
        const item = d?.data?.[0];
        if (!item?.url) throw new Error('官方无直链');
        // 官方接口对会员/版权曲有时返回「试听片段」（~40秒）。标记后交由竞速逻辑
        // 让完整版优先，勿在此直接 reject——否则当 Meting 也无完整版时会员曲将完全播不了。
        const ft = item.freeTrialInfo;
        const size = Number(item.size || 0);
        const url = httpsUrl(item.url);
        const realBr = Number(item.br || 0);
        const base = { url, quality: realBr >= 320000 ? '320k' : '128k', _via: 'official' };
        // 用官方返回的元数据直接判试听，零网络探测（CF 出口探测 CDN 要数秒，会拖垮首包）。
        if (ft && (ft.start != null || ft.end != null)) base._trial = true;
        else if (size > 0 && size < 900_000) base._trial = true;
        return base;
      })();

      const viaMeting = (async () => {
        // 无损点播时向能解会员的实例请求 FLAC（br=2000），其余档位用默认 320k。
        const metingBr = quality === 'flac' ? 2000 : undefined;
        const res = await metingUrl(id, metingBr);
        if (!res) throw new Error('meting 无直链');
        const q = quality === 'flac' && metingBr ? 'flac' : '320k';
        // 按来源判试听，零网络探测：祈杰/liveling 实测给会员完整版，injahow 给试听片段。
        const trial = res._via === 'meting:injahow' || /freetyst/i.test(res.url);
        return { url: res.url, quality: q, _via: res._via, _trial: trial };
      })();

      // 谁先拿到有效直链就用谁（路由层 STREAM_CACHE 会对最终结果再缓存一层）
      return await firstResolve([viaOfficial, viaMeting]);
    },
    async lyrics(id) {
      const d = await jget(
        `https://music.163.com/api/song/lyric?id=${id}&lv=1&kv=1&tv=-1`,
        { headers: WY_REF }
      );
      return { text: d?.lrc?.lyric || '', translation: d?.tlyric?.lyric || null };
    },
  },

  /* ---------------- 酷狗 ---------------- */
  kg: {
    name: '酷狗音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: false,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs'],
    async search(q, page) {
      const d = await jget(
        `https://songsearch.kugou.com/song_search_v2?keyword=${encodeURIComponent(
          q
        )}&page=${page}&pagesize=${PAGE_SIZE}&platform=WebFilter&tag=em&filter=2&iscorrection=1&privilege_filter=0`,
        { headers: KG_REF }
      );
      const list = d?.data?.lists || [];
      const total = Number(d?.data?.total || 0);
      return {
        tracks: list.map((s) => ({
          id: kgId(s.FileHash, s.SongName, s.SingerName),
          title: clean(s.SongName),
          artist: clean(s.SingerName),
          album: clean(s.AlbumName),
          duration: s.Duration || null,
          artworkUrl: httpsUrl(s.Image),
          albumId: s.AlbumID ? `kg_${s.AlbumID}` : null,
        })),
        nextPage: page * PAGE_SIZE < total && list.length ? page + 1 : null,
      };
    },

    // 注意：酷狗「推荐歌单」列表源（m.kugou.com/plist/index）从 Cloudflare 出口 IP
    // 只会返回 {"fr":-2,"url":"...m.kugou.com/?fr=-2"} 这种跳转桩，拿不到真实数据，
    // 所以 kg 不声明 playlists 分区。但「榜单」接口（mobilecdn rank/song）是通的，
    // 因此 kg 的发现页走榜单，不走歌单。
    async playlistTracks(id, cursor) {
      const page = Math.max(1, parseInt(cursor || '1', 10) || 1);
      const d = await jget(
        `http://mobilecdnbj.kugou.com/api/v3/special/song?specialid=${id}&page=${page}&pagesize=${PAGE_SIZE}&version=8000&plat=0`,
        {},
        10000
      );
      const list = d?.data?.info || [];
      const total = Number(d?.data?.total || 0);
      return {
        tracks: list.map(kgPlaylistTrack),
        nextCursor: list.length && (page - 1) * PAGE_SIZE + list.length < total ? String(page + 1) : null,
      };
    },

    /**
     * 榜单类分区（酷狗官方榜）：
     *   hotSongs        → TOP500（500 首）
     *   newSongs        → 新歌榜（74534）
     *   soaringSongs    → 飙升榜（6666）
     *   recommendedSongs→ 网络热歌榜（82831）
     *   randomSongs     → TOP500 随机一页
     * rank/song 的 page 是 1 基页码，pagesize 固定 30。
     */
    async discoverSongs(section, cursor) {
      const KG_CHART = {
        hotSongs: 8888,
        newSongs: 74534,
        soaringSongs: 6666,
        recommendedSongs: 82831,
      };
      const rankid = KG_CHART[section] || KG_CHART.hotSongs;
      const begin =
        section === 'randomSongs' ? randomOffset(500) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const page = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `http://mobilecdn.kugou.com/api/v3/rank/song?rankid=${rankid}&page=${page}&pagesize=${PAGE_SIZE}&version=8000&plat=0`,
        {},
        12000
      );
      const list = (d?.data?.info || []).map(kgRankTrack);
      const total = Number(d?.data?.total || 0);
      if (section === 'randomSongs') return { tracks: list, nextCursor: null };
      return {
        tracks: list,
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    async stream(id, quality) {
      // ID 形如 kg_<hash>_<base64(歌名|歌手)>，后段用于跨平台回退
      const parts = String(id).split('_');
      const hash = parts[0];
      let info = null;
      const enc = parts.slice(1).join('_');
      if (enc) {
        try {
          const [title, artist] = unb64url(enc).split('|');
          info = { title, artist };
        } catch {}
      }

      // 1) 官方移动端接口：免费曲给 128k mp3 直链。
      //    2026-12：Cloudflare Workers 的 fetch 无法发 http（自动升 https 导致失败），
      //    改用 https 版 m.kugou.com（实测正常返回 sharefs 直链）。
      try {
        const d = await jget(
          `https://m.kugou.com/app/i/getSongInfo.php?cmd=playInfo&hash=${hash}`,
          { headers: { 'User-Agent': UA_MOBILE } },
          10000
        );
        if (d?.url) {
          const q = Number(d.bitRate) >= 320 ? '320k' : '128k';
          return await markTrial({ url: d.url, quality: q }, q);
        }
      } catch {}
      // 2) 跨平台回退：用曲目自身的「歌名+歌手」在网易云找同曲。ID 自解释，不依赖任何上游元数据接口。
      if (info) {
        const res = await crossResolveByInfo(info.title, info.artist, quality);
        if (res) return res;
      }
      throw new Error('酷狗解析失败（官方通道限流且跨平台回退无匹配）');
    },
  },

  /* ---------------- 酷我 ---------------- */
  kw: {
    name: '酷我音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: false,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      const pn = page - 1;
      const r = await req(
        `http://search.kuwo.cn/r.s?all=${encodeURIComponent(
          q
        )}&ft=music&itemset=web_2013&client=kt&pn=${pn}&rn=${PAGE_SIZE}&rformat=json&encoding=utf8`
      );
      const d = looseParse(await r.text());
      const list = d?.abslist || [];
      const total = Number(d?.TOTAL || 0);
      return {
        tracks: list.map(kwTrack),
        nextPage: page * PAGE_SIZE < total && list.length ? page + 1 : null,
      };
    },

    /** 推荐歌单：酷我分类页热门歌单 */
    async discoverPlaylists(cursor) {
      const pn = Math.max(1, parseInt(cursor || '1', 10) || 1);
      const d = await jget(
        `http://wapi.kuwo.cn/api/pc/classify/playlist/getRcmPlayList?pn=${pn}&rn=${PAGE_SIZE}&order=hot&httpsStatus=1`,
        {},
        10000
      );
      const list = d?.data?.data || [];
      const total = Number(d?.data?.total || 0);
      return {
        playlists: list.map((p) => ({
          id: `kw_${p.id}`,
          title: clean(p.name),
          curator: clean(p.uname),
          description: p.info ? clean(p.info) : null,
          trackCount: p.total ? Number(p.total) : null,
          artworkUrl: httpsUrl(p.img),
        })),
        nextCursor: list.length && pn * PAGE_SIZE < total ? String(pn + 1) : null,
      };
    },

    /** 歌单曲目：pl.svc 按 pn 偏移翻页 */
    async playlistTracks(id, cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        `http://nplserver.kuwo.cn/pl.svc?op=getlistinfo&pid=${id}&pn=${begin}&rn=${PAGE_SIZE}&encode=utf8&keyset=pl2012&identity=kuwo&pcmp4=1&vipver=1&show_copyright_off=1&newver=1`,
        {},
        10000
      );
      const list = d?.musiclist || [];
      const total = Number(d?.total || 0);
      return {
        tracks: list.map(kwTrack),
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    /**
     * 榜单类分区：
     *   recommendedSongs（每日 30 首）→ 酷我热歌榜 bang 16，每天更新
     *   hotSongs（畅销榜）            → 酷我畅销榜 bang 145
     *   newSongs（今天听点新鲜的）    → 酷我新歌榜 bang 17
     *   soaringSongs（飙升榜）        → 酷我飙升榜 bang 93
     *   randomSongs                   → 热歌榜随机一页
     */
    async discoverSongs(section, cursor) {
      const BANG = { recommendedSongs: 16, hotSongs: 145, newSongs: 17, soaringSongs: 93 };
      const bangId = BANG[section] || BANG.recommendedSongs;

      // ksong.s 的 pn 是「0 基页码」不是条目偏移：pn=0 是第 1 页，pn=1 是第 2 页
      const begin =
        section === 'randomSongs' ? randomOffset(300) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const pn = Math.floor(begin / PAGE_SIZE);
      const d = await jget(
        `http://kbangserver.kuwo.cn/ksong.s?from=pc&fmt=json&pn=${pn}&rn=${PAGE_SIZE}&type=bang&data=content&id=${bangId}&show_copyright_off=0&pcmp4=1&isbang=1`,
        {},
        10000
      );
      const list = (d?.musiclist || []).map(kwTrack);
      const total = Number(d?.num || 0);
      if (section === 'randomSongs') return { tracks: list, nextCursor: null };
      return {
        tracks: list,
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    /**
     * 酷我取流：优先车机版接口拿 flac 全曲，确认是全曲才用；否则回退到中转接口。
     * 车机接口同一 rid 结果会波动（有时全曲 flac、有时 ~12s 试听片段），
     * 用 Range 探测文件实际大小并按码率判定，避免把试听当全曲返回。
     */
    async stream(id, quality) {
      // ID 形如 kw_<rid>_<b64(歌名|歌手)>，后段用于官方通道失败时跨平台回退
      const parts = String(id).split('_');
      const rid = parts[0];
      let info = null;
      const enc = parts.slice(1).join('_');
      if (enc) {
        try {
          const [t, a] = unb64url(enc).split('|');
          info = { title: t, artist: a };
        } catch {}
      }

      // ---- 首选：酷我车机版 convert_url_with_sign，拿 2000k flac 全曲 ----
      const cached = KW_CAR_CACHE.get(rid);
      let carUrl = cached && Date.now() - cached.t < KW_CAR_CACHE_TTL ? cached.url : null;
      if (!carUrl) {
        try {
          const user = Math.floor(1000000 + Math.random() * 9000000);
          const u =
            `https://mobi.kuwo.cn/mobi.s?f=web&user=${user}` +
            `&source=kwplayerhd_ar_4.3.0.8_tianbao_T1A_qirui.apk` +
            `&type=convert_url_with_sign&br=2000kflac&rid=${encodeURIComponent(rid)}`;
          // CF 出口到 mobi 稳定被拒（407/限流），5 秒快速失败即可，避免拖慢首包
          const d = await jget(u, { headers: { 'User-Agent': 'Dart/2.19 (dart:io)' } }, 5000);
          const raw = d?.data?.url;
          const dur = Number(d?.data?.duration || 0);
          if (raw && raw !== 'None' && dur > 0) {
            const url = httpsUrl(raw);
            const size = await probeSize(url);
            // 全曲 flac 推算码率约 1500-1800kbps；试听片段码率明显偏低（<800）。
            // 文件需 >= 时长×每秒最小字节数，且码率达标，才认定为全曲。
            const kbps = size ? (size * 8) / dur / 1000 : 0;
            if (size && size >= dur * 100000 && kbps >= 800) {
              KW_CAR_CACHE.set(rid, { url, t: Date.now() });
              return { url, quality: 'flac' };
            }
          }
        } catch {}
      } else {
        return { url: carUrl, quality: 'flac' };
      }

      // ---- 回退：酷我官方通道在 Cloudflare 出口被拒（407/限流），
      //     用歌名跨平台回退到网易云官方接口。旧中转已停服，不再白等 ----
      if (info) {
        const res = await crossResolveByInfo(info.title, info.artist, quality);
        if (res) return res;
      }
      throw new Error('酷我解析失败（官方通道在云端受限且跨平台回退无匹配）');
    },
  },

  /* ---------------- QQ 音乐 ---------------- */
  tx: {
    name: 'QQ音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      const mkPage = (tracks, total) => ({
        tracks,
        nextPage: page * PAGE_SIZE < total ? page + 1 : null,
      });

      // 主通道：新版搜索（字段 mid/title/singer）
      const primary = (async () => {
        const d = await jget(
          `https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(
            q
          )}&format=json&n=${PAGE_SIZE}&p=${page}&cr=1&new_json=1`,
          { headers: QQ_REF },
          15000
        );
        const song = d?.data?.song;
        return mkPage((song?.list || []).map(txTrack), Number(song?.totalnum || 0));
      })().catch(() => null);

      // 备用通道：老版搜索接口。字段不同（songmid/songname/albumname），但一直活着。
      const backup = async () => {
        const d = await jget(
          `https://c.y.qq.com/soso/fcgi-bin/search_for_qq_cp?w=${encodeURIComponent(
            q
          )}&format=json&n=${PAGE_SIZE}&p=${page}`,
          { headers: QQ_REF },
          15000
        );
        const song = d?.data?.song;
        const list = song?.list || [];
        return mkPage(
          list.map((s) => ({
            id: `tx_${s.songmid || s.mid}`,
            title: clean(s.songname || s.name),
            artist: (s.singer || []).map((a) => clean(a.name)).join(' / '),
            album: clean(s.albumname),
            duration: s.interval || null,
            artworkUrl: httpsUrl(
              s.albummid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${s.albummid}.jpg` : null
            ),
            albumId: s.albummid ? `tx_${s.albummid}` : null,
          })),
          Number(song?.totalnum || 0)
        );
      };

      // QQ 接口从 Cloudflare 出口偶发极慢（实测 2.5s / 7s / 19s 都出现过）。
      // 主通道 3.5 秒没回来就同时开备用通道，谁先给出结果用谁。
      const early = await Promise.race([primary, sleep(3500).then(() => 'LATE')]);
      if (early && early !== 'LATE') return early;

      try {
        return await Promise.any(
          [primary, backup()].map((p) =>
            p.then((v) => {
              if (!v) throw new Error('empty');
              return v;
            })
          )
        );
      } catch {
        throw new Error('QQ 搜索通道全部超时');
      }
    },

    /** 推荐歌单：QQ 歌单广场（全部 × 最新） */
    async discoverPlaylists(cursor) {
      const sin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const ein = sin + PAGE_SIZE - 1;
      const d = await jget(
        `https://c.y.qq.com/splcloud/fcgi-bin/fcg_get_diss_by_tag.fcg?picmid=1&rnd=${Math.random()}&g_tk=5381&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq.json&needNewCode=0&categoryId=10000000&sortId=5&sin=${sin}&ein=${ein}`,
        { headers: QQ_REF },
        15000
      );
      const list = d?.data?.list || [];
      const sum = Number(d?.data?.sum || 0);
      return {
        playlists: list.map((p) => ({
          id: `tx_${p.dissid}`,
          title: clean(p.dissname),
          curator: clean(p.creator?.name),
          description: p.introduction ? clean(p.introduction) : null,
          trackCount: null,
          artworkUrl: httpsUrl(p.imgurl),
        })),
        nextCursor: list.length && sin + list.length < sum ? String(sin + list.length) : null,
      };
    },

    /**
     * 榜单类分区（QQ 巅峰榜）：
     *   hotSongs        → 巅峰榜·热歌（topid 26，300 首）
     *   newSongs        → 巅峰榜·新歌（topid 27，100 首）
     *   soaringSongs    → 飙升榜（topid 62，100 首）
     *   recommendedSongs→ 巅峰榜·流行指数（topid 4，100 首）
     *   randomSongs     → 热歌榜随机一页
     * 走老接口 fcg_v8_toplist_cp，字段是 songmid/songname/albummid（与搜索不同）。
     */
    async discoverSongs(section, cursor) {
      const TX_CHART = { hotSongs: 26, newSongs: 27, soaringSongs: 62, recommendedSongs: 4 };
      const topid = TX_CHART[section] || TX_CHART.hotSongs;
      const begin =
        section === 'randomSongs' ? randomOffset(300) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        `https://c.y.qq.com/v8/fcg-bin/fcg_v8_toplist_cp.fcg?topid=${topid}&format=json&page=detail&tpl=3&type=top&song_begin=${begin}&song_num=${PAGE_SIZE}`,
        { headers: QQ_REF },
        15000
      );
      const list = (d?.songlist || []).map((x) => txChartTrack(x.data));
      const total = Number(d?.total_song_num || 0);
      if (section === 'randomSongs') return { tracks: list, nextCursor: null };
      return {
        tracks: list,
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    /** 歌单曲目：musicu 的 uniform_get_Dissinfo，按 song_begin 游标翻页 */
    async playlistTracks(id, cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const d = await jget(
        'https://u.y.qq.com/cgi-bin/musicu.fcg',
        {
          method: 'POST',
          headers: { ...QQ_REF, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            comm: { ct: 24, cv: 0 },
            req_1: {
              module: 'music.srfDissInfo.aiDissInfo',
              method: 'uniform_get_Dissinfo',
              param: {
                disstid: Number(id),
                enc_host_uin: '',
                tag: 1,
                userinfo: 1,
                song_begin: begin,
                song_num: PAGE_SIZE,
              },
            },
          }),
        },
        15000
      );
      const data = d?.req_1?.data;
      if (!data || data.code !== 0) throw new Error('歌单不存在或已下架');
      const list = data.songlist || [];
      const total = Number(data.total_song_num || data.dirinfo?.songnum || 0);
      return {
        tracks: list.map(txTrack),
        nextCursor: list.length && begin + list.length < total ? String(begin + list.length) : null,
      };
    },

    async stream(id, quality) {
      // QQ 免费直链通道已全部停服，直接用「歌名+歌手」跨平台回退到网易云。
      // 旧中转 c.wwwweb.top 已下线，不再白等超时。
      const fallback = await crossResolve(id, quality);
      if (fallback) return fallback;
      throw new Error('QQ 音乐暂无可用的完整音频（免费直链已被上游关闭）');
    },
    async lyrics(id) {
      const d = await jget(
        `https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=${id}&format=json&nobase64=1&g_tk=5381`,
        { headers: { ...QQ_REF, Referer: 'https://y.qq.com/portal/player.html' } }
      );
      return { text: d?.lyric || '', translation: d?.trans || null };
    },
  },

  /* ---------------- 咪咕 ---------------- */
  mg: {
    name: '咪咕音乐',
    qualities: ['128k', '320k', 'flac'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'playlists'],
    async search(q, page) {
      const sw = encodeURIComponent(
        '{"song":1,"album":0,"singer":0,"tagSong":0,"mvSong":0,"bestShow":1,"songlist":0}'
      );
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=${encodeURIComponent(
          q
        )}&pageNo=${page}&pageSize=${PAGE_SIZE}&isCorrect=1&isCopyright=1&sort=1&searchSwitch=${sw}`
      );
      const list = d?.songResultData?.result || [];
      const total = Number(d?.songResultData?.totalCount || 0);
      return {
        tracks: list.map((s) => ({
          // 咪咕解析接口只认歌名，把歌名编进 ID 以便 stream 阶段复现
          id: `mg_${s.copyrightId}_${b64url(s.name)}`,
          title: clean(s.name),
          artist: (s.singers || []).map((a) => clean(a.name)).join(' / '),
          album: clean(s.albums?.[0]?.name),
          duration: null,
          artworkUrl: httpsUrl(s.imgItems?.[0]?.img || s.albumImgs?.[0]?.img),
          albumId: s.albums?.[0]?.id ? `mg_${s.albums[0].id}` : null,
        })),
        nextPage: page * PAGE_SIZE < total && list.length ? page + 1 : null,
      };
    },

    /** 咪咕官方榜单目录 → 发现页分区（全网热歌榜 / 抖音热歌榜 / 免费热歌榜 …） */
    async discoverSongs(section, cursor) {
      const RANK = {
        recommendedSongs: '83048887', // 全网热歌榜
        hotSongs: '83049014', // 抖音热歌榜
        newSongs: '83048867', // 免费热歌榜
        soaringSongs: '83048887', // 飙升榜缺省用全网热歌榜（咪咕榜单目录无飙升榜时兜底）
      };
      const rankId = RANK[section] || RANK.recommendedSongs;
      const begin = section === 'randomSongs' ? randomOffset(50) : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const pageNo = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `https://app.c.nf.migu.cn/bmw/rank/rank-info/v1.0?pageNo=${pageNo}&rankId=${rankId}`,
        { headers: MG_REF },
        10000
      );
      let all = (d?.data?.contents || []).map((item) => {
        let s = {};
        try { s = JSON.parse(item.songData || '{}'); } catch {}
        return mgTrack({ ...s, img: item.img || s.img1 });
      });
      if (section === 'randomSongs') return { tracks: all, nextCursor: null };
      const total = Number(d?.data?.totalCount || all.length);
      return {
        tracks: all,
        nextCursor: all.length && begin + all.length < total ? String(begin + all.length) : null,
      };
    },

    /** 推荐歌单：咪咕没有独立歌单广场，用分类关键词搜歌单（华语/流行/民谣…）分页滚动 */
    async discoverPlaylists(cursor) {
      const CATS = ['华语', '流行', '经典', '民谣', '摇滚', '古风', '治愈', '说唱'];
      const pn = Math.max(1, parseInt(cursor || '1', 10) || 1);
      const cat = CATS[(pn - 1) % CATS.length];
      const sw = encodeURIComponent('{"song":0,"album":0,"singer":0,"tagSong":0,"mvSong":0,"songlist":1,"bestShow":1}');
      const d = await jget(
        `http://pd.musicapp.migu.cn/MIGUM2.0/v1.0/content/search_all.do?ua=Android_migu&version=5.0.1&text=${encodeURIComponent(cat)}&pageNo=${pn}&pageSize=${PAGE_SIZE}&searchSwitch=${sw}`,
        { headers: MG_REF },
        10000
      );
      const list = d?.songListResultData?.result || [];
      return {
        playlists: list.map((p) => {
          const cover = p.musicListPicUrl || (p.imgItems || []).map((i) => i.img).find(Boolean) || '';
          return {
            id: `mg_${p.id}`,
            title: clean(p.name),
            curator: clean(p.userName || p.ownerName),
            description: null,
            trackCount: p.musicNum ? Number(p.musicNum) : null,
            artworkUrl: httpsUrl(cover),
          };
        }),
        nextCursor: list.length ? String(pn + 1) : null,
      };
    },

    /** 歌单曲目：MIGUM3 接口按页码翻页 */
    async playlistTracks(id, cursor) {
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const pageNo = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0?pageNo=${pageNo}&pageSize=${PAGE_SIZE}&playlistId=${id}`,
        { headers: MG_REF },
        10000
      );
      if (d?.code && d.code !== '000000') throw new Error(d.info || '歌单读取失败');
      const all = (d?.data?.songList || []).map(mgTrack);
      const total = Number(d?.data?.totalCount || all.length);
      return {
        tracks: all,
        nextCursor: all.length && begin + all.length < total ? String(begin + all.length) : null,
      };
    },

    async stream(raw, quality) {
      const { copyrightId, name } = parseMiguId(raw);
      const br = { '128k': 'PQ', '320k': 'HQ', flac: 'SQ' }[quality] || 'HQ';
      // oiapi 只认歌名主干：去掉括号/feat./Remastered 等后缀再搜，否则搜不到
      const mainName = String(name)
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/\bfeat\.?\b.*$/i, '')
        .trim() || name;
      const ck = `${mainName}|${br}`;
      const hit = MG_CACHE.get(ck);
      if (hit && Date.now() - hit.t < (hit.ttl || MG_CACHE_TTL)) return hit.result;

      const d = await jget(
        `https://oiapi.net/api/MiGu_Music?msg=${encodeURIComponent(mainName)}&br=${br}&n=1`
      );
      const data = d?.data;
      if (!data?.url) throw new Error('咪咕解析失败');

      let ok = false;
      // 版权号一致 → 直接放行
      if (!copyrightId || !data.copyrightId || String(data.copyrightId) === String(copyrightId)) {
        ok = true;
      } else {
        // 版权号不同：榜单/歌单版本常带括号/Remastered 后缀，解析接口按歌名搜同曲。
        // 只要歌名主干一致或互相包含就放行（宁可版本略有差异，也不要弹「不支持」）。
        const norm = (s) =>
          String(s || '')
            .replace(/[（(][^）)]*[）)]/g, '')
            .replace(/\b(remastered|live|version|inst|伴奏|现场版)\b/gi, '')
            .replace(/[\s\-_'’]/g, '')
            .toLowerCase();
        const a = norm(mainName);
        const b = norm(data.song);
        if (a && b && (a === b || a.includes(b) || b.includes(a))) ok = true;
        // 歌名差一个字（如「愿与愁」/「爱与愁」）视为近名同曲，一并放行
        if (!ok && a && b && a.length === b.length && a.length <= 12) {
          let diff = 0;
          for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff++;
          if (diff === 1) ok = true;
        }
      }
      if (!ok) throw new Error('咪咕版权不匹配（疑似串歌）');
      // oiapi 偶尔给试听片段（freetyst 域名），探测大小打标记；试听只缓存 30 秒。
      const q = br === 'HQ' ? '320k' : (br === 'PQ' ? '128k' : 'flac');
      const result = await markTrial({ url: data.url, quality: q }, q);
      MG_CACHE.set(ck, { result, t: Date.now(), ttl: result._trial ? 30_000 : MG_CACHE_TTL });
      return result;
    },
    async lyrics(raw) {
      const { copyrightId, name } = parseMiguId(raw);
      const sw = encodeURIComponent('{"song":1,"album":0,"singer":0,"tagSong":0,"mvSong":0,"bestShow":0,"songlist":0}');
      const d = await jget(
        `https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do?text=${encodeURIComponent(
          name
        )}&pageNo=1&pageSize=10&isCorrect=1&isCopyright=1&sort=1&searchSwitch=${sw}`
      );
      const hit = (d?.songResultData?.result || []).find(
        (s) => String(s.copyrightId) === String(copyrightId)
      );
      if (!hit?.lyricUrl) return { text: '' };
      const r = await req(hit.lyricUrl);
      return { text: await r.text() };
    },
  },

  /* ---------------- 5sing（原创/翻唱/伴奏） ---------------- */
  fs: {
    name: '5sing音乐',
    qualities: ['128k', '320k'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      // 5sing 搜索接口无签名；page 从 1 开始
      const u = `${FS_SEARCH}?keyword=${encodeURIComponent(q)}&sort=1&page=${page}&filter=0&type=0`;
      const d = await jget(u, { headers: { Referer: 'http://5sing.kugou.com/' } }, 10000);
      const list = d?.list || [];
      // 每页固定 10 条；用 pageInfo.totalPages 精确判断是否有下一页
      const totalPages = Number(d?.pageInfo?.totalPages || 0);
      const hasNext = totalPages > 0 ? page < totalPages : list.length >= 10;
      return {
        tracks: list.map((s) => {
          const title = clean(s.songName);
          const artist = clean(s.singer || s.originSinger || s.nickName);
          const sec = s.songSize > 0 ? Math.round((s.songSize * 8) / 320000) : null;
          return {
            id: fsId(s.songId, s.typeEname),
            title,
            artist,
            album: null,
            duration: sec,
            // 搜索结果不带封面字段，留空避免 http 图片被 iOS ATS 拦截
            artworkUrl: null,
            albumId: null,
          };
        }),
        nextPage: hasNext ? page + 1 : null,
      };
    },

    /**
     * 5sing 发现页：官方榜单（原创 yc / 翻唱 fc / 伴奏 bz）。
     * 每榜 count=100，pagesize=30，按 begin 偏移翻页，cursor 稳定。
     */
    async discoverSongs(section, cursor) {
      const RANK = {
        recommendedSongs: 'yc', // 原创榜
        hotSongs: 'fc', // 翻唱榜
        newSongs: 'bz', // 伴奏榜
        soaringSongs: 'yc', // 无飙升榜，用原创榜兜底
      };
      const rankId = section === 'randomSongs'
        ? ['yc', 'fc', 'bz'][Math.floor(Math.random() * 3)]
        : RANK[section] || RANK.recommendedSongs;
      const begin = section === 'randomSongs'
        ? randomOffset(70)
        : Math.max(0, parseInt(cursor || '0', 10) || 0);
      const pageindex = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `${FS_RANK}/detail?id=${rankId}&pageindex=${pageindex}&pagesize=${PAGE_SIZE}&version=1&songfields=ID,SN,SK&userfields=ID,NN,I`,
        { headers: { Referer: 'http://5sing.kugou.com/' } },
        10000
      );
      const songs = d?.data?.songs || [];
      if (section === 'randomSongs') return { tracks: songs.map(fsRankTrack), nextCursor: null };
      const total = Number(d?.data?.count || songs.length);
      return {
        tracks: songs.map(fsRankTrack),
        nextCursor: songs.length && begin + songs.length < total ? String(begin + songs.length) : null,
      };
    },

    /** 推荐歌单：5sing 歌单广场接口已 502，用三个官方榜单伪装成歌单，点进去是榜单曲目 */
    async discoverPlaylists(cursor) {
      const RANKS = [
        { id: 'yc', name: '5sing原创榜', cover: 'https://5sstatic.kugou.com/images/mobile_rank/2016-3-8/yc.png' },
        { id: 'fc', name: '5sing翻唱榜', cover: 'https://5sstatic.kugou.com/images/mobile_rank/2016-3-8/fc.png' },
        { id: 'bz', name: '5sing伴奏榜', cover: 'https://5sstatic.kugou.com/images/mobile_rank/2016-3-8/bz.png' },
      ];
      return {
        playlists: RANKS.map((r) => ({
          id: `fs_rank_${r.id}`,
          title: r.name,
          curator: '5sing音乐',
          description: null,
          trackCount: 100,
          artworkUrl: r.cover,
        })),
        nextCursor: null,
      };
    },

    /** 榜单「歌单」曲目：id 形如 fs_rank_yc / fs_rank_fc / fs_rank_bz */
    async playlistTracks(id, cursor) {
      const rankId = String(id).replace(/^rank_/, '') || 'yc';
      if (!['yc', 'fc', 'bz'].includes(rankId)) return { tracks: [], nextCursor: null };
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const pageindex = Math.floor(begin / PAGE_SIZE) + 1;
      const d = await jget(
        `${FS_RANK}/detail?id=${rankId}&pageindex=${pageindex}&pagesize=${PAGE_SIZE}&version=1&songfields=ID,SN,SK&userfields=ID,NN,I`,
        { headers: { Referer: 'http://5sing.kugou.com/' } },
        10000
      );
      const songs = d?.data?.songs || [];
      const total = Number(d?.data?.count || songs.length);
      return {
        tracks: songs.map(fsRankTrack),
        nextCursor: songs.length && begin + songs.length < total ? String(begin + songs.length) : null,
      };
    },

    async stream(raw, quality) {
      const { songid, songtype } = parseFsId(raw);
      const d = await jget(
        `${FS_API}/getSongUrl?songid=${encodeURIComponent(songid)}&songtype=${encodeURIComponent(songtype)}`,
        { headers: { Referer: 'http://5sing.kugou.com/' } },
        10000
      );
      if (Number(d?.code) !== 1000 || !d?.data) throw new Error('5sing 取流失败');
      const data = d.data;
      // SQ=320k / HQ=192k / LQ=128k，均 mp3；按档位择优，缺失则回退
      const pick =
        quality === '320k'
          ? data.squrl || data.hqurl || data.lqurl
          : data.lqurl || data.hqurl || data.squrl;
      if (!pick) throw new Error('5sing 无可用音频直链');
      // 直链已是 https 的 kugou CDN，无需 followFinal
      return pick;
    },

    async lyrics(raw) {
      const { songid, songtype } = parseFsId(raw);
      const d = await jget(
        `${FS_API}/newget?songid=${encodeURIComponent(songid)}&songtype=${encodeURIComponent(songtype)}`,
        { headers: { Referer: 'http://5sing.kugou.com/' } },
        10000
      );
      const text = String(d?.data?.dynamicWords || '');
      return { text };
    },
  },

  /* ---------------- Audius（去中心化音乐平台） ---------------- */
  ad: {
    name: 'Audius音乐',
    qualities: ['128k'],
    hasLyrics: false,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    async search(q, page) {
      // Audius 公开搜索：offset 分页，每页 PAGE_SIZE，无签名免登录
      const offset = (page - 1) * PAGE_SIZE;
      const d = await jget(
        `${AD_API}/tracks/search?query=${encodeURIComponent(q)}&app_name=${AD_APP}&limit=${PAGE_SIZE}&offset=${offset}`,
        {},
        12000
      );
      const list = d?.data || [];
      return {
        tracks: list.map(adTrack),
        nextPage: list.length >= PAGE_SIZE ? page + 1 : null,
      };
    },

    /**
     * Audius 发现页：官方 trending（week/month/allTime）。
     * 各标准分区映射到不同时间窗，randomSongs 随机取一段。
     */
    async discoverSongs(section, cursor) {
      const TIME = {
        recommendedSongs: 'week',
        hotSongs: 'allTime',
        newSongs: 'week',
        soaringSongs: 'month',
      };
      const time = TIME[section] || 'week';
      const d = await jget(
        `${AD_API}/tracks/trending?app_name=${AD_APP}&limit=100&time=${time}`,
        {},
        12000
      );
      const all = (d?.data || []).map(adTrack).filter((t) => t.title);
      if (section === 'randomSongs') {
        const start = Math.floor(Math.random() * Math.max(1, all.length - PAGE_SIZE + 1));
        return { tracks: all.slice(start, start + PAGE_SIZE), nextCursor: null };
      }
      // trending 最多 100 条，按 cursor 偏移分页
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const tracks = all.slice(begin, begin + PAGE_SIZE);
      return {
        tracks,
        nextCursor: tracks.length && begin + tracks.length < all.length ? String(begin + tracks.length) : null,
      };
    },

    /** 推荐歌单：Audius 官方 trending playlists（week） */
    async discoverPlaylists(cursor) {
      const d = await jget(
        `${AD_API}/playlists/trending?app_name=${AD_APP}&limit=30&time=week`,
        {},
        12000
      );
      const list = (d?.data || []).filter((p) => p.playlist_name);
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const slice = list.slice(begin, begin + 20);
      const playlists = slice.map((p) => {
        const art = p.artwork || {};
        return {
          id: `ad_${p.id}`,
          title: clean(p.playlist_name),
          curator: clean(p.user?.name),
          description: clean(p.description),
          trackCount: Number(p.track_count) || (p.tracks || []).length || 0,
          artworkUrl: httpsUrl(art['480x480'] || art['150x150']),
        };
      });
      return {
        playlists,
        nextCursor: begin + slice.length < list.length ? String(begin + slice.length) : null,
      };
    },

    /** 歌单曲目：id 形如 ad_{playlistId}，读 playlist 内嵌的 tracks */
    async playlistTracks(id, cursor) {
      const d = await jget(`${AD_API}/playlists/${encodeURIComponent(id)}?app_name=${AD_APP}`, {}, 12000);
      const pl = Array.isArray(d?.data) ? d.data[0] : d?.data;
      const list = (pl?.tracks || []).map(adTrack).filter((t) => t.title);
      const begin = Math.max(0, parseInt(cursor || '0', 10) || 0);
      const tracks = list.slice(begin, begin + PAGE_SIZE);
      return {
        tracks,
        nextCursor: begin + tracks.length < list.length ? String(begin + tracks.length) : null,
      };
    },

    async stream(raw, quality) {
      // Audius stream 端点会两级 302 到 Cloudflare R2 / creator node 的带签名直链
      // （支持 Range 206、签名约 2 小时有效）。每次点播重新解析、不缓存 URL。
      // 两跳重定向偶发较慢，用较长超时显式跟随；失败则保留原始地址兜底（播放器一般也能跟随 302）。
      const u = `${AD_API}/tracks/${encodeURIComponent(raw)}/stream?app_name=${AD_APP}`;
      // 少数 UGC 曲目的上游 CID/签名本身失效（creator node 403），重试也救不回，故不重试
      return await followRedirects(u);
    },
  },

  /* ---------------- 汽水音乐（qs） ---------------- */
  qs: {
    name: '汽水音乐',
    qualities: ['128k', '320k'],
    hasLyrics: true,
    sections: ['recommendedSongs', 'hotSongs', 'newSongs', 'soaringSongs', 'randomSongs', 'playlists'],
    /** 发现页歌曲分区：映射汽水官方榜单（热歌/新歌/欧美/音乐人） */
    async discoverSongs(section, cursor) {
      const rankId = QS_RANKS[section] || QS_RANKS.recommendedSongs;
      const d = await jget(`${QS_CHART_API}/${rankId}?charge=0`, {}, 12000);
      const ranks = d?.chart?.track_ranks || [];
      const tracks = ranks.map(qsChartTrack).filter((t) => t.id && t.id !== 'qs_');
      // 榜单一次返回 50 首，本地切片翻页（游标为偏移）
      if (section === 'randomSongs') return randomPageOf(tracks);
      return pageOf(tracks, cursor);
    },
    /** 推荐歌单：mix 接口，解析 inner_block.resources[].entity.playlist */
    async discoverPlaylists(cursor) {
      const body = {
        block_type: 'discover_playlist_mix',
        feed_discover_extra: {},
        latest_douyin_liked_playlist_show_ts: 0,
        sub_channel_id: 0,
      };
      const d = await jpost(QS_MIX_API + '?charge=0', body, {}, 12000);
      const blocks = d?.inner_block || d?.data?.inner_block || [];
      const playlists = [];
      for (const b of blocks) {
        for (const r of (b.resources || [])) {
          const pl = qsPlaylist(r);
          if (pl.id && pl.id !== 'qs_pl_') playlists.push(pl);
        }
      }
      return pageOf(playlists, cursor);
    },
    /** 歌单曲目：playlist/detail，media_resources[].entity.track_wrapper.track */
    async playlistTracks(id, cursor) {
      // 路由 parseTrackId 已剥离渠道前缀 qs_，传入的 raw 形如 pl_<playlistId>
      const pid = String(id).replace(/^qs_pl_/, '').replace(/^pl_/, '');
      const body = { playlist_id: pid };
      const d = await jpost(QS_PLAYLIST_API + '?charge=0', body, {}, 15000);
      const mrs = d?.media_resources || [];
      const tracks = mrs.map(qsPlaylistTrack).filter((t) => t.id && t.id !== 'qs_');
      return pageOf(tracks, cursor);
    },
    async search(q, page) {
      const offset = (page - 1) * PAGE_SIZE;
      const d = await jget(
        `${QS_SEARCH_API}?keyword=${encodeURIComponent(q)}&search_type=music&limit=${PAGE_SIZE}&real_offset=${offset}&search_source=qishui`,
        { headers: { 'User-Agent': QS_UA } },
        12000
      );
      const list = (d?.data?.list || []).filter((t) => t?.item_id && t?.title);
      return {
        tracks: list.map(qsTrack),
        nextPage: list.length >= PAGE_SIZE ? page + 1 : null,
      };
    },
    async stream(raw, quality) {
      // raw = item_id / 榜单 track_id（可能带 qs_ 前缀）
      // 关键：榜单/歌单曲目 id 走 seo_track 只返回 30 秒试听；搜索结果的 item_id 才返回完整版。
      // 因此这里在拿到短试听时，用「歌名+歌手」搜索换取 item_id 二次取流，拿完整版。
      const id = String(raw).replace(/^qs_/, '');

      // 取某 id 的播放数据：{ url, quality, duration, track }
      const fetchStream = async (trackId) => {
        const d = await jget(
          `${QS_TRACK_API}?track_id=${encodeURIComponent(trackId)}&device_platform=web`,
          { headers: { 'User-Agent': QS_UA, 'Referer': 'https://www.douyin.com/' } },
          12000
        );
        const vmRaw = d?.track_player?.video_model;
        if (!vmRaw) throw new Error('汽水无播放源');
        let vm;
        try { vm = typeof vmRaw === 'string' ? JSON.parse(vmRaw) : vmRaw; } catch { throw new Error('汽水播放源解析失败'); }
        const list = vm?.video_list || [];
        if (!list.length) throw new Error('汽水无音频档位');
        // 按码率选档：320k→取最高(highest)，128k→取较高(higher)，缺失则退回码率最高者
        const byQ = (q) => {
          const want = q === '320k' ? 'highest' : 'higher';
          const exact = list.find((v) => v?.video_meta?.quality === want);
          if (exact) return exact;
          return list.slice().sort((a, b) => (b?.video_meta?.bitrate || 0) - (a?.video_meta?.bitrate || 0))[0];
        };
        const pick = byQ(quality) || list[0];
        const u = pick?.main_url || pick?.backup_url;
        const br = Number(pick?.video_meta?.bitrate || 0);
        return {
          url: u ? httpsUrl(u) : null,
          quality: br >= 200000 ? '320k' : '128k',
          duration: Number(vm?.video_duration) || 0, // 秒；30/51/60 多为试听
          track: d?.seo_track?.track || null,
        };
      };

      let r = await fetchStream(id);
      if (!r.url) throw new Error('汽水无直链');

      // 判定试听：video_duration ≤ 60 秒视为片段（汽水试听固定 30/51/60 秒）
      if (r.duration > 0 && r.duration <= 60 && r.track) {
        const name = String(r.track.name || '').trim();
        const artist = Array.isArray(r.track.artists) && r.track.artists.length ? String(r.track.artists[0].name || '') : '';
        const kw = `${name} ${artist}`.trim();
        if (name && kw) {
          try {
            const s = await jget(
              `${QS_SEARCH_API}?keyword=${encodeURIComponent(kw)}&search_type=music&limit=5&real_offset=0&search_source=qishui`,
              { headers: { 'User-Agent': QS_UA, 'Referer': 'https://www.douyin.com/' } },
              12000
            );
            const items = (s?.data?.list || []).filter((t) => t?.item_id && t?.title);
            // 优先选与歌名完全一致、且非 VIP-only 的条目
            const cand = items.find((t) => clean(t.title) === clean(name) && !t?.qishui_label_info?.only_vip_playable)
              || items.find((t) => clean(t.title) === clean(name))
              || items[0];
            if (cand) {
              let r2 = await fetchStream(String(cand.item_id));
              // 二次取流拿到明显更长的版本 → 采用完整版
              if (r2.url && r2.duration > r.duration) r = r2;
            }
          } catch { /* 搜索失败则保留试听结果 */ }
        }
      }

      // 仍为短片段则如实标注试听，供上层竞速「完整版优先」与诊断使用
      const trial = r.duration > 0 && r.duration <= 60;
      return { url: r.url, quality: r.quality, duration: r.duration, _trial: trial };
    },
    async lyrics(raw) {
      const id = String(raw).replace(/^qs_/, '');
      const d = await jget(
        `${QS_TRACK_API}?track_id=${encodeURIComponent(id)}&device_platform=web`,
        { headers: { 'User-Agent': QS_UA, 'Referer': 'https://www.douyin.com/' } },
        12000
      );
      const content = d?.lyric?.content || '';
      return { text: qsLyricToLrc(content) };
    },
  },
};

/** 跟随 302，拿到最终 CDN 直链（Mireo 要求音频地址直接支持 Range 206） */
async function followFinal(url) {
  try {
    const r = await req(url, { headers: { Range: 'bytes=0-1' } }, 8000);
    if ((r.status === 206 || r.status === 200) && r.url && r.url !== url) return r.url;
    if (r.status === 206 || r.status === 200) return url;
  } catch {}
  return url;
}

/** Meting 公益 API 实例池：返回 302 Location 指向网易云 CDN 直链。
 *  多实例并发 + 完整版优先：
 *  - 祈杰(api.qijieya.cn)、liveling(meting.liveling.top) 实测能解网易云会员曲完整版
 *    （配了会员 Cookie），injahow 只能给试听片段，作为最后兜底。
 *  - 谁先返回「完整版」(size > 900KB) 就用谁；若都只有试听，取第一个试听兜底，
 *    让会员曲至少能播（外层 markTrial 会标记 _trial，竞速时完整版优先）。
 *  - 任一实例挂掉不影响其它实例，全部失败返回 null 交给官方接口降级。
 *  - 读 Location 而非跟随，避免把音频字节流下载到 Worker。 */
const METING_INSTANCES = [
  { name: 'qijieya', base: 'https://api.qijieya.cn/meting/' },
  { name: 'liveling', base: 'https://meting.liveling.top/api' },
  { name: 'injahow', base: 'https://api.injahow.cn/meting/' },
];

async function metingUrl(id, br) {
  const uid = encodeURIComponent(id);
  const brParam = br ? `&br=${br}` : '';
  // 关键性能修复：不再在每个实例内部 probeSize（Range 探测叠加会到 6~15 秒，
  // 导致歌一刀/洛雪播放一直缓冲甚至超时）。改为拿到 302 Location 立即返回，
  // 是否试听交给路由层 markTrial 对最终结果统一探测一次。
  // 实例按优先级并发，先到先用；祈杰/liveling 能解会员完整版，injahow 兜底。
  const tasks = METING_INSTANCES.map(async (inst) => {
    try {
      const u = `${inst.base}?server=netease&type=url&id=${uid}${brParam}`;
      const r = await req(u, { redirect: 'manual' }, 6000);
      const loc = r.headers.get('location');
      if (!loc || !/^https?:\/\//i.test(loc)) return null;
      return { url: httpsUrl(loc), _via: `meting:${inst.name}` };
    } catch {
      return null;
    }
  });
  // 谁先拿到直链用谁（Promise.race 语义），第一个有效结果立即返回。
  return new Promise((resolve, reject) => {
    let settled = false, remaining = tasks.length, firstErr = null;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    const done = () => { if (--remaining === 0 && !settled) reject(firstErr || new Error('meting 全部失败')); };
    for (const t of tasks) {
      Promise.resolve(t).then(
        (v) => { if (settled) return; if (v) finish(v); else done(); },
        (e) => { if (!firstErr) firstErr = e; done(); }
      );
    }
  });
}

/** 并发竞速：传入多个 Promise，返回第一个成功 resolve 出有效值的结果；全部失败才抛错。
 *  用 Promise.race 语义，谁先完成谁胜出，不是按数组顺序等待。 */
function firstResolve(promises) {
  const list = promises.filter(Boolean);
  if (!list.length) return Promise.reject(new Error('无可用通道'));
  return new Promise((resolve, reject) => {
    let settled = false;
    let remaining = list.length;
    let firstErr = null;
    let firstTrial = null; // 第一个试听片段，仅作兜底
    const finish = (v) => { if (settled) return; settled = true; resolve(v); };
    const done = () => {
      if (--remaining === 0 && !settled) {
        if (firstTrial) resolve(firstTrial); // 全是试听片段 → 退回试听，保证能听
        else reject(firstErr || new Error('所有通道均失败'));
      }
    };
    for (const p of list) {
      Promise.resolve(p).then(
        (v) => {
          if (settled) return;
          if (!v) return done();
          if (!v._trial) return finish(v); // 完整版：立即返回，保持速度优势
          if (!firstTrial) firstTrial = v; // 试听片段：记下但先不返回，等完整版通道
          done();
        },
        (e) => { if (!firstErr) firstErr = e; done(); }
      );
    }
  });
}

/** 手动分步跟随重定向：某些上游（Audius）有两级 302/307，fetch 自动跟随整体易超时，
 *  手动逐跳读 Location 更稳；返回最终 URL，失败则退回原始 URL。 */
async function followRedirects(url, maxHops = 4) {
  let cur = url;
  try {
    for (let i = 0; i < maxHops; i++) {
      const r = await req(
        cur,
        { headers: { Range: 'bytes=0-1' }, redirect: 'manual' },
        12000
      );
      const loc = r.headers.get('location');
      if (r.status >= 200 && r.status < 300 && !loc) return r.url || cur;
      if (!loc) return cur;
      cur = new URL(loc, cur).toString();
    }
  } catch {}
  return cur;
}

/** 探测远端文件总长度（读 Content-Range 的 total） */
async function probeSize(url) {
  try {
    const r = await req(url, { headers: { Range: 'bytes=0-1' } }, 5000);
    const cr = r.headers.get('content-range');
    if (cr) {
      const m = cr.match(/\/(\d+)$/);
      if (m) return Number(m[1]);
    }
    const len = r.headers.get('content-length');
    return len ? Number(len) : null;
  } catch {
    return null;
  }
}

/** 试听片段检测（零网络探测）：仅按 URL 特征 / 已有标记判断，避免 CF 出口探测 CDN
 *  造成的数秒延迟（歌一刀/洛雪播放一直缓冲的根因）。各平台在 stream 内已用接口返回的
 *  元数据（官方 size/freeTrialInfo、meting 来源、咪咕 freetyst 域名）判过试听，这里兜底。 */
function markTrial(result, quality) {
  if (!result) return result;
  const url = typeof result === 'string' ? result : result?.url;
  if (!url) return result;
  const obj = typeof result === 'string' ? { url, quality: quality || '320k' } : { ...result };
  // 咪咕试听片段走 freetyst 域名；网易云试听走 c.music.126.net（完整版是 m801/m701）
  if (/freetyst/i.test(url) || /c\.music\.126\.net/i.test(url)) obj._trial = true;
  return obj;
}

/** QQ → 网易云 同名曲回退 */
/** 用「歌名 + 歌手」到网易云找同曲并解析，返回 { url, quality } 如实回报实际音质。
 *  2026-12：网易云官方接口对版权曲返回 null（code -110 / 404），搜索第一首常是版权曲，
 *  因此遍历前若干候选，找到第一个真正能拿直链的同曲，避免首曲版权就整体失败。 */
async function crossResolveByInfo(title, artist, quality) {
  if (!title) return null;
  try {
    const wy = await PLATFORMS.wy.search(`${title} ${artist || ''}`.trim(), 1);
    // 并发前 5 首候选取流：谁先拿到直链用谁，避免串行逐个等版权曲超时。
    // 每首 stream 内部已并发官方+Meting。5 首足够覆盖同曲不同版本。
    const candidates = (wy.tracks || []).slice(0, 5)
      .map((p) => String(p.id || '').replace(/^wy_/, ''))
      .filter(Boolean);
    const tasks = candidates.map((wyId) => (async () => {
      const res = await PLATFORMS.wy.stream(wyId, '320k');
      const url = typeof res === 'string' ? res : res?.url;
      if (!url) throw new Error('无直链');
      // 必须保留 _trial：竞速 firstResolve 靠它实现「完整版优先、试听兜底」。
      // 之前构造新对象时丢掉该标记，导致网易云试听片段被当成完整版立即返回 → 只播 40 秒。
      const trial = typeof res === 'object' ? !!res._trial : false;
      return { url, quality: typeof res === 'string' ? '320k' : res.quality || '320k', _trial: trial };
    })());
    return await firstResolve(tasks);
  } catch {}
  return null;
}

/** QQ → 网易云 同名曲回退 */
async function crossResolve(songmid, quality) {
  try {
    const d = await jget(
      `https://c.y.qq.com/v8/fcg-bin/fcg_play_single_song.fcg?songmid=${songmid}&format=json&platform=yqq`,
      { headers: QQ_REF }
    );
    const info = d?.data?.[0];
    if (!info) return null;
    const title = clean(info.title || info.name);
    const singer = clean((info.singer || [])[0]?.name);
    const res = await crossResolveByInfo(title, singer, quality);
    return res ? res.url : null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* 洛雪音乐（LX Music）自定义源适配                                     */
/* ------------------------------------------------------------------ */

/** 洛雪脚本模板：本 Worker 同时充当洛雪自定义源服务器。
 *  脚本为薄适配层，把 {source,音质,songmid,歌名} 发给 /lx/url；
 *  ID 构造、b64url、音质回退全部在本 Worker 完成（脚本环境无 btoa）。 */
const LX_SOURCE_TPL = "/**\n * @name 消遣音源\n * @description 网易云/酷狗/酷我/QQ/咪咕/汽水 六平台聚合，复用自建音源取流\n * @version 1.2.0\n * @author zhong228\n * @homepage https://github.com/zhong228/mireo-5in1-source\n */\n;(function () {\n  const { EVENT_NAMES, request, on, send } = globalThis.lx\n  // __BASE_URL__ 由服务端在返回脚本时替换为实际 Worker 地址\n  const BASE = '__BASE_URL__'\n\n  // 兼容各端 resp.body 类型：object / string / ArrayBuffer / Uint8Array / 类数组\n  // 用鸭子类型判断，不依赖全局构造器（部分移动端 JS 引擎缺失会致脚本崩溃）。\n  // 关键：iOS 原生桥常把 HTTP 响应字节直接包成 ArrayBuffer 给 JS，必须正确解码，\n  // 否则 parseBody 返回 null → 误报「无播放地址」→ 客户端显示「无可用音源」。\n  const bytesToString = (view) => {\n    let s = ''\n    try {\n      const len = view.length != null ? view.length : view.byteLength\n      for (let i = 0; i < len; i++) s += String.fromCharCode(view[i])\n      return s\n    } catch (e) { return '' }\n  }\n  const parseBody = (b) => {\n    if (b == null) return null\n    if (typeof b === 'string') {\n      try { return JSON.parse(b) } catch (e) { return null }\n    }\n    if (typeof b !== 'object') return null\n    // 有 url 字段 => 已经是解析好的对象，直接用\n    if (b.url != null || b.error != null) return b\n    // ArrayBuffer：无 length、无数字下标，但有 byteLength，需要用 Uint8Array 视图解码\n    // 不依赖全局 Uint8Array 构造器，走鸭子类型：有 slice 的是 buffer，用 byteLength 逐字节取\n    try {\n      if (b.byteLength != null && b.length == null) {\n        // 尝试用 slice 拿到字节（ArrayBuffer 原生方法）\n        let bytes = b\n        if (typeof b.slice === 'function') {\n          try { bytes = new Uint8Array(b.slice(0)) } catch (e) {\n            // 无 Uint8Array 时，用 DataView 兜底\n            try { const dv = new DataView(b); const arr = []; for (let i = 0; i < dv.byteLength; i++) arr.push(dv.getUint8(i)); bytes = arr } catch (e2) { return null }\n          }\n        }\n        const s = bytesToString(bytes)\n        try { return JSON.parse(s) } catch (e) { return null }\n      }\n    } catch (e) { return null }\n    // 类数组/字节视图：有 length 且下标为数字\n    try {\n      const len = b.length\n      if (typeof len === 'number') {\n        let s = ''\n        for (let i = 0; i < len; i++) s += String.fromCharCode(b[i])\n        const t = s.trim()\n        if (t.charAt(0) === '{' || t.charAt(0) === '[') {\n          try { return JSON.parse(s) } catch (e) { return null }\n        }\n      }\n    } catch (e) { return null }\n    return b\n  }\n\n  // 诊断上报：把脚本内部结果回传服务端 KV（fire-and-forget，失败不影响主流程）\n  const report = (d) => {\n    try { request(BASE + '/lx/report?d=' + encodeURIComponent(String(d).slice(0, 300)), { method: 'GET', timeout: 5000 }, function () {}) } catch (e) {}\n  }\n  const httpJson = (url) => new Promise((resolve, reject) => {\n    // 超时压到 12 秒：洛雪音质测试客户端侧总超时约 20 秒，脚本必须比它早失败，\n    // 否则客户端先判定超时跳过，即使服务端稍后返回也来不及。\n    request(url, { method: 'GET', timeout: 12000 }, (err, resp, bodyArg) => {\n      if (err) { report('ERR req: ' + (err && err.message || err)); return reject(err) }\n      const raw = resp && resp.body != null ? resp.body : bodyArg\n      const body = parseBody(raw)\n      if (!body || !body.url) {\n        const msg = body && body.error ? (body.error.message || '解析失败') : '无播放地址'\n        report('ERR body: ' + msg + ' | raw=' + String(raw && raw.length != null ? ('bytes:' + raw.length) : typeof raw))\n        return reject(new Error(msg))\n      }\n      report('OK ' + (body.url || '').slice(0, 60))\n      resolve(body.url)\n    })\n  })\n\n  // 洛雪/歌一刀音质 -> 我们 Worker 的音质档。\n  // 客户端可能请求 hires/atmos/master/flac24bit 等高阶档，后端统一按最高可用档处理，\n  // 避免因为「该源不支持此音质」而被客户端跳过（ikun 能播的原因之一就是声明了全部档位）。\n  const qmap = (t) => {\n    if (!t) return '320k'\n    if (t === 'flac' || t === 'flac24bit' || t === 'hires' || t === 'atmos' || t === 'master' || t === 'hires' || t === 'sky' || t === 'jyeffect' || t === 'jymaster') return 'flac'\n    return '320k'\n  }\n  const enc = (s) => encodeURIComponent(String(s == null ? '' : s))\n\n  // 深度取值：先查顶层，再查 meta / meta.qq 等子对象。\n  // 歌一刀(KMusic)把 QQ/酷我/咪咕的 ID 藏在 meta 里，且酷我/咪咕常只给歌名。\n  const pickDeep = (m, keys) => {\n    const containers = [m, m && m.meta, m && m.meta && m.meta.qq, m && m.meta && m.meta.kw, m && m.meta && m.meta.mg]\n    for (const c of containers) {\n      if (!c || typeof c !== 'object') continue\n      for (const k of keys) if (c[k] != null && c[k] !== '') return c[k]\n    }\n    return ''\n  }\n  const NM = (m) => enc(pickDeep(m, ['name', 'songname', 'songName', 'title', 'song']))\n  const SG = (m) => enc(pickDeep(m, ['singer', 'author', 'artist', 'artists', 'artistName']))\n\n  // 各源的取流：把 songmid(+歌名/歌手) 交给 Worker。\n  // ID 构造、b64url、以及无 ID 时的歌名回退都在 Worker 端完成。\n  const call = (source, m, q, keys) =>\n    httpJson(`${BASE}/lx/url?source=${source}&type=${enc(q)}&songmid=${enc(pickDeep(m, keys))}&name=${NM(m)}&singer=${SG(m)}`)\n  const apis = {\n    wy: (m, q) => call('wy', m, q, ['songmid', 'songid', 'id']),\n    kg: (m, q) => call('kg', m, q, ['hash', 'songmid', 'id']),\n    kw: (m, q) => call('kw', m, q, ['rid', 'songmid', 'songid', 'id']),\n    tx: (m, q) => call('tx', m, q, ['mid', 'songmid', 'songid', 'id']),\n    mg: (m, q) => call('mg', m, q, ['copyrightId', 'contentId', 'songmid', 'mid', 'id']),\n    qs: (m, q) => call('qs', m, q, ['item_id', 'track_id', 'songmid', 'mid', 'id']),\n  }\n\n  // 音质档：歌一刀(KMusic)需声明齐全档位才认可该源，否则判「无可用音源」；\n  // 洛雪超时已通过脚本侧 12 秒超时解决（比客户端 20 秒短），故恢复全档位兼容两者。\n  const FULL_Q = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master', 'sky', 'jyeffect', 'jymaster']\n  const qualitys = {\n    wy: FULL_Q,\n    kg: FULL_Q,\n    kw: FULL_Q,\n    tx: FULL_Q,\n    mg: FULL_Q,\n    qs: FULL_Q,\n  }\n\n  on(EVENT_NAMES.request, ({ source, action, info }) => {\n    // 入口诊断：歌一刀若调用到脚本，这里必定上报。查不到即客户端没触发脚本。\n    report('REQ source=' + source + ' action=' + action + ' infoKeys=' + (info ? Object.keys(info).join(',') : 'none') + ' mid=' + String((info && info.musicInfo && (info.musicInfo.songmid || info.musicInfo.mid || info.musicInfo.rid || info.musicInfo.hash || info.musicInfo.id)) || ''))\n    if (action !== 'musicUrl') return Promise.reject(new Error('不支持的操作: ' + action))\n    if (!apis[source]) return Promise.reject(new Error('不支持的源: ' + source))\n    const m = (info && info.musicInfo) || {}\n    const q = qmap(info && info.type)\n    try {\n      return apis[source](m, q)\n    } catch (err) {\n      return Promise.reject(err)\n    }\n  })\n\n  const sources = {}\n  for (const k of Object.keys(qualitys)) {\n    sources[k] = { name: k, type: 'music', actions: ['musicUrl'], qualitys: qualitys[k] }\n  }\n\n  // status:true 对齐歌一刀(KMusic)内置音源规范，确保客户端判定脚本注册成功\n  send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources })\n  // 初始化上报：客户端真正加载到本脚本并跑完 inited 才会触发，便于区分「缓存旧脚本」与「服务端问题」\n  report('INIT v1.2.0 sources=' + Object.keys(sources).join(','))\n})()\n";

/** 洛雪 musicInfo -> 本音源各频道的取流 raw ID */
function lxBuildRaw(source, songmid, name, singer) {
  const sid = String(songmid == null ? '' : songmid);
  switch (source) {
    case 'wy':
    case 'tx':
      return sid; // 纯数字 songid / songmid
    case 'kw':
      // kw_<rid>_<b64(歌名|歌手)>：酷我官方通道在 CF 出口被拒，靠歌名跨平台回退
      return `${sid}_${b64url(`${clean(name)}|${clean(singer)}`)}`;
    case 'kg':
      // kg_<hash>_<b64(歌名|歌手)>，hash 必需，后段用于跨平台回退
      return `${sid}_${b64url(`${clean(name)}|${clean(singer)}`)}`;
    case 'mg':
      // mg_<copyrightId>_<b64(歌名)>，oiapi 靠歌名搜索，歌名必需
      return `${sid}_${b64url(clean(name))}`;
    default:
      return sid;
  }
}

/* ------------------------------------------------------------------ */
/* Manifest                                                            */
/* ------------------------------------------------------------------ */

function buildManifest(env) {
  const channels = Object.entries(PLATFORMS).map(([id, p]) => ({
    id,
    displayName: p.name,
    qualities: p.qualities,
    capabilities: {
      search: true,
      searchAlbums: false,
      searchArtists: false,
      searchPlaylists: false,
      lyrics: !!p.hasLyrics,
      chorus: false,
      discover: !!(p.sections && p.sections.length),
      charts: false,
      radio: false,
      writePlaylists: false,
      syncFavorites: false,
      scrobble: false,
    },
    ...(p.sections && p.sections.length ? { discoverySections: p.sections } : {}),
  }));

  const manifest = {
    protocolVersion: '1.0',
    service: {
      id: 'mireo-5in1',
      name: '消遣音源',
      // version 变化可促使客户端刷新常驻缓存的 manifest（新增汽水频道后用）
      version: '2.0.0',
      description: '网易云 / 酷狗 / 酷我 / QQ / 咪咕 / 5sing / Audius / 汽水音乐 八频道聚合，L1 + 歌词 + 榜单与歌单',
      homepage: 'https://github.com/',
    },
    channels,
  };
  if (env && env.API_KEY) manifest.auth = { methods: ['apiKey'] };
  return manifest;
}

/* ------------------------------------------------------------------ */
/* 路由                                                                */
/* ------------------------------------------------------------------ */

function parseTrackId(trackId) {
  const i = trackId.indexOf('_');
  if (i < 0) return null;
  return { platform: trackId.slice(0, i), raw: trackId.slice(i + 1) };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';

    // 请求路径诊断：记录发现页/榜单/歌单调用，排障客户端到底请求了什么（不记音频流）
    if (path.startsWith('/v1/channels/')) diagPush(env, { req: path });

    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: {
          ...CORS,
          'access-control-allow-methods': 'GET,POST,OPTIONS',
          'access-control-allow-headers': 'Content-Type, X-API-Key, Authorization',
        },
      });
    }

    if (request.method !== 'GET') return fail('method_not_allowed', '只支持 GET', 405);

    /* ---- manifest（永不鉴权，供客户端探测 auth 方式）----
       禁用缓存：客户端常驻缓存 manifest 会导致新增频道/能力（如汽水排行榜）不刷新 */
    if (path === '/v1/manifest')
      return json(buildManifest(env), 200, { 'cache-control': 'no-store, must-revalidate' });

    /* ---- 诊断端点：查看最近 /lx/url 入参（排障用，读 KV） ---- */
    if (path === '/lx/diag') {
      const out = await diagRead(env);
      // KV 写入自检：诊断「看不到新记录」时用来区分「KV 写不进」与「客户端没请求」
      try {
        if (env && env.LX_DIAG) {
          const probeKey = 'probe:' + Date.now();
          await env.LX_DIAG.put(probeKey, '1');
          const back = await env.LX_DIAG.get(probeKey);
          out.kvWriteOK = back === '1';
          out.kvBound = true;
        } else {
          out.kvBound = false;
        }
      } catch (e) { out.kvWriteOK = false; out.kvErr = String(e && e.message || e); }
      const r = json(out);
      r.headers.set('cache-control', 'no-store');
      return r;
    }
    /* ---- 诊断上报端点：脚本内部结果上报（排障用，写 KV） ---- */
    if (path === '/lx/report') {
      const payload = url.searchParams.get('d') || '';
      diagPush(env, { report: payload.slice(0, 400) });
      const r = json({ ok: true });
      r.headers.set('cache-control', 'no-store');
      return r;
    }

    /* ---- 洛雪音乐自定义源：脚本下载 + 取流适配（公开，与 manifest 同级） ---- */
    if (path === '/lx/source.js') {
      const script = LX_SOURCE_TPL.replaceAll('__BASE_URL__', url.origin);
      return new Response(script, {
        headers: {
          'content-type': 'application/javascript; charset=utf-8',
          'cache-control': 'no-cache',
          ...CORS,
        },
      });
    }
    /* ---- 自有域名跳转代理：让跨平台回退直链以本域名呈现，绕过歌一刀的域名/源匹配校验 ---- */
    if (path === '/lx/go') {
      const target = url.searchParams.get('u') || '';
      let final = target;
      try {
        if (!/^https?:\/\//.test(final)) throw new Error('bad scheme');
        const u = new URL(final);
        // 只允许跳到已知音乐 CDN，避免被当成开放代理滥用
        const allowed = /(^|\.)(music\.126\.net|migu\.cn|kuwo\.cn|kugou\.com|qq\.com|126\.net|douyinvod\.com|douyinpic\.com|byteimg\.com|volcengine\.com)$/.test(u.hostname);
        if (!allowed) throw new Error('bad host');
      } catch (e) {
        return fail('bad_target', 'invalid redirect target', 400);
      }
      return new Response(null, {
        status: 302,
        headers: { ...CORS, location: final, 'cache-control': 'no-store' },
      });
    }
    if (path === '/lx/url') {
      const source = url.searchParams.get('source') || '';
      let q = url.searchParams.get('type') || '320k';
      // 诊断：记录客户端真实传入参数（排障用，写入 KV，跨实例可查）
      diagPush(env, { source, type: q, songmid: url.searchParams.get('songmid') || '', name: url.searchParams.get('name') || '', singer: url.searchParams.get('singer') || '' });
      // 洛雪 flac24bit 档在本音源没有独立资源，映射为 flac（脚本端已映射，这里兜底）
      if (q === 'flac24bit') q = 'flac';
      const songmid = url.searchParams.get('songmid') || '';
      const name = url.searchParams.get('name') || '';
      const singer = url.searchParams.get('singer') || '';
      const p = PLATFORMS[source];
      if (!p || !['wy', 'kg', 'kw', 'tx', 'mg', 'qs'].includes(source))
        return fail('not_found', `洛雪不支持的源: ${source}`, 404);

      // 直链缓存：同一首歌重复点播秒返回。歌名回退场景用 name 做 key。
      // 完整版 TTL 5 分钟；试听片段只缓存 30 秒，避免长时间把短片段当成正常结果固化。
      const cacheKey = `${source}|${songmid || ('N:' + name + '|' + singer)}|${q}`;
      const hit = STREAM_CACHE.get(cacheKey);
      if (hit && Date.now() - hit.t < (hit.ttl || STREAM_CACHE_TTL)) {
        return json(hit.v);
      }
      // 跨实例持久化缓存：Worker 多实例内存不共享，首次取流后写 KV，
      // 其他实例再点同一首歌直接亚秒命中，避免重复走 2~6 秒的跨平台搜索。
      const kvKey = 'stream:' + encodeURIComponent(cacheKey);
      if (env && env.LX_DIAG) {
        try {
          const cached = await env.LX_DIAG.get(kvKey, 'json');
          if (cached && cached.v && cached.v.url && Date.now() - cached.t < (cached.ttl || STREAM_CACHE_TTL)) {
            STREAM_CACHE.set(cacheKey, cached); // 回填本地内存，后续本实例直接命中
            return json(cached.v);
          }
        } catch {}
      }
      // 入参为原始 res（可能带 _trial 内部标记）；对外只回传 url/quality，剥离内部字段。
      const save = (res) => {
        let v = typeof res === 'string'
          ? { url: res, quality: q }
          : { url: res.url, quality: res.quality || q };
        // 歌一刀(KMusic)会校验「源与直链域名是否匹配」：QQ/酷我/酷狗免费直链已停服，
        // 只能跨平台回退到网易云同曲(music.126.net)，被歌一刀判为「无可用音源」。
        // 用自有域名 302 跳转包装，客户端看到的域名与音源服务一致即放行，播放器跟随 302 到真实 CDN。
        // 洛雪/觅乐同样跟随 302，不受影响。仅对这三个源 + 网易云域名生效，其他源原样返回。
        if (['kw', 'kg', 'tx', 'qs'].includes(source) && v.url) {
          try {
            const h = new URL(v.url).hostname;
            // QQ/酷我/酷狗回退到网易云、汽水走抖音 CDN，均非本平台域名，
            // 歌一刀会判「无可用音源」，统一用自有域名 302 跳转包装。
            const foreign = /(^|\.)music\.126\.net$/.test(h) || /(^|\.)douyinvod\.com$/.test(h);
            if (foreign) {
              v = Object.assign({}, v, { url: url.origin + '/lx/go?u=' + encodeURIComponent(v.url) });
            }
          } catch {}
        }
        const ttl = res && res._trial ? 30_000 : STREAM_CACHE_TTL;
        const rec = { v, t: Date.now(), ttl };
        STREAM_CACHE.set(cacheKey, rec);
        // 试听片段不写 KV（避免 30 秒短料固化到跨实例缓存），完整版写入供其他实例命中
        if (env && env.LX_DIAG && !(res && res._trial)) {
          try { env.LX_DIAG.put(kvKey, JSON.stringify(rec), { expirationTtl: 300 }).catch(() => {}); } catch {}
        }
        diagPush(env, { result: 'OK', source, type: q, songmid, name, trial: !!(res && res._trial), host: (() => { try { return new URL(v.url).hostname } catch { return '?' } })() });
        return json(v);
      };
      const saveFail = (code, msg) => {
        diagPush(env, { result: 'FAIL', source, type: q, songmid, name, msg: String(msg).slice(0, 120) });
        return fail(code, msg, 404);
      };

      // 歌一刀等客户端的酷我/咪咕 musicInfo 常不带可用 ID，只给歌名。
      // 无 songmid 但有歌名时，直接用歌名跨平台回退（搜网易云同曲拿直链）。
      if (!songmid) {
        if (name) {
          try {
            const res = await crossResolveByInfo(name, singer, q);
            if (res && (typeof res === 'string' ? res : res?.url)) return save(res);
          } catch {}
        }
        return saveFail('not_found', `缺少 songmid 且歌名回退失败 (name=${name || '空'})`);
      }

      const raw = lxBuildRaw(source, songmid, name, singer);
      const chain = (QFALLBACK[q] || [q]).filter((x) => p.qualities.includes(x));
      const errors = [];
      // QQ/酷狗/酷我的本平台免费直链通道已停服，逐档串行尝试只会每档白等超时(6s)，
      // 全失败后才歌名回退 → 典型 5~6 秒才出结果，点播明显卡。
      // 改为「本平台各档 + 歌名回退」全部并发竞速，谁先拿到直链用谁，典型降到 2~3 秒。
      if (['kw', 'kg', 'tx'].includes(source)) {
        const tasks = chain.map((qq) =>
          Promise.resolve()
            .then(() => p.stream(raw, qq))
            .catch((e) => { errors.push(`${qq}: ${e.message}`); return null; })
        );
        if (name) tasks.push(Promise.resolve().then(() => crossResolveByInfo(name, singer, q)).catch(() => null));
        try {
          const res = await firstResolve(tasks);
          if (res && (typeof res === 'string' ? res : res?.url)) return save(res);
        } catch {}
        return saveFail('not_found', `洛雪取流失败(并发) [${errors.join(' | ')}]`);
      }
      // 网易/咪咕：本平台直链正常，保持串行、优先完整版语义
      for (const qq of chain) {
        try {
          const res = await p.stream(raw, qq);
          if (res && (typeof res === 'string' ? res : res?.url)) return save(res);
        } catch (e) {
          errors.push(`${qq}: ${e.message}`);
        }
      }
      // 有 songmid 但所有通道都失败：最后再用歌名兜底一次
      if (name) {
        try {
          const res = await crossResolveByInfo(name, singer, q);
          if (res && (typeof res === 'string' ? res : res?.url)) return save(res);
        } catch {}
      }
      return saveFail('not_found', `洛雪取流失败 [${errors.join(' | ')}]`);
    }

    /* ---- 以下全部需要鉴权（若配置了 API_KEY） ---- */
    if (env && env.API_KEY) {
      const key =
        request.headers.get('x-api-key') ||
        (request.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      if (key !== env.API_KEY) return fail('unauthorized', '缺少或错误的 X-API-Key', 401);
    }

    let m = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/search$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) return fail('invalid_query', '缺少查询参数 q', 400);
      const page = Math.max(1, parseInt(url.searchParams.get('page') || '1', 10) || 1);
      try {
        const result = await p.search(q, page);
        return json(result);
      } catch (e) {
        return fail('upstream_error', `搜索失败: ${e.message}`, 502);
      }
    }

    m = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/([^/]+)\/stream$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);

      const parsed = parseTrackId(decodeURIComponent(m[2]));
      if (!parsed || parsed.platform !== ch) return fail('not_found', '曲目 ID 无效', 404);

      const quality = url.searchParams.get('quality') || '320k';
      if (!p.qualities.includes(quality))
        return fail('invalid_quality', `不支持的音质: ${quality}`, 400);

      const chain = (QFALLBACK[quality] || [quality]).filter((q) => p.qualities.includes(q));
      const errors = [];
      for (const q of chain) {
        try {
          // 平台可以返回字符串，也可以返回 { url, quality } 来如实回报实际拿到的音质
          const res = await p.stream(parsed.raw, q);
          const streamUrl = typeof res === 'string' ? res : res?.url;
          if (streamUrl) {
            const actual = typeof res === 'string' ? q : res.quality || q;
            return json(streamDesc(streamUrl, actual));
          }
        } catch (e) {
          errors.push(`${q}: ${e.message}`);
        }
      }
      return fail('not_found', `解析失败 [${errors.join(' | ')}]`, 404);
    }

    m = path.match(/^\/v1\/channels\/([^/]+)\/tracks\/([^/]+)\/lyrics$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);
      if (!p.hasLyrics) return noContent();

      const parsed = parseTrackId(decodeURIComponent(m[2]));
      if (!parsed) return fail('not_found', '曲目 ID 无效', 404);

      try {
        const { text, translation } = await p.lyrics(parsed.raw);
        if (!text || !text.trim()) return noContent();
        const body = { text };
        if (translation && translation.trim()) body.translation = translation;
        return json(body);
      } catch {
        return noContent();
      }
    }

    /* ---- 发现页（推荐歌单） ---- */
    m = path.match(/^\/v1\/channels\/([^/]+)\/discover\/([^/]+)$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);

      const section = decodeURIComponent(m[2]);
      if (!p.sections || !p.sections.includes(section))
        return fail('not_found', `频道 ${ch} 未声明发现分区: ${section}`, 404);

      const cursor = url.searchParams.get('cursor') || null;

      if (section === 'playlists') {
        if (typeof p.discoverPlaylists !== 'function')
          return fail('not_found', '该频道不支持推荐歌单', 404);
        try {
          return json(await p.discoverPlaylists(cursor));
        } catch (e) {
          return fail('upstream_error', `获取推荐歌单失败: ${e.message}`, 502);
        }
      }

      // 歌曲类分区（每日30首 / 新歌 等），由频道的 discoverSongs 实现
      if (typeof p.discoverSongs === 'function') {
        try {
          return json(await p.discoverSongs(section, cursor));
        } catch (e) {
          return fail('upstream_error', `获取分区 ${section} 失败: ${e.message}`, 502);
        }
      }

      return fail('not_found', `未实现的发现分区: ${section}`, 404);
    }

    /* ---- 歌单曲目 ---- */
    m = path.match(/^\/v1\/channels\/([^/]+)\/playlists\/([^/]+)\/tracks$/);
    if (m) {
      const ch = decodeURIComponent(m[1]);
      const p = PLATFORMS[ch];
      if (!p) return fail('not_found', `未知频道: ${ch}`, 404);
      if (typeof p.playlistTracks !== 'function')
        return fail('not_found', '该频道不支持歌单', 404);

      const parsed = parseTrackId(decodeURIComponent(m[2]));
      if (!parsed || parsed.platform !== ch) return fail('not_found', '歌单 ID 无效', 404);

      try {
        const page = await p.playlistTracks(parsed.raw, url.searchParams.get('cursor') || null);
        return json(page);
      } catch (e) {
        return fail('not_found', `歌单读取失败: ${e.message}`, 404);
      }
    }

    return fail('not_found', `无此路由: ${path}`, 404);
  },
};

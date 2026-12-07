/**
 * @name 消遣音源
 * @description 网易云/酷狗/酷我/QQ/咪咕 五平台聚合，复用自建音源取流
 * @version 1.1.0
 * @author zhong228
 * @homepage https://github.com/zhong228/mireo-5in1-source
 */
;(function () {
  const { EVENT_NAMES, request, on, send } = globalThis.lx
  // __BASE_URL__ 由服务端在返回脚本时替换为实际 Worker 地址
  const BASE = '__BASE_URL__'

  // 兼容各端 resp.body 类型：object / string / ArrayBuffer / Uint8Array
  // 用鸭子类型判断，不依赖 ArrayBuffer/Uint8Array 全局构造器（部分移动端引擎缺失会致脚本崩溃）
  const parseBody = (b) => {
    if (b == null) return null
    if (typeof b === 'string') {
      try { return JSON.parse(b) } catch (e) { return null }
    }
    if (typeof b !== 'object') return null
    // 有 url 字段 => 已经是解析好的对象，直接用
    if (b.url != null || b.error != null) return b
    // 类数组/字节视图：有 length 且下标为数字
    try {
      const len = b.length
      if (typeof len === 'number' && (len === 0 || typeof b[0] === 'number')) {
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(b[i])
        b = s
      } else if (b.byteLength != null) {
        return null
      }
    } catch (e) { return null }
    if (typeof b === 'string') {
      try { return JSON.parse(b) } catch (e) { return null }
    }
    return b
  }

  const httpJson = (url) => new Promise((resolve, reject) => {
    request(url, { method: 'GET', timeout: 30000 }, (err, resp, bodyArg) => {
      if (err) return reject(err)
      const raw = resp && resp.body != null ? resp.body : bodyArg
      const body = parseBody(raw)
      if (!body || !body.url) {
        return reject(new Error(body && body.error ? (body.error.message || '解析失败') : '无播放地址'))
      }
      resolve(body.url)
    })
  })

  // 洛雪音质 -> 我们 Worker 的音质档
  const qmap = (t) => (t === 'flac24bit' ? 'flac' : (t || '320k'))
  const enc = (s) => encodeURIComponent(String(s == null ? '' : s))
  // 宽容提取各平台 ID：洛雪各源 musicInfo 字段名不完全一致
  const pick = (m, keys) => {
    for (const k of keys) if (m[k] != null && m[k] !== '') return m[k]
    return ''
  }

  // 各源的取流：把 songmid(+歌名/歌手) 交给 Worker，ID 构造与 b64url 都在 Worker 端完成
  // 注意：kw/kg/tx/mg 的跨平台回退依赖歌名/歌手，务必把 name/singer 一起传过去
  const NM = (m) => enc(pick(m, ['name', 'songname', 'songName', 'title']))
  const SG = (m) => enc(pick(m, ['singer', 'author', 'artist', 'artists']))
  const apis = {
    wy: (m, q) => httpJson(`${BASE}/lx/url?source=wy&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'songid', 'id']))}&name=${NM(m)}&singer=${SG(m)}`),
    kg: (m, q) => httpJson(`${BASE}/lx/url?source=kg&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'hash', 'id']))}&name=${NM(m)}&singer=${SG(m)}`),
    kw: (m, q) => httpJson(`${BASE}/lx/url?source=kw&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'songid', 'rid', 'id']))}&name=${NM(m)}&singer=${SG(m)}`),
    tx: (m, q) => httpJson(`${BASE}/lx/url?source=tx&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'mid', 'id']))}&name=${NM(m)}&singer=${SG(m)}`),
    mg: (m, q) => httpJson(`${BASE}/lx/url?source=mg&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'copyrightId', 'contentId', 'id']))}&name=${NM(m)}&singer=${SG(m)}`),
  }

  const qualitys = {
    wy: ['128k', '320k', 'flac', 'flac24bit'],
    kg: ['128k', '320k', 'flac', 'flac24bit'],
    kw: ['128k', '320k', 'flac', 'flac24bit'],
    tx: ['128k', '320k', 'flac', 'flac24bit'],
    mg: ['128k', '320k', 'flac', 'flac24bit'],
  }

  on(EVENT_NAMES.request, ({ source, action, info }) => {
    if (action !== 'musicUrl') return Promise.reject(new Error('不支持的操作: ' + action))
    if (!apis[source]) return Promise.reject(new Error('不支持的源: ' + source))
    const m = (info && info.musicInfo) || {}
    const q = qmap(info && info.type)
    try {
      return apis[source](m, q)
    } catch (err) {
      return Promise.reject(err)
    }
  })

  const sources = {}
  for (const k of Object.keys(qualitys)) {
    sources[k] = { name: k, type: 'music', actions: ['musicUrl'], qualitys: qualitys[k] }
  }

  send(EVENT_NAMES.inited, { openDevTools: false, sources })
})()

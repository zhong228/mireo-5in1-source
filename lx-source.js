/**
 * @name 消遣音源
 * @description 网易云/酷狗/酷我/QQ/咪咕 五平台聚合，复用自建音源取流
 * @version 1.0.0
 * @author zhong228
 * @homepage https://github.com/zhong228/mireo-5in1-source
 */
;(function () {
  const { EVENT_NAMES, request, on, send } = globalThis.lx
  // __BASE_URL__ 由服务端在返回脚本时替换为实际 Worker 地址
  const BASE = '__BASE_URL__'

  const httpJson = (url) => new Promise((resolve, reject) => {
    request(url, { method: 'GET', timeout: 15000 }, (err, resp) => {
      if (err) return reject(err)
      let body = resp && resp.body
      if (typeof body === 'string') {
        try { body = JSON.parse(body) } catch (e) { return reject(e) }
      }
      if (!body || !body.url) return reject(new Error(body && body.error ? (body.error.message || '解析失败') : '无播放地址'))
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
  const apis = {
    wy: (m, q) => httpJson(`${BASE}/lx/url?source=wy&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'songid', 'id']))}`),
    kg: (m, q) => httpJson(`${BASE}/lx/url?source=kg&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'hash', 'id']))}&name=${enc(pick(m, ['name', 'songname', 'songName']))}&singer=${enc(pick(m, ['singer', 'author', 'artist']))}`),
    kw: (m, q) => httpJson(`${BASE}/lx/url?source=kw&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'songid', 'rid', 'id']))}`),
    tx: (m, q) => httpJson(`${BASE}/lx/url?source=tx&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'mid', 'id']))}`),
    mg: (m, q) => httpJson(`${BASE}/lx/url?source=mg&type=${enc(q)}&songmid=${enc(pick(m, ['songmid', 'copyrightId', 'contentId', 'id']))}&name=${enc(pick(m, ['name', 'songname', 'songName']))}`),
  }

  const qualitys = {
    wy: ['128k', '320k', 'flac'],
    kg: ['128k', '320k', 'flac'],
    kw: ['128k', '320k', 'flac'],
    tx: ['128k', '320k', 'flac'],
    mg: ['128k', '320k', 'flac'],
  }

  on(EVENT_NAMES.request, ({ source, action, info }) => {
    if (action !== 'musicUrl') return Promise.reject(new Error('不支持的操作: ' + action))
    if (!apis[source]) return Promise.reject(new Error('不支持的源: ' + source))
    const m = (info && info.musicInfo) || {}
    const q = qmap(info && info.type)
    try {
      return apis[source](m, q).catch((err) => Promise.reject(err))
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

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

  // 洛雪/歌一刀音质 -> 我们 Worker 的音质档。
  // 客户端可能请求 hires/atmos/master/flac24bit 等高阶档，后端统一按最高可用档处理，
  // 避免因为「该源不支持此音质」而被客户端跳过（ikun 能播的原因之一就是声明了全部档位）。
  const qmap = (t) => {
    if (!t) return '320k'
    if (t === 'flac' || t === 'flac24bit' || t === 'hires' || t === 'atmos' || t === 'master' || t === 'hires' || t === 'sky' || t === 'jyeffect' || t === 'jymaster') return 'flac'
    return '320k'
  }
  const enc = (s) => encodeURIComponent(String(s == null ? '' : s))

  // 深度取值：先查顶层，再查 meta / meta.qq 等子对象。
  // 歌一刀(KMusic)把 QQ/酷我/咪咕的 ID 藏在 meta 里，且酷我/咪咕常只给歌名。
  const pickDeep = (m, keys) => {
    const containers = [m, m && m.meta, m && m.meta && m.meta.qq, m && m.meta && m.meta.kw, m && m.meta && m.meta.mg]
    for (const c of containers) {
      if (!c || typeof c !== 'object') continue
      for (const k of keys) if (c[k] != null && c[k] !== '') return c[k]
    }
    return ''
  }
  const NM = (m) => enc(pickDeep(m, ['name', 'songname', 'songName', 'title', 'song']))
  const SG = (m) => enc(pickDeep(m, ['singer', 'author', 'artist', 'artists', 'artistName']))

  // 各源的取流：把 songmid(+歌名/歌手) 交给 Worker。
  // ID 构造、b64url、以及无 ID 时的歌名回退都在 Worker 端完成。
  const call = (source, m, q, keys) =>
    httpJson(`${BASE}/lx/url?source=${source}&type=${enc(q)}&songmid=${enc(pickDeep(m, keys))}&name=${NM(m)}&singer=${SG(m)}`)
  const apis = {
    wy: (m, q) => call('wy', m, q, ['songmid', 'songid', 'id']),
    kg: (m, q) => call('kg', m, q, ['hash', 'songmid', 'id']),
    kw: (m, q) => call('kw', m, q, ['rid', 'songmid', 'songid', 'id']),
    tx: (m, q) => call('tx', m, q, ['mid', 'songmid', 'songid', 'id']),
    mg: (m, q) => call('mg', m, q, ['copyrightId', 'contentId', 'songmid', 'mid', 'id']),
  }

  // 音质档对齐 ikun/歌一刀官方音源，声明齐全客户端才会把点播请求交给本脚本。
  const FULL_Q = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master', 'sky', 'jyeffect', 'jymaster']
  const qualitys = {
    wy: FULL_Q,
    kg: FULL_Q,
    kw: FULL_Q,
    tx: FULL_Q,
    mg: FULL_Q,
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

  // status:true 对齐歌一刀(KMusic)内置音源规范，确保客户端判定脚本注册成功
  send(EVENT_NAMES.inited, { status: true, openDevTools: false, sources })
})()

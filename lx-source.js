/**
 * @name 消遣音源
 * @description 网易云/酷狗/酷我/QQ/咪咕/汽水 六平台聚合，复用自建音源取流
 * @version 1.2.0
 * @author zhong228
 * @homepage https://github.com/zhong228/mireo-5in1-source
 */
;(function () {
  const { EVENT_NAMES, request, on, send } = globalThis.lx
  // __BASE_URL__ 由服务端在返回脚本时替换为实际 Worker 地址
  const BASE = '__BASE_URL__'

  // 兼容各端 resp.body 类型：object / string / ArrayBuffer / Uint8Array / 类数组
  // 用鸭子类型判断，不依赖全局构造器（部分移动端 JS 引擎缺失会致脚本崩溃）。
  // 关键：iOS 原生桥常把 HTTP 响应字节直接包成 ArrayBuffer 给 JS，必须正确解码，
  // 否则 parseBody 返回 null → 误报「无播放地址」→ 客户端显示「无可用音源」。
  const bytesToString = (view) => {
    let s = ''
    try {
      const len = view.length != null ? view.length : view.byteLength
      for (let i = 0; i < len; i++) s += String.fromCharCode(view[i])
      return s
    } catch (e) { return '' }
  }
  const parseBody = (b) => {
    if (b == null) return null
    if (typeof b === 'string') {
      try { return JSON.parse(b) } catch (e) { return null }
    }
    if (typeof b !== 'object') return null
    // 有 url 字段 => 已经是解析好的对象，直接用
    if (b.url != null || b.error != null) return b
    // ArrayBuffer：无 length、无数字下标，但有 byteLength，需要用 Uint8Array 视图解码
    // 不依赖全局 Uint8Array 构造器，走鸭子类型：有 slice 的是 buffer，用 byteLength 逐字节取
    try {
      if (b.byteLength != null && b.length == null) {
        // 尝试用 slice 拿到字节（ArrayBuffer 原生方法）
        let bytes = b
        if (typeof b.slice === 'function') {
          try { bytes = new Uint8Array(b.slice(0)) } catch (e) {
            // 无 Uint8Array 时，用 DataView 兜底
            try { const dv = new DataView(b); const arr = []; for (let i = 0; i < dv.byteLength; i++) arr.push(dv.getUint8(i)); bytes = arr } catch (e2) { return null }
          }
        }
        const s = bytesToString(bytes)
        try { return JSON.parse(s) } catch (e) { return null }
      }
    } catch (e) { return null }
    // 类数组/字节视图：有 length 且下标为数字
    try {
      const len = b.length
      if (typeof len === 'number') {
        let s = ''
        for (let i = 0; i < len; i++) s += String.fromCharCode(b[i])
        const t = s.trim()
        if (t.charAt(0) === '{' || t.charAt(0) === '[') {
          try { return JSON.parse(s) } catch (e) { return null }
        }
      }
    } catch (e) { return null }
    return b
  }

  // 诊断上报：把脚本内部结果回传服务端 KV（fire-and-forget，失败不影响主流程）
  const report = (d) => {
    try { request(BASE + '/lx/report?d=' + encodeURIComponent(String(d).slice(0, 300)), { method: 'GET', timeout: 5000 }, function () {}) } catch (e) {}
  }
  const httpJson = (url) => new Promise((resolve, reject) => {
    // 超时压到 12 秒：洛雪音质测试客户端侧总超时约 20 秒，脚本必须比它早失败，
    // 否则客户端先判定超时跳过，即使服务端稍后返回也来不及。
    request(url, { method: 'GET', timeout: 12000 }, (err, resp, bodyArg) => {
      if (err) { report('ERR req: ' + (err && err.message || err)); return reject(err) }
      const raw = resp && resp.body != null ? resp.body : bodyArg
      const body = parseBody(raw)
      if (!body || !body.url) {
        const msg = body && body.error ? (body.error.message || '解析失败') : '无播放地址'
        report('ERR body: ' + msg + ' | raw=' + String(raw && raw.length != null ? ('bytes:' + raw.length) : typeof raw))
        return reject(new Error(msg))
      }
      report('OK ' + (body.url || '').slice(0, 60))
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
    qs: (m, q) => call('qs', m, q, ['item_id', 'track_id', 'songmid', 'mid', 'id']),
  }

  // 音质档：歌一刀(KMusic)需声明齐全档位才认可该源，否则判「无可用音源」；
  // 洛雪超时已通过脚本侧 12 秒超时解决（比客户端 20 秒短），故恢复全档位兼容两者。
  const FULL_Q = ['128k', '320k', 'flac', 'flac24bit', 'hires', 'atmos', 'master', 'sky', 'jyeffect', 'jymaster']
  const qualitys = {
    wy: FULL_Q,
    kg: FULL_Q,
    kw: FULL_Q,
    tx: FULL_Q,
    mg: FULL_Q,
    qs: FULL_Q,
  }

  on(EVENT_NAMES.request, ({ source, action, info }) => {
    // 入口诊断：歌一刀若调用到脚本，这里必定上报。查不到即客户端没触发脚本。
    report('REQ source=' + source + ' action=' + action + ' infoKeys=' + (info ? Object.keys(info).join(',') : 'none') + ' mid=' + String((info && info.musicInfo && (info.musicInfo.songmid || info.musicInfo.mid || info.musicInfo.rid || info.musicInfo.hash || info.musicInfo.id)) || ''))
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
  // 初始化上报：客户端真正加载到本脚本并跑完 inited 才会触发，便于区分「缓存旧脚本」与「服务端问题」
  report('INIT v1.2.0 sources=' + Object.keys(sources).join(','))
})()

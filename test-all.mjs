const BASE = 'http://127.0.0.1:8787';
const CH = ['wy', 'kg', 'kw', 'tx', 'mg', 'fs', 'ad'];

const get = async (u) => {
  const r = await fetch(BASE + u);
  const t = await r.text();
  try { return { s: r.status, d: JSON.parse(t) }; } catch { return { s: r.status, d: t.slice(0, 120) }; }
};

for (const ch of CH) {
  const s = await get(`/v1/channels/${ch}/tracks/search?q=${encodeURIComponent('周杰伦')}&page=1`);
  const t = s.d?.tracks?.[0];
  console.log(`\n=== ${ch} search [${s.s}] count=${s.d?.tracks?.length} next=${s.d?.nextPage}`);
  if (!t) { console.log('  !! 无结果', JSON.stringify(s.d).slice(0, 200)); continue; }
  console.log(`  ${t.id} | ${t.title} | ${t.artist} | ${t.album} | ${t.duration}s | art=${!!t.artworkUrl}`);

  const qs = ch === 'ad' ? ['128k'] : (ch === 'fs' ? ['320k', '128k'] : ['320k', 'flac']);
  for (const q of qs) {
    const st = await get(`/v1/channels/${ch}/tracks/${encodeURIComponent(t.id)}/stream?quality=${q}`);
    if (st.d?.url) {
      const rr = await fetch(st.d.url, { headers: { Range: 'bytes=0-1023' } }).catch(e => ({ status: 'ERR ' + e.message, headers: new Map() }));
      const cr = rr.headers?.get?.('content-range');
      console.log(`  stream ${q} [${st.s}] ${st.d.fileExtension}/${st.d.mimeType} range=${rr.status} ${cr || ''}`);
    } else {
      console.log(`  stream ${q} [${st.s}] FAIL ${JSON.stringify(st.d).slice(0, 160)}`);
    }
  }

  const ly = await get(`/v1/channels/${ch}/tracks/${encodeURIComponent(t.id)}/lyrics`);
  console.log(`  lyrics [${ly.s}] ${typeof ly.d === 'object' && ly.d?.text ? ly.d.text.slice(0, 40).replace(/\n/g, ' ') : String(ly.d).slice(0, 60)}`);
}

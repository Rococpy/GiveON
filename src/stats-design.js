// Explicit, theme-independent design. Bump templateVersion for visual changes.
export const STATS_DESIGN=Object.freeze({
  templateVersion:1,locale:'ko-KR',formatVersion:1,groupDigits:true,
  width:800,height:320,gap:16,radius:14,padding:24,
  labelSize:26,valueSize:56,unitSize:31,
  cardColor:'#535D70',labelColor:'#E0E4EC',valueColor:'#FFFFFF',unitColor:'#E0E4EC',
});
export const STATS_CACHE=Object.freeze({maxEntries:96,maxBytes:8*1024*1024,ttlMs:300_000,concurrency:2});

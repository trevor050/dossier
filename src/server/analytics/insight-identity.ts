/** Volatile addresses and numeric counters do not create a new error subject. */
export function errorSubject(message:string):string {
  return message.replace(/\b0x[\da-f]+\b|\b[\da-f]{8,}\b/gi,'#').replace(/\d+/g,'#').replace(/\s+/g,' ').trim().toLowerCase();
}
export function insightSubject(i:{key?:string;category:string;page?:string;html:string}):string {
  if(i.key)return i.key;
  const subject=(i.html.match(/<b>(.*?)<\/b>/)?.[1]??'').replace(/&#(\d+);/g,(_,n:string)=>String.fromCharCode(Number(n))).replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&').replace(/&quot;/g,'"');
  if(i.category==='Errors')return 'error:'+errorSubject(subject);
  if(i.category==='Broken link')return 'broken:'+(i.page??subject);
  return i.category+':'+(i.page??'site');
}

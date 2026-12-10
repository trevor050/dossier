/** Keep dynamic import specifiers explicitly relative to the current admin pathname. */
export function rewriteAssetUrls(text,names) {
 for(const target of names) {
  const base=target.slice(7);
  text=text.split('./'+base).join('./?next_asset='+target).split('./'+target).join('./?next_asset='+target);
 }
 return text;
}

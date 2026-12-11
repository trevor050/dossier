import {it,expect} from 'vitest';
import {rewriteAssetUrls} from '../scripts/next-asset-urls.mjs';
it('rewrites static and dynamic imports as relative module specifiers at any admin mount',()=>{
 const text='import("./fixture-123.js");import "./main-123.js";url(./font.woff2)';
 const result=rewriteAssetUrls(text,['assets/fixture-123.js','assets/main-123.js','assets/font.woff2']);
 expect(result).toBe('import("./?next_asset=assets/fixture-123.js");import "./?next_asset=assets/main-123.js";url(./?next_asset=assets/font.woff2)');
 expect(new URL('./?next_asset=assets/fixture-123.js','https://example.test/admin?next_asset=assets/main-123.js').pathname).toBe('/');
 // The handler resolves these relative specifiers to its actual serving mount.
});

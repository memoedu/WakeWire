// Use the ordinary signed-in author creation form; the article client owns all column reads.
// The browser is isolated, uses only the existing fresh CookieSync snapshot, and always closes.
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import assert from 'node:assert/strict';

const zhihu = new Set(['zhihu.com','www.zhihu.com','zhuanlan.zhihu.com']);
const idPattern = /^[A-Za-z0-9_-]+$/u;
const allowed = url => {
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && zhihu.has(parsed.hostname);
};

export async function runColumnBrowser(request) {
  const {browser, snapshotPath, expectedAccountId, title} = request;
  const {chromium} = createRequire(import.meta.url)(browser.playwrightModule);
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath,'utf8').replace(/^\uFEFF/u,''));
  const now = Date.now()/1000;
  // CookieSync's checked timestamp and required login cookies match the article client.
  assert(snapshot.schema==='local.chrome-cookie-snapshot' && snapshot.schemaVersion===1,'column_browser_cookie_snapshot_schema');
  const age = Date.now()-Date.parse(snapshot.generatedAt);
  assert(Number.isFinite(age) && age>=-30000 && age<=900000, 'column_browser_cookie_snapshot_stale');
  const cookies = snapshot.cookies.filter(cookie => zhihu.has(cookie.domain.replace(/^\./u,'')) &&
    (cookie.path??'/') === '/' && !cookie.partitionKey && (!cookie.expirationDate || cookie.expirationDate > now));
  assert(['z_c0','_xsrf','d_c0'].every(name => cookies.some(cookie => cookie.name===name)), 'column_browser_login_missing');
  const instance = await chromium.launch({executablePath:browser.executablePath,headless:true,args:['--mute-audio']});
  try {
    const context = await instance.newContext();
    await context.addCookies(cookies.map(cookie=>({
      name:cookie.name,value:cookie.value,domain:cookie.domain,path:cookie.path??'/',secure:Boolean(cookie.secure),httpOnly:Boolean(cookie.httpOnly),
      ...(cookie.expirationDate ? {expires:cookie.expirationDate} : {}),
    })));
    const page = await context.newPage();
    const open = async url => {
      assert(allowed(url),'column_browser_unexpected_host');
      const response = await page.goto(url,{waitUntil:'domcontentloaded',timeout:30000});
      assert(response?.ok() && allowed(page.url()),'column_browser_page_unavailable');
      return response;
    };
    await open('https://zhuanlan.zhihu.com/request');
    const account = await page.evaluate(async()=>{
      const response=await fetch('/api/v4/me',{credentials:'same-origin'});
      if(!response.ok) return null;
      const value=await response.json();
      return {id:value.id,token:value.url_token};
    });
    assert(account?.id===expectedAccountId && idPattern.test(account.token),'column_browser_account_changed');
    assert(typeof title==='string' && title.trim()===title && title.length>0 && !/[\r\n]/u.test(title),'column_browser_invalid_title');
    assert(['/column/request','/request'].includes(new URL(page.url()).pathname),'column_browser_creation_page_changed');
    await page.getByPlaceholder('请输入专栏名称',{exact:true}).fill(title);
    // Use the authorized Document title for the required one-line description.
    await page.getByPlaceholder('请输入一句话介绍',{exact:true}).fill(title);
    const create=page.getByRole('button',{name:'新建专栏',exact:true});
    assert(await create.count()===1 && await create.isEnabled(),'column_browser_create_form_unavailable');
    // Exactly one click. Never retry an uncertain creation; the workflow journal fences it.
    await create.click({timeout:30000});
    await page.waitForURL(url=>url.pathname!=='/column/request'&&url.pathname!=='/request',{timeout:30000}).catch(()=>{});
    // The caller independently reads the managed columns using the existing client.
    return true;
  }finally{await instance.close();}
}

if(process.argv[1] && fileURLToPath(import.meta.url)===process.argv[1]) {
  const chunks=[];
  for await(const chunk of process.stdin)chunks.push(chunk);
  try{console.log(JSON.stringify({ok:true,submitted:await runColumnBrowser(JSON.parse(Buffer.concat(chunks).toString('utf8')))}));}
  catch(error){console.log(JSON.stringify({ok:false,error:/^column_browser_[a-z_]+$/u.test(error.message)?error.message:'column_browser_unavailable'}));process.exitCode=1;}
}

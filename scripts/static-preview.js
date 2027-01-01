const {chromium}=require('playwright');
const fs=require('fs');
(async()=>{
 const b=await chromium.launch({args:['--no-sandbox','--disable-dev-shm-usage']});
 try {
 const page=await b.newPage();const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await page.route('**/*',r=>{let url=new URL(r.request().url()),path=url.pathname;
 if(url.hostname!='localhost'||r.request().method()!=='GET')return r.abort();
 if(path.startsWith('/api/'))return r.fulfill({json:{games:[],packages:[],loggedIn:false,csrfToken:'local-test'}});
 if(!['/css/myanmar.css','/fonts/mmgs-myanmar.woff','/admin.html','/index.html','/css/admin-page.css','/css/customer-page.css','/js/admin-page.js','/js/customer-page.js'].includes(path))return r.abort();
 return r.fulfill({path:'public'+path})});
 for(const width of [360,1280])for(const file of ['index','admin']){
 await page.setViewportSize({width,height:width===360?780:800});await page.goto('http://localhost/'+file+'.html');
 await page.evaluate(async()=>{const f=await document.fonts.load('16px "MMGS Myanmar"', 'မြန်မာ');if(!f.length)throw Error("missing font");await document.fonts.ready});await page.waitForTimeout(400);
 if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))throw Error('overflow');
 const pic=(await page.screenshot({type:'jpeg',quality:65})).toString('base64');
 for(let i=0;i<pic.length;i+=3000)console.log('PREVIEW-'+file+width+' '+pic.slice(i,i+3000));
 }
 if(errors.length)throw Error(errors.join(', '));
 }finally{await b.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
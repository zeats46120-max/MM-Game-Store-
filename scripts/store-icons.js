"use strict";
// Official Google Play listings. Only fetch server-defined IDs and Google Play artwork.
const ids=["com.mobile.legends","com.tencent.ig","com.mobilechess.gp","com.levelinfinite.sgameGlobal","com.proxima.dfm","com.miHoYo.GenshinImpact","com.netease.yysls","com.netease.newspike","com.HoYoverse.Nap","com.run.tower.defense","com.kurogame.wutheringwaves.global","com.proximabeta.nikke","com.netease.mrzhna","com.netease.idv.googleplay","com.gof.global","com.papegames.lysk.en","com.GlobalSoFunny.Sausage","com.xd.xdtglobal.gp","com.HoYoverse.hkrpgoversea","com.proximabeta.mf.uamo"];
const cache=new Map();
async function obtain(id){
 for(const gl of ["us","sg","ph","mm"]){
  try{
   const r=await fetch("https://play.google.com/store/apps/details?id="+id+"&hl=en&gl="+gl,{redirect:"error",signal:AbortSignal.timeout(9000)});
   if(!r.ok)continue;
   const html=await r.text();
   const tag=html.match(/<meta[^>]+(?:property|name)="og:image"[^>]*>/i)?.[0];
   const src=tag?.match(/content="([^"]+)"/i)?.[1];
   if(!src)continue;
   const url=new URL(src);
   if(url.origin!=="https://play-lh.googleusercontent.com")continue;
   url.pathname=url.pathname.replace(/=[^/]*$/,"=w256-h256");
   const art=await fetch(url,{redirect:"error",signal:AbortSignal.timeout(9000)});
   const mime=art.headers.get("content-type");
   if(!art.ok||!/^image\/(png|jpeg|webp)$/.test(mime))continue;
   const bytes=Buffer.from(await art.arrayBuffer());
   if(bytes.length>500 && bytes.length<1500000)return {mime,bytes,title:html.match(/<title[^>]*>([^<]+)/i)?.[1]?.slice(0,32)};
  }catch{}
 }
 return null;
}
function get(id){
 if(!cache.has(id))cache.set(id,obtain(id));
 return cache.get(id);
}
module.exports=app=>{
 app.get("/images/games/official/:id",async(req,res)=>{
   const id=req.params.id;
   if(!ids.includes(id))return res.sendStatus(404);
   const data=await get(id);
   if(!data)return res.sendStatus(503);
   res.set("Cache-Control","public, max-age=86400").type(data.mime).send(data.bytes);
 });
 if(require.main?.filename.endsWith("packetup-preview.js") && process.env.MMGS_PREVIEW==="staging"){
  const warm=async()=>{
    for(let i=0;i<ids.length;i+=5){
      const batch=ids.slice(i,i+5);
      const result=await Promise.all(batch.map(get));
      console.log("MMGS icons",i,JSON.stringify(result.map(x=>x?x.title||x.bytes.length:null)));
    }
  };
  warm();
  setInterval(()=>{cache.clear();warm();},86400000).unref();
 }
};

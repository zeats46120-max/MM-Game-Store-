require("dotenv").config();
const express=require("express"),session=require("express-session"),bcrypt=require("bcryptjs"),helmet=require("helmet"),rateLimit=require("express-rate-limit"),multer=require("multer"),fs=require("fs"),path=require("path");
const app=express(),file=path.join(__dirname,"data.json");
function load(){try{return JSON.parse(fs.readFileSync(file,"utf8"))}catch{return {games:[],packages:[],orders:[],nextGame:1,nextPackage:1,nextOrder:1}}}
let d=load();d.customers=Array.isArray(d.customers)?d.customers:[];d.nextCustomer=Number(d.nextCustomer)||1;function save(){fs.writeFileSync(file,JSON.stringify(d,null,2))}
if(!d.games.length){["Mobile Legends: Bang Bang","PUBG Mobile","Magic Chess: Go Go","Honor of Kings","Delta Force","Genshin Impact","Free Fire"].forEach(name=>d.games.push({id:d.nextGame++,name,active:1}));[[1,"86 Diamonds",2500],[1,"172 Diamonds",4800],[2,"60 UC",2500],[2,"325 UC",12000],[3,"Weekly Pass",5000],[4,"80 Tokens",2500],[5,"60 Coins",2500],[6,"60 Genesis Crystals",5500],[7,"100 Diamonds",3500]].forEach(([game_id,title,price])=>d.packages.push({id:d.nextPackage++,game_id,title,price,active:1}));save()}
app.use(helmet({contentSecurityPolicy:false}));app.use(express.json());app.use(express.urlencoded({extended:true}));app.use(session({secret:process.env.SESSION_SECRET||"development-only-change-this-session-secret",resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production",maxAge:28800000}}));app.use("/uploads",express.static(path.join(__dirname,"uploads")));app.use(express.static(path.join(__dirname,"public")));
const limiter=rateLimit({windowMs:900000,limit:8});const upload=multer({storage:multer.diskStorage({destination:(q,f,cb)=>cb(null,path.join(__dirname,"uploads")),filename:(q,f,cb)=>cb(null,Date.now()+"-"+Math.random().toString(36).slice(2)+path.extname(f.originalname).toLowerCase())}),limits:{fileSize:5242880},fileFilter:(q,f,cb)=>cb(null,["image/jpeg","image/png","image/webp"].includes(f.mimetype))});
function admin(q,s,n){if(q.session.admin)return n();s.status(401).json({error:"Admin login required"})}
app.get("/api/catalog",(q,s)=>s.json({games:d.games.filter(x=>x.active),packages:d.packages.filter(x=>x.active)}));
const customerLimiter=rateLimit({windowMs:900000,limit:10});
function customer(q,s,n){if(q.session.customerId)return n();s.status(401).json({error:"Customer login လုပ်ပါ။"})}
function startCustomerSession(q,s,id){q.session.regenerate(err=>{if(err)return s.status(500).json({error:"Session error"});q.session.customerId=id;q.session.save(e=>{if(e)return s.status(500).json({error:"Session save error"});s.json({ok:true})})})}
app.post("/api/customer/register",customerLimiter,async(q,s)=>{
 let username=String(q.body.username||"").trim(),email=String(q.body.email||"").trim().toLowerCase(),password=String(q.body.password||"");
 if(username.length<3||username.length>30||!/^[a-zA-Z0-9_]+$/.test(username))return s.status(400).json({error:"Username ကို အင်္ဂလိပ်စာလုံး၊ နံပါတ်၊ _ ဖြင့် အနည်းဆုံး ၃ လုံးထည့်ပါ။"});
 if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return s.status(400).json({error:"မှန်ကန်သော Email ထည့်ပါ။"});
 if(password.length<8||password.length>72)return s.status(400).json({error:"Password ကို ၈ လုံးမှ ၇၂ လုံးအတွင်း ထည့်ပါ။"});
 if(d.customers.some(x=>x.email===email||x.username.toLowerCase()===username.toLowerCase()))return s.status(409).json({error:"Username သို့မဟုတ် Email အသုံးပြုပြီးသားပါ။"});
 let x={id:d.nextCustomer++,username,email,password_hash:await bcrypt.hash(password,12),created_at:new Date().toISOString()};
 d.customers.push(x);save();startCustomerSession(q,s,x.id);
});
app.post("/api/customer/login",customerLimiter,async(q,s)=>{
 let email=String(q.body.email||"").trim().toLowerCase(),password=String(q.body.password||"");
 let x=d.customers.find(a=>a.email===email);
 if(!x||!(await bcrypt.compare(password,x.password_hash)))return s.status(401).json({error:"Email သို့မဟုတ် Password မှားနေပါတယ်။"});
 startCustomerSession(q,s,x.id);
});
app.post("/api/customer/logout",customer,(q,s)=>q.session.destroy(()=>s.json({ok:true})));
app.get("/api/customer/me",(q,s)=>{
 let x=d.customers.find(a=>a.id===q.session.customerId);
 if(!x)return s.json({loggedIn:false});
 s.json({loggedIn:true,customer:{id:x.id,username:x.username,email:x.email}});
});
app.get("/api/customer/orders",customer,(q,s)=>{
 let orders=d.orders.filter(o=>o.customer_id===q.session.customerId).map(o=>({id:o.id,game_name:o.game_name,package_name:o.package_name,price:o.price,player_id:o.player_id,payment:o.payment,status:o.status,created_at:o.created_at}));
 s.json(orders.reverse());
});
app.post("/api/orders",upload.single("proof"),(q,s)=>{let {gameId,packageId,playerId,contact,payment}=q.body;if(!gameId||!packageId||!playerId?.trim()||!contact?.trim()||!["KBZPay","WavePay"].includes(payment))return s.status(400).json({error:"အချက်အလက်အားလုံး ဖြည့်ပေးပါ။"});let g=d.games.find(x=>x.id==gameId&&x.active),p=d.packages.find(x=>x.id==packageId&&x.game_id==Number(gameId)&&x.active);if(!g||!p)return s.status(400).json({error:"Package မတွေ့ပါ။"});let o={id:d.nextOrder++,game_name:g.name,package_name:p.title,price:p.price,player_id:playerId.trim(),contact:contact.trim(),payment,proof_file:q.file?.filename||null,customer_id:q.session.customerId||null,status:"Pending",created_at:new Date().toISOString()};d.orders.push(o);save();s.json({ok:true,orderId:o.id})});
app.post("/api/admin/login",limiter,async(q,s)=>{let hash=process.env.ADMIN_PASSWORD_HASH||"";if(String(q.body.username||"")!==(process.env.ADMIN_USERNAME||"Amiga")||!hash||!(await bcrypt.compare(String(q.body.password||""),hash)))return s.status(401).json({error:"Username သို့မဟုတ် Password မှားနေပါတယ်။"});q.session.admin=true;s.json({ok:true})});
app.post("/api/admin/logout",admin,(q,s)=>q.session.destroy(()=>s.json({ok:true})));app.get("/api/admin/me",(q,s)=>s.json({loggedIn:!!q.session?.admin}));
app.get("/api/admin/orders",admin,(q,s)=>s.json([...d.orders].reverse()));
app.patch("/api/admin/orders/:id",admin,(q,s)=>{if(!["Pending","Approved","Rejected","Completed"].includes(q.body.status))return s.status(400).json({error:"Invalid status"});let x=d.orders.find(o=>o.id==q.params.id);if(x){x.status=q.body.status;save()}s.json({ok:!!x})});
app.get("/api/admin/catalog",admin,(q,s)=>s.json({games:d.games,packages:d.packages}));
app.post("/api/admin/games",admin,(q,s)=>{let name=String(q.body.name||"").trim();if(!name)return s.status(400).json({error:"Game name required"});let x={id:d.nextGame++,name,active:1};d.games.push(x);save();s.json({id:x.id})});
app.post("/api/admin/packages",admin,(q,s)=>{let gameId=Number(q.body.gameId),title=String(q.body.title||"").trim(),price=Number(q.body.price);if(!gameId||!title||!Number.isInteger(price)||price<1)return s.status(400).json({error:"မှန်ကန်သော Package အချက်အလက်ထည့်ပါ။"});let x={id:d.nextPackage++,game_id:gameId,title,price,active:1};d.packages.push(x);save();s.json({id:x.id})});
app.patch("/api/admin/packages/:id/details",admin,(q,s)=>{let x=d.packages.find(a=>a.id==q.params.id);if(!x)return s.status(404).json({error:"Package မတွေ့ပါ။"});let title=String(q.body.title||"").trim(),price=Number(q.body.price);if(!title||!Number.isInteger(price)||price<1)return s.status(400).json({error:"Package အမည်နှင့် ဈေးနှုန်း မှန်ကန်စွာထည့်ပါ။"});x.title=title;x.price=price;save();s.json({ok:true})});app.patch("/api/admin/games/:id",admin,(q,s)=>{let x=d.games.find(a=>a.id==q.params.id);if(x){x.active=q.body.active?1:0;save()}s.json({ok:!!x})});app.patch("/api/admin/packages/:id",admin,(q,s)=>{let x=d.packages.find(a=>a.id==q.params.id);if(x){x.active=q.body.active?1:0;save()}s.json({ok:!!x})});
app.get("/admin",(q,s)=>s.sendFile(path.join(__dirname,"public","admin.html")));app.listen(Number(process.env.PORT||3000),()=>console.log("MM GAME STORE running at http://127.0.0.1:3000"));

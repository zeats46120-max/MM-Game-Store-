"use strict";
const ml="Mobile Legends", chess="Magic Chess: Go Go";
const regional={
 [ml]:["GLOBAL","ID","MY","SG","PH","TR","RU"],
 [chess]:["GLOBAL","PH","MY","RU"],
 "Blood Strike":["GLOBAL","MENA"]
};
// Display ranges only. Never derive a SKU or a price from these numbers.
const choices={
 [ml]:["12 28 56 86 112 172 257 343 429 514 600 706 792 878 963 1050 1412 1670 2195 2901 3688 4394 5532 6238 7727 9288",/^(Weekly Diamond Pass|Weekly Elite Pack|Monthly Elite Pack|Twilight Pass)$/i],
 "PUBG Mobile":["60 325 660 985 1320 1800 2460 3850 5650 8100 11950 16200",/^(Prime( Plus)? \((1|6|12) Months?\)|First Purchase Pack|Upgradable Firearm Materials Pack|Mythic Emblem Pack|Weekly Deal Pack [12]|Weekly Mythic Emblem Value Pack|Elite Pass( Plus)? LV1-(50|100))$/i],
 [chess]:["86 172 257 344 516 706 1346 1825 2195 3688 5532 9288",/^(Weekly Card|Lukas.s Battle Bounty|Battle for Discounts|First Recharge .*)$/i],
 "Honor of Kings":null,
 "Delta Force":["18 30 60 320 460 750 1480 1980 3950 8100 16200 24300",/^Season Pass (Warfare Special|Operations Special|Delta Force Deluxe)$/i],
 "Genshin Impact":null,"Where Winds Meet":["60 180 300 600 900 1800 3000 6000 12000",/^(Monthly Pass|Elite Battle Pass|Premium Battle Pass)$/i],
 "Blood Strike":["51 105 320 540 1100 2260 5800",/^(Ultra Skin Lucky Chest|Lucky Bag Week|Level Up Pass|Strike Pass Elite|Strike Pass Premium|Deal pack \$0.99)$/i],
 "Zenless Zone Zero":null,"Kingshot":null,"Wuthering Waves":null,
 "Goddess of Victory: Nikke":["61 123 330 840 1760 2700 5200 7700",/^(Monthly Pass|Technical Master|.*Set|Manufacturer Backup|Technical Support S I{1,2})$/i],
 "LifeAfter":["55 110 275 550 1100 2750 5500",/^(Survival Expert Card|Trade VIP Card|Federation Membership|LifeAfter Lucky Star)$/i],
 "Identity V":null,"Whiteout Survival":null,"Love and Deepspace":null,"Sausage Man":null,
 "Heartopia":["20 60 320 730 1370 2130 3550 7050",/^$/],
 "Honkai: Star Rail":null,
 "Arena Breakout":["66 335 675 1690 3400 6820",/^(Beginner Select|Monthly .*Activation Pass|Quarterly .*Bundle|Bulletproof Case .*|Composition Case .*)$/i]
};
function pick(items){
 const out=[];
 for(const game of Object.keys(choices)){
  for(const region of regional[game]||["GLOBAL"]){
   const group=items.filter(x=>x.game===game && x.region===region);
   const chosen=group.filter(x=>{
    const t=x.title.trim().replace(/(\d),(?=\d{3})/g,"$1");
    if(game===ml && x.zone!=="Zone ID")return false;
    if(region!=="GLOBAL" && (game===ml||game===chess))
      return /^\d+ Diamonds?$|^Weekly (Diamond Pass|Card)$/i.test(t);
    const spec=choices[game];
    if(!spec)return !/discounted|slow|per 24 hours/i.test(t);
    const n=t.match(/^(\d+)(?: (?:Diamonds?|UC|Delta Coins|Echo Beads|Gold|Gems|Credits|Heart Diamonds?|Bonds))?$/i);
    return (n && spec[0].split(" ").includes(n[1]))||spec[1].test(t);
   }).sort((a,b)=>a.mmk-b.mmk);
   if(region!=="GLOBAL" && chosen.length>10){
    const packs=chosen.filter(x=>/^\d/.test(x.title));
    const pass=chosen.find(x=>/^Weekly/.test(x.title));
    if(pass)out.push(pass);
    for(const i of [0,1,2,3,4,5,6,7,8,9].slice(pass?1:0))
      out.push(packs[Math.round((i-(pass?1:0))*(packs.length-1)/(pass?8:9))]);
   }else out.push(...chosen);
  }
 }
 return out;
}
module.exports={pick};

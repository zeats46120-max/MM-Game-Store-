"use strict";
const get=id=>document.getElementById(id);
function render(){
 const screen=["register","referral"].includes(location.hash.slice(1))?location.hash.slice(1):"login";
 for(const name of ["login","register","referral"]){
  get(name+"Form").hidden=name!==screen;
  get("auth"+name[0].toUpperCase()+name.slice(1)+"Heading").hidden=name!==screen;
 }
 get("registerSwitch").hidden=screen!=="login";
 get("loginSwitch").hidden=screen!=="register";
 for(const a of document.querySelectorAll(".preview-links a"))a.setAttribute("aria-current",a.hash==="#"+screen?"page":"false");
}
get("showLogin").onclick=()=>location.hash="login";
get("showRegister").onclick=get("backReferral").onclick=()=>location.hash="register";
get("skipReferral").disabled=true;
get("themeToggle").onclick=()=>{
 const light=document.body.classList.toggle("light-theme");
 get("themeToggle").textContent=light?"🌙":"☀️";
 document.querySelector('meta[name="theme-color"]').content=light?"#f4f9ff":"#071426";
};
document.addEventListener("submit",e=>e.preventDefault());
window.addEventListener("hashchange",render);render();
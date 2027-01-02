"use strict";
const get=id=>document.getElementById(id);
const steps=["login","register","referral"];
function render(){
 const screen=steps.includes(history.state?.step)?history.state.step:"login";
 for(const name of steps){
  get(name+"Form").hidden=name!==screen;
  get("auth"+name[0].toUpperCase()+name.slice(1)+"Heading").hidden=name!==screen;
 }
 get("registerSwitch").hidden=screen!=="login";
 get("loginSwitch").hidden=screen!=="register";
 const title=document.querySelector(".auth-heading:not([hidden]) h2");
 document.title=title.textContent+" | MM Game Store";
 title.tabIndex=-1;
 title.focus({preventScroll:true});
 window.scrollTo(0,0);
}
function next(step){
 history.pushState({step},"","/theme#"+step);
 render();
}
history.replaceState({step:"login"},"","/theme");
get("showRegister").onclick=()=>next("register");
get("nextReferral").onclick=()=>next("referral");
get("showLogin").onclick=get("backReferral").onclick=()=>history.back();
get("skipReferral").onclick=get("finishReferral").onclick=()=>history.go(-2);

get("themeToggle").onclick=()=>{
 const light=document.body.classList.toggle("light-theme");
 get("themeToggle").textContent=light?"🌙":"☀️";
 document.querySelector('meta[name="theme-color"]').content=light?"#f4f9ff":"#071426";
};
window.addEventListener("pagehide",()=>document.querySelectorAll(".auth-form").forEach(form=>form.reset()));
document.addEventListener("submit",e=>e.preventDefault());

window.addEventListener("popstate",render);
render();
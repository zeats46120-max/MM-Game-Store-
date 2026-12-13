"use strict";

function registerHealthRoute(app){
  if(!app||typeof app.get!=="function")throw new TypeError("Express app is required");
  app.get("/health",(_req,res)=>res.status(200).json({ok:true}));
}

module.exports={registerHealthRoute};

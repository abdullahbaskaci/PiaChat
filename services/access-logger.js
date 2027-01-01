const pool = require("../config/database");
function getDeviceInfo(userAgent) {
 const ua=String(userAgent||"");let browser="Bilinmeyen tarayıcı";
 if(/Edg\//i.test(ua))browser="Microsoft Edge";else if(/OPR\//i.test(ua))browser="Opera";else if(/Chrome\//i.test(ua))browser="Google Chrome";else if(/Firefox\//i.test(ua))browser="Mozilla Firefox";else if(/Safari\//i.test(ua)&&!/Chrome\//i.test(ua))browser="Safari";
 let os="Bilinmeyen işletim sistemi";if(/iPhone|iPad|iPod/i.test(ua))os="iOS";else if(/Android/i.test(ua))os="Android";else if(/Windows NT/i.test(ua))os="Windows";else if(/Mac OS X/i.test(ua))os="macOS";else if(/Linux/i.test(ua))os="Linux";
 const device=/iPad|Tablet/i.test(ua)?"Tablet":/Mobile|iPhone|Android/i.test(ua)?"Mobil":"Masaüstü";
 return {browser,os,device};
}
async function logAccessEvent(req,eventType,options={}) {
 try {
  const userAgent=String(req.get("user-agent")||"").slice(0,1000),ip=String(req.ip||req.socket?.remoteAddress||"").slice(0,100);
  await pool.query(`INSERT INTO access_event_logs(event_type,user_id,username_attempt,actor_id,ip_address,user_agent,device_info,details) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,[eventType,options.userId||null,options.username||null,options.actorId||null,ip||null,userAgent||null,JSON.stringify(getDeviceInfo(userAgent)),JSON.stringify(options.details||{})]);
 } catch(error){console.error("Erişim olayı kaydedilemedi:",error.message);}
}
module.exports={logAccessEvent};

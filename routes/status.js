const express = require("express");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const { supabase, bucketName } = require("../services/storage");
const router = express.Router();
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function resolveAudience(userId,mode,raw){const audienceMode=mode==="selected"?"selected":"friends";let ids=[];if(audienceMode==="selected"){try{ids=Array.isArray(raw)?raw:JSON.parse(String(raw||"[]"));}catch{ids=[];}ids=[...new Set(ids.filter(id=>UUID_RE.test(String(id))).map(String))].filter(id=>id!==String(userId));if(!ids.length)throw new Error("En az bir arkadaş seçmelisiniz.");const valid=await pool.query("SELECT u.id FROM users u JOIN friendships f ON f.user_a=LEAST($1::uuid,u.id) AND f.user_b=GREATEST($1::uuid,u.id) WHERE u.id=ANY($2::uuid[])",[userId,ids]);if(valid.rowCount!==ids.length)throw new Error("Seçtiğiniz kişiler arasında arkadaş listenizde olmayan biri var.");}return {audienceMode,ids};}
router.use(auth);
const upload = multer({storage:multer.memoryStorage(),limits:{fileSize:25*1024*1024,files:1},fileFilter:(req,file,cb)=>{
    const allowed={"image/jpeg":".jpg","image/png":".png","image/webp":".webp","image/gif":".gif","video/mp4":".mp4","video/webm":".webm","video/quicktime":".mov"};
    if(!allowed[file.mimetype]) return cb(new Error("Yalnızca fotoğraf veya video yükleyebilirsiniz."));
    cb(null,true);
}});
router.get("/",async(req,res)=>{
    try{
        const settings=await pool.query("SELECT setting_value FROM app_settings WHERE setting_key=$1",["status_display_seconds"]);
        const displaySeconds=Math.max(5,Math.min(300,Number(settings.rows[0]?.setting_value)||60));
        const result=await pool.query(`
            SELECT s.id,s.user_id,s.text,s.media_url,s.media_type,s.background,s.created_at,s.audience_mode,s.audience_user_ids,
                   u.username,u.full_name,u.avatar_url,
                   EXISTS(SELECT 1 FROM status_views sv WHERE sv.status_id=s.id AND sv.viewer_id=$1) AS viewed,
                   (SELECT COUNT(*)::int FROM status_views sv WHERE sv.status_id=s.id) AS views_count
            FROM statuses s JOIN users u ON u.id=s.user_id
            WHERE s.expires_at>NOW() AND (
                s.user_id=$1 OR (s.audience_mode='friends' AND EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST($1::uuid,s.user_id) AND f.user_b=GREATEST($1::uuid,s.user_id))) OR (s.audience_mode='selected' AND $1::uuid=ANY(s.audience_user_ids))
            )
            ORDER BY s.created_at ASC
        `,[req.user.id]);
        res.json({success:true,display_seconds:displaySeconds,statuses:result.rows.map(row=>({...row,user:{id:row.user_id,username:row.username,full_name:row.full_name,avatar_url:row.avatar_url}}))});
    }catch(error){console.error("Status list:",error);res.status(500).json({success:false,message:"Durumlar alınamadı."});}
});
router.post("/",(req,res,next)=>upload.single("file")(req,res,error=>{
    if(error)return res.status(400).json({success:false,message:error.message});next();
}),async(req,res)=>{
    let stored=null;
    try{
        const text=String(req.body.text||"").trim().slice(0,700);
        const background=/^#[0-9a-f]{6}$/i.test(String(req.body.background||""))?req.body.background:"#1f2a44";
        const restriction=await pool.query("SELECT status_block_permanent,status_blocked_until FROM users WHERE id=$1",[req.user.id]);
        if(restriction.rows[0]?.status_block_permanent || (restriction.rows[0]?.status_blocked_until && new Date(restriction.rows[0].status_blocked_until)>new Date()))return res.status(403).json({success:false,message:"Yönetici tarafından durum paylaşmanız engellendi."});
        const audience=await resolveAudience(req.user.id,req.body.audience_mode,req.body.audience_user_ids);
        if(!text&&!req.file)return res.status(400).json({success:false,message:"Bir yazı veya medya ekleyin."});
        let mediaType="text";
        if(req.file){
            const ext=path.extname(req.file.originalname).toLowerCase();
            const key=crypto.randomUUID()+ext;
            stored="statuses/"+key;
            const {error}=await supabase.storage.from(bucketName).upload(stored,req.file.buffer,{contentType:req.file.mimetype,upsert:false});
            if(error)throw error;
            mediaType=req.file.mimetype.startsWith("video/")?"video":"image";
        }
        const life=await pool.query("SELECT setting_value FROM app_settings WHERE setting_key=$1",["status_lifetime_hours"]);const hours=Math.max(1,Math.min(720,Number(life.rows[0]?.setting_value)||24));
        const result=await pool.query(`INSERT INTO statuses(user_id,text,media_url,media_type,background,audience_mode,audience_user_ids,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7::uuid[],NOW()+($8::int*INTERVAL '1 hour')) RETURNING id,user_id,text,media_url,media_type,background,created_at,expires_at,audience_mode,audience_user_ids`,[req.user.id,text||null,stored?stored.split("/")[1]:null,mediaType,background,audience.audienceMode,audience.ids,hours]);
        res.status(201).json({success:true,status:result.rows[0]});
    }catch(error){if(stored)await supabase.storage.from(bucketName).remove([stored]).catch(()=>{});if(error.message&&(/arkadaş|seçmelisiniz/i.test(error.message)))return res.status(400).json({success:false,message:error.message});console.error("Status create:",error);res.status(500).json({success:false,message:"Durum paylaşılamadı."});}
});
router.get("/audience",async(req,res)=>{try{const r=await pool.query("SELECT u.id,u.username,u.full_name,u.avatar_url FROM friendships f JOIN users u ON u.id=CASE WHEN f.user_a=$1 THEN f.user_b ELSE f.user_a END WHERE f.user_a=$1 OR f.user_b=$1 ORDER BY u.full_name",[req.user.id]);res.json({success:true,friends:r.rows});}catch(e){console.error("Status audience:",e);res.status(500).json({success:false,message:"Arkadaş listesi alınamadı."});}});
router.put("/:id",(req,res,next)=>upload.single("file")(req,res,error=>{
    if(error)return res.status(400).json({success:false,message:error.message});next();
}),async(req,res)=>{
    let stored=null;
    try{
        const text=String(req.body.text||"").trim().slice(0,700);
        const background=/^#[0-9a-f]{6}$/i.test(String(req.body.background||""))?req.body.background:"#1f2a44";
        const audience=await resolveAudience(req.user.id,req.body.audience_mode,req.body.audience_user_ids);
        let mediaType=null,mediaName=null;
        if(req.file){
            const ext=path.extname(req.file.originalname).toLowerCase();
            const key=crypto.randomUUID()+ext;
            stored="statuses/"+key;
            const {error}=await supabase.storage.from(bucketName).upload(stored,req.file.buffer,{contentType:req.file.mimetype,upsert:false});
            if(error)throw error;
            mediaType=req.file.mimetype.startsWith("video/")?"video":"image";
            mediaName=key;
        }
        const r=await pool.query(`UPDATE statuses SET text=$3,background=$4,audience_mode=$5,audience_user_ids=$6::uuid[],
            media_url=CASE WHEN $7::text IS NULL THEN media_url ELSE $7 END,
            media_type=CASE WHEN $8::text IS NULL THEN media_type ELSE $8 END
            WHERE id=$1 AND user_id=$2 AND expires_at>NOW()
            RETURNING id,user_id,text,media_url,media_type,background,created_at,audience_mode,audience_user_ids`,
            [req.params.id,req.user.id,text||null,background,audience.audienceMode,audience.ids,mediaName,mediaType]);
        if(!r.rowCount){if(stored)await supabase.storage.from(bucketName).remove([stored]);return res.status(404).json({success:false,message:"Durum bulunamadı."});}
        if(req.file && r.rows[0].media_url && r.rows[0].media_url!==mediaName)await supabase.storage.from(bucketName).remove(["statuses/"+r.rows[0].media_url]);
        res.json({success:true,status:r.rows[0]});
    }catch(e){if(stored)await supabase.storage.from(bucketName).remove([stored]).catch(()=>{});if(e.message&&(/arkadaş|seçmelisiniz/i.test(e.message)))return res.status(400).json({success:false,message:e.message});console.error("Status update:",e);res.status(500).json({success:false,message:"Durum güncellenemedi."});}
});
router.get("/:id/views",async(req,res)=>{
    try{
        const status=await pool.query("SELECT id FROM statuses WHERE id=$1 AND user_id=$2 AND expires_at>NOW()",[req.params.id,req.user.id]);
        if(!status.rowCount)return res.status(404).json({success:false,message:"Durum bulunamadı."});
        const result=await pool.query(`SELECT u.id,u.username,u.full_name,u.avatar_url,sv.viewed_at
            FROM status_views sv JOIN users u ON u.id=sv.viewer_id
            WHERE sv.status_id=$1 ORDER BY sv.viewed_at DESC`,[req.params.id]);
        res.json({success:true,viewers:result.rows});
    }catch(error){console.error("Status viewers:",error);res.status(500).json({success:false,message:"Görüntüleyenler alınamadı."});}
});
router.post("/:id/view",async(req,res)=>{
    try{
        const allowed=await pool.query(`SELECT 1 FROM statuses s WHERE s.id=$1 AND s.expires_at>NOW() AND ($3='admin' OR s.user_id=$2 OR (s.audience_mode='friends' AND EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST($2::uuid,s.user_id) AND f.user_b=GREATEST($2::uuid,s.user_id))) OR (s.audience_mode='selected' AND $2::uuid=ANY(s.audience_user_ids)))`,[req.params.id,req.user.id]);
        if(!allowed.rowCount)return res.status(404).json({success:false,message:"Durum bulunamadı."});
        await pool.query("INSERT INTO status_views(status_id,viewer_id) VALUES($1,$2) ON CONFLICT DO NOTHING",[req.params.id,req.user.id]);
        res.json({success:true});
    }catch(error){console.error("Status view:",error);res.status(500).json({success:false,message:"Görüntülenme kaydedilemedi."});}
});
router.delete("/:id",async(req,res)=>{
    try{
        const result=await pool.query("DELETE FROM statuses WHERE id=$1 AND user_id=$2 RETURNING media_url",[req.params.id,req.user.id]);
        if(!result.rowCount)return res.status(404).json({success:false,message:"Durum bulunamadı."});
        if(result.rows[0].media_url)await supabase.storage.from(bucketName).remove(["statuses/"+result.rows[0].media_url]);
        res.json({success:true});
    }catch(error){console.error("Status delete:",error);res.status(500).json({success:false,message:"Durum silinemedi."});}
});
router.get("/file/:filename",async(req,res)=>{
    try{
        const filename=String(req.params.filename||"");
        if(!/^[a-f0-9-]{36}\.(jpg|png|webp|gif|mp4|webm|mov)$/i.test(filename))return res.status(400).send("Geçersiz dosya.");
        const result=await pool.query(`SELECT s.media_type FROM statuses s WHERE s.media_url=$1 AND s.expires_at>NOW() AND ($3='admin' OR s.user_id=$2 OR (s.audience_mode='friends' AND EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST($2::uuid,s.user_id) AND f.user_b=GREATEST($2::uuid,s.user_id))) OR (s.audience_mode='selected' AND $2::uuid=ANY(s.audience_user_ids))) LIMIT 1`,[filename,req.user.id,req.user.role]);
        if(!result.rowCount)return res.status(404).send("Durum bulunamadı.");
        const {data,error}=await supabase.storage.from(bucketName).download("statuses/"+filename);
        if(error||!data)return res.status(404).send("Medya bulunamadı.");
        res.setHeader("Content-Type",data.type||"application/octet-stream");res.setHeader("Cache-Control","private, no-store");res.send(Buffer.from(await data.arrayBuffer()));
    }catch(error){console.error("Status media:",error);res.status(500).send("Medya açılamadı.");}
});
module.exports=router;

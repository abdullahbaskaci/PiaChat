const express = require("express");
const multer = require("multer");
const path = require("path");
const crypto = require("crypto");
const pool = require("../config/database");
const auth = require("../middleware/auth");
const { supabase, bucketName } = require("../services/storage");
const router = express.Router();
router.use(auth);
const upload = multer({storage:multer.memoryStorage(),limits:{fileSize:25*1024*1024,files:1},fileFilter:(req,file,cb)=>{
    const allowed={"image/jpeg":".jpg","image/png":".png","image/webp":".webp","image/gif":".gif","video/mp4":".mp4","video/webm":".webm","video/quicktime":".mov"};
    if(!allowed[file.mimetype]) return cb(new Error("Yalnızca fotoğraf veya video yükleyebilirsiniz."));
    cb(null,true);
}});
router.get("/",async(req,res)=>{
    try{
        const result=await pool.query(`
            SELECT s.id,s.user_id,s.text,s.media_url,s.media_type,s.background,s.created_at,
                   u.username,u.full_name,u.avatar_url,
                   EXISTS(SELECT 1 FROM status_views sv WHERE sv.status_id=s.id AND sv.viewer_id=$1) AS viewed,
                   (SELECT COUNT(*)::int FROM status_views sv WHERE sv.status_id=s.id) AS views_count
            FROM statuses s JOIN users u ON u.id=s.user_id
            WHERE s.expires_at>NOW() AND (
                s.user_id=$1 OR EXISTS(
                    SELECT 1 FROM friendships f
                    WHERE f.user_a=LEAST($1::uuid,s.user_id) AND f.user_b=GREATEST($1::uuid,s.user_id)
                )
            )
            ORDER BY s.created_at ASC
        `,[req.user.id]);
        res.json({success:true,statuses:result.rows.map(row=>({...row,user:{id:row.user_id,username:row.username,full_name:row.full_name,avatar_url:row.avatar_url}}))});
    }catch(error){console.error("Status list:",error);res.status(500).json({success:false,message:"Durumlar alınamadı."});}
});
router.post("/",(req,res,next)=>upload.single("file")(req,res,error=>{
    if(error)return res.status(400).json({success:false,message:error.message});next();
}),async(req,res)=>{
    let stored=null;
    try{
        const text=String(req.body.text||"").trim().slice(0,700);
        const background=/^#[0-9a-f]{6}$/i.test(String(req.body.background||""))?req.body.background:"#1f2a44";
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
        const result=await pool.query(`INSERT INTO statuses(user_id,text,media_url,media_type,background) VALUES($1,$2,$3,$4,$5) RETURNING id,user_id,text,media_url,media_type,background,created_at`,[req.user.id,text||null,stored?stored.split("/")[1]:null,mediaType,background]);
        res.status(201).json({success:true,status:result.rows[0]});
    }catch(error){if(stored)await supabase.storage.from(bucketName).remove([stored]).catch(()=>{});console.error("Status create:",error);res.status(500).json({success:false,message:"Durum paylaşılamadı."});}
});
router.post("/:id/view",async(req,res)=>{
    try{
        const allowed=await pool.query(`SELECT 1 FROM statuses s WHERE s.id=$1 AND s.expires_at>NOW() AND (s.user_id=$2 OR EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST($2::uuid,s.user_id) AND f.user_b=GREATEST($2::uuid,s.user_id)))`,[req.params.id,req.user.id]);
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
        const result=await pool.query(`SELECT s.media_type FROM statuses s WHERE s.media_url=$1 AND s.expires_at>NOW() AND (s.user_id=$2 OR EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST($2::uuid,s.user_id) AND f.user_b=GREATEST($2::uuid,s.user_id))) LIMIT 1`,[filename,req.user.id]);
        if(!result.rowCount)return res.status(404).send("Durum bulunamadı.");
        const {data,error}=await supabase.storage.from(bucketName).download("statuses/"+filename);
        if(error||!data)return res.status(404).send("Medya bulunamadı.");
        res.setHeader("Content-Type",data.type||"application/octet-stream");res.setHeader("Cache-Control","private, no-store");res.send(Buffer.from(await data.arrayBuffer()));
    }catch(error){console.error("Status media:",error);res.status(500).send("Medya açılamadı.");}
});
module.exports=router;

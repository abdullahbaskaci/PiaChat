
const express = require("express");
const pool = require("../config/database");
const auth = require("../middleware/auth");

const router = express.Router();

// Kullanicinin yalnizca kendi ekraninda gizledigi sohbet mesajlari.
const callHistorySchemaReady = pool.query(`
    ALTER TABLE calls ADD COLUMN IF NOT EXISTS missed_at TIMESTAMPTZ
`).catch(error => {
    console.error("calls.missed_at sütunu hazırlanamadı:", error);
    throw error;
});

const pinnedConversationSchemaReady = pool.query(`
    ALTER TABLE conversation_members
    ADD COLUMN IF NOT EXISTS pinned_at TIMESTAMPTZ
`).catch(error => {
    console.error("conversation_members.pinned_at sütunu hazırlanamadı:", error);
    throw error;
});

const messageHideSchemaReady = pool.query(`
    CREATE TABLE IF NOT EXISTS conversation_message_hides (
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message_id UUID NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        hidden_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (conversation_id, user_id, message_id)
    )
`).catch(error => {
    console.error("conversation_message_hides tablo hazirlanamadi:", error);
    throw error;
});



router.use(auth);

// Kullanıcı listesi
router.get("/users", async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT id, username, full_name, avatar_url, last_seen_at
            FROM users
            WHERE is_active = TRUE
              AND id <> $1
            ORDER BY full_name
        `, [req.user.id]);

        res.json({ success: true, users: result.rows });
    } catch (error) {
        console.error(error);
        res.status(500).json({
            success: false,
            message: "Kullanıcı listesi alınamadı."
        });
    }
});

// Sohbet listesi
router.get("/", async (req, res) => {
    try {
        await pinnedConversationSchemaReady;
        const result = await pool.query(`
            SELECT
                c.id,
                c.title,
                c.type,
                c.created_by,
                c.created_at,
                cm.pinned_at,

                (
                    SELECT m.content
                    FROM messages m
                    WHERE m.conversation_id = c.id
                      AND m.deleted_at IS NULL
                    ORDER BY m.created_at DESC
                    LIMIT 1
                ) AS last_message,

                (
                    SELECT m.created_at
                    FROM messages m
                    WHERE m.conversation_id = c.id
                      AND m.deleted_at IS NULL
                    ORDER BY m.created_at DESC
                    LIMIT 1
                ) AS last_message_at,

                (
                    SELECT COUNT(*)
                    FROM messages m
                    WHERE m.conversation_id = c.id
                      AND m.sender_id <> $1
                      AND m.deleted_at IS NULL
                      AND NOT EXISTS (
                          SELECT 1
                          FROM message_reads mr
                          WHERE mr.message_id = m.id
                            AND mr.user_id = $1
                      )
                ) AS unread_count,

                (
                    SELECT m.sender_id
                    FROM messages m
                    WHERE m.conversation_id = c.id
                      AND m.deleted_at IS NULL
                    ORDER BY m.created_at DESC
                    LIMIT 1
                ) AS last_message_sender_id,

                (
                    SELECT
                        CASE
                            WHEN lm.id IS NULL THEN FALSE
                            WHEN lm.sender_id <> $1 THEN FALSE
                            ELSE
                                EXISTS (
                                    SELECT 1
                                    FROM conversation_members cm2
                                    WHERE cm2.conversation_id = c.id
                                      AND cm2.left_at IS NULL
                                      AND cm2.user_id <> lm.sender_id
                                )
                                AND NOT EXISTS (
                                    SELECT 1
                                    FROM conversation_members cm2
                                    WHERE cm2.conversation_id = c.id
                                      AND cm2.left_at IS NULL
                                      AND cm2.user_id <> lm.sender_id
                                      AND NOT EXISTS (
                                          SELECT 1
                                          FROM message_reads mr
                                          WHERE mr.message_id = lm.id
                                            AND mr.user_id = cm2.user_id
                                      )
                                )
                        END
                    FROM (
                        SELECT m.id, m.sender_id
                        FROM messages m
                        WHERE m.conversation_id = c.id
                          AND m.deleted_at IS NULL
                        ORDER BY m.created_at DESC
                        LIMIT 1
                    ) lm
                ) AS last_message_read,

                (
                    SELECT json_agg(json_build_object(
                        'id', u.id,
                        'username', u.username,
                        'full_name', u.full_name,
                        'avatar_url', u.avatar_url,
                        'email', u.email,
                        'phone', u.phone,
                        'last_seen_at', u.last_seen_at
                    ))
                    FROM conversation_members cm2
                    JOIN users u ON u.id = cm2.user_id
                    WHERE cm2.conversation_id = c.id
                      AND cm2.left_at IS NULL
                      AND u.id <> $1
                ) AS participants

            FROM conversations c
            JOIN conversation_members cm
              ON cm.conversation_id = c.id

            WHERE cm.user_id = $1
              AND cm.left_at IS NULL
              AND cm.archived_at ${req.query.archived === "true" ? "IS NOT NULL" : "IS NULL"}
              AND cm.deleted_at IS NULL

            ORDER BY cm.pinned_at DESC NULLS LAST,
                     COALESCE(
                        (
                            SELECT MAX(m.created_at)
                            FROM messages m
                            WHERE m.conversation_id = c.id
                        ),
                        c.created_at
                     ) DESC
        `, [req.user.id]);

        console.info("PIACHAT_USER_CONVERSATIONS", JSON.stringify({ role: req.user.role, total: result.rowCount }));
        res.json({
            success: true,
            conversations: result.rows
        });

    } catch (error) {
        console.error(error);
        res.status(500).json({
            success: false,
            message: "Sohbetler alınamadı."
        });
    }
});

// Birebir sohbet başlat
router.post("/direct", async (req, res) => {
    const otherUserId = req.body.user_id;

    if (!otherUserId || otherUserId === req.user.id) {
        return res.status(400).json({
            success: false,
            message: "Geçerli bir kullanıcı seçin."
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        const otherUser = await client.query(`
            SELECT id
            FROM users
            WHERE id = $1
              AND is_active = TRUE
        `, [otherUserId]);

        if (!otherUser.rowCount) {
            await client.query("ROLLBACK");
            return res.status(404).json({
                success: false,
                message: "Kullanıcı bulunamadı."
            });
        }

        const existing = await client.query(`
            SELECT c.id
            FROM conversations c
            WHERE c.type = 'direct'
              AND EXISTS (
                  SELECT 1
                  FROM conversation_members
                  WHERE conversation_id = c.id
                    AND user_id = $1
                    AND left_at IS NULL
              )
              AND EXISTS (
                  SELECT 1
                  FROM conversation_members
                  WHERE conversation_id = c.id
                    AND user_id = $2
                    AND left_at IS NULL
              )
              AND (
                  SELECT COUNT(*)
                  FROM conversation_members
                  WHERE conversation_id = c.id
                    AND left_at IS NULL
              ) = 2
            LIMIT 1
        `, [req.user.id, otherUserId]);

        if (existing.rowCount) {
            const conversationId = existing.rows[0].id;

            await client.query(`
                UPDATE conversation_members
                SET archived_at = NULL,
                    deleted_at = NULL
                WHERE conversation_id = $1
                  AND user_id = $2
                  AND left_at IS NULL
            `, [conversationId, req.user.id]);

            await client.query("COMMIT");
            return res.json({
                success: true,
                conversation_id: conversationId
            });
        }

        const conversation = await client.query(`
            INSERT INTO conversations (type, created_by)
            VALUES ('direct', $1)
            RETURNING id
        `, [req.user.id]);

        const conversationId = conversation.rows[0].id;

        await client.query(`
            INSERT INTO conversation_members (conversation_id, user_id)
            VALUES ($1, $2), ($1, $3)
        `, [conversationId, req.user.id, otherUserId]);

        await client.query("COMMIT");

        res.status(201).json({
            success: true,
            conversation_id: conversationId
        });

    } catch (error) {
        await client.query("ROLLBACK");
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Sohbet oluşturulamadı."
        });
    } finally {
        client.release();
    }
});

// Grup sohbeti oluştur
router.post("/group", async (req, res) => {
    const title = String(req.body.title || "").trim();

    const memberIds = Array.isArray(req.body.user_ids)
        ? [...new Set(req.body.user_ids)]
        : [];

    if (!title || title.length > 150) {
        return res.status(400).json({
            success: false,
            message: "Grup adı 1-150 karakter olmalıdır."
        });
    }

    if (memberIds.length < 1 || memberIds.length > 100) {
        return res.status(400).json({
            success: false,
            message: "En az 1, en fazla 100 kullanıcı seçin."
        });
    }

    const client = await pool.connect();

    try {
        await client.query("BEGIN");

        if (memberIds.includes(req.user.id)) {
            await client.query("ROLLBACK");
            return res.status(400).json({ success: false, message: "Kendinizi tekrar seçemezsiniz." });
        }
        const validUsers = await client.query(`
            SELECT u.id
            FROM users u
            WHERE u.id = ANY($2::uuid[])
              AND u.is_active = TRUE
              AND EXISTS (
                  SELECT 1 FROM friendships f
                  WHERE f.user_a = LEAST($1::uuid, u.id)
                    AND f.user_b = GREATEST($1::uuid, u.id)
              )
              AND NOT EXISTS (
                  SELECT 1 FROM user_blocks b
                  WHERE (b.blocker_id = $1 AND b.blocked_id = u.id)
                     OR (b.blocker_id = u.id AND b.blocked_id = $1)
              )
        `, [req.user.id, memberIds]);

        if (validUsers.rowCount !== memberIds.length) {
            await client.query("ROLLBACK");

            return res.status(400).json({
                success: false,
                message: "Seçilen kullanıcılardan biri geçersiz."
            });
        }

        const conversation = await client.query(`
            INSERT INTO conversations (title, type, created_by)
            VALUES ($1, 'group', $2)
            RETURNING id
        `, [title, req.user.id]);

        const conversationId = conversation.rows[0].id;
        const allMembers = [...new Set([...memberIds, req.user.id])];

        for (const userId of allMembers) {
            await client.query(`
                INSERT INTO conversation_members (conversation_id, user_id)
                VALUES ($1, $2)
            `, [conversationId, userId]);
        }

        await client.query("COMMIT");

        const io = req.app.get("io");
        for (const userId of allMembers) {
            if (String(userId) !== String(req.user.id)) {
                io?.to("user:" + userId).emit("conversation_added", { conversation_id: conversationId });
            }
        }
        res.status(201).json({
            success: true,
            conversation_id: conversationId
        });

    } catch (error) {
        await client.query("ROLLBACK");
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Grup oluşturulamadı."
        });
    } finally {
        client.release();
    }
});

// Sohbetin sesli ve görüntülü arama geçmişi
router.get("/:id/calls", async (req, res) => {
    try {
        await callHistorySchemaReady;
        const membership = await pool.query(`
            SELECT 1 FROM conversation_members
            WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL
            LIMIT 1
        `, [req.params.id, req.user.id]);
        if (!membership.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Bu sohbetin arama geçmişini görme yetkiniz yok."
            });
        }
        const result = await pool.query(`
            SELECT
                c.id AS call_id, c.conversation_id, c.caller_id,
                c.call_type, c.status, c.created_at, c.answered_at,
                c.ended_at, c.duration_seconds, c.missed_at,
                CASE WHEN c.caller_id = $2 THEN 'outgoing' ELSE 'incoming' END AS direction,
                COALESCE(others.other_names, 'Sohbet katılımcısı') AS other_name
            FROM calls c
            JOIN call_participants mine
              ON mine.call_id = c.id AND mine.user_id = $2
            LEFT JOIN LATERAL (
                SELECT string_agg(COALESCE(u.full_name, u.username, 'Kullanıcı'),
                                  ', ' ORDER BY u.full_name) AS other_names
                FROM call_participants cp
                JOIN users u ON u.id = cp.user_id
                WHERE cp.call_id = c.id AND cp.user_id <> $2
            ) others ON TRUE
            WHERE c.conversation_id = $1 AND c.status <> 'ringing'
            ORDER BY c.created_at DESC
            LIMIT 100
        `, [req.params.id, req.user.id]);
        res.json({ success: true, calls: result.rows.reverse() });
    } catch (error) {
        console.error("Arama geçmişi alınamadı:", error);
        res.status(500).json({
            success: false,
            message: "Arama geçmişi alınamadı."
        });
    }
});

// Grup kurucusu aktif bir üyeyi gruptan çıkarabilir.
router.delete("/:id/members/:userId", async (req, res) => {
    const conversationId = req.params.id;
    const targetUserId = req.params.userId;
    if (String(targetUserId) === String(req.user.id)) return res.status(400).json({ success: false, message: "Grup kurucusu kendisini gruptan çıkaramaz." });
    try {
        const access = await pool.query(`SELECT c.type, c.created_by FROM conversations c JOIN conversation_members cm ON cm.conversation_id = c.id AND cm.user_id = $2 AND cm.left_at IS NULL WHERE c.id = $1 LIMIT 1`, [conversationId, targetUserId]);
        if (!access.rowCount) return res.status(404).json({ success: false, message: "Aktif grup üyesi bulunamadı." });
        const group = access.rows[0];
        if (group.type !== "group") return res.status(400).json({ success: false, message: "Bu işlem yalnızca grup sohbetlerinde kullanılabilir." });
        if (String(group.created_by) !== String(req.user.id)) return res.status(403).json({ success: false, message: "Gruptan üye çıkarma yetkisi yalnızca grup kurucusundadır." });
        if (String(targetUserId) === String(group.created_by)) return res.status(400).json({ success: false, message: "Grup kurucusu gruptan çıkarılamaz." });
        const removed = await pool.query(`UPDATE conversation_members SET left_at = NOW(), archived_at = COALESCE(archived_at, NOW()), pinned_at = NULL WHERE conversation_id = $1 AND user_id = $2 AND left_at IS NULL RETURNING user_id`, [conversationId, targetUserId]);
        if (!removed.rowCount) return res.status(404).json({ success: false, message: "Üye zaten gruptan çıkarılmış." });
        const io = req.app.get("io");
        const event = { conversation_id: conversationId, removed_user_id: targetUserId, removed_by: req.user.id };
        io?.to("user:" + targetUserId).emit("conversation_member_removed", event);
        io?.to("conversation:" + conversationId).emit("conversation_member_changed", event);
        res.json({ success: true, removed_user_id: targetUserId });
    } catch (error) {
        console.error("Grup üyesi çıkarma hatası:", error);
        res.status(500).json({ success: false, message: "Grup üyesi çıkarılamadı." });
    }
});
router.post("/:id/members", async (req,res)=>{
 const ids=Array.isArray(req.body.user_ids)?[...new Set(req.body.user_ids.map(String))]:[];
 if(!ids.length||ids.length>100)return res.status(400).json({success:false,message:"1-100 arası arkadaş seçin."});
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const group=await client.query("SELECT type,created_by FROM conversations WHERE id=$1 FOR UPDATE",[req.params.id]);
  if(!group.rowCount||group.rows[0].type!=="group"){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"Grup bulunamadı."});}
  if(String(group.rows[0].created_by)!==String(req.user.id)){await client.query("ROLLBACK");return res.status(403).json({success:false,message:"Yalnızca grup kurucusu katılımcı ekleyebilir."});}
  const count=await client.query("SELECT COUNT(*)::int AS total FROM conversation_members WHERE conversation_id=$1 AND left_at IS NULL",[req.params.id]);
  if(Number(count.rows[0].total)+ids.length>100){await client.query("ROLLBACK");return res.status(400).json({success:false,message:"Bir grupta en fazla 100 katılımcı olabilir."});}
  const valid=await client.query("SELECT u.id FROM users u WHERE u.id=ANY($2::uuid[]) AND u.is_active=TRUE AND EXISTS(SELECT 1 FROM friendships f WHERE f.user_a=LEAST($1::uuid,u.id) AND f.user_b=GREATEST($1::uuid,u.id)) AND NOT EXISTS(SELECT 1 FROM user_blocks b WHERE (b.blocker_id=$1 AND b.blocked_id=u.id) OR (b.blocker_id=u.id AND b.blocked_id=$1))",[req.user.id,ids]);
  if(valid.rowCount!==ids.length){await client.query("ROLLBACK");return res.status(400).json({success:false,message:"Yalnızca arkadaşlarınızı ekleyebilirsiniz."});}
  const exists=await client.query("SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id=ANY($2::uuid[]) AND left_at IS NULL",[req.params.id,ids]);
  if(exists.rowCount){await client.query("ROLLBACK");return res.status(409).json({success:false,message:"Seçilen kişilerden biri zaten grupta."});}
  for(const id of ids)await client.query("INSERT INTO conversation_members(conversation_id,user_id,left_at,archived_at) VALUES($1,$2,NULL,NULL) ON CONFLICT(conversation_id,user_id) DO UPDATE SET left_at=NULL,archived_at=NULL",[req.params.id,id]);
  const added=await client.query("SELECT id,username,full_name,avatar_url,email,phone,last_seen_at FROM users WHERE id=ANY($1::uuid[])",[ids]);
  await client.query("COMMIT");
  const io=req.app.get("io");for(const user of added.rows){io?.to("user:"+user.id).emit("conversation_added",{conversation_id:req.params.id});io?.to("conversation:"+req.params.id).emit("conversation_member_added",{conversation_id:req.params.id,user});}
  res.status(201).json({success:true,users:added.rows});
 }catch(error){await client.query("ROLLBACK");console.error(error);res.status(500).json({success:false,message:"Katılımcılar eklenemedi."});}finally{client.release();}
});

router.patch("/:id/group",async(req,res)=>{
 const title=String(req.body.title||"").trim();if(!title||title.length>150)return res.status(400).json({success:false,message:"Grup adı 1-150 karakter olmalıdır."});
 try{const result=await pool.query("UPDATE conversations SET title=$1 WHERE id=$2 AND type=$3 AND created_by=$4 RETURNING id,title",[title,req.params.id,"group",req.user.id]);if(!result.rowCount)return res.status(403).json({success:false,message:"Grup bulunamadı veya yetkiniz yok."});req.app.get("io")?.to("conversation:"+req.params.id).emit("conversation_group_updated",{conversation_id:req.params.id,title});res.json({success:true,title});}
 catch(error){console.error(error);res.status(500).json({success:false,message:"Grup adı güncellenemedi."});}
});

router.post("/:id/transfer/:userId",async(req,res)=>{
 const target=req.params.userId;if(String(target)===String(req.user.id))return res.status(400).json({success:false,message:"Zaten grup yöneticisisiniz."});
 const client=await pool.connect();
 try{
  await client.query("BEGIN");
  const group=await client.query("SELECT type,created_by FROM conversations WHERE id=$1 FOR UPDATE",[req.params.id]);
  if(!group.rowCount||group.rows[0].type!=="group"){await client.query("ROLLBACK");return res.status(404).json({success:false,message:"Grup bulunamadı."});}
  if(String(group.rows[0].created_by)!==String(req.user.id)){await client.query("ROLLBACK");return res.status(403).json({success:false,message:"Yalnızca grup kurucusu yönetimi devredebilir."});}
  const member=await client.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL",[req.params.id,target]);
  if(!member.rowCount){await client.query("ROLLBACK");return res.status(400).json({success:false,message:"Yönetim yalnızca aktif bir grup üyesine devredilebilir."});}
  await client.query("UPDATE conversations SET created_by=$1 WHERE id=$2",[target,req.params.id]);await client.query("COMMIT");
  req.app.get("io")?.to("conversation:"+req.params.id).emit("conversation_group_updated",{conversation_id:req.params.id,created_by:target});res.json({success:true,created_by:target});
 }catch(error){await client.query("ROLLBACK");console.error(error);res.status(500).json({success:false,message:"Grup yöneticisi değiştirilemedi."});}finally{client.release();}
});

router.post("/:id/leave",async(req,res)=>{
 try{const group=await pool.query("SELECT type,created_by FROM conversations WHERE id=$1",[req.params.id]);if(!group.rowCount||group.rows[0].type!=="group")return res.status(404).json({success:false,message:"Grup bulunamadı."});if(String(group.rows[0].created_by)===String(req.user.id))return res.status(400).json({success:false,message:"Grup kurucusu ayrılmadan önce sahipliği devretmelidir."});const result=await pool.query("UPDATE conversation_members SET left_at=NOW(),archived_at=COALESCE(archived_at,NOW()),pinned_at=NULL WHERE conversation_id=$1 AND user_id=$2 AND left_at IS NULL RETURNING user_id",[req.params.id,req.user.id]);if(!result.rowCount)return res.status(404).json({success:false,message:"Bu grubun aktif üyesi değilsiniz."});req.app.get("io")?.to("conversation:"+req.params.id).emit("conversation_member_changed",{conversation_id:req.params.id,removed_user_id:req.user.id,removed_by:req.user.id});res.json({success:true});}
 catch(error){console.error(error);res.status(500).json({success:false,message:"Gruptan ayrılınamadı."});}
});

// Sohbet mesaj geçmişi
router.get("/:id/messages", async (req, res) => {
    try {
        await messageHideSchemaReady;
        const membership = await pool.query(`
            SELECT 1
            FROM conversation_members
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
        `, [req.params.id, req.user.id]);

        if (!membership.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Bu sohbeti görüntüleme yetkiniz yok."
            });
        }

        const result = await pool.query(`
            SELECT
                m.id,
                m.sender_id,
                u.full_name AS sender_name,
                m.message_type,
m.content,
m.attachment_url,
m.attachment_name,
m.attachment_size,
m.created_at,
m.is_edited,

                CASE
                    WHEN m.sender_id = $2 THEN
                        EXISTS (
                            SELECT 1
                            FROM conversation_members cm2
                            WHERE cm2.conversation_id = m.conversation_id
                              AND cm2.left_at IS NULL
                              AND cm2.user_id <> m.sender_id
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM conversation_members cm2
                            WHERE cm2.conversation_id = m.conversation_id
                              AND cm2.left_at IS NULL
                              AND cm2.user_id <> m.sender_id
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM message_reads mr
                                  WHERE mr.message_id = m.id
                                    AND mr.user_id = cm2.user_id
                              )
                        )
                    ELSE FALSE
                END AS is_read

            FROM messages m
            JOIN users u ON u.id = m.sender_id

            WHERE m.conversation_id = $1
              AND m.deleted_at IS NULL
              AND NOT EXISTS (
                  SELECT 1 FROM conversation_message_hides h
                  WHERE h.message_id = m.id
                    AND h.conversation_id = m.conversation_id
                    AND h.user_id = $2
              )

            ORDER BY m.created_at DESC
            LIMIT 100
        `, [req.params.id, req.user.id]);

        res.json({
            success: true,
            messages: result.rows.reverse()
        });

    } catch (error) {
        console.error(error);

        res.status(500).json({
            success: false,
            message: "Mesaj geçmişi alınamadı."
        });
    }
});



// SOHBETTE PAYLASILAN TUM MEDYALAR
router.get("/:id/media", async (req, res) => {
    try {
        await messageHideSchemaReady;
        const membership = await pool.query(`
            SELECT 1
            FROM conversation_members
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
            LIMIT 1
        `, [req.params.id, req.user.id]);

        if (!membership.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Bu sohbetin üyesi değilsiniz."
            });
        }

        const result = await pool.query(`
            SELECT
                m.id,
                m.sender_id,
                u.full_name AS sender_name,
                m.message_type,
                m.content,
                m.attachment_url,
                m.attachment_name,
                m.attachment_size,
                m.created_at
            FROM messages m
            JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = $1
              AND m.deleted_at IS NULL
              AND NOT EXISTS (
                  SELECT 1 FROM conversation_message_hides h
                  WHERE h.message_id = m.id
                    AND h.conversation_id = m.conversation_id
                    AND h.user_id = $2
              )
              AND (
                    (
                        m.attachment_url IS NOT NULL
                        AND m.attachment_url <> ''
                    )
                    OR (
                        m.message_type = 'text'
                        AND m.content ~* 'https?://'
                    )
              )
            ORDER BY m.created_at DESC
        `, [req.params.id, req.user.id]);

        res.json({
            success: true,
            items: result.rows
        });

    } catch (error) {
        console.error("Sohbet medyaları alınamadı:", error);
        res.status(500).json({
            success: false,
            message: "Sohbet medyaları alınamadı."
        });
    }
});

// MESAJ DUZENLEME
router.put("/:id/messages/:messageId", async (req, res) => {
    try {
        const content = String(req.body.content || "").trim();

        if (!content || content.length > 5000) {
            return res.status(400).json({
                success: false,
                message: "Mesaj 1-5000 karakter olmalidir."
            });
        }

        const result = await pool.query(`
            UPDATE messages m
            SET content = $1,
                is_edited = TRUE,
                updated_at = NOW()
            WHERE m.id = $2
              AND m.conversation_id = $3
              AND m.sender_id = $4
              AND m.message_type = 'text'
              AND m.deleted_at IS NULL
              AND EXISTS (
                  SELECT 1
                  FROM conversation_members cm
                  WHERE cm.conversation_id = m.conversation_id
                    AND cm.user_id = $4
                    AND cm.left_at IS NULL
              )
            RETURNING m.*
        `, [content, req.params.messageId, req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Mesaj bulunamadi veya duzenleme yetkiniz yok."
            });
        }

        const io = req.app.get("io");
        if (io) {
            io.to("conversation:" + req.params.id)
                .emit("message_updated", result.rows[0]);
        }

        res.json({ success: true, message: result.rows[0] });

    } catch (error) {
        console.error("Mesaj duzenleme hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Mesaj duzenlenemedi."
        });
    }
});

// MESAJI HERKESTEN SILME
router.delete("/:id/messages/:messageId", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE messages m
            SET deleted_at = NOW(),
                updated_at = NOW()
            WHERE m.id = $1
              AND m.conversation_id = $2
              AND m.sender_id = $3
              AND m.deleted_at IS NULL
              AND EXISTS (
                  SELECT 1
                  FROM conversation_members cm
                  WHERE cm.conversation_id = m.conversation_id
                    AND cm.user_id = $3
                    AND cm.left_at IS NULL
              )
            RETURNING m.id, m.conversation_id, m.deleted_at
        `, [req.params.messageId, req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Mesaj bulunamadi veya silme yetkiniz yok."
            });
        }

        const deleted = result.rows[0];
        const io = req.app.get("io");

        if (io) {
            io.to("conversation:" + req.params.id)
                .emit("message_deleted", deleted);
        }

        res.json({ success: true, message: deleted });

    } catch (error) {
        console.error("Mesaj silme hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Mesaj silinemedi."
        });
    }
});

// SOHBET ICINDE MESAJ ARAMA
router.get("/:id/search", async (req, res) => {
    try {
        await messageHideSchemaReady;
        const query = String(req.query.q || "").trim();

        if (query.length < 2 || query.length > 100) {
            return res.status(400).json({
                success: false,
                message: "Arama en az 2, en fazla 100 karakter olmalidir."
            });
        }

        const membership = await pool.query(`
            SELECT 1
            FROM conversation_members
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
        `, [req.params.id, req.user.id]);

        if (!membership.rowCount) {
            return res.status(403).json({
                success: false,
                message: "Bu sohbeti arama yetkiniz yok."
            });
        }

        const result = await pool.query(`
            SELECT
                m.id,
                m.sender_id,
                u.full_name AS sender_name,
                m.message_type,
                m.content,
                m.created_at
            FROM messages m
            JOIN users u ON u.id = m.sender_id
            WHERE m.conversation_id = $1
              AND m.deleted_at IS NULL
              AND NOT EXISTS (
                  SELECT 1 FROM conversation_message_hides h
                  WHERE h.message_id = m.id
                    AND h.conversation_id = m.conversation_id
                    AND h.user_id = $3
              )
              AND m.content ILIKE $2
            ORDER BY m.created_at DESC
            LIMIT 50
        `, [req.params.id, "%" + query + "%", req.user.id]);

        res.json({
            success: true,
            messages: result.rows
        });

    } catch (error) {
        console.error("Mesaj arama hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Mesajlar aranirken hata olustu."
        });
    }
});

// SOHBETI YALNIZCA BU KULLANICININ EKRANINDA TEMIZLE
router.post("/:id/clear", async (req, res) => {
    try {
        await messageHideSchemaReady;
        const membership = await pool.query(`
            SELECT 1
            FROM conversation_members
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
              AND deleted_at IS NULL
            LIMIT 1
        `, [req.params.id, req.user.id]);

        if (!membership.rowCount) {
            return res.status(404).json({ success: false, message: "Sohbet bulunamadi." });
        }

        const result = await pool.query(`
            INSERT INTO conversation_message_hides (conversation_id, user_id, message_id)
            SELECT m.conversation_id, $2, m.id
            FROM messages m
            WHERE m.conversation_id = $1
              AND m.deleted_at IS NULL
            ON CONFLICT (conversation_id, user_id, message_id) DO NOTHING
        `, [req.params.id, req.user.id]);

        res.json({ success: true, hidden_count: result.rowCount });
    } catch (error) {
        console.error("Kisisel sohbet temizleme hatasi:", error);
        res.status(500).json({ success: false, message: "Sohbet temizlenemedi." });
    }
});

// Sohbeti yalnizca bu kullanicinin listesinde sabitle / sabitlemeyi kaldir
router.post("/:id/pin", async (req, res) => {
    try {
        await pinnedConversationSchemaReady;
        const pinned = req.body?.pinned === true;
        const result = await pool.query(`
            UPDATE conversation_members
            SET pinned_at = CASE WHEN $3 THEN NOW() ELSE NULL END
            WHERE conversation_id = $1 AND user_id = $2
              AND left_at IS NULL AND archived_at IS NULL AND deleted_at IS NULL
            RETURNING pinned_at
        `, [req.params.id, req.user.id, pinned]);
        if (!result.rowCount) return res.status(404).json({ success: false, message: "Sohbet bulunamadi." });
        res.json({ success: true, pinned: !!result.rows[0].pinned_at, pinned_at: result.rows[0].pinned_at });
    } catch (error) {
        console.error("Sohbet sabitleme hatasi:", error);
        res.status(500).json({ success: false, message: "Sohbet sabitlenemedi." });
    }
});

// SOHBETI KISISEL OLARAK ARSIVLE
router.post("/:id/archive", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE conversation_members
            SET archived_at = NOW()
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
              AND deleted_at IS NULL
            RETURNING conversation_id
        `, [req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Sohbet bulunamadi."
            });
        }

        res.json({ success: true });
    } catch (error) {
        console.error("Sohbet arsivleme hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Sohbet arsivlenemedi."
        });
    }
});

// SOHBETI ARSIVDEN CIKAR
router.post("/:id/unarchive", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE conversation_members
            SET archived_at = NULL
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
              AND deleted_at IS NULL
            RETURNING conversation_id
        `, [req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Sohbet bulunamadi."
            });
        }

        res.json({ success: true });
    } catch (error) {
        console.error("Arsivden cikarma hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Sohbet arsivden cikarilamadi."
        });
    }
});

// SOHBETI YALNIZCA KULLANICININ LISTESINDEN SIL
router.delete("/:id", async (req, res) => {
    try {
        const result = await pool.query(`
            UPDATE conversation_members
            SET deleted_at = NOW(),
                archived_at = NULL
            WHERE conversation_id = $1
              AND user_id = $2
              AND left_at IS NULL
              AND deleted_at IS NULL
            RETURNING conversation_id
        `, [req.params.id, req.user.id]);

        if (!result.rowCount) {
            return res.status(404).json({
                success: false,
                message: "Sohbet bulunamadi."
            });
        }

        res.json({ success: true });
    } catch (error) {
        console.error("Kisisel sohbet silme hatasi:", error);
        res.status(500).json({
            success: false,
            message: "Sohbet silinemedi."
        });
    }
});

module.exports = router;

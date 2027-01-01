
const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const pool = require("../config/database");
const { sendPushNotification } = require("./push");

const onlineUsers = new Map();
const callSchemaReady = pool.query(`
    ALTER TABLE calls ADD COLUMN IF NOT EXISTS missed_at TIMESTAMPTZ
`).catch(error => {
    console.error("Arama geçmişi şeması hazırlanamadı:", error);
    throw error;
});

function getCookie(header, name) {
    if (!header) return null;

    const item = header.split(";").find(part =>
        part.trim().startsWith(name + "=")
    );

    return item
        ? decodeURIComponent(
            item.trim().substring(name.length + 1)
        )
        : null;
}

module.exports = function initializeSocket(server) {
    const io = new Server(server, {
        cors: false,
        maxHttpBufferSize: 1e6
    });

    // Cevaplanmayan aramaları sunucu tarafında 60 saniyede sonlandır.
    const expireUnansweredCalls = async () => {
        try {
            await callSchemaReady;
            const expired = await pool.query(`
                UPDATE calls
                SET status = 'rejected',
                    missed_at = NOW(),
                    ended_at = NOW(),
                    duration_seconds = 0
                WHERE status = 'ringing'
                  AND created_at <= NOW() - INTERVAL '60 seconds'
                RETURNING id, conversation_id
            `);
            for (const call of expired.rows) {
                const participants = await pool.query(`
                    SELECT user_id FROM call_participants WHERE call_id = $1
                `, [call.id]);
                await pool.query(`
                    UPDATE call_participants
                    SET left_at = COALESCE(left_at, NOW())
                    WHERE call_id = $1
                `, [call.id]);
                for (const participant of participants.rows) {
                    io.to("user:" + participant.user_id).emit("call_ended", {
                        call_id: call.id,
                        conversation_id: call.conversation_id,
                        reason: "no_answer"
                    });
                }
            }
        } catch (error) {
            console.error("Cevapsız arama zaman aşımı hatası:", error);
        }
    };
    const callExpiryInterval = setInterval(expireUnansweredCalls, 1000);
    callExpiryInterval.unref?.();

    // Socket oturum doğrulama
    io.use(async (socket, next) => {
        try {
            const token = getCookie(
                socket.handshake.headers.cookie,
                "piachat_session"
            );

            if (!token) {
                return next(new Error("Oturum bulunamadı."));
            }

            const decoded = jwt.verify(
                token,
                process.env.JWT_SECRET
            );

            const tokenHash = crypto
                .createHash("sha256")
                .update(token)
                .digest("hex");

            const result = await pool.query(`
                SELECT u.id, u.username, u.full_name, u.role
                FROM user_sessions s
                JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = $1
                  AND s.user_id = $2
                  AND s.revoked_at IS NULL
                  AND s.expires_at > NOW()
                  AND u.is_active = TRUE
            `, [tokenHash, decoded.sub]);

            if (!result.rowCount) {
                return next(new Error("Oturum geçersiz."));
            }

            socket.user = result.rows[0];
            next();

        } catch (error) {
            next(new Error("Kimlik doğrulaması başarısız."));
        }
    });

    io.on("connection", async (socket) => {
        await callSchemaReady;
        const userId = socket.user.id;

        const firstConnection = !onlineUsers.has(userId);

        if (!onlineUsers.has(userId)) {
            onlineUsers.set(userId, new Set());
        }

        onlineUsers.get(userId).add(socket.id);

        socket.join("user:" + userId);

        if (firstConnection) {
            io.emit("user_online", {
                user_id: userId
            });
        }

        socket.emit("online_users", {
            user_ids: [...onlineUsers.keys()]
        });

        // Sohbete katıl
        socket.on("join_conversation", async (conversationId, callback) => {
            try {
                const result = await pool.query(`
                    SELECT 1
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND user_id = $2
                      AND left_at IS NULL
                `, [conversationId, userId]);

                if (!result.rowCount) {
                    return callback?.({
                        success: false,
                        message: "Bu sohbetin üyesi değilsiniz."
                    });
                }

                socket.join("conversation:" + conversationId);

                callback?.({
                    success: true
                });

            } catch (error) {
                console.error("Sohbete katılma hatası:", error);

                callback?.({
                    success: false,
                    message: "Sohbete katılınamadı."
                });
            }
        });

        // Mesaj gönder
        socket.on("send_message", async (payload, callback) => {
            try {
                const conversationId = payload?.conversation_id;

                const content =
                    typeof payload?.content === "string"
                        ? payload.content.trim()
                        : "";

                if (
                    !conversationId ||
                    !content ||
                    content.length > 5000
                ) {
                    return callback?.({
                        success: false,
                        message: "Mesaj boş olamaz ve 5000 karakteri geçemez."
                    });
                }

                const membership = await pool.query(`
                    SELECT 1
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND user_id = $2
                      AND left_at IS NULL
                `, [conversationId, userId]);

                if (!membership.rowCount) {
                    return callback?.({
                        success: false,
                        message: "Bu sohbete mesaj gönderme yetkiniz yok."
                    });
                }

                const result = await pool.query(`
                    INSERT INTO messages
                        (conversation_id, sender_id, message_type, content)
                    VALUES ($1, $2, 'text', $3)
                    RETURNING id, conversation_id, sender_id,
                              message_type, content, created_at
                `, [conversationId, userId, content]);

                const message = {
                    ...result.rows[0],
                    sender_name: socket.user.full_name
                };

                await pool.query(`
                    UPDATE conversations
                    SET updated_at = NOW()
                    WHERE id = $1
                `, [conversationId]);

                const members = await pool.query(`
                    SELECT user_id
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND left_at IS NULL
                `, [conversationId]);

                for (const member of members.rows) {
                    // Mesajı gönderenin diğer açık cihazları dahil tüm oturumlara ilet.
                    io.to("user:" + member.user_id)
                        .emit("new_message", message);

                    // Push bildirimi yalnızca diğer katılımcılara gönderilir.
                    if (String(member.user_id) === String(userId)) continue;

                    sendPushNotification(member.user_id, {
                        title: socket.user.full_name || socket.user.username || "PiaChat",
                        body: "Yeni bir mesajınız var.",
                        type: "message",
                        url: "/chat.html",
                        tag: "piachat-message-" + conversationId
                    }).catch(error => {
                        console.error("Mesaj push hatası:", error.message);
                    });
                }

                callback?.({
                    success: true,
                    message
                });

            } catch (error) {
                console.error("Mesaj gönderme hatası:", error);

                callback?.({
                    success: false,
                    message: "Mesaj gönderilemedi."
                });
            }
        });

        // Mesajı okundu olarak işaretle
        socket.on("mark_read", async (payload, callback) => {
            try {
                const messageId = payload?.message_id;

                if (!messageId) {
                    return callback?.({
                        success: false
                    });
                }

                const result = await pool.query(`
                    SELECT m.conversation_id
                    FROM messages m
                    JOIN conversation_members cm
                      ON cm.conversation_id = m.conversation_id
                    WHERE m.id = $1
                      AND cm.user_id = $2
                      AND cm.left_at IS NULL
                      AND m.sender_id <> $2
                `, [messageId, userId]);

                if (!result.rowCount) {
                    return callback?.({
                        success: false
                    });
                }

                const conversationId =
                    result.rows[0].conversation_id;

                const readResult = await pool.query(`
                    INSERT INTO message_reads (
                        message_id,
                        user_id,
                        read_at
                    )
                    VALUES ($1, $2, NOW())
                    ON CONFLICT (message_id, user_id)
                    DO NOTHING
                    RETURNING message_id
                `, [messageId, userId]);

                await pool.query(`
                    UPDATE conversation_members
                    SET last_read_at = NOW()
                    WHERE conversation_id = $1
                      AND user_id = $2
                `, [conversationId, userId]);

                if (readResult.rowCount) {
                    io.to("conversation:" + conversationId)
                        .emit("message_read", {
                            message_id: messageId,
                            user_id: userId,
                            read_at: new Date()
                        });
                }

                callback?.({
                    success: true
                });

            } catch (error) {
                console.error("Okundu bilgisi hatası:", error);

                callback?.({
                    success: false
                });
            }
        });

        // Bağlantı kesildi
        // Yaziyor bilgisini gonder
        socket.on("typing_start", async (payload) => {
            try {
                const conversationId = payload?.conversation_id;
                if (!conversationId) return;

                const membership = await pool.query(`
                    SELECT 1
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND user_id = $2
                      AND left_at IS NULL
                `, [conversationId, userId]);

                if (membership.rowCount) {
                    socket.to("conversation:" + conversationId).emit("typing", {
                        conversation_id: conversationId,
                        user_id: userId,
                        is_typing: true
                    });
                }
            } catch (error) {
                console.error("Yaziyor bilgisi hatasi:", error);
            }
        });

        // Yazmayi durdurdu bilgisini gonder
        socket.on("typing_stop", async (payload) => {
            try {
                const conversationId = payload?.conversation_id;
                if (!conversationId) return;

                const membership = await pool.query(`
                    SELECT 1
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND user_id = $2
                      AND left_at IS NULL
                `, [conversationId, userId]);

                if (membership.rowCount) {
                    socket.to("conversation:" + conversationId).emit("typing", {
                        conversation_id: conversationId,
                        user_id: userId,
                        is_typing: false
                    });
                }
            } catch (error) {
                console.error("Yazmayi durdurma hatasi:", error);
            }
        });
        // SESLI VE GORUNTULU ARAMA SISTEMI

        socket.on("restore_incoming_call", async (payload) => {
    try {
        const requestedCallId = payload?.call_id;
        if (!requestedCallId) return;

        const result = await pool.query(`
            SELECT c.id AS call_id,
                   c.conversation_id,
                   c.caller_id,
                   c.call_type,
                   COALESCE(u.full_name, u.username, 'PiaChat kullanicisi') AS caller_name
            FROM calls c
            JOIN call_participants cp ON cp.call_id = c.id
            JOIN users u ON u.id = c.caller_id
            WHERE cp.user_id = $1
              AND cp.left_at IS NULL
              AND c.status = 'ringing'
              AND c.id = $2
              AND c.caller_id <> $1
            LIMIT 1
        `, [userId, requestedCallId]);

        if (result.rowCount) {
            socket.emit("call_incoming", result.rows[0]);
        }
    } catch (error) {
        console.error("Bekleyen arama geri yukleme hatasi:", error);
    }
});
        // auto_restore_incoming_call_v2
        // Kullanıcı uygulamaya bağlandığında bekleyen gelen aramayı otomatik bul.
        try {
            const pendingCall = await pool.query(`
                SELECT c.id AS call_id,
                       c.conversation_id,
                       c.caller_id,
                       c.call_type,
                       COALESCE(u.full_name, u.username, 'PiaChat kullanıcısı') AS caller_name
                FROM calls c
                JOIN call_participants cp ON cp.call_id = c.id
                JOIN users u ON u.id = c.caller_id
                WHERE cp.user_id = $1
                  AND cp.left_at IS NULL
                  AND c.status = 'ringing'
                  AND c.caller_id <> $1
                ORDER BY c.created_at DESC
                LIMIT 1
            `, [userId]);

            if (pendingCall.rowCount) {
                socket.emit("call_incoming", pendingCall.rows[0]);
            }
        } catch (error) {
            console.error("Otomatik gelen arama geri yükleme hatası:", error);
        }
        socket.on("call_start", async (payload, callback) => {
            try {
                await callSchemaReady;
                const conversationId = payload?.conversation_id;
                const callType = payload?.call_type;

                if (!conversationId || !["audio", "video"].includes(callType)) {
                    throw new Error("Gecersiz arama bilgisi.");
                }

                const membership = await pool.query(`
                    SELECT 1
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND user_id = $2
                      AND left_at IS NULL
                `, [conversationId, userId]);

                if (!membership.rowCount) {
                    throw new Error("Bu sohbet icin arama yetkiniz yok.");
                }

                const activeCall = await pool.query(`
                    SELECT id
                    FROM calls
                    WHERE conversation_id = $1
                      AND status IN ('ringing', 'answered')
                    LIMIT 1
                `, [conversationId]);

                if (activeCall.rowCount) {
                    throw new Error("Bu sohbette zaten aktif bir arama var.");
                }

                const members = await pool.query(`
                    SELECT user_id
                    FROM conversation_members
                    WHERE conversation_id = $1
                      AND left_at IS NULL
                `, [conversationId]);

                if (members.rowCount < 2) {
                    throw new Error("Arama icin en az iki katilimci gerekli.");
                }

                const callId = crypto.randomUUID();

                await pool.query(`
                    INSERT INTO calls
                        (id, conversation_id, caller_id, call_type,
                         status, started_at, created_at)
                    VALUES ($1, $2, $3, $4, 'ringing', NOW(), NOW())
                `, [callId, conversationId, userId, callType]);

                for (const member of members.rows) {
                    await pool.query(`
                        INSERT INTO call_participants
                            (id, call_id, user_id, joined_at)
                        VALUES ($1, $2, $3, $4)
                    `, [
                        crypto.randomUUID(),
                        callId,
                        member.user_id,
                        member.user_id === userId ? new Date() : null
                    ]);
                }

                socket.join("call:" + callId);

                for (const member of members.rows) {
                    if (member.user_id === userId) continue;

                    const callData = {
                        call_id: callId,
                        conversation_id: conversationId,
                        caller_id: userId,
                        caller_name: socket.user.full_name || socket.user.username,
                        call_type: callType
                    };

                    // Uygulama açıksa Socket.IO arama ekranını açar;
                    // arka plandaysa veya kapalıysa Service Worker bildirimi gösterir.
                    io.to("user:" + member.user_id).emit("call_incoming", callData);

                    sendPushNotification(member.user_id, {
                        title: callData.caller_name || "PiaChat",
                        body: callType === "video"
                            ? "Sizi görüntülü arıyor..."
                            : "Sizi sesli arıyor...",
                        type: "call",
                        call_id: callId,
                        conversation_id: conversationId,
                        url: "/chat.html",
                        tag: "piachat-call-" + callId
                    }).catch(error => {
                        console.error("Gelen arama push hatası:", error.message);
                    });
                }

                if (typeof callback === "function") {
                    callback({ success: true, call_id: callId });
                }
            } catch (error) {
                console.error("Arama baslatma hatasi:", error);
                if (typeof callback === "function") {
                    callback({ success: false, message: error.message });
                }
            }
        });

        socket.on("call_accept", async (payload, callback) => {
            try {
                const callId = payload?.call_id;

                const result = await pool.query(`
                    SELECT c.id, c.status, cp.user_id
                    FROM calls c
                    JOIN call_participants cp ON cp.call_id = c.id
                    WHERE c.id = $1
                      AND cp.user_id = $2
                      AND cp.left_at IS NULL
                      AND c.status IN ('ringing', 'answered')
                `, [callId, userId]);

                if (!result.rowCount) {
                    throw new Error("Arama bulunamadi veya artik aktif degil.");
                }

                const acceptedCall = await pool.query(`
                    UPDATE calls
                    SET status = 'answered',
                        answered_at = COALESCE(answered_at, NOW())
                    WHERE id = $1
                      AND status IN ('ringing', 'answered')
                      AND (status = 'answered'
                           OR created_at > NOW() - INTERVAL '60 seconds')
                    RETURNING id
                `, [callId]);
                if (!acceptedCall.rowCount) {
                    throw new Error("Aramanın 60 saniyelik süresi doldu.");
                }

                await pool.query(`
                    UPDATE call_participants
                    SET joined_at = COALESCE(joined_at, NOW())
                    WHERE call_id = $1 AND user_id = $2
                `, [callId, userId]);

                const participantsResult = await pool.query(`
                    SELECT cp.user_id, u.username, u.full_name
                    FROM call_participants cp
                    JOIN users u ON u.id = cp.user_id
                    WHERE cp.call_id = $1
                      AND cp.user_id <> $2
                      AND cp.joined_at IS NOT NULL
                      AND cp.left_at IS NULL
                `, [callId, userId]);

                socket.join("call:" + callId);

                socket.to("call:" + callId).emit("call_participant_joined", {
                    call_id: callId,
                    user_id: userId,
                    username: socket.user.username,
                    full_name: socket.user.full_name
                });

                if (typeof callback === "function") {
                    callback({
                        success: true,
                        call_id: callId,
                        participants: participantsResult.rows
                    });
                }
            } catch (error) {
                console.error("Arama kabul hatasi:", error);
                if (typeof callback === "function") {
                    callback({ success: false, message: error.message });
                }
            }
        });

        const handleCallDecline = async (payload, callback, busy) => {
            try {
                const callId = payload?.call_id;

                const result = await pool.query(`
                    SELECT c.id, c.conversation_id, cv.type
                    FROM calls c
                    JOIN conversations cv ON cv.id = c.conversation_id
                    JOIN call_participants cp ON cp.call_id = c.id
                    WHERE c.id = $1
                      AND cp.user_id = $2
                      AND cp.left_at IS NULL
                      AND c.status IN ('ringing', 'answered')
                `, [callId, userId]);

                if (!result.rowCount) {
                    throw new Error("Arama bulunamadi.");
                }

                const call = result.rows[0];

                await pool.query(`
                    UPDATE call_participants
                    SET left_at = NOW()
                    WHERE call_id = $1 AND user_id = $2
                `, [callId, userId]);

                if (call.type !== "group") {
                    await pool.query(`
                        UPDATE calls
                        SET status = 'rejected', ended_at = NOW()
                        WHERE id = $1 AND status IN ('ringing', 'answered')
                    `, [callId]);

                    await pool.query(`
                        UPDATE call_participants
                        SET left_at = COALESCE(left_at, NOW())
                        WHERE call_id = $1
                    `, [callId]);
                }

                io.to("call:" + callId).emit("call_participant_rejected", {
                    call_id: callId,
                    user_id: userId,
                    busy: !!busy
                });

                if (call.type !== "group") {
                    const participants = await pool.query(`
                        SELECT user_id FROM call_participants WHERE call_id = $1
                    `, [callId]);
                    for (const participant of participants.rows) {
                        io.to("user:" + participant.user_id).emit("call_ended", {
                            call_id: callId,
                            conversation_id: call.conversation_id,
                            reason: busy ? "busy" : "rejected"
                        });
                    }
                }

                if (typeof callback === "function") {
                    callback({ success: true });
                }
            } catch (error) {
                console.error("Arama reddetme hatasi:", error);
                if (typeof callback === "function") {
                    callback({ success: false, message: error.message });
                }
            }
        };

        socket.on("call_reject", (payload, callback) => {
            handleCallDecline(payload, callback, false);
        });

        socket.on("call_busy", (payload, callback) => {
            handleCallDecline(payload, callback, true);
        });

        socket.on("call_end", async (payload, callback) => {
            try {
                const callId = payload?.call_id;

                const result = await pool.query(`
                    SELECT c.id, c.conversation_id
                    FROM calls c
                    JOIN call_participants cp ON cp.call_id = c.id
                    WHERE c.id = $1
                      AND cp.user_id = $2
                      AND cp.left_at IS NULL
                      AND c.status IN ('ringing', 'answered')
                `, [callId, userId]);

                if (!result.rowCount) {
                    throw new Error("Aktif arama bulunamadi.");
                }

                await pool.query(`
                    UPDATE calls
                    SET status = 'ended',
                        ended_at = NOW(),
                        duration_seconds = CASE
                            WHEN answered_at IS NOT NULL
                            THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - answered_at))::integer)
                            ELSE 0
                        END
                    WHERE id = $1
                `, [callId]);

                const participants = await pool.query(`
                    SELECT user_id
                    FROM call_participants
                    WHERE call_id = $1
                `, [callId]);

                await pool.query(`
                    UPDATE call_participants
                    SET left_at = COALESCE(left_at, NOW())
                    WHERE call_id = $1
                `, [callId]);

                for (const participant of participants.rows) {
                    io.to("user:" + participant.user_id).emit("call_ended", {
                        call_id: callId,
                        conversation_id: result.rows[0].conversation_id,
                        ended_by: userId,
                        reason: "ended"
                    });
                }

                if (typeof callback === "function") {
                    callback({ success: true });
                }
            } catch (error) {
                console.error("Arama bitirme hatasi:", error);
                if (typeof callback === "function") {
                    callback({ success: false, message: error.message });
                }
            }
        });

        const relayCallSignal = async (eventName, payload) => {
            try {
                const callId = payload?.call_id;
                const toUserId = payload?.to_user_id;

                if (!callId || !toUserId || !payload.signal) return;

                const authorization = await pool.query(`
                    SELECT 1
                    FROM call_participants sender
                    JOIN call_participants receiver
                      ON receiver.call_id = sender.call_id
                    JOIN calls c ON c.id = sender.call_id
                    WHERE sender.call_id = $1
                      AND sender.user_id = $2
                      AND receiver.user_id = $3
                      AND sender.joined_at IS NOT NULL
                      AND receiver.joined_at IS NOT NULL
                      AND sender.left_at IS NULL
                      AND receiver.left_at IS NULL
                      AND c.status = 'answered'
                `, [callId, userId, toUserId]);

                if (!authorization.rowCount) return;

                socket.to("user:" + toUserId).emit(eventName, {
                    call_id: callId,
                    from_user_id: userId,
                    signal: payload.signal
                });
            } catch (error) {
                console.error("WebRTC sinyal hatasi:", error);
            }
        };

        socket.on("webrtc_offer", payload => {
            relayCallSignal("webrtc_offer", payload);
        });

        socket.on("webrtc_answer", payload => {
            relayCallSignal("webrtc_answer", payload);
        });

        socket.on("webrtc_ice_candidate", payload => {
            relayCallSignal("webrtc_ice_candidate", payload);
        });
        socket.on("disconnect", async () => {
            const userSockets = onlineUsers.get(userId);

            if (userSockets) {
                userSockets.delete(socket.id);

                if (userSockets.size === 0) {
                    onlineUsers.delete(userId);

                    try {
                        const activeCalls = await pool.query(`
                            SELECT c.id, cv.type
                            FROM calls c
                            JOIN conversations cv ON cv.id = c.conversation_id
                            JOIN call_participants cp ON cp.call_id = c.id
                            WHERE cp.user_id = $1
                              AND cp.left_at IS NULL
                              AND c.status IN ('ringing', 'answered')
                        `, [userId]);

                        for (const call of activeCalls.rows) {
                            const participants = await pool.query(`
                                SELECT user_id
                                FROM call_participants
                                WHERE call_id = $1
                            `, [call.id]);

                            await pool.query(`
                                UPDATE call_participants
                                SET left_at = COALESCE(left_at, NOW())
                                WHERE call_id = $1 AND user_id = $2
                            `, [call.id, userId]);

                            if (call.type === "group") {
                                const remaining = await pool.query(`
                                    SELECT COUNT(*)::integer AS total
                                    FROM call_participants
                                    WHERE call_id = $1
                                      AND user_id <> $2
                                      AND joined_at IS NOT NULL
                                      AND left_at IS NULL
                                `, [call.id, userId]);

                                if (remaining.rows[0].total > 0) {
                                    io.to("call:" + call.id).emit("call_participant_left", {
                                        call_id: call.id,
                                        user_id: userId
                                    });
                                } else {
                                    await pool.query(`
                                        UPDATE calls
                                        SET status = 'ended',
                                            ended_at = NOW(),
                                            duration_seconds = CASE
                                                WHEN answered_at IS NOT NULL
                                                THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - answered_at))::integer)
                                                ELSE 0
                                            END
                                        WHERE id = $1
                                    `, [call.id]);

                                    await pool.query(`
                                        UPDATE call_participants
                                        SET left_at = COALESCE(left_at, NOW())
                                        WHERE call_id = $1
                                    `, [call.id]);

                                    for (const participant of participants.rows) {
                                        io.to("user:" + participant.user_id).emit("call_ended", {
                                            call_id: call.id,
                                            ended_by: userId
                                        });
                                    }
                                }
                            } else {
                                await pool.query(`
                                    UPDATE calls
                                    SET status = 'ended',
                                        ended_at = NOW(),
                                        duration_seconds = CASE
                                            WHEN answered_at IS NOT NULL
                                            THEN GREATEST(0, EXTRACT(EPOCH FROM (NOW() - answered_at))::integer)
                                            ELSE 0
                                        END
                                    WHERE id = $1
                                `, [call.id]);

                                await pool.query(`
                                    UPDATE call_participants
                                    SET left_at = COALESCE(left_at, NOW())
                                    WHERE call_id = $1
                                `, [call.id]);

                                for (const participant of participants.rows) {
                                    io.to("user:" + participant.user_id).emit("call_ended", {
                                        call_id: call.id,
                                        ended_by: userId
                                    });
                                }
                            }
                        }
                    } catch (error) {
                        console.error("Baglanti kopmasi arama temizleme hatasi:", error);
                    }

                    await pool.query(`
                        UPDATE users
                        SET last_seen_at = NOW()
                        WHERE id = $1
                    `, [userId]).catch(console.error);

                    io.emit("user_offline", {
                        user_id: userId,
                        last_seen_at: new Date()
                    });
                }
            }
        });
    });

    io.onlineUsers = onlineUsers;

    return io;
};

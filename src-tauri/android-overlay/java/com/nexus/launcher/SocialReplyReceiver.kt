package com.nexus.launcher

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.RemoteInput
import org.json.JSONObject
import java.util.Collections

class SocialReplyReceiver : BroadcastReceiver() {
    companion object {
        const val ACTION_REPLY = "com.nexus.launcher.ACTION_SOCIAL_REPLY"
    }

    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_REPLY) return
        val remoteResults = RemoteInput.getResultsFromIntent(intent) ?: return
        val replyText = remoteResults.getCharSequence(NexusBgService.KEY_REPLY_TEXT)
            ?.toString()
            ?.trim()
            .orEmpty()
        if (replyText.isEmpty()) return

        val accountId = intent.getStringExtra("account_id").orEmpty()
        val convId = intent.getStringExtra("conversation_id").orEmpty()
        val toAccountId = intent.getStringExtra("to_account_id").orEmpty()
        val senderName = intent.getStringExtra("sender_name").orEmpty().ifBlank { "Mesaj" }
        val meta = NexusBgService.convMeta[convId]
        val selfName = intent.getStringExtra("self_name").orEmpty()
            .ifBlank { meta?.selfName.orEmpty().ifBlank { "Sen" } }
        val selfAvatar = meta?.selfAvatar

        // Queue outgoing reply for the Rust runtime
        NexusBgService.appendCommand(
            context,
            JSONObject()
                .put("type", "dm_reply")
                .put("account_id", accountId)
                .put("conversation_id", convId)
                .put("to_account_id", toAccountId)
                .put("text", replyText)
                .put("ts", System.currentTimeMillis()),
        )

        // Immediately reflect the sent reply with the user's OWN avatar in the MessagingStyle shade
        val list = NexusBgService.dmHistory.getOrPut(convId) {
            Collections.synchronizedList(mutableListOf())
        }
        val lastFriendAvatar = meta?.friendAvatar ?: list.lastOrNull { !it.isSelf }?.avatar
        list.add(
            NexusBgService.Companion.DmLine(
                sender = selfName,
                text = replyText,
                ts = System.currentTimeMillis(),
                isSelf = true,
                avatar = selfAvatar,
            )
        )
        while (list.size > 6) list.removeAt(0)

        NexusBgService.postMessagingNotification(
            ctx = context,
            accountId = accountId,
            convId = convId,
            toAccountId = toAccountId,
            senderName = senderName,
            friendAvatar = lastFriendAvatar,
            selfName = selfName,
            selfAvatar = selfAvatar,
            lines = list.toList(),
        )
    }
}

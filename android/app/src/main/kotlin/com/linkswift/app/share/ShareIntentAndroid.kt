package com.linkswift.app.share

import android.content.Intent

/**
 * Thin Android adapter that reads ACTION_SEND / ACTION_VIEW extras from an
 * [Intent] and delegates parsing to the pure [ShareIntentExtractor].
 */
object AndroidShareIntentExtractor {
    fun extract(intent: Intent?): ExtractedShareIntent? {
        if (intent == null) return null
        val action = intent.action
        val mimeType = intent.type
        val text = runCatching {
            intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
        }.getOrNull()
        val subject = runCatching { intent.getStringExtra(Intent.EXTRA_SUBJECT) }.getOrNull()
        val dataString = runCatching { intent.dataString }.getOrNull()
        val clipText = if (text.isNullOrBlank() && dataString.isNullOrBlank()) {
            runCatching {
                val clip = intent.clipData
                if (clip != null && clip.itemCount > 0) {
                    val item = clip.getItemAt(0)
                    item.text?.toString() ?: item.uri?.toString()
                } else {
                    null
                }
            }.getOrNull()
        } else {
            null
        }
        return ShareIntentExtractor.extractFromText(
            action = action,
            mimeType = mimeType,
            text = text ?: clipText,
            subject = subject,
            dataString = dataString
        )
    }
}

package com.linkswift.app.share

import com.linkswift.core.model.ParsedLink

enum class ClipboardObservationReason {
    ACCEPTED,
    DUPLICATE,
    IGNORED,
    EMPTY,
    TOO_LONG,
    NO_LINK
}

data class ClipboardObservation(
    val shouldNotify: Boolean,
    val reason: ClipboardObservationReason,
    val text: String,
    val extracted: ExtractedShareIntent? = null,
    val linkKeys: List<String> = emptyList()
)

/**
 * Pure-Kotlin foreground clipboard link watcher state machine. The same text or
 * link never triggers a second prompt; callers may permanently ignore or mark a
 * payload as handled. Bounded sets keep memory usage fixed.
 */
class ClipboardLinkWatcher(
    private val maxRememberedKeys: Int = 64,
    private val maxIgnoredKeys: Int = 128,
    private val maxTextLength: Int = 16 * 1024
) {
    private val seenKeys = LinkedHashSet<String>()
    private val ignoredKeys = LinkedHashSet<String>()
    private var lastAccepted: ClipboardObservation? = null
    private var lastObserved: ClipboardObservation? = null

    @Synchronized
    fun onClipboardText(
        rawText: String?,
        source: ShareSource = ShareSource.CLIPBOARD
    ): ClipboardObservation {
        val normalized = rawText?.trim().orEmpty()
        if (normalized.isEmpty()) {
            return ClipboardObservation(false, ClipboardObservationReason.EMPTY, normalized)
        }
        if (normalized.length > maxTextLength) {
            return ClipboardObservation(false, ClipboardObservationReason.TOO_LONG, normalized.take(64))
        }
        val extracted = ShareIntentExtractor.parseText(normalized, source)
        if (extracted == null || extracted.links.isEmpty()) {
            return ClipboardObservation(false, ClipboardObservationReason.NO_LINK, normalized, extracted)
        }
        val linkKeys = extracted.links.map(::linkKeyOf).distinct()
        val allKeys = listOf(textKeyOf(normalized)) + linkKeys
        if (allKeys.any { it in ignoredKeys }) {
            val observation = ClipboardObservation(false, ClipboardObservationReason.IGNORED, normalized, extracted, linkKeys)
            return observation
        }
        if (allKeys.any { it in seenKeys }) {
            val observation = ClipboardObservation(false, ClipboardObservationReason.DUPLICATE, normalized, extracted, linkKeys)
            return observation
        }
        for (key in allKeys) addBounded(seenKeys, key, maxRememberedKeys)
        val observation = ClipboardObservation(true, ClipboardObservationReason.ACCEPTED, normalized, extracted, linkKeys)
        lastAccepted = observation
        lastObserved = observation
        return observation
    }

    /** Permanently ignores this text and every link it contains. */
    @Synchronized
    fun ignore(rawText: String?): Boolean = markIgnored(rawText)

    /** Marks this payload as already handled so it will not prompt again. */
    @Synchronized
    fun markHandled(rawText: String?): Boolean = markIgnored(rawText)

    /** Marks the most recently observed link payload as ignored/handled. */
    @Synchronized
    fun ignoreCurrent(): Boolean {
        val observation = lastObserved ?: lastAccepted ?: return false
        if (observation.text.isBlank()) return false
        val keys = listOf(textKeyOf(observation.text)) + observation.linkKeys
        for (key in keys) {
            addBounded(ignoredKeys, key, maxIgnoredKeys)
            addBounded(seenKeys, key, maxRememberedKeys)
        }
        return true
    }

    @Synchronized
    fun isIgnored(rawText: String?): Boolean {
        val normalized = rawText?.trim().orEmpty()
        if (normalized.isEmpty()) return false
        val extracted = ShareIntentExtractor.parseText(normalized, ShareSource.CLIPBOARD)
        val keys = listOf(textKeyOf(normalized)) +
            extracted?.links.orEmpty().map(::linkKeyOf)
        return keys.any { it in ignoredKeys }
    }

    @Synchronized
    fun reset() {
        seenKeys.clear()
        ignoredKeys.clear()
        lastAccepted = null
        lastObserved = null
    }

    @Synchronized
    fun seenKeyCount(): Int = seenKeys.size

    @Synchronized
    fun ignoredKeyCount(): Int = ignoredKeys.size

    private fun markIgnored(rawText: String?): Boolean {
        val normalized = rawText?.trim().orEmpty()
        if (normalized.isEmpty() || normalized.length > maxTextLength) return false
        val extracted = ShareIntentExtractor.parseText(normalized, ShareSource.CLIPBOARD)
        val keys = listOf(textKeyOf(normalized)) +
            extracted?.links.orEmpty().map(::linkKeyOf)
        for (key in keys.distinct()) {
            addBounded(ignoredKeys, key, maxIgnoredKeys)
            addBounded(seenKeys, key, maxRememberedKeys)
        }
        return true
    }

    private fun textKeyOf(normalizedText: String): String = "text:$normalizedText"

    private fun linkKeyOf(link: ParsedLink): String = when (link) {
        is ParsedLink.PanShare ->
            "pan:${link.panId.name}:${link.url}:${link.extractCode.orEmpty()}"
        is ParsedLink.Direct -> "direct:${link.url}"
    }

    private fun addBounded(set: LinkedHashSet<String>, key: String, limit: Int) {
        val effectiveLimit = limit.coerceAtLeast(1)
        if (set.remove(key)) {
            // Re-insert at the end so recently used keys survive eviction longest.
        }
        set.add(key)
        while (set.size > effectiveLimit) {
            val iterator = set.iterator()
            if (!iterator.hasNext()) break
            iterator.next()
            iterator.remove()
        }
    }
}

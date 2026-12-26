package com.linkswift.core.download

import com.linkswift.core.model.SensitiveData
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Ring buffer of scrubbed diagnostic lines. Every entry passes through
 * SensitiveData.redactForLog before entering memory, so Cookie / Authorization
 * values and sensitive URL query params never appear in the settings viewer.
 */
class DiagnosticLog(
    private val maxEntries: Int = 240,
    private val clockMs: () -> Long = System::currentTimeMillis
) {
    private val lock = Any()
    private val entries = ArrayDeque<String>()
    private val _lines = MutableStateFlow<List<String>>(emptyList())
    val lines: StateFlow<List<String>> = _lines.asStateFlow()

    fun record(message: String) {
        val sanitized = SensitiveData.redactForLog(message).replace(Regex("[\\r\\n]+"), " ").take(600)
        val formatted = "${TIME_FORMATTER.format(Instant.ofEpochMilli(clockMs()))} $sanitized"
        synchronized(lock) {
            entries.addLast(formatted)
            while (entries.size > maxEntries) entries.removeFirst()
            _lines.value = entries.toList()
        }
    }

    fun snapshot(): List<String> = synchronized(lock) { entries.toList() }

    fun clear() {
        synchronized(lock) {
            entries.clear()
            _lines.value = emptyList()
        }
    }

    private companion object {
        val TIME_FORMATTER: DateTimeFormatter =
            DateTimeFormatter.ofPattern("HH:mm:ss").withZone(ZoneId.systemDefault())
    }
}

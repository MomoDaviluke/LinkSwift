package com.linkswift.android

import com.linkswift.core.model.AppSettings
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.updateAndGet
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.atomic.AtomicBoolean

class SettingsRepository(
    private val file: File,
    private val json: Json,
    ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) {
    private val _settings = MutableStateFlow(load())
    val settings: StateFlow<AppSettings> = _settings.asStateFlow()
    private val persistScope = CoroutineScope(SupervisorJob() + ioDispatcher)
    private val persistChannel = Channel<AppSettings>(Channel.UNLIMITED)
    private val closed = AtomicBoolean(false)

    @Volatile
    var onChanged: ((AppSettings) -> Unit)? = null

    private val writer = persistScope.launch {
        try {
            for (next in persistChannel) persist(next)
        } finally {
            persistScope.cancel()
        }
    }

    internal suspend fun closeAndJoin() {
        close()
        writer.join()
    }

    // Publish and queue each snapshot in the same order, even with concurrent callers.
    @Synchronized
    fun update(transform: (AppSettings) -> AppSettings): AppSettings {
        val next = _settings.updateAndGet { current -> transform(current).normalized() }
        if (!closed.get()) persistChannel.trySend(next)
        onChanged?.invoke(next)
        return next
    }

    /** Idempotently closes the persistence pipeline and releases its coroutine scope. */
    @Synchronized
    fun close() {
        if (!closed.compareAndSet(false, true)) return
        persistChannel.close()
    }

    private fun load(): AppSettings {
        if (!file.exists()) return AppSettings.default()
        return try {
            json.decodeFromString(AppSettings.serializer(), file.readText(Charsets.UTF_8)).normalized()
        } catch (_: Exception) {
            AppSettings.default()
        }
    }

    private fun persist(settings: AppSettings) {
        var tempFile: File? = null
        try {
            val parent = file.parentFile
            if (parent != null && !parent.exists()) parent.mkdirs()
            val temp = File(parent, "${file.name}.tmp.${System.nanoTime()}")
            tempFile = temp
            temp.writeText(
                json.encodeToString(AppSettings.serializer(), settings),
                Charsets.UTF_8
            )
            try {
                Files.move(
                    temp.toPath(),
                    file.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                )
            } catch (_: Exception) {
                Files.move(temp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING)
            }
        } catch (_: Exception) {
            // Settings persistence is best-effort; in-memory state remains authoritative.
        } finally {
            val leftover = tempFile
            if (leftover != null && leftover.exists()) leftover.delete()
        }
    }
}

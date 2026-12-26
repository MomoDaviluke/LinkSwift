package com.linkswift.core.model

import kotlinx.serialization.Serializable

@Serializable
data class AppSettings(
    val defaultThreads: Int = 16,
    val maxConcurrentTasks: Int = 3,
    val speedLimitBps: Long = 0L,
    val focusModeEnabled: Boolean = false,
    val focusModeSpeedLimitBps: Long = 512L * 1024L,
    val wifiOnly: Boolean = false,
    val clipboardWatch: Boolean = true,
    val adaptiveConcurrency: Boolean = true,
    val notifyOnComplete: Boolean = true,
    val theme: String = "system"
) {
    fun normalized(): AppSettings = copy(
        defaultThreads = defaultThreads.coerceIn(1, PanAccelerationPolicies.MAX_DOWNLOAD_THREADS),
        maxConcurrentTasks = maxConcurrentTasks.coerceIn(1, 5),
        speedLimitBps = speedLimitBps.coerceAtLeast(0L),
        focusModeSpeedLimitBps = focusModeSpeedLimitBps.coerceAtLeast(16L * 1024L),
        theme = theme.takeIf { it == "light" || it == "dark" || it == "system" } ?: "system"
    )

    /** Focus mode takes effect immediately and restores the regular limit when disabled. */
    fun effectiveSpeedLimitBps(): Long = if (focusModeEnabled) focusModeSpeedLimitBps else speedLimitBps

    companion object {
        fun default(): AppSettings = AppSettings()
    }
}

@Serializable
data class WebDavMountConfig(
    val id: String,
    val name: String,
    val baseUrl: String,
    val username: String = "",
    val rootPath: String = "/",
    val hasPassword: Boolean = false,
    val accentColor: String? = null,
    val createdAtEpochMs: Long = 0L,
    val updatedAtEpochMs: Long = 0L
)

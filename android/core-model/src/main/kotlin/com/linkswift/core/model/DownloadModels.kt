package com.linkswift.core.model

import kotlinx.serialization.Serializable

@Serializable
enum class DownloadTaskStatus {
    QUEUED,
    PROBING,
    DOWNLOADING,
    EXPORTING,
    PAUSED,
    COMPLETED,
    FAILED,
    CANCELLED
}

@Serializable
enum class SegmentState {
    PENDING,
    ACTIVE,
    DONE,
    ERROR
}

@Serializable
data class SegmentProgress(
    val index: Int,
    val start: Long,
    val end: Long,
    val downloaded: Long,
    val state: SegmentState = SegmentState.PENDING
) {
    val totalBytes: Long get() = if (end >= start) end - start + 1 else 0L
    val isComplete: Boolean get() = downloaded >= totalBytes
}

@Serializable
data class DownloadTask(
    val id: String,
    val url: String,
    val finalUrl: String? = null,
    val fileName: String,
    val headers: Map<String, String> = emptyMap(),
    val panId: PanId? = null,
    val sourceRef: DownloadSourceRef? = null,
    val expectedSha256: String? = null,
    val mirrorUrls: List<String> = emptyList(),
    val status: DownloadTaskStatus = DownloadTaskStatus.QUEUED,
    val totalBytes: Long = 0L,
    val downloadedBytes: Long = 0L,
    val speedBps: Long = 0L,
    val etaSeconds: Long? = null,
    val threads: Int = 8,
    val activeThreads: Int = 0,
    val supportsRange: Boolean = false,
    val segments: List<SegmentProgress> = emptyList(),
    val throttleCount: Int = 0,
    val errorMessage: String? = null,
    val serverSpeedCapHint: String? = null,
    val exportedUri: String? = null,
    val savePath: String? = null,
    /**
     * Optional relative sub-directory under the app export folder (for folder
     * downloads). Always sanitized by DownloadFileNames.sanitizeRelativeSubdir
     * before it reaches a task; null keeps the legacy flat export path.
     */
    val relativeSubdir: String? = null,
    val createdAtEpochMs: Long = System.currentTimeMillis(),
    val updatedAtEpochMs: Long = System.currentTimeMillis(),
    val completedAtEpochMs: Long? = null
) {
    val isActive: Boolean
        get() = status == DownloadTaskStatus.PROBING ||
            status == DownloadTaskStatus.DOWNLOADING ||
            status == DownloadTaskStatus.EXPORTING

    val isFinished: Boolean
        get() = status == DownloadTaskStatus.COMPLETED ||
            status == DownloadTaskStatus.FAILED ||
            status == DownloadTaskStatus.CANCELLED
}

@Serializable
data class DownloadTelemetry(
    val totalSpeedBps: Long = 0L,
    val activeCount: Int = 0,
    val tasks: List<DownloadTask> = emptyList(),
    val timestampEpochMs: Long = System.currentTimeMillis()
)

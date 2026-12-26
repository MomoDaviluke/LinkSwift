package com.linkswift.core.download

import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DownloadTaskStatus
import com.linkswift.core.model.PanId
import com.linkswift.core.model.SegmentProgress
import java.io.File

interface LinkRefreshProvider {
    suspend fun canRefresh(context: DownloadRefreshContext): Boolean = true
    suspend fun refresh(context: DownloadRefreshContext): RefreshedLink
}

data class DownloadRefreshContext(
    val taskId: String,
    val url: String,
    val panId: PanId?,
    val sourceRef: DownloadSourceRef?,
    val fileName: String,
    val totalBytes: Long
)

data class RefreshedLink(
    val url: String,
    val headers: Map<String, String> = emptyMap(),
    val mirrorUrls: List<String> = emptyList(),
    val replaceHeaders: Boolean = true
)

enum class DownloadErrorCode {
    INVALID_INPUT,
    NETWORK,
    LINK_EXPIRED,
    HTTP_ERROR,
    AUTH_EXPIRED,
    CHECKSUM_MISMATCH,
    IO,
    UNKNOWN
}

class DownloadException(
    val code: DownloadErrorCode,
    message: String,
    cause: Throwable? = null
) : Exception(message, cause)

data class DownloadRequest(
    val taskId: String,
    val url: String,
    val fileName: String = "download",
    val headers: Map<String, String> = emptyMap(),
    val mirrorUrls: List<String> = emptyList(),
    val panId: PanId? = null,
    val sourceRef: DownloadSourceRef? = null,
    val maxThreads: Int = 8,
    val adaptiveConcurrency: Boolean = true,
    val initialThreads: Int? = null,
    val sampleIntervalMs: Long = 2_000L,
    val segmentSizeBytes: Long = 4L * 1024L * 1024L,
    val minSplitRemainingBytes: Long = 512L * 1024L,
    val slowSegmentSplitMs: Long = 1_500L,
    val maxRefreshes: Int = 3,
    val maxRetriesPerSegment: Int = 5,
    val expectedSha256: String? = null,
    val progressIntervalMs: Long = 150L,
    val workDir: File,
    val serverSpeedCapHint: String? = null
) {
    val partFile: File get() = File(workDir, "$taskId.part")
    val metaFile: File get() = File(workDir, "$taskId.meta.json")
    val normalizedThreads: Int get() = maxThreads.coerceIn(1, 64)
}

data class EngineProgress(
    val taskId: String,
    val downloadedBytes: Long,
    val totalBytes: Long,
    val speedBps: Long = 0L,
    val activeThreads: Int = 0,
    val targetThreads: Int = 0,
    val throttleCount: Int = 0,
    val supportsRange: Boolean = false,
    val segments: List<SegmentProgress> = emptyList(),
    val finalUrl: String? = null,
    val refreshedCount: Int = 0,
    val phase: DownloadTaskStatus = DownloadTaskStatus.DOWNLOADING,
    val serverSpeedCapHint: String? = null
)

data class EngineResult(
    val taskId: String,
    val partFile: File,
    val totalBytes: Long,
    val downloadedBytes: Long,
    val supportsRange: Boolean,
    val sha256Hex: String? = null,
    val refreshedCount: Int = 0,
    val throttleCount: Int = 0,
    val finalUrl: String? = null,
    val suggestedFileName: String? = null,
    val serverSpeedCapHint: String? = null
)

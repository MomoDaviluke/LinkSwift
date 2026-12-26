package com.linkswift.android

import com.linkswift.android.ui.formatBytes
import com.linkswift.core.download.EnqueueDownloadRequest
import com.linkswift.core.driver.FolderDownloadPlan
import com.linkswift.core.driver.FolderDownloadPlanner
import com.linkswift.core.driver.FolderPlanOptions
import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.PanDriver
import com.linkswift.core.model.SourceScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.util.concurrent.atomic.AtomicLong

/** UI state for recursive folder scanning / enqueueing on the drive browser screen. */
sealed interface FolderPlanUiState {
    data object Idle : FolderPlanUiState

    data class Scanning(
        val folderId: String,
        val folderName: String,
        val dirsScanned: Int = 0,
        val filesFound: Int = 0
    ) : FolderPlanUiState

    data class Completed(val summary: FolderDownloadSummary) : FolderPlanUiState

    data class Failed(
        val folderName: String,
        val message: String
    ) : FolderPlanUiState
}

/**
 * Generation-guarded holder for [FolderPlanUiState]. Every scan receives a
 * monotonically increasing token; progress/completion/failure/cancel callbacks
 * from an older or cancelled job are ignored and can never clobber a newer scan.
 */
class FolderPlanSession {
    private val generation = AtomicLong(0L)
    private val _state = MutableStateFlow<FolderPlanUiState>(FolderPlanUiState.Idle)
    val state: StateFlow<FolderPlanUiState> = _state.asStateFlow()

    fun start(folderId: String, folderName: String): Long {
        val token = generation.incrementAndGet()
        _state.value = FolderPlanUiState.Scanning(folderId, folderName)
        return token
    }

    /** Invalidates the active generation and resets Scanning to Idle; returns true if it was scanning. */
    fun cancelActive(): Boolean {
        generation.incrementAndGet()
        return if (_state.value is FolderPlanUiState.Scanning) {
            _state.value = FolderPlanUiState.Idle
            true
        } else {
            false
        }
    }

    fun isCurrent(token: Long): Boolean = generation.get() == token

    fun updateProgress(
        token: Long,
        folderId: String,
        folderName: String,
        dirsScanned: Int,
        filesFound: Int
    ) {
        if (!isCurrent(token)) return
        if (_state.value !is FolderPlanUiState.Scanning) return
        _state.value = FolderPlanUiState.Scanning(folderId, folderName, dirsScanned, filesFound)
    }

    fun complete(token: Long, summary: FolderDownloadSummary): Boolean {
        if (!isCurrent(token)) return false
        _state.value = FolderPlanUiState.Completed(summary)
        return true
    }

    fun fail(token: Long, folderName: String, message: String): Boolean {
        if (!isCurrent(token)) return false
        _state.value = FolderPlanUiState.Failed(folderName, message)
        return true
    }

    /** Handles a coroutine cancellation for [token]; stale generations are ignored. */
    fun onCancelled(token: Long): Boolean {
        if (!isCurrent(token)) return false
        return if (_state.value is FolderPlanUiState.Scanning) {
            _state.value = FolderPlanUiState.Idle
            true
        } else {
            false
        }
    }

    fun dismissStatus() {
        if (_state.value !is FolderPlanUiState.Scanning) {
            _state.value = FolderPlanUiState.Idle
        }
    }
}

/** Honest summary of one folder expansion + batch enqueue run. */
data class FolderDownloadSummary(
    val rootName: String,
    val driverId: String,
    val enqueuedFiles: Int,
    val failedFiles: Int,
    val totalBytes: Long,
    val enqueuedBytes: Long,
    val skippedDirectories: Int,
    val directoriesScanned: Int,
    val truncatedByLimit: Boolean,
    val truncationReason: String?,
    val message: String
)

/**
 * App-level folder download orchestration, split from MainViewModel so it can be
 * unit-tested with a fake driver and a capturing enqueue callback. Uses the shared
 * [FolderDownloadPlanner] (cycle-guarded, sanitized relative subdirs) and forwards
 * `relativeSubdir` + `sourceRef(fileId)` for every file so 403/410 link refresh
 * keeps working for folder items.
 */
class FolderDownloadFlow(
    private val planFolder: suspend (
        driver: PanDriver,
        folder: DriveEntry,
        options: FolderPlanOptions,
        onProgress: ((dirsScanned: Int, filesFound: Int) -> Unit)?
    ) -> FolderDownloadPlan = { driver, folder, options, onProgress ->
        FolderDownloadPlanner.plan(driver, folder, options, onProgress)
    },
    private val enqueue: (EnqueueDownloadRequest) -> DownloadTask
) {
    suspend fun planAndEnqueue(
        driver: PanDriver,
        driverId: String,
        folder: DriveEntry,
        options: FolderPlanOptions = FolderPlanOptions(),
        onProgress: ((dirsScanned: Int, filesFound: Int) -> Unit)? = null
    ): FolderDownloadSummary {
        val plan = planFolder(driver, folder, options, onProgress)
        if (plan.items.isEmpty()) {
            return FolderDownloadSummary(
                rootName = plan.rootName,
                driverId = driverId,
                enqueuedFiles = 0,
                failedFiles = 0,
                totalBytes = plan.totalBytes,
                enqueuedBytes = 0L,
                skippedDirectories = plan.skippedDirectories,
                directoriesScanned = plan.directoriesScanned,
                truncatedByLimit = plan.truncatedByLimit,
                truncationReason = plan.truncationReason,
                message = EMPTY_FOLDER_MESSAGE
            )
        }

        var enqueuedFiles = 0
        var failedFiles = 0
        var enqueuedBytes = 0L
        for (item in plan.items) {
            currentCoroutineContext().ensureActive()
            val entry = if (item.entry.driverId.isBlank()) {
                item.entry.copy(driverId = driverId)
            } else {
                item.entry
            }
            val link = try {
                driver.resolveDownload(entry)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                failedFiles++
                continue
            }
            // Cancellation landing between resolveDownload() and enqueue() must stop
            // before a task is persisted into the download queue.
            currentCoroutineContext().ensureActive()
            val panId = entry.panId ?: driver.panId
            val sourceRef = if (panId.isCloudPan) {
                DownloadSourceRef(
                    panId = panId,
                    fileId = entry.id,
                    scope = SourceScope.DRIVE
                )
            } else {
                null
            }
            try {
                enqueue(
                    EnqueueDownloadRequest(
                        url = link.url,
                        fileName = link.fileName.ifBlank { item.fileName },
                        headers = link.headers,
                        mirrorUrls = link.mirrorUrls,
                        panId = panId,
                        sourceRef = sourceRef,
                        threads = link.recommendedThreads,
                        serverSpeedCapHint = link.serverSpeedCapHint,
                        relativeSubdir = item.relativeSubdir
                    )
                )
                enqueuedFiles++
                enqueuedBytes += (link.sizeBytes ?: item.sizeBytes).coerceAtLeast(0L)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                failedFiles++
            }
        }

        val message = buildSummaryMessage(
            plan = plan,
            enqueuedFiles = enqueuedFiles,
            failedFiles = failedFiles,
            enqueuedBytes = enqueuedBytes
        )
        return FolderDownloadSummary(
            rootName = plan.rootName,
            driverId = driverId,
            enqueuedFiles = enqueuedFiles,
            failedFiles = failedFiles,
            totalBytes = plan.totalBytes,
            enqueuedBytes = enqueuedBytes,
            skippedDirectories = plan.skippedDirectories,
            directoriesScanned = plan.directoriesScanned,
            truncatedByLimit = plan.truncatedByLimit,
            truncationReason = plan.truncationReason,
            message = message
        )
    }

    private fun buildSummaryMessage(
        plan: FolderDownloadPlan,
        enqueuedFiles: Int,
        failedFiles: Int,
        enqueuedBytes: Long
    ): String {
        if (enqueuedFiles == 0 && failedFiles > 0) {
            return "文件夹「${plan.rootName}」中的 $failedFiles 个文件解析失败，未能入队"
        }
        return buildString {
            append("文件夹「${plan.rootName}」已入队 $enqueuedFiles 个文件，共 ${formatBytes(enqueuedBytes)}")
            if (failedFiles > 0) append("，另有 $failedFiles 个文件解析失败")
            if (plan.truncatedByLimit) {
                append("；已按安全上限截断（${plan.truncationReason ?: "超出限制"}）")
            }
            if (plan.skippedDirectories > 0) {
                append("；已跳过 ${plan.skippedDirectories} 个目录")
            }
        }
    }

    companion object {
        const val EMPTY_FOLDER_MESSAGE = "该文件夹内没有可下载文件"
    }
}

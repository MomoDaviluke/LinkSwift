package com.linkswift.core.driver

import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriveListPage
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.DriverErrorCode
import com.linkswift.core.model.PanDriver
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

/** Safety bounds for recursively expanding a remote folder into downloadable files. */
data class FolderPlanOptions(
    val maxDepth: Int = 8,
    val maxFiles: Int = 500,
    val maxPagesPerDir: Int = 50
)

/** One downloadable file discovered under a folder, with its sanitized relative sub-directory. */
data class PlannedFolderFile(
    val entry: DriveEntry,
    val relativeSubdir: String,
    val relativePath: String
) {
    val fileName: String get() = entry.name
    val sizeBytes: Long get() = entry.sizeBytes.coerceAtLeast(0L)
}

/** Result of expanding a remote folder; `relativeSubdir` values already include the root folder name. */
data class FolderDownloadPlan(
    val rootName: String,
    val items: List<PlannedFolderFile> = emptyList(),
    val totalBytes: Long = 0L,
    val skippedDirectories: Int = 0,
    val skippedDirectoryPaths: List<String> = emptyList(),
    val directoriesScanned: Int = 0,
    val truncatedByLimit: Boolean = false,
    val truncationReason: String? = null
)

/**
 * Recursively expands a remote folder for any browsable [PanDriver] (all nine
 * directory cloud pans plus WebDAV). Directory cycles, depth/file/page limits and
 * path traversal are all guarded; every page boundary is cooperatively cancellable.
 */
object FolderDownloadPlanner {
    const val MAX_SEGMENT_LENGTH = 80
    const val DEFAULT_ROOT_NAME = "download"
    const val DEFAULT_FILE_NAME = "file"
    private const val MAX_SKIPPED_PATH_RECORDS = 64
    private val INVALID_SEGMENT_CHARS = Regex("[\\\\/:*?\"<>|\\x00-\\x1f\\x7f]")
    private val REPEATED_DOTS = Regex("\\.{2,}")

    suspend fun plan(
        driver: PanDriver,
        rootFolder: DriveEntry,
        options: FolderPlanOptions = FolderPlanOptions(),
        onProgress: ((dirsScanned: Int, filesFound: Int) -> Unit)? = null
    ): FolderDownloadPlan {
        if (!driver.capabilities.browse) {
            throw DriverError(
                DriverErrorCode.UNSUPPORTED,
                "当前驱动不支持浏览目录，无法递归展开文件夹",
                retryable = false
            )
        }
        if (!rootFolder.isDir) {
            throw DriverError(
                DriverErrorCode.INVALID_INPUT,
                "目标不是文件夹，无法递归展开",
                retryable = false
            )
        }
        val maxDepth = options.maxDepth.coerceAtLeast(0)
        val maxFiles = options.maxFiles.coerceAtLeast(0)
        val maxPagesPerDir = options.maxPagesPerDir.coerceAtLeast(1)

        val rootName = sanitizeSegment(rootFolder.name) ?: DEFAULT_ROOT_NAME
        val visitedDirKeys = mutableSetOf<String>()
        visitedDirKeys.add(directoryKey(rootFolder))

        val items = ArrayList<PlannedFolderFile>()
        val skippedPaths = ArrayList<String>()
        var skippedDirectories = 0
        var totalBytes = 0L
        var directoriesScanned = 0
        var truncatedByLimit = false
        var truncationReason: String? = null
        var fileLimitReached = false

        fun markTruncated(reason: String) {
            truncatedByLimit = true
            if (truncationReason == null) truncationReason = reason
        }

        fun skipDirectory(path: String) {
            skippedDirectories++
            if (skippedPaths.size < MAX_SKIPPED_PATH_RECORDS) skippedPaths.add(path)
        }

        val queue = ArrayDeque<DirTask>()
        queue.addLast(
            DirTask(
                dirId = rootFolder.id.trim().takeIf { it.isNotEmpty() },
                segments = listOf(rootName),
                depth = 0
            )
        )

        while (queue.isNotEmpty() && !fileLimitReached) {
            currentCoroutineContext().ensureActive()
            val dirTask = queue.removeFirst()
            directoriesScanned++
            var cursor: String? = null
            val seenCursors = mutableSetOf<String>()
            var pageIndex = 0
            val currentSubdir = dirTask.segments.joinToString("/")

            while (!fileLimitReached) {
                currentCoroutineContext().ensureActive()
                if (pageIndex >= maxPagesPerDir) {
                    markTruncated("目录 $currentSubdir 分页数量超过上限（$maxPagesPerDir 页）")
                    break
                }
                val page: DriveListPage = driver.listDir(dirTask.dirId, cursor)
                pageIndex++

                for (entry in page.entries) {
                    currentCoroutineContext().ensureActive()
                    if (!entry.isDir) {
                        if (items.size >= maxFiles) {
                            markTruncated("文件数量超过上限（$maxFiles 个）")
                            fileLimitReached = true
                            break
                        }
                        val safeFileName = sanitizeSegment(entry.name) ?: DEFAULT_FILE_NAME
                        items.add(
                            PlannedFolderFile(
                                entry = entry,
                                relativeSubdir = currentSubdir,
                                relativePath = "$currentSubdir/$safeFileName"
                            )
                        )
                        totalBytes += entry.sizeBytes.coerceAtLeast(0L)
                        continue
                    }

                    val safeDirName = sanitizeSegment(entry.name)
                    if (safeDirName == null) {
                        skipDirectory("$currentSubdir/${REPEATED_DOTS.replace(entry.name.trim(), "_")}")
                        continue
                    }
                    val childSegments = dirTask.segments + safeDirName
                    val childPath = childSegments.joinToString("/")
                    val childDepth = dirTask.depth + 1
                    if (childDepth > maxDepth) {
                        skipDirectory(childPath)
                        markTruncated("目录层级超过上限（$maxDepth 层）")
                        continue
                    }
                    if (!visitedDirKeys.add(directoryKey(entry))) {
                        // Symlink loops or a backend returning an ancestor id again.
                        skipDirectory(childPath)
                        continue
                    }
                    queue.addLast(
                        DirTask(
                            dirId = entry.id.trim().takeIf { it.isNotEmpty() },
                            segments = childSegments,
                            depth = childDepth
                        )
                    )
                }

                onProgress?.invoke(directoriesScanned, items.size)
                if (fileLimitReached || !page.hasMore) break
                val nextCursor = page.nextCursor?.trim()?.takeIf { it.isNotEmpty() }
                if (nextCursor == null || nextCursor == cursor || !seenCursors.add(nextCursor)) {
                    markTruncated("分页游标重复或缺失，已停止翻页")
                    break
                }
                cursor = nextCursor
            }
        }

        return FolderDownloadPlan(
            rootName = rootName,
            items = items,
            totalBytes = totalBytes,
            skippedDirectories = skippedDirectories,
            skippedDirectoryPaths = skippedPaths,
            directoriesScanned = directoriesScanned,
            truncatedByLimit = truncatedByLimit,
            truncationReason = truncationReason
        )
    }

    /**
     * Cleans one path segment: rejects empty/"."/".." and replaces separators,
     * control characters and dot runs so no traversal or absolute path can survive.
     */
    internal fun sanitizeSegment(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == "." || trimmed == "..") return null
        var cleaned = trimmed.replace(INVALID_SEGMENT_CHARS, "_")
        cleaned = cleaned.trim().trim('.', ' ')
        cleaned = cleaned.replace(REPEATED_DOTS, "_")
        cleaned = cleaned.trim().trim('.', ' ')
        if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") return null
        if (cleaned.length > MAX_SEGMENT_LENGTH) {
            cleaned = cleaned.substring(0, MAX_SEGMENT_LENGTH).trimEnd('.', ' ')
        }
        if (cleaned.isEmpty()) return null
        return cleaned
    }

    private fun directoryKey(entry: DriveEntry): String {
        val id = entry.id.trim()
        if (id.isNotEmpty()) return "id:$id"
        val path = entry.path.trim().ifEmpty { entry.name.trim() }
        return "path:$path"
    }

    private data class DirTask(
        val dirId: String?,
        val segments: List<String>,
        val depth: Int
    )
}

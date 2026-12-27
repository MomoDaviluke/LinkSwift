package com.linkswift.core.download

import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import java.io.File
import java.io.IOException

object DownloadFileNames {
    private val INVALID = Regex("[\\\\/:*?\"<>|\\x00-\\x1f\\x7f]")
    private val REPEATED_DOTS = Regex("\\.{2,}")
    // Root folder + FolderPlanOptions.maxDepth (8) sub-folders = 9 sanitized segments.
    const val MAX_RELATIVE_SUBDIR_SEGMENTS = 9
    const val MAX_RELATIVE_SUBDIR_SEGMENT_LENGTH = 80

    fun sanitize(raw: String?): String {
        val cleaned = raw.orEmpty().replace(INVALID, "_").trim().trimEnd('.', ' ')
        if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") return "download"
        if (cleaned.length <= 120) return cleaned
        val lastDot = cleaned.lastIndexOf('.')
        return if (lastDot > 0 && cleaned.length - lastDot <= 16) {
            cleaned.substring(0, 120 - (cleaned.length - lastDot)) + cleaned.substring(lastDot)
        } else {
            cleaned.substring(0, 120)
        }
    }

    /**
     * Sanitizes a relative export sub-directory segment by segment: empty, "."
     * and ".." segments are dropped, illegal file-name characters are replaced,
     * and both the segment count and each segment length are capped. Never
     * returns an absolute path or a traversal segment.
     */
    fun sanitizeRelativeSubdir(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        val normalized = trimmed.replace('\\', '/')
        val segments = mutableListOf<String>()
        for (part in normalized.split('/')) {
            if (segments.size >= MAX_RELATIVE_SUBDIR_SEGMENTS) break
            val rawSegment = part.trim()
            if (rawSegment.isEmpty() || rawSegment == "." || rawSegment == "..") continue
            var cleaned = rawSegment.replace(INVALID, "_")
            cleaned = cleaned.trim().trim('.', ' ')
            cleaned = cleaned.replace(REPEATED_DOTS, "_")
            cleaned = cleaned.trim().trim('.', ' ')
            if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") continue
            if (cleaned.length > MAX_RELATIVE_SUBDIR_SEGMENT_LENGTH) {
                cleaned = cleaned.substring(0, MAX_RELATIVE_SUBDIR_SEGMENT_LENGTH).trimEnd('.', ' ')
            }
            if (cleaned.isEmpty()) continue
            segments.add(cleaned)
        }
        if (segments.isEmpty()) return null
        return segments.joinToString("/")
    }
}

data class ExportResult(
    val uri: String,
    val displayPath: String,
    val displayName: String,
    val sizeBytes: Long
)

interface DownloadExporter {
    fun stagingDir(): File
    fun stagingFile(taskId: String): File
    fun metaFile(taskId: String): File
    fun deleteStaging(taskId: String)

    @Throws(IOException::class)
    fun export(taskId: String, rawFileName: String): ExportResult

    /**
     * Exports a finished task into an optional sanitized relative sub-directory.
     * Legacy exporters that only implement the two-argument overload keep their
     * flat export behaviour through this default implementation.
     */
    @Throws(IOException::class)
    fun export(taskId: String, rawFileName: String, relativeSubdir: String?): ExportResult =
        export(taskId, rawFileName)
}

/**
 * Staging lives under app-specific external files (no permission required), and
 * completed files are exported atomically into public Downloads/LinkSwift:
 * MediaStore IS_PENDING on API 29+, temp-file + rename on API 26-28.
 */
class DownloadExportManager(private val context: Context) : DownloadExporter {
    private val appContext = context.applicationContext
    private val stagingRoot: File = File(
        appContext.getExternalFilesDir("staging") ?: File(appContext.filesDir, "staging"),
        "tasks"
    )

    override fun stagingDir(): File {
        if (!stagingRoot.exists()) stagingRoot.mkdirs()
        return stagingRoot
    }

    override fun stagingFile(taskId: String): File = File(stagingDir(), "$taskId.part")

    override fun metaFile(taskId: String): File = File(stagingDir(), "$taskId.meta.json")

    override fun deleteStaging(taskId: String) {
        runCatching { stagingFile(taskId).delete() }
        runCatching { metaFile(taskId).delete() }
    }

    @Throws(IOException::class)
    override fun export(taskId: String, rawFileName: String): ExportResult =
        export(taskId, rawFileName, null)

    @Throws(IOException::class)
    override fun export(taskId: String, rawFileName: String, relativeSubdir: String?): ExportResult {
        val part = stagingFile(taskId)
        if (!part.exists() || !part.isFile) {
            throw IOException("下载临时文件不存在")
        }
        val displayName = DownloadFileNames.sanitize(rawFileName)
        val safeSubdir = DownloadFileNames.sanitizeRelativeSubdir(relativeSubdir)
        val mimeType = resolveMimeType(displayName)
        val sizeBytes = part.length()
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            exportWithMediaStore(part, displayName, mimeType, sizeBytes, safeSubdir)
        } else {
            exportLegacy(part, displayName, sizeBytes, safeSubdir)
        }.also {
            deleteStaging(taskId)
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private fun exportWithMediaStore(
        part: File,
        desiredName: String,
        mimeType: String,
        sizeBytes: Long,
        sanitizedSubdir: String?
    ): ExportResult {
        val resolver = appContext.contentResolver
        val relativePath = buildMediaStoreRelativePath(sanitizedSubdir)
        val uniqueName = uniqueMediaStoreName(desiredName, relativePath)
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, uniqueName)
            put(MediaStore.Downloads.MIME_TYPE, mimeType)
            put(MediaStore.Downloads.RELATIVE_PATH, "$relativePath/")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
        val uri: Uri = resolver.insert(collection, values)
            ?: throw IOException("无法在系统下载目录创建文件")
        try {
            val output = resolver.openOutputStream(uri)
                ?: throw IOException("无法打开系统下载目录输出流")
            output.use { out ->
                part.inputStream().use { input -> input.copyTo(out, 64 * 1024) }
                out.flush()
            }
            val publish = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            resolver.update(uri, publish, null, null)
        } catch (e: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw IOException("导出到系统下载目录失败", e)
        }
        return ExportResult(
            uri = uri.toString(),
            displayPath = "$relativePath/$uniqueName",
            displayName = uniqueName,
            sizeBytes = sizeBytes
        )
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.Q)
    private fun uniqueMediaStoreName(desiredName: String, relativePath: String): String {
        val resolver = appContext.contentResolver
        val lastDot = desiredName.lastIndexOf('.')
        val base = if (lastDot > 0) desiredName.substring(0, lastDot) else desiredName
        val ext = if (lastDot > 0) desiredName.substring(lastDot) else ""
        var candidate = desiredName
        for (index in 1..99) {
            val exists = try {
                resolver.query(
                    MediaStore.Downloads.EXTERNAL_CONTENT_URI,
                    arrayOf(MediaStore.Downloads._ID),
                    "${MediaStore.Downloads.DISPLAY_NAME} = ? AND ${MediaStore.Downloads.RELATIVE_PATH} = ?",
                    arrayOf(candidate, "$relativePath/"),
                    null
                )?.use { cursor -> cursor.count > 0 } ?: false
            } catch (_: Exception) {
                false
            }
            if (!exists) return candidate
            candidate = "$base ($index)$ext"
        }
        return candidate
    }

    @Suppress("DEPRECATION")
    private fun exportLegacy(
        part: File,
        desiredName: String,
        sizeBytes: Long,
        sanitizedSubdir: String?
    ): ExportResult {
        if (Environment.getExternalStorageState() != Environment.MEDIA_MOUNTED) {
            throw IOException("外部存储不可用")
        }
        val baseRoot = File(
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
            BASE_EXPORT_FOLDER
        )
        val directory = if (sanitizedSubdir.isNullOrBlank()) {
            baseRoot
        } else {
            val candidate = File(baseRoot, sanitizedSubdir)
            val canonicalRoot = baseRoot.canonicalFile
            val canonicalCandidate = candidate.canonicalFile
            if (canonicalCandidate != canonicalRoot &&
                !canonicalCandidate.path.startsWith(canonicalRoot.path + File.separator)
            ) {
                throw IOException("导出子目录不合法")
            }
            canonicalCandidate
        }
        if (!directory.exists() && !directory.mkdirs() && !directory.isDirectory) {
            throw IOException("无法创建下载目录")
        }
        val target = uniqueLegacyFile(directory, desiredName)
        val temp = File(directory, ".${target.name}.tmp.${System.nanoTime()}")
        try {
            temp.outputStream().use { out ->
                part.inputStream().use { input -> input.copyTo(out, 64 * 1024) }
                out.flush()
            }
            if (!temp.renameTo(target)) {
                temp.copyTo(target, overwrite = true)
                temp.delete()
            }
        } catch (e: Exception) {
            runCatching { temp.delete() }
            throw IOException("导出到下载目录失败", e)
        }
        return ExportResult(
            uri = Uri.fromFile(target).toString(),
            displayPath = target.absolutePath,
            displayName = target.name,
            sizeBytes = sizeBytes
        )
    }

    private fun uniqueLegacyFile(directory: File, desiredName: String): File {
        val lastDot = desiredName.lastIndexOf('.')
        val base = if (lastDot > 0) desiredName.substring(0, lastDot) else desiredName
        val ext = if (lastDot > 0) desiredName.substring(lastDot) else ""
        var candidate = File(directory, desiredName)
        for (index in 1..99) {
            if (!candidate.exists()) return candidate
            candidate = File(directory, "$base ($index)$ext")
        }
        return candidate
    }

    private fun resolveMimeType(name: String): String {
        val ext = name.substringAfterLast('.', "").lowercase()
        if (ext.isEmpty()) return "application/octet-stream"
        return MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }

    companion object {
        const val BASE_EXPORT_FOLDER = "LinkSwift"
        const val DOWNLOADS_DIRECTORY = "Download"

        /** `Download/LinkSwift` or `Download/LinkSwift/<sanitizedSubdir>`. */
        fun buildMediaStoreRelativePath(sanitizedSubdir: String?): String {
            val base = "$DOWNLOADS_DIRECTORY/$BASE_EXPORT_FOLDER"
            val safe = DownloadFileNames.sanitizeRelativeSubdir(sanitizedSubdir) ?: return base
            return "$base/$safe"
        }
    }
}

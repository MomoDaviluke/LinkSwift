package com.linkswift.android.ui

import com.linkswift.core.model.DownloadTaskStatus
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

fun formatBytes(bytes: Long): String {
    if (bytes < 0L) return "—"
    if (bytes < 1024L) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024.0) return String.format(Locale.US, "%.1f KB", kb)
    val mb = kb / 1024.0
    if (mb < 1024.0) return String.format(Locale.US, "%.1f MB", mb)
    val gb = mb / 1024.0
    return String.format(Locale.US, "%.2f GB", gb)
}

fun formatSpeed(bytesPerSec: Long): String = "${formatBytes(bytesPerSec)}/s"

fun formatEta(seconds: Long?): String? {
    if (seconds == null || seconds < 0L) return null
    val h = seconds / 3600L
    val m = (seconds % 3600L) / 60L
    val s = seconds % 60L
    return when {
        h > 0 -> "%d:%02d:%02d".format(Locale.US, h, m, s)
        else -> "%d:%02d".format(Locale.US, m, s)
    }
}

fun formatEpochMs(epochMs: Long): String {
    if (epochMs <= 0L) return "—"
    return try {
        DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm")
            .withZone(ZoneId.systemDefault())
            .format(Instant.ofEpochMilli(epochMs))
    } catch (_: Exception) {
        "—"
    }
}

fun taskStatusLabel(status: DownloadTaskStatus): String = when (status) {
    DownloadTaskStatus.QUEUED -> "排队中"
    DownloadTaskStatus.PROBING -> "探测中"
    DownloadTaskStatus.DOWNLOADING -> "下载中"
    DownloadTaskStatus.EXPORTING -> "导出中"
    DownloadTaskStatus.PAUSED -> "已暂停"
    DownloadTaskStatus.COMPLETED -> "已完成"
    DownloadTaskStatus.FAILED -> "失败"
    DownloadTaskStatus.CANCELLED -> "已取消"
}

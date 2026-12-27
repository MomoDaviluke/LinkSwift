package com.linkswift.android.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DownloadTaskStatus
import com.linkswift.core.model.DownloadTelemetry

@Composable
fun DownloadsTab(
    tasks: List<DownloadTask>,
    telemetry: DownloadTelemetry,
    settings: AppSettings,
    onToggleFocus: (Boolean) -> Unit,
    onPause: (String) -> Unit,
    onResume: (String) -> Unit,
    onRetry: (String) -> Unit,
    onDelete: (String) -> Unit
) {
    var filter by rememberSaveable { mutableIntStateOf(0) }
    val completed = tasks.filter { it.status == DownloadTaskStatus.COMPLETED }
    val failed = tasks.filter { it.status == DownloadTaskStatus.FAILED }
    val cancelled = tasks.filter { it.status == DownloadTaskStatus.CANCELLED }
    val active = tasks.filter { it.status !in setOf(DownloadTaskStatus.COMPLETED, DownloadTaskStatus.FAILED, DownloadTaskStatus.CANCELLED) }
    val groups = listOf(active, completed, failed, cancelled)
    val labels = listOf("进行中", "已完成", "失败", "已取消")
    val shown = groups[filter]

    Column(Modifier.fillMaxSize()) {
        Card(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
        ) {
            Column(Modifier.padding(16.dp)) {
                Text("下载中心", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(10.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            formatSpeed(telemetry.totalSpeedBps),
                            style = MaterialTheme.typography.titleLarge,
                            color = MaterialTheme.colorScheme.primary,
                            fontWeight = FontWeight.Bold
                        )
                        Text(
                            "${telemetry.activeCount} 个活动任务 · 全局令牌桶限速",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    Column(horizontalAlignment = Alignment.End) {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            Text("专注限速", style = MaterialTheme.typography.labelMedium)
                            Spacer(Modifier.padding(horizontal = 2.dp))
                            Switch(
                                checked = settings.focusModeEnabled,
                                onCheckedChange = onToggleFocus
                            )
                        }
                        Text(
                            "专注 ${formatSpeed(settings.focusModeSpeedLimitBps)} / 常规 ${
                                if (settings.speedLimitBps == 0L) "不限速" else formatSpeed(settings.speedLimitBps)
                            }",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                }
                Spacer(Modifier.height(8.dp))
                Row(Modifier.horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    labels.forEachIndexed { index, label ->
                        FilterChip(selected = filter == index, onClick = { filter = index },
                            label = { Text("$label (" + groups[index].size + ")") })
                    }
                }
            }
        }
        if (shown.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text(
                    "暂无" + labels[filter] + "的任务",
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                items(shown, key = { it.id }) { task ->
                    DownloadTaskCard(
                        task = task,
                        onPause = { onPause(task.id) },
                        onResume = { onResume(task.id) },
                        onRetry = { onRetry(task.id) },
                        onDelete = { onDelete(task.id) }
                    )
                }
                item { Spacer(Modifier.height(8.dp)) }
            }
        }
    }
}

@Composable
private fun DownloadTaskCard(
    task: DownloadTask,
    onPause: () -> Unit,
    onResume: () -> Unit,
    onRetry: () -> Unit,
    onDelete: () -> Unit
) {
    val fraction = if (task.totalBytes > 0L) {
        (task.downloadedBytes.toDouble() / task.totalBytes.toDouble()).toFloat().coerceIn(0f, 1f)
    } else {
        0f
    }
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(
                        task.fileName,
                        style = MaterialTheme.typography.titleSmall,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        task.panId?.displayName ?: "直链下载",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                StatusPill(task.status)
            }
            Spacer(Modifier.height(8.dp))
            if (task.totalBytes > 0L) {
                LinearProgressIndicator(
                    progress = { fraction },
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(8.dp)
                        .clip(RoundedCornerShape(4.dp))
                )
            } else if (task.isActive) {
                LinearProgressIndicator(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(8.dp)
                        .clip(RoundedCornerShape(4.dp))
                )
            }
            Spacer(Modifier.height(6.dp))
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    if (task.totalBytes > 0L) {
                        "${formatBytes(task.downloadedBytes)} / ${formatBytes(task.totalBytes)}"
                    } else {
                        "已下载 ${formatBytes(task.downloadedBytes)}"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    modifier = Modifier.weight(1f)
                )
                if (task.status == DownloadTaskStatus.DOWNLOADING || task.status == DownloadTaskStatus.EXPORTING) {
                    Text(
                        formatSpeed(task.speedBps),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
            if (task.status == DownloadTaskStatus.DOWNLOADING ||
                task.status == DownloadTaskStatus.PROBING ||
                task.status == DownloadTaskStatus.PAUSED ||
                task.status == DownloadTaskStatus.QUEUED
            ) {
                val meta = buildString {
                    append("线程 ${task.activeThreads}/${task.threads}")
                    if (task.throttleCount > 0) append(" · 退避 ${task.throttleCount} 次")
                    formatEta(task.etaSeconds)?.let { append(" · 剩余 $it") }
                }
                Text(
                    meta,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            val hint = task.serverSpeedCapHint
            if (!hint.isNullOrBlank()) {
                Spacer(Modifier.height(6.dp))
                Surface(
                    shape = RoundedCornerShape(6.dp),
                    color = MaterialTheme.colorScheme.secondaryContainer
                ) {
                    Text(
                        hint,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSecondaryContainer,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp)
                    )
                }
            }
            val error = task.errorMessage
            if (!error.isNullOrBlank() && task.status != DownloadTaskStatus.COMPLETED) {
                Spacer(Modifier.height(4.dp))
                Text(
                    error,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (task.status == DownloadTaskStatus.FAILED) {
                        MaterialTheme.colorScheme.error
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    }
                )
            }
            if (task.status == DownloadTaskStatus.COMPLETED) {
                Spacer(Modifier.height(4.dp))
                Text(
                    task.savePath?.let { "已保存至 $it" } ?: "已保存到系统下载目录",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            Spacer(Modifier.height(6.dp))
            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                when (task.status) {
                    DownloadTaskStatus.QUEUED,
                    DownloadTaskStatus.PROBING,
                    DownloadTaskStatus.DOWNLOADING -> {
                        TextButton(onClick = onPause) { Text("暂停") }
                        TextButton(onClick = onDelete) { Text("删除") }
                    }
                    DownloadTaskStatus.PAUSED -> {
                        Button(
                            onClick = onResume,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp)
                        ) { Text("继续") }
                        TextButton(onClick = onDelete) { Text("删除") }
                    }
                    DownloadTaskStatus.FAILED,
                    DownloadTaskStatus.CANCELLED -> {
                        Button(
                            onClick = onRetry,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp)
                        ) { Text("重试") }
                        TextButton(onClick = onDelete) { Text("删除") }
                    }
                    DownloadTaskStatus.EXPORTING -> {
                        Text(
                            "正在导出到下载目录…",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    DownloadTaskStatus.COMPLETED -> {
                        TextButton(onClick = onDelete) { Text("删除记录") }
                    }
                }
            }
        }
    }
}

@Composable
private fun StatusPill(status: DownloadTaskStatus) {
    val (container, content) = when (status) {
        DownloadTaskStatus.COMPLETED -> MaterialTheme.colorScheme.primaryContainer to MaterialTheme.colorScheme.onPrimaryContainer
        DownloadTaskStatus.FAILED, DownloadTaskStatus.CANCELLED -> MaterialTheme.colorScheme.errorContainer to MaterialTheme.colorScheme.onErrorContainer
        DownloadTaskStatus.DOWNLOADING, DownloadTaskStatus.EXPORTING -> MaterialTheme.colorScheme.secondaryContainer to MaterialTheme.colorScheme.onSecondaryContainer
        else -> MaterialTheme.colorScheme.surfaceVariant to MaterialTheme.colorScheme.onSurfaceVariant
    }
    Surface(shape = RoundedCornerShape(50), color = container) {
        Text(
            taskStatusLabel(status),
            style = MaterialTheme.typography.labelSmall,
            color = content,
            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
        )
    }
}

package com.linkswift.android.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.linkswift.android.DriveUiState
import com.linkswift.android.PanAuthKinds
import com.linkswift.android.TokenCredentialInput
import com.linkswift.android.UpdateCheckMessages
import com.linkswift.android.UpdateCheckUiState
import com.linkswift.core.auth.WebDavMountInput
import com.linkswift.core.driver.AppUpdateCheckResult
import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.PanId
import com.linkswift.core.model.WebDavMountConfig
import kotlin.math.roundToInt

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsTab(
    settings: AppSettings,
    driveState: DriveUiState,
    logs: List<String>,
    onUpdateSettings: ((AppSettings) -> AppSettings) -> Unit,
    onSaveMount: (WebDavMountInput) -> Unit,
    onDeleteMount: (String) -> Unit,
    onTestMount: (String) -> Unit,
    onExportConfig: () -> Unit,
    onImportConfig: () -> Unit,
    onClearLog: () -> Unit,
    onClearCredentials: (PanId) -> Unit,
    onSavePanToken: (PanId, TokenCredentialInput, () -> Unit) -> Unit,
    updateState: UpdateCheckUiState = UpdateCheckUiState(),
    onCheckUpdate: (Boolean) -> Unit = {},
    onOpenReleasePage: (String) -> Unit = {},
    onDownloadApk: (String, String, String?) -> Unit = { _, _, _ -> }
) {
    var editingMount by remember { mutableStateOf<WebDavMountConfig?>(null) }
    var showMountDialog by remember { mutableStateOf(false) }
    var selectedTokenPan by remember { mutableStateOf<PanId?>(null) }
    val context = LocalContext.current
    val powerManager = remember {
        context.getSystemService(Context.POWER_SERVICE) as? PowerManager
    }
    var ignoringBattery by remember {
        mutableStateOf(powerManager?.isIgnoringBatteryOptimizations(context.packageName) ?: false)
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
                ignoringBattery = powerManager?.isIgnoringBatteryOptimizations(context.packageName) ?: false
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text("设置", style = MaterialTheme.typography.headlineMedium, fontWeight = FontWeight.Bold)
            Text(
                "下载并发、专注限速、WebDAV、无密配置与全 10 盘凭据管理",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }

        item {
            SettingsCard("并发与限速") {
                var sliderValue by remember(settings.defaultThreads) {
                    mutableStateOf(settings.defaultThreads.toFloat())
                }
                Text(
                    "默认并发线程上限：${sliderValue.roundToInt()}（单任务自适应上限，最高 64）",
                    style = MaterialTheme.typography.bodyMedium
                )
                Slider(
                    value = sliderValue,
                    onValueChange = { sliderValue = it },
                    onValueChangeFinished = {
                        val value = sliderValue.roundToInt().coerceIn(1, 64)
                        onUpdateSettings { it.copy(defaultThreads = value) }
                    },
                    valueRange = 1f..64f
                )
                Text(
                    "常规全局限速",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    SpeedChip("不限速", settings.speedLimitBps == 0L) {
                        onUpdateSettings { it.copy(speedLimitBps = 0L) }
                    }
                    SpeedChip("1 MB/s", settings.speedLimitBps == 1L * 1024 * 1024) {
                        onUpdateSettings { it.copy(speedLimitBps = 1L * 1024 * 1024) }
                    }
                    SpeedChip("2 MB/s", settings.speedLimitBps == 2L * 1024 * 1024) {
                        onUpdateSettings { it.copy(speedLimitBps = 2L * 1024 * 1024) }
                    }
                    SpeedChip("5 MB/s", settings.speedLimitBps == 5L * 1024 * 1024) {
                        onUpdateSettings { it.copy(speedLimitBps = 5L * 1024 * 1024) }
                    }
                }
                Text(
                    "专注限速（开启后立即生效）",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium
                )
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    SpeedChip("256 KB/s", settings.focusModeSpeedLimitBps == 256L * 1024) {
                        onUpdateSettings { it.copy(focusModeSpeedLimitBps = 256L * 1024) }
                    }
                    SpeedChip("512 KB/s", settings.focusModeSpeedLimitBps == 512L * 1024) {
                        onUpdateSettings { it.copy(focusModeSpeedLimitBps = 512L * 1024) }
                    }
                    SpeedChip("1 MB/s", settings.focusModeSpeedLimitBps == 1L * 1024 * 1024) {
                        onUpdateSettings { it.copy(focusModeSpeedLimitBps = 1L * 1024 * 1024) }
                    }
                    SpeedChip("2 MB/s", settings.focusModeSpeedLimitBps == 2L * 1024 * 1024) {
                        onUpdateSettings { it.copy(focusModeSpeedLimitBps = 2L * 1024 * 1024) }
                    }
                }
                HorizontalDivider(Modifier.padding(vertical = 4.dp))
                ToggleRow(
                    title = "仅 Wi-Fi 下载",
                    subtitle = "未连接 Wi-Fi 时任务保持排队",
                    checked = settings.wifiOnly,
                    onCheckedChange = { checked -> onUpdateSettings { it.copy(wifiOnly = checked) } }
                )
                ToggleRow(
                    title = "自适应并发",
                    subtitle = "吞吐爬升，遇到 403/429/连接重置立即退避",
                    checked = settings.adaptiveConcurrency,
                    onCheckedChange = { checked -> onUpdateSettings { it.copy(adaptiveConcurrency = checked) } }
                )
                ToggleRow(
                    title = "前台剪贴板检测",
                    subtitle = "回到应用时检测剪贴板链接并去重",
                    checked = settings.clipboardWatch,
                    onCheckedChange = { checked -> onUpdateSettings { it.copy(clipboardWatch = checked) } }
                )
                ToggleRow(
                    title = "完成提醒",
                    subtitle = "保留下载完成通知偏好",
                    checked = settings.notifyOnComplete,
                    onCheckedChange = { checked -> onUpdateSettings { it.copy(notifyOnComplete = checked) } }
                )
                Text("主题", style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    SpeedChip("跟随系统", settings.theme == "system") {
                        onUpdateSettings { it.copy(theme = "system") }
                    }
                    SpeedChip("浅色", settings.theme == "light") {
                        onUpdateSettings { it.copy(theme = "light") }
                    }
                    SpeedChip("深色", settings.theme == "dark") {
                        onUpdateSettings { it.copy(theme = "dark") }
                    }
                }
            }
        }

        item {
            SettingsCard("后台保活") {
                Text(
                    if (ignoringBattery) {
                        "LinkSwift 已加入系统电池优化白名单。"
                    } else {
                        "长时间后台下载建议加入电池优化白名单，避免系统冻结前台服务。"
                    },
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(8.dp))
                OutlinedButton(
                    onClick = {
                        try {
                            val intent = if (ignoringBattery) {
                                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
                            } else {
                                Intent(
                                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    Uri.parse("package:${context.packageName}")
                                )
                            }
                            context.startActivity(intent)
                        } catch (_: Exception) {
                            runCatching {
                                context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                            }
                        }
                    }
                ) {
                    Text(if (ignoringBattery) "查看电池优化设置" else "加入电池优化白名单")
                }
            }
        }

        item {
            SettingsCard("WebDAV 挂载点") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "最多 16 个挂载点，密码加密保存",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f)
                    )
                    Button(
                        onClick = {
                            editingMount = null
                            showMountDialog = true
                        },
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp)
                    ) { Text("添加") }
                }
                if (driveState.webDavMounts.isEmpty()) {
                    Spacer(Modifier.height(6.dp))
                    Text(
                        "暂无 WebDAV 挂载点",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                } else {
                    driveState.webDavMounts.forEachIndexed { index, mount ->
                        if (index > 0) HorizontalDivider(Modifier.padding(vertical = 8.dp))
                        Column(Modifier.fillMaxWidth()) {
                            Text(mount.name, style = MaterialTheme.typography.titleSmall)
                            Text(
                                mount.baseUrl,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                "用户名：${mount.username.ifBlank { "无" }} · ${if (mount.hasPassword) "已保存密码" else "未设置密码"} · 根目录 ${mount.rootPath}",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                            Row {
                                TextButton(onClick = {
                                    editingMount = mount
                                    showMountDialog = true
                                }) { Text("编辑") }
                                TextButton(onClick = { onTestMount(mount.id) }) { Text("测试") }
                                TextButton(onClick = { onDeleteMount(mount.id) }) { Text("删除") }
                            }
                        }
                    }
                }
            }
        }

        item {
            SettingsCard("双端无密配置互通（兼容 LinkSwift Desktop JSON）") {
                Text(
                    "导出采用桌面端与 Android 通用的无密 JSON 结构（config + webdavMounts + androidSettings），只迁移安全设置与 WebDAV 地址，绝不含 Cookie、Token、WebDAV 密码或 URL 内嵌凭据。支持直接导入 LinkSwift Desktop 备份与 Android 旧版/新版备份，同源挂载会自动保留本机已加密密码，不会误清空。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(8.dp))
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    OutlinedButton(onClick = onExportConfig) { Text("导出无密配置") }
                    OutlinedButton(onClick = onImportConfig) { Text("导入配置（桌面 / Android）") }
                }
            }
        }

        item {
            SettingsCard("关于与版本更新") {
                Text(
                    "当前版本：${updateState.currentVersion}",
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium
                )
                Text(
                    "通过 GitHub Releases 检查更新；仅接受白名单内的 GitHub HTTPS 链接，不发送任何账号令牌。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                Spacer(Modifier.height(4.dp))
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Button(
                        onClick = { onCheckUpdate(false) },
                        enabled = !updateState.checking
                    ) {
                        if (updateState.checking) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(14.dp),
                                strokeWidth = 2.dp,
                                color = MaterialTheme.colorScheme.onPrimary
                            )
                            Spacer(Modifier.width(6.dp))
                            Text("检查中…")
                        } else {
                            Text("检查更新")
                        }
                    }
                }
                val result = updateState.result
                if (result != null && !updateState.checking) {
                    when (result) {
                        is AppUpdateCheckResult.UpToDate -> {
                            Text(
                                "当前已是最新版本（最新发布：${result.latestVersion}）。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.primary
                            )
                        }
                        is AppUpdateCheckResult.NoReleaseYet -> {
                            Text(
                                "当前仓库暂未发布 Release，版本更新稍后见，感谢耐心等待。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        is AppUpdateCheckResult.UpdateAvailable -> {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    "发现新版本：${result.tagName}",
                                    style = MaterialTheme.typography.titleSmall,
                                    color = MaterialTheme.colorScheme.primary
                                )
                                if (result.title.isNotBlank() && result.title != result.tagName) {
                                    Text(
                                        result.title,
                                        style = MaterialTheme.typography.bodySmall
                                    )
                                }
                                val notes = UpdateCheckMessages.releaseNotesSummary(result.releaseNotes)
                                if (notes.isNotEmpty()) {
                                    Text(
                                        notes,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                                result.apkSizeBytes?.let { sizeBytes ->
                                    Text(
                                        "安装包大小：${formatBytes(sizeBytes)}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant
                                    )
                                }
                                FlowRow(
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp)
                                ) {
                                    OutlinedButton(
                                        onClick = { onOpenReleasePage(result.releasePageUrl) }
                                    ) { Text("打开 Release 页面") }
                                    val apkUrl = result.apkDownloadUrl
                                    if (apkUrl != null) {
                                        Button(
                                            onClick = { onDownloadApk(apkUrl, result.tagName, result.apkSha256) }
                                        ) { Text("下载新版 APK") }
                                    }
                                }
                            }
                        }
                        is AppUpdateCheckResult.Failed -> {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    result.message,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.error
                                )
                                OutlinedButton(onClick = { onCheckUpdate(true) }) { Text("重试") }
                            }
                        }
                    }
                }
            }
        }

        item {
            SettingsCard("网盘凭据管理") {
                Text(
                    "覆盖全部 9 个需认证网盘：退出时调用对应驱动 logout 并清理按 panId 隔离的加密 Cookie / Token，立即刷新登录状态；WebDAV 清除将移除全部挂载点。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                PanAuthKinds.AUTH_PANS.forEachIndexed { index, pan ->
                    if (index > 0) HorizontalDivider(Modifier.padding(vertical = 4.dp))
                    val authenticated = driveState.isAuthenticated(pan)
                    val isTokenPan = PanAuthKinds.isTokenPan(pan)
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(pan.displayName, style = MaterialTheme.typography.titleSmall)
                            Text(
                                when {
                                    authenticated && isTokenPan -> "已授权 · Token 已加密保存"
                                    authenticated -> "已登录 · Cookie 已加密隔离"
                                    isTokenPan -> "未配置 Token 凭据"
                                    else -> "未登录或登录已过期"
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = if (authenticated) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        if (isTokenPan) {
                            TextButton(onClick = { selectedTokenPan = pan }) {
                                Text(if (authenticated) "更新 Token" else "配置 Token")
                            }
                        }
                        OutlinedButton(onClick = { onClearCredentials(pan) }) { Text("退出") }
                    }
                }
                HorizontalDivider(Modifier.padding(vertical = 4.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("WebDAV 挂载点", style = MaterialTheme.typography.titleSmall)
                        Text(
                            "已配置 ${driveState.webDavMounts.size} 个挂载点",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant
                        )
                    }
                    OutlinedButton(onClick = { onClearCredentials(PanId.WEBDAV) }) { Text("清除挂载") }
                }
            }
        }

        item {
            SettingsCard("去敏诊断日志") {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(
                        "最近 ${logs.size} 条 · 已自动脱敏",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f)
                    )
                    TextButton(onClick = onClearLog) { Text("清空") }
                }
                Surface(
                    shape = RoundedCornerShape(8.dp),
                    color = MaterialTheme.colorScheme.surfaceVariant,
                    modifier = Modifier.fillMaxWidth()
                ) {
                    if (logs.isEmpty()) {
                        Text(
                            "暂无诊断日志",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(12.dp)
                        )
                    } else {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 220.dp)
                                .verticalScroll(rememberScrollState())
                                .padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp)
                        ) {
                            logs.asReversed().forEach { line ->
                                Text(
                                    line,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    lineHeight = 15.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant
                                )
                            }
                        }
                    }
                }
            }
        }

        item { Spacer(Modifier.height(8.dp)) }
    }

    if (showMountDialog) {
        WebDavMountDialog(
            existing = editingMount,
            onDismiss = { showMountDialog = false },
            onConfirm = { input ->
                onSaveMount(input)
                showMountDialog = false
            }
        )
    }
    selectedTokenPan?.let { pan ->
        PanTokenDialog(
            panId = pan,
            onDismiss = { selectedTokenPan = null },
            onConfirm = { input ->
                onSavePanToken(pan, input) { if (selectedTokenPan == pan) selectedTokenPan = null }
            }
        )
    }
}

@Composable
private fun SettingsCard(
    title: String,
    content: @Composable () -> Unit
) {
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(title, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            content()
        }
    }
}

@Composable
private fun SpeedChip(label: String, selected: Boolean, onClick: () -> Unit) {
    FilterChip(selected = selected, onClick = onClick, label = { Text(label) })
}

@Composable
private fun ToggleRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.bodyMedium)
            Text(
                subtitle,
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        Spacer(Modifier.width(8.dp))
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@Composable
private fun WebDavMountDialog(
    existing: WebDavMountConfig?,
    onDismiss: () -> Unit,
    onConfirm: (WebDavMountInput) -> Unit
) {
    var name by remember(existing?.id) { mutableStateOf(existing?.name.orEmpty()) }
    var baseUrl by remember(existing?.id) { mutableStateOf(existing?.baseUrl.orEmpty()) }
    var username by remember(existing?.id) { mutableStateOf(existing?.username.orEmpty()) }
    var clearPassword by remember(existing?.id) { mutableStateOf(false) }
    var password by remember(existing?.id) { mutableStateOf("") }
    var rootPath by remember(existing?.id) { mutableStateOf(existing?.rootPath ?: "/") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(if (existing == null) "添加 WebDAV 挂载点" else "编辑 WebDAV 挂载点") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("挂载名称") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = baseUrl,
                    onValueChange = { baseUrl = it },
                    label = { Text("服务器地址（http/https）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = username,
                    onValueChange = { username = it },
                    label = { Text("用户名（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    enabled = !clearPassword,
                    value = password,
                    onValueChange = { password = it },
                    label = { Text(if (existing == null) "密码（可选）" else "密码（同账号留空保留原密码）") },
                    singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth()
                )
                if (existing?.hasPassword == true) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Switch(checked = clearPassword, onCheckedChange = { clearPassword = it })
                        Text("清空已保存的密码")
                    }
                }
                OutlinedTextField(
                    value = rootPath,
                    onValueChange = { rootPath = it },
                    label = { Text("根目录路径") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                Text(
                    "请勿在地址中内嵌用户名或密码；地址仅支持 http:// 或 https://。",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    val keepExisting = existing != null && !clearPassword && password.isEmpty() && existing.username == username.trim()
                    onConfirm(
                        WebDavMountInput(
                            id = existing?.id,
                            name = name.trim(),
                            baseUrl = baseUrl.trim(),
                            username = username.trim(),
                            accentColor = existing?.accentColor,
                            password = if (clearPassword || password.isEmpty()) null else password,
                            keepExistingPassword = keepExisting,
                            rootPath = rootPath.trim().ifEmpty { "/" }
                        )
                    )
                },
                enabled = name.isNotBlank() && baseUrl.isNotBlank()
            ) { Text("保存") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        }
    )
}

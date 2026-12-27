package com.linkswift.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.linkswift.android.BrowserState
import com.linkswift.android.DriveUiState
import com.linkswift.android.FolderPlanUiState
import com.linkswift.android.PanAuthKinds
import com.linkswift.android.TokenCredentialInput
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.PanId
import com.linkswift.core.model.WebDavMountConfig

@Composable
fun DrivesTab(
    state: DriveUiState,
    lanzouResolving: Boolean,
    onLaunchAuth: (PanId) -> Unit,
    onBrowse: (String) -> Unit,
    onClearCredentials: (PanId) -> Unit,
    onAddDirectLink: (String, String) -> Unit,
    onSavePanToken: (PanId, TokenCredentialInput, () -> Unit) -> Unit,
    onResolveLanzou: (
        shareUrl: String,
        password: String?,
        onSuccess: () -> Unit,
        onError: (String) -> Unit
    ) -> Unit,
    onOpenSettings: () -> Unit
) {
    var showDirectDialog by remember { mutableStateOf(false) }
    var tokenDialogPan by remember { mutableStateOf<PanId?>(null) }
    var showLanzouDialog by remember { mutableStateOf(false) }
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        contentPadding = PaddingValues(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(Modifier.weight(1f)) {
                    Text(
                        "网盘台",
                        style = MaterialTheme.typography.headlineMedium,
                        fontWeight = FontWeight.Bold
                    )
                    Text(
                        "浏览网盘目录，选择文件或整个文件夹即可多线程入队下载",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                Button(onClick = { showDirectDialog = true }) {
                    Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(4.dp))
                    Text("直链")
                }
            }
        }
        item {
            Text("全部 10 盘已支持", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            Text(
                "9 个目录型网盘支持目录浏览与多线程直链下载；蓝奏云支持免登录分享链接直解。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
        }
        items(PanAuthKinds.DIRECTORY_PANS, key = { it.name }) { pan ->
            CloudDriveCard(
                pan = pan,
                authenticated = state.isAuthenticated(pan),
                loading = state.loading,
                onBrowse = { onBrowse(pan.name.lowercase()) },
                onLogin = {
                    if (PanAuthKinds.isTokenPan(pan)) {
                        tokenDialogPan = pan
                    } else {
                        onLaunchAuth(pan)
                    }
                },
                onClear = { onClearCredentials(pan) }
            )
        }
        item {
            LanzouShareCard(onOpen = { showLanzouDialog = true })
        }
        item {
            WebDavSection(
                mounts = state.webDavMounts,
                loading = state.loading,
                onBrowse = onBrowse,
                onManage = onOpenSettings
            )
        }
        item {
            Text(
                "登录凭据按网盘分区加密保存；WebView 在导入后立即清空全局 Cookie；日志与无密配置不会包含 Cookie、Token 或 WebDAV 密码。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 4.dp, bottom = 12.dp)
            )
        }
    }
    if (showDirectDialog) {
        DirectLinkDialog(
            onDismiss = { showDirectDialog = false },
            onConfirm = { url, name ->
                onAddDirectLink(url, name)
                showDirectDialog = false
            }
        )
    }
    tokenDialogPan?.let { pan ->
        PanTokenDialog(
            panId = pan,
            onDismiss = { tokenDialogPan = null },
            onConfirm = { input ->
                onSavePanToken(pan, input) { if (tokenDialogPan == pan) tokenDialogPan = null }
            }
        )
    }
    if (showLanzouDialog) {
        LanzouResolveDialog(
            resolving = lanzouResolving,
            onDismiss = { showLanzouDialog = false },
            onConfirm = { url, password, onError ->
                onResolveLanzou(
                    url,
                    password,
                    { showLanzouDialog = false },
                    onError
                )
            }
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CloudDriveCard(
    pan: PanId,
    authenticated: Boolean,
    loading: Boolean,
    onBrowse: () -> Unit,
    onLogin: () -> Unit,
    onClear: () -> Unit
) {
    val accent = parseAccent(pan.accentColor)
    val isTokenPan = PanAuthKinds.isTokenPan(pan)
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    modifier = Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(accent),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        pan.shortName.take(1),
                        color = Color.White,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(pan.displayName, style = MaterialTheme.typography.titleMedium)
                    Text(
                        when {
                            authenticated && isTokenPan -> "已授权 · Token 已加密保存"
                            authenticated -> "已登录 · Cookie 按分区加密隔离"
                            isTokenPan -> "未配置 Token 凭据"
                            else -> "未登录或登录已过期"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (authenticated) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.error
                    )
                }
                Surface(
                    shape = RoundedCornerShape(50),
                    color = if (authenticated) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surfaceVariant
                ) {
                    Text(
                        if (authenticated) "已登录" else "未登录",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (authenticated) MaterialTheme.colorScheme.onPrimaryContainer else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
            Text(
                "目录浏览 · 多线程直链解析 · 403/410 自动续链",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(10.dp))
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                if (authenticated) {
                    Button(onClick = onBrowse, enabled = !loading) { Text("浏览文件") }
                    OutlinedButton(onClick = onLogin) {
                        Text(if (isTokenPan) "更新 Token" else "重新登录")
                    }
                    TextButton(onClick = onClear) { Text("清除凭据") }
                } else {
                    Button(onClick = onLogin) {
                        Text(if (isTokenPan) "配置 ${pan.shortName} Token" else "登录 ${pan.shortName}")
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun WebDavSection(
    mounts: List<WebDavMountConfig>,
    loading: Boolean,
    onBrowse: (String) -> Unit,
    onManage: () -> Unit
) {
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("WebDAV 挂载点", style = MaterialTheme.typography.titleMedium)
                    Text(
                        "Basic Auth · PROPFIND 目录浏览 · 最多 16 个挂载点",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant
                    )
                }
                TextButton(onClick = onManage) { Text("管理") }
            }
            if (mounts.isEmpty()) {
                Spacer(Modifier.height(8.dp))
                Text(
                    "尚未添加 WebDAV 挂载点，请前往设置页添加。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            } else {
                Spacer(Modifier.height(8.dp))
                mounts.forEachIndexed { index, mount ->
                    if (index > 0) HorizontalDivider(Modifier.padding(vertical = 8.dp))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(mount.name, style = MaterialTheme.typography.titleSmall)
                            Text(
                                mount.baseUrl + (if (mount.hasPassword) " · 已保存密码" else " · 无密码"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                        Spacer(Modifier.width(8.dp))
                        OutlinedButton(
                            onClick = { onBrowse("webdav:${mount.id}") },
                            enabled = !loading
                        ) { Text("浏览") }
                    }
                }
            }
        }
    }
}

@Composable
private fun LanzouShareCard(onOpen: () -> Unit) {
    val pan = PanId.LANZOU
    val accent = parseAccent(pan.accentColor)
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
    ) {
        Column(Modifier.padding(16.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(
                    modifier = Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(accent),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        pan.shortName.take(1),
                        color = Color.White,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.Bold
                    )
                }
                Spacer(Modifier.width(12.dp))
                Column(Modifier.weight(1f)) {
                    Text(pan.displayName, style = MaterialTheme.typography.titleMedium)
                    Text(
                        "免登录 · 分享链接原生直解 · 多线程下载",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.primary
                    )
                }
                Surface(
                    shape = RoundedCornerShape(50),
                    color = MaterialTheme.colorScheme.primaryContainer
                ) {
                    Text(
                        "免登录",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onPrimaryContainer,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                    )
                }
            }
            Spacer(Modifier.height(10.dp))
            Text(
                "粘贴蓝奏云分享链接（可附带提取码），原生解析单文件直链后直接入队下载。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            Spacer(Modifier.height(10.dp))
            Button(onClick = onOpen) { Text("解析蓝奏云分享链接") }
        }
    }
}

@Composable
private fun LanzouResolveDialog(
    resolving: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (
        shareUrl: String,
        password: String?,
        onError: (String) -> Unit
    ) -> Unit
) {
    var url by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var error by remember { mutableStateOf<String?>(null) }
    AlertDialog(
        onDismissRequest = { if (!resolving) onDismiss() },
        title = { Text("蓝奏云分享链接直解") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "支持 lanzou*.com / lanzou.cn / lanzn.com / lanzv.com 等分享页；解析成功后直接多线程入队并切换到下载中心。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                OutlinedTextField(
                    value = url,
                    onValueChange = {
                        url = it
                        error = null
                    },
                    label = { Text("蓝奏云分享链接") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = password,
                    onValueChange = {
                        password = it
                        error = null
                    },
                    label = { Text("提取码（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                if (resolving) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                        Spacer(Modifier.width(8.dp))
                        Text("正在解析分享链接…", style = MaterialTheme.typography.bodySmall)
                    }
                }
                val message = error
                if (message != null) {
                    Text(
                        message,
                        color = MaterialTheme.colorScheme.error,
                        style = MaterialTheme.typography.bodySmall
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    error = null
                    onConfirm(url, password.trim().takeIf { it.isNotEmpty() }) { message ->
                        error = message
                    }
                },
                enabled = url.isNotBlank() && !resolving
            ) { Text(if (resolving) "解析中…" else "解析并下载") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !resolving) { Text("取消") }
        }
    )
}

@Composable
private fun DirectLinkDialog(
    onDismiss: () -> Unit,
    onConfirm: (String, String) -> Unit
) {
    var url by remember { mutableStateOf("") }
    var name by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("添加直链下载") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text("HTTP(S) 直链地址") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text("文件名（可选）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth()
                )
            }
        },
        confirmButton = {
            TextButton(
                onClick = { onConfirm(url, name) },
                enabled = url.isNotBlank()
            ) { Text("加入下载") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        }
    )
}

@Composable
fun BrowserScreen(
    state: BrowserState,
    busyEntryId: String?,
    folderPlanState: FolderPlanUiState = FolderPlanUiState.Idle,
    onBack: () -> Unit,
    onClose: () -> Unit,
    onRefresh: () -> Unit,
    onCrumbClick: (Int) -> Unit,
    onOpenEntry: (DriveEntry) -> Unit,
    onDownloadEntry: (DriveEntry) -> Unit,
    onLoadMore: () -> Unit,
    onDownloadFolder: (DriveEntry) -> Unit = {},
    onCancelFolderPlan: () -> Unit = {},
    onDismissFolderPlan: () -> Unit = {}
) {
    Column(Modifier.fillMaxSize()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            IconButton(onClick = onBack) {
                Icon(Icons.Default.ArrowBack, contentDescription = "返回")
            }
            Column(Modifier.weight(1f)) {
                Text(state.title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(
                    state.page.path,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
            IconButton(onClick = onRefresh, enabled = !state.loading) {
                Icon(Icons.Default.Refresh, contentDescription = "刷新")
            }
            IconButton(onClick = onClose) {
                Icon(Icons.Default.Close, contentDescription = "关闭")
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            state.crumbs.forEachIndexed { index, crumb ->
                if (index > 0) {
                    Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 2.dp))
                }
                TextButton(
                    onClick = { onCrumbClick(index) },
                    enabled = index != state.crumbs.lastIndex,
                    contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp)
                ) {
                    Text(crumb.label, maxLines = 1)
                }
            }
        }
        if (state.loading) {
            LinearProgressIndicator(Modifier.fillMaxWidth())
        }
        when (val planState = folderPlanState) {
            is FolderPlanUiState.Scanning -> {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 4.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text(
                                "正在扫描文件夹「${planState.folderName}」",
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                "已扫描 ${planState.dirsScanned} 个目录 · 发现 ${planState.filesFound} 个文件",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                        TextButton(onClick = onCancelFolderPlan) { Text("取消") }
                    }
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                }
            }
            is FolderPlanUiState.Completed -> {
                Card(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    colors = CardDefaults.cardColors(
                        containerColor = MaterialTheme.colorScheme.primaryContainer
                    )
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            planState.summary.message,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onPrimaryContainer
                        )
                        TextButton(onClick = onDismissFolderPlan) { Text("知道了") }
                    }
                }
            }
            is FolderPlanUiState.Failed -> {
                Card(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                    colors = CardDefaults.cardColors(
                        containerColor = MaterialTheme.colorScheme.errorContainer
                    )
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(
                            planState.message,
                            modifier = Modifier.weight(1f),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onErrorContainer
                        )
                        TextButton(onClick = onDismissFolderPlan) { Text("关闭") }
                    }
                }
            }
            FolderPlanUiState.Idle -> Unit
        }
        val error = state.error
        if (error != null && !state.loading) {
            Card(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        error,
                        modifier = Modifier.weight(1f),
                        color = MaterialTheme.colorScheme.onErrorContainer,
                        style = MaterialTheme.typography.bodySmall
                    )
                    TextButton(onClick = onRefresh) { Text("重试") }
                }
            }
        }
        if (!state.loading && error == null && state.page.entries.isEmpty()) {
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                Text("该目录为空", color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                items(state.page.entries, key = { it.id + ":" + it.path }) { entry ->
                    val scanning = folderPlanState as? FolderPlanUiState.Scanning
                    EntryRow(
                        entry = entry,
                        busy = busyEntryId == entry.id,
                        downloadEnabled = busyEntryId == null,
                        folderDownloadEnabled = scanning == null,
                        folderScanning = scanning != null && entry.isDir && scanning.folderId == entry.id,
                        onOpen = { onOpenEntry(entry) },
                        onDownload = { onDownloadEntry(entry) },
                        onDownloadFolder = { onDownloadFolder(entry) }
                    )
                }
                if (state.page.hasMore) {
                    item {
                        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                            if (state.loadingMore) {
                                CircularProgressIndicator(Modifier.size(26.dp), strokeWidth = 2.5.dp)
                            } else {
                                OutlinedButton(onClick = onLoadMore) { Text("加载更多") }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun EntryRow(
    entry: DriveEntry,
    busy: Boolean,
    downloadEnabled: Boolean,
    folderDownloadEnabled: Boolean,
    folderScanning: Boolean,
    onOpen: () -> Unit,
    onDownload: () -> Unit,
    onDownloadFolder: () -> Unit
) {
    Card(
        modifier = if (entry.isDir) Modifier.clickable(onClick = onOpen) else Modifier,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surface)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                if (entry.isDir) "📁" else "📄",
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.padding(end = 10.dp)
            )
            Column(Modifier.weight(1f)) {
                Text(entry.name, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                val meta = if (entry.isDir) {
                    "文件夹"
                } else {
                    listOf(
                        formatBytes(entry.sizeBytes),
                        if (entry.updatedAtEpochMs > 0L) formatEpochMs(entry.updatedAtEpochMs) else "时间未知"
                    ).joinToString(" · ")
                }
                Text(meta, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (entry.isDir) {
                OutlinedButton(
                    onClick = onDownloadFolder,
                    enabled = folderDownloadEnabled && !folderScanning,
                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 6.dp)
                ) {
                    if (folderScanning) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(14.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.primary
                        )
                        Spacer(Modifier.width(4.dp))
                        Text("扫描中", style = MaterialTheme.typography.labelSmall)
                    } else {
                        Text("下载文件夹", style = MaterialTheme.typography.labelSmall)
                    }
                }
                IconButton(onClick = onOpen) {
                    Icon(Icons.Default.KeyboardArrowRight, contentDescription = "打开目录")
                }
            } else {
                Button(
                    onClick = onDownload,
                    enabled = downloadEnabled,
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp)
                ) {
                    if (busy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = MaterialTheme.colorScheme.onPrimary
                        )
                    } else {
                        Text("下载")
                    }
                }
            }
        }
    }
}

private fun parseAccent(hex: String?): Color = try {
    if (hex.isNullOrBlank()) Color(0xFF0F766E) else Color(android.graphics.Color.parseColor(hex))
} catch (_: Exception) {
    Color(0xFF0F766E)
}

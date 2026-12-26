package com.linkswift.app.share

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.linkswift.android.PanAuthKinds
import com.linkswift.android.TokenCredentialInput
import com.linkswift.android.ui.PanTokenDialog
import com.linkswift.core.model.PanId
import com.linkswift.core.model.ParsedLink

/**
 * Share recognition bottom sheet: shows the recognized pan share or direct link,
 * supports one-tap copy for extraction codes and direct link enqueue, and routes
 * pan share links to login / drive browsing. `onEnqueueDirect(url, suggestedName)`
 * receives a ready-to-enqueue direct URL and safe file name.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ShareReceiveSheet(
    extracted: ExtractedShareIntent,
    onDismiss: () -> Unit,
    onEnqueueDirect: (url: String, suggestedName: String) -> Unit,
    modifier: Modifier = Modifier,
    isPanAuthenticated: (PanId) -> Boolean = { false },
    lanzouResolving: Boolean = false,
    onResolveLanzou: (
        shareUrl: String,
        password: String?,
        onError: (String) -> Unit
    ) -> Unit = { _, _, _ -> },
    onOpenPan: (PanId) -> Unit = {},
    onLaunchAuth: (PanId) -> Unit = {},
    onSavePanToken: (PanId, TokenCredentialInput) -> Unit = { _, _ -> },
    onMessage: (String) -> Unit = {}
) {
    val context = LocalContext.current
    var tokenDialogPan by remember { mutableStateOf<PanId?>(null) }

    fun copyText(text: String, label: String) {
        try {
            val manager = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            manager?.setPrimaryClip(ClipData.newPlainText(label, text))
            onMessage("已复制$label")
        } catch (_: Exception) {
            onMessage("复制失败")
        }
    }

    ModalBottomSheet(onDismissRequest = onDismiss, modifier = modifier) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Text(
                "识别到链接",
                style = MaterialTheme.typography.titleLarge,
                fontWeight = FontWeight.Bold
            )
            Text(
                "来源：${extracted.sourceLabel}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )

            when (val primary = extracted.primary) {
                null -> {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant
                    ) {
                        Text(
                            "未识别到有效的网盘分享链接或直链，请复制包含链接的文本后重试。",
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.padding(14.dp)
                        )
                    }
                }
                is ParsedLink.Direct -> {
                    val suggestedName = ShareIntentExtractor.suggestedDirectFileName(primary)
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Text(
                                "HTTP(S) 直链",
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.primary
                            )
                            Text(
                                suggestedName,
                                style = MaterialTheme.typography.titleMedium,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis
                            )
                            Text(
                                primary.url,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    Button(
                        onClick = { onEnqueueDirect(primary.url, suggestedName) },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("多线程下载入队")
                    }
                    OutlinedButton(
                        onClick = { copyText(primary.url, "直链") },
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Text("复制直链")
                    }
                }
                is ParsedLink.PanShare -> {
                    val pan = primary.panId
                    val extractCode = primary.extractCode
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = MaterialTheme.colorScheme.surfaceVariant
                    ) {
                        Column(
                            modifier = Modifier.padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(
                                    pan.displayName,
                                    style = MaterialTheme.typography.titleMedium,
                                    modifier = Modifier.weight(1f)
                                )
                                if (extractCode != null) {
                                    Surface(
                                        shape = RoundedCornerShape(50),
                                        color = MaterialTheme.colorScheme.primaryContainer
                                    ) {
                                        Text(
                                            "提取码 $extractCode",
                                            style = MaterialTheme.typography.labelMedium,
                                            color = MaterialTheme.colorScheme.onPrimaryContainer,
                                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                                        )
                                    }
                                }
                            }
                            Text(
                                "规范化分享链接",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                            Text(
                                primary.url,
                                style = MaterialTheme.typography.bodySmall,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis
                            )
                        }
                    }
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = { copyText(primary.url, "分享链接") }) {
                            Text("复制链接")
                        }
                        if (extractCode != null) {
                            OutlinedButton(onClick = { copyText(extractCode, "提取码") }) {
                                Text("复制提取码")
                            }
                        }
                    }
                    if (pan == PanId.LANZOU) {
                        LanzouShareSection(
                            shareUrl = primary.url,
                            initialPassword = extractCode.orEmpty(),
                            resolving = lanzouResolving,
                            onResolve = onResolveLanzou
                        )
                    } else if (pan.isCloudPan) {
                        val authenticated = isPanAuthenticated(pan)
                        val isTokenPan = PanAuthKinds.isTokenPan(pan)
                        Button(
                            onClick = {
                                when {
                                    authenticated -> onOpenPan(pan)
                                    isTokenPan -> tokenDialogPan = pan
                                    else -> onLaunchAuth(pan)
                                }
                            },
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text(
                                when {
                                    authenticated -> "打开 ${pan.shortName} 网盘"
                                    isTokenPan -> "配置 ${pan.shortName} Token 凭据"
                                    else -> "去登录 ${pan.shortName} 并授权"
                                }
                            )
                        }
                        if (!authenticated) {
                            Text(
                                if (isTokenPan) {
                                    "${pan.displayName}使用访问令牌授权；令牌加密保存在本机，不进入日志或导出配置。"
                                } else {
                                    "登录完成后即可在网盘台浏览目录并选择文件下载；一次性 WebView 导入凭据后会立即清空全局 Cookie。"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant
                            )
                        }
                    } else {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = MaterialTheme.colorScheme.surfaceVariant
                        ) {
                            Text(
                                "${pan.displayName} 分享链接暂不支持直接打开，请先复制链接与提取码。",
                                style = MaterialTheme.typography.bodySmall,
                                modifier = Modifier.padding(12.dp)
                            )
                        }
                    }
                }
            }

            if (extracted.hasMultipleLinks) {
                Text(
                    "文本中另有 ${extracted.links.size - 1} 个链接，当前仅展示首个识别结果。",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
            }
            TextButton(
                onClick = onDismiss,
                modifier = Modifier.align(Alignment.End)
            ) {
                Text("关闭")
            }
        }
    }

    tokenDialogPan?.let { pan ->
        PanTokenDialog(
            panId = pan,
            onDismiss = { tokenDialogPan = null },
            onConfirm = { input ->
                onSavePanToken(pan, input)
                tokenDialogPan = null
            }
        )
    }
}

@Composable
private fun LanzouShareSection(
    shareUrl: String,
    initialPassword: String,
    resolving: Boolean,
    onResolve: (String, String?, (String) -> Unit) -> Unit
) {
    var password by remember(shareUrl, initialPassword) { mutableStateOf(initialPassword) }
    var error by remember(shareUrl, initialPassword) { mutableStateOf<String?>(null) }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = MaterialTheme.colorScheme.surfaceVariant
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Text(
                "蓝奏云免登录分享直解",
                style = MaterialTheme.typography.labelMedium,
                color = MaterialTheme.colorScheme.primary
            )
            Text(
                "已自动预填解析到的提取码，可直接补填或修改后解析，成功后自动入队多线程下载。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant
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
            val message = error
            if (message != null) {
                Text(
                    message,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error
                )
            }
        }
    }
    Button(
        onClick = {
            error = null
            onResolve(shareUrl, password.trim().takeIf { it.isNotEmpty() }) { msg -> error = msg }
        },
        enabled = !resolving,
        modifier = Modifier.fillMaxWidth()
    ) {
        Text(if (resolving) "正在解析并加入队列…" else "解析并多线程下载")
    }
}

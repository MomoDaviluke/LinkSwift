package com.linkswift.app.auth

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.Color as AndroidColor
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.linkswift.core.auth.IsolatedCookieStore
import com.linkswift.core.model.PanId
import kotlinx.coroutines.launch
import java.util.concurrent.atomic.AtomicBoolean

/**
 * One-shot WebView login screen for cookie-authenticated pans (Quark, UC,
 * TCloud, MCloud, Baidu). Global CookieManager/WebStorage state is wiped before
 * loading the login page and after importing the captured cookies into the
 * pan's isolated partition.
 */
@OptIn(ExperimentalMaterial3Api::class)
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun PanAuthScreen(
    panId: PanId,
    cookieStore: IsolatedCookieStore,
    onAuthSuccess: (PanId) -> Unit,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    initialUseDesktopUa: Boolean = true
) {
    val spec = remember(panId) { PanAuthSpecs.forPan(panId) }
    if (spec == null) {
        UnsupportedPanAuthScreen(
            panId = panId,
            onDismiss = onDismiss,
            modifier = modifier
        )
        return
    }
    val authSpec = spec
    val bridge = remember(cookieStore) { PanAuthCookieBridge(cookieStore) }
    val scope = rememberCoroutineScope()
    val cookieManager = remember { CookieManager.getInstance() }
    var useDesktopUa by remember { mutableStateOf(initialUseDesktopUa) }
    var statusText by remember { mutableStateOf("正在清理浏览器会话…") }
    var busy by remember { mutableStateOf(false) }
    var detectedLoginCookie by remember { mutableStateOf(false) }
    var detectedCookieNames by remember { mutableStateOf<Set<String>>(emptySet()) }
    val webViewHolder = remember { mutableStateOf<WebView?>(null) }
    val finalized = remember { AtomicBoolean(false) }
    val dismissing = remember { AtomicBoolean(false) }
    val autoImportTriggered = remember { AtomicBoolean(false) }

    fun dismissAndClear() {
        if (dismissing.getAndSet(true)) return
        val webView = webViewHolder.value
        runCatching { webView?.stopLoading() }
        busy = true
        statusText = "正在清理浏览器会话…"
        scope.launch {
            try {
                bridge.clearGlobalBrowserSession(webView)
            } finally {
                dismissing.set(false)
                busy = false
                onDismiss()
            }
        }
    }

    fun finalizeImport() {
        if (finalized.get() || dismissing.get()) return
        val webView = webViewHolder.value
        val header = bridge.captureCookieHeader(authSpec, webView?.url)
        val matched = PanAuthCookieRules.matchedLoginCookies(authSpec, header)
        val complete = PanAuthCookieRules.isLoginSatisfied(authSpec, header)
        val missing = PanAuthCookieRules.missingRequiredCookies(authSpec, header)
        detectedLoginCookie = complete
        detectedCookieNames = matched
        if (!complete) {
            autoImportTriggered.set(false)
            statusText = if (matched.isEmpty()) {
                "未检测到关键登录 Cookie（需要 ${authSpec.requirementLabel()}），请先在页面完成登录"
            } else {
                "关键登录 Cookie 未齐，仍缺少：${missing.joinToString(" / ")}，请继续完成登录"
            }
            return
        }
        if (!finalized.compareAndSet(false, true)) return
        busy = true
        statusText = "正在加密保存登录凭据…"
        scope.launch {
            try {
                val result = bridge.importCapturedCookies(authSpec, header, requireLoginCookie = true)
                if (!result.success) {
                    finalized.set(false)
                    autoImportTriggered.set(false)
                    busy = false
                    statusText = "未检测到可导入的登录 Cookie，请确认已完成登录"
                    return@launch
                }
                statusText = "凭据已保存到 ${authSpec.displayName} 独立分区，正在清理浏览器会话…"
                runCatching { webView?.stopLoading() }
                runCatching { bridge.clearGlobalBrowserSession(webView) }
                onAuthSuccess(authSpec.panId)
            } catch (_: Exception) {
                finalized.set(false)
                autoImportTriggered.set(false)
                busy = false
                statusText = "保存登录凭据失败，请重试"
            }
        }
    }

    fun applyUserAgent(useDesktop: Boolean) {
        if (busy || useDesktopUa == useDesktop) return
        useDesktopUa = useDesktop
        webViewHolder.value?.let { webView ->
            webView.settings.userAgentString = authSpec.userAgent(useDesktop)
            webView.reload()
        }
        statusText = "已切换为${if (useDesktop) "桌面" else "移动"} UA，请在页面重新登录"
    }

    BackHandler {
        if (busy) return@BackHandler
        val webView = webViewHolder.value
        if (webView != null && webView.canGoBack()) {
            webView.goBack()
        } else {
            dismissAndClear()
        }
    }

    val webViewInstance = webViewHolder.value
    LaunchedEffect(authSpec.panId, webViewInstance) {
        val webView = webViewInstance ?: return@LaunchedEffect
        busy = true
        statusText = "正在清理浏览器会话…"
        cookieManager.setAcceptCookie(true)
        webView.settings.userAgentString = authSpec.userAgent(useDesktopUa)
        runCatching { webView.clearCache(true) }
        webView.clearHistory()
        val ready = try {
            bridge.clearGlobalBrowserSession(webView)
        } finally {
            busy = false
        }
        if (!ready) {
            statusText = "会话清理失败，请关闭后重新登录"
            return@LaunchedEffect
        }
        webView.settings.userAgentString = authSpec.userAgent(useDesktopUa)
        runCatching { webView.loadUrl(authSpec.loginUrl) }
        statusText = "请在页面完成登录，检测到关键 Cookie 后将自动导入"
    }

    DisposableEffect(Unit) {
        onDispose {
            val webView = webViewHolder.value
            webViewHolder.value = null
            runCatching { webView?.stopLoading() }
            runCatching { webView?.loadUrl("about:blank") }
            runCatching { webView?.clearHistory() }
            runCatching { webView?.removeAllViews() }
            runCatching { webView?.destroy() }
            // Best-effort synchronous wipe if the screen is disposed without the
            // suspend clear path completing (e.g., Activity finish).
            runCatching {
                val manager = CookieManager.getInstance()
                manager.removeAllCookies(null)
                manager.removeSessionCookies(null)
                manager.flush()
            }
            runCatching { WebStorage.getInstance().deleteAllData() }
        }
    }

    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = { dismissAndClear() }, enabled = !busy) {
                        Icon(Icons.Default.ArrowBack, contentDescription = "返回")
                    }
                },
                title = {
                    Column {
                        Text(
                            "登录 ${authSpec.displayName}",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold
                        )
                        Text(
                            "一次性会话 · 导入后清空全局 Cookie",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                },
                actions = {
                    TextButton(
                        onClick = { applyUserAgent(!useDesktopUa) },
                        enabled = !busy
                    ) {
                        Text(if (useDesktopUa) "UA:桌面" else "UA:移动")
                    }
                }
            )
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .navigationBarsPadding()
        ) {
            Surface(
                color = MaterialTheme.colorScheme.surfaceVariant,
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Column(Modifier.weight(1f)) {
                        Text(
                            statusText,
                            style = MaterialTheme.typography.bodySmall
                        )
                        if (detectedLoginCookie) {
                            Spacer(Modifier.height(2.dp))
                            Text(
                                "已检测到关键登录 Cookie：${detectedCookieNames.joinToString("、")}",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.primary
                            )
                        }
                    }
                    if (busy) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(18.dp),
                            strokeWidth = 2.dp
                        )
                    }
                }
            }
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
            ) {
                AndroidView(
                    factory = { ctx ->
                        WebView(ctx).apply {
                            setBackgroundColor(AndroidColor.WHITE)
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            settings.setSupportMultipleWindows(false)
                            settings.javaScriptCanOpenWindowsAutomatically = false
                            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                            settings.builtInZoomControls = false
                            settings.displayZoomControls = false
                            settings.loadWithOverviewMode = true
                            settings.useWideViewPort = true
                            settings.userAgentString = authSpec.userAgent(useDesktopUa)
                            CookieManager.getInstance().setAcceptCookie(true)
                            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
                            webViewClient = object : WebViewClient() {
                                override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                                    super.onPageStarted(view, url, favicon)
                                }

                                override fun onPageFinished(view: WebView?, url: String?) {
                                    super.onPageFinished(view, url)
                                    if (finalized.get() || dismissing.get()) return
                                    val header = bridge.captureCookieHeader(authSpec, url)
                                    val matched = PanAuthCookieRules.matchedLoginCookies(authSpec, header)
                                    val complete = PanAuthCookieRules.isLoginSatisfied(authSpec, header)
                                    val missing = PanAuthCookieRules.missingRequiredCookies(authSpec, header)
                                    detectedLoginCookie = complete
                                    detectedCookieNames = matched
                                    if (!busy && complete &&
                                        autoImportTriggered.compareAndSet(false, true)
                                    ) {
                                        statusText = "已检测到完整登录 Cookie，正在自动导入…"
                                        view?.post { finalizeImport() }
                                    } else if (!busy) {
                                        statusText = when {
                                            complete -> "已检测到完整登录 Cookie，正在等待导入"
                                            matched.isNotEmpty() ->
                                                "关键登录 Cookie 未齐，仍缺少：${missing.joinToString(" / ")}"
                                            else -> "请在页面完成登录，检测到 ${authSpec.requirementLabel()} 后将自动导入"
                                        }
                                    }
                                }
                            }
                            webViewHolder.value = this
                        }
                    },
                    modifier = Modifier.fillMaxSize()
                )
            }
            Surface(
                tonalElevation = 2.dp,
                modifier = Modifier.fillMaxWidth()
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(12.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    OutlinedButton(
                        onClick = { dismissAndClear() },
                        enabled = !busy,
                        modifier = Modifier.weight(1f)
                    ) {
                        Text("退出")
                    }
                    Button(
                        onClick = { finalizeImport() },
                        enabled = !busy && !finalized.get(),
                        modifier = Modifier.weight(1.4f)
                    ) {
                        Text("完成并导入隔离分区")
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun UnsupportedPanAuthScreen(
    panId: PanId,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier
) {
    Scaffold(
        modifier = modifier.fillMaxSize(),
        topBar = {
            TopAppBar(
                navigationIcon = {
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Default.ArrowBack, contentDescription = "返回")
                    }
                },
                title = { Text("暂不支持登录") }
            )
        }
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .padding(20.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            Text(
                "${panId.displayName} 暂不支持一键 WebView 登录",
                style = MaterialTheme.typography.titleMedium
            )
            Text(
                "当前仅支持 Cookie 认证网盘（夸克、UC、天翼、移动、百度）的一次性登录凭据导入；Token 网盘请在网盘台配置访问令牌。",
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant
            )
            OutlinedButton(onClick = onDismiss, modifier = Modifier.fillMaxWidth()) {
                Text("关闭")
            }
        }
    }
}

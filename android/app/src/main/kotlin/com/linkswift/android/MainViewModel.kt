package com.linkswift.android

import android.app.Activity
import android.app.Application
import android.content.ContentResolver
import android.net.Uri
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.linkswift.app.share.ClipboardLinkWatcher
import com.linkswift.app.share.ExtractedShareIntent
import com.linkswift.core.auth.PortableSettingsCodec
import com.linkswift.core.auth.WebDavMountInput
import com.linkswift.core.download.EnqueueDownloadRequest
import com.linkswift.core.driver.WebDavConnectionResult
import com.linkswift.core.driver.WebDavDriver
import com.linkswift.core.model.AppSettings
import com.linkswift.core.model.DownloadSourceRef
import com.linkswift.core.model.DownloadTask
import com.linkswift.core.model.DownloadTelemetry
import com.linkswift.core.model.DriveEntry
import com.linkswift.core.model.DriveListPage
import com.linkswift.core.model.DriverError
import com.linkswift.core.model.PanId
import com.linkswift.core.model.SourceScope
import com.linkswift.core.model.WebDavMountConfig
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

enum class AppTab { DRIVES, DOWNLOADS, SETTINGS }

data class DriveUiState(
    val authenticatedPans: Set<PanId> = emptySet(),
    val webDavMounts: List<WebDavMountConfig> = emptyList(),
    val loading: Boolean = true
) {
    fun isAuthenticated(panId: PanId): Boolean = panId in authenticatedPans

    val quarkAuthenticated: Boolean get() = PanId.QUARK in authenticatedPans
    val baiduAuthenticated: Boolean get() = PanId.BAIDU in authenticatedPans
}

data class BrowserCrumb(val label: String, val dirId: String?)

data class BrowserState(
    val driverId: String,
    val title: String,
    val page: DriveListPage,
    val crumbs: List<BrowserCrumb>,
    val loading: Boolean = false,
    val loadingMore: Boolean = false,
    val error: String? = null
)

class MainViewModel(application: Application) : AndroidViewModel(application) {
    private val container = (application as LinkSwiftApplication).container

    val tasks: StateFlow<List<DownloadTask>> = container.downloadManager.tasksFlow
    val telemetry: StateFlow<DownloadTelemetry> = container.downloadManager.telemetry
    val settings: StateFlow<AppSettings> = container.settingsRepository.settings
    val logs: StateFlow<List<String>> = container.diagnosticLog.lines

    private val _messages = MutableSharedFlow<String>(extraBufferCapacity = 16)
    val messages: SharedFlow<String> = _messages.asSharedFlow()

    private val _selectedTab = MutableStateFlow(AppTab.DRIVES)
    val selectedTab: StateFlow<AppTab> = _selectedTab.asStateFlow()

    private val _driveState = MutableStateFlow(DriveUiState())
    val driveState: StateFlow<DriveUiState> = _driveState.asStateFlow()

    private val _browser = MutableStateFlow<BrowserState?>(null)
    val browser: StateFlow<BrowserState?> = _browser.asStateFlow()

    private val _shareUi = MutableStateFlow<ExtractedShareIntent?>(null)
    val shareUi: StateFlow<ExtractedShareIntent?> = _shareUi.asStateFlow()

    private val _busyEntryId = MutableStateFlow<String?>(null)
    val busyEntryId: StateFlow<String?> = _busyEntryId.asStateFlow()

    private val _lanzouResolving = MutableStateFlow(false)
    val lanzouResolving: StateFlow<Boolean> = _lanzouResolving.asStateFlow()

    private val folderPlanSession = FolderPlanSession()
    val folderPlanState: StateFlow<FolderPlanUiState> = folderPlanSession.state

    private val updateCheckFlow = UpdateCheckFlow(
        currentVersion = container.appVersionName,
        check = { forceRefresh -> container.appUpdateChecker.checkForUpdate(forceRefresh) }
    )
    val updateCheckState: StateFlow<UpdateCheckUiState> = updateCheckFlow.state

    private val folderDownloadFlow by lazy {
        FolderDownloadFlow(
            planFolder = { driver, folder, options, onProgress ->
                container.folderDownloadPlanner.plan(driver, folder, options, onProgress)
            },
            enqueue = { request -> container.downloadManager.enqueue(request) }
        )
    }

    private val clipboardWatcher = ClipboardLinkWatcher()
    private var browseJob: Job? = null
    private var loadMoreJob: Job? = null
    private var folderPlanJob: Job? = null
    private var updateCheckJob: Job? = null

    init {
        viewModelScope.launch { container.downloadManager.start() }
        refreshDriveState()
    }

    fun selectTab(tab: AppTab) {
        _selectedTab.value = tab
    }

    fun showMessage(message: String) {
        _messages.tryEmit(message)
    }

    fun refreshDriveState() {
        viewModelScope.launch {
            val state = withContext(Dispatchers.IO) {
                val authenticated = PanAuthKinds.AUTH_PANS.mapNotNull { panId ->
                    val driver = container.driverRegistry.get(panId) ?: return@mapNotNull null
                    val ok = runCatching { driver.checkAuth().authenticated }.getOrDefault(false)
                    if (ok) panId else null
                }.toSet()
                val mounts = runCatching { container.webDavMountStore.listPublic() }.getOrDefault(emptyList())
                DriveUiState(
                    authenticatedPans = authenticated,
                    webDavMounts = mounts,
                    loading = false
                )
            }
            _driveState.value = state
        }
    }

    fun onAuthActivityResult(resultCode: Int) {
        refreshDriveState()
        if (resultCode == Activity.RESULT_OK) {
            showMessage("登录凭据已导入，WebView 全局 Cookie 已清理")
        }
    }

    fun clearPanCredentials(panId: PanId) {
        viewModelScope.launch {
            withContext(Dispatchers.IO) { container.logoutPan(panId) }
            refreshDriveState()
            showMessage(
                if (panId == PanId.WEBDAV) {
                    "已清除全部 WebDAV 挂载点"
                } else {
                    "已退出并清除 ${panId.displayName} 的本地加密凭据"
                }
            )
        }
    }

    fun saveBaiduAccessToken(rawToken: String) {
        savePanTokenCredentials(PanId.BAIDU, TokenCredentialInput(accessToken = rawToken))
    }

    fun savePanTokenCredentials(panId: PanId, input: TokenCredentialInput, onSaved: () -> Unit = {}) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    container.credentialStore.saveTokenCredentials(panId, input)
                }
                refreshDriveState()
                onSaved()
                showMessage("${panId.displayName} 凭据已加密保存")
            } catch (e: IllegalArgumentException) {
                showMessage(e.message ?: "凭据格式不合法")
            } catch (_: Exception) {
                showMessage("保存 ${panId.displayName} 凭据失败")
            }
        }
    }

    // ---------- Lanzou share resolution ----------

    fun resolveLanzouShare(
        shareUrl: String,
        password: String? = null,
        onSuccess: () -> Unit = {},
        onError: (String) -> Unit = {}
    ) {
        if (_lanzouResolving.value) return
        _lanzouResolving.value = true
        viewModelScope.launch {
            try {
                val flow = LanzouShareFlow(
                    resolveLink = { url, code -> container.lanzouDriver.resolveShareLink(url, code) },
                    enqueue = { request -> container.downloadManager.enqueue(request) }
                )
                val task = withContext(Dispatchers.IO) {
                    flow.resolveAndEnqueue(shareUrl, password)
                }
                consumeCurrentShare()
                _selectedTab.value = AppTab.DOWNLOADS
                showMessage("已加入下载队列：${task.fileName}")
                onSuccess()
            } catch (e: CancellationException) {
                throw e
            } catch (e: IllegalArgumentException) {
                val message = e.message ?: "请输入蓝奏云分享链接"
                showMessage(message)
                onError(message)
            } catch (e: DriverError) {
                val message = e.message ?: "蓝奏云分享解析失败"
                showMessage(message)
                onError(message)
            } catch (_: Exception) {
                val message = "蓝奏云分享解析失败，请检查链接或提取码"
                showMessage(message)
                onError(message)
            } finally {
                _lanzouResolving.value = false
            }
        }
    }

    // ---------- Directory browsing ----------

    fun openDrive(driverId: String) {
        val driver = container.driverRegistry.getById(driverId)
        if (driver == null) {
            showMessage("该驱动暂不可用")
            return
        }
        _browser.value = BrowserState(
            driverId = driverId,
            title = driver.displayName,
            page = DriveListPage(driverId = driverId, path = "/"),
            crumbs = listOf(BrowserCrumb("根目录", null)),
            loading = true
        )
        loadPage(driverId, null)
    }

    fun openEntry(entry: DriveEntry) {
        if (!entry.isDir) {
            downloadEntry(entry)
            return
        }
        val current = _browser.value ?: return
        _browser.value = current.copy(
            crumbs = current.crumbs + BrowserCrumb(entry.name, entry.id),
            loading = true,
            error = null
        )
        loadPage(current.driverId, entry.id)
    }

    fun navigateToCrumb(index: Int) {
        val current = _browser.value ?: return
        if (index < 0 || index >= current.crumbs.size || index == current.crumbs.lastIndex) return
        val crumb = current.crumbs[index]
        _browser.value = current.copy(
            crumbs = current.crumbs.take(index + 1),
            loading = true,
            error = null
        )
        loadPage(current.driverId, crumb.dirId)
    }

    fun refreshBrowser() {
        val current = _browser.value ?: return
        val dirId = current.page.dirId ?: current.crumbs.lastOrNull()?.dirId
        _browser.value = current.copy(loading = true, error = null)
        loadPage(current.driverId, dirId)
    }

    fun navigateUpOrClose() {
        val current = _browser.value ?: return
        if (current.crumbs.size > 1) {
            navigateToCrumb(current.crumbs.size - 2)
        } else {
            closeBrowser()
        }
    }

    fun closeBrowser() {
        loadMoreJob?.cancel()
        browseJob?.cancel()
        browseJob = null
        _browser.value = null
    }

    private fun loadPage(driverId: String, dirId: String?) {
        loadMoreJob?.cancel()
        browseJob?.cancel()
        _browser.value = _browser.value?.copy(loadingMore = false)
        val driver = container.driverRegistry.getById(driverId)
        if (driver == null) {
            val cur = _browser.value
            if (cur != null && cur.driverId == driverId) {
                _browser.value = cur.copy(loading = false, error = "该驱动暂不可用")
            }
            return
        }
        browseJob = viewModelScope.launch {
            try {
                val page = withContext(Dispatchers.IO) { driver.listDir(dirId, null) }
                val current = _browser.value
                if (current == null || current.driverId != driverId) return@launch
                val crumbs = if (current.crumbs.size == 1 && current.crumbs.first().label == "根目录") {
                    listOf(BrowserCrumb(page.breadcrumbs.firstOrNull()?.label ?: "根目录", null))
                } else {
                    current.crumbs
                }
                _browser.value = current.copy(
                    page = page,
                    crumbs = crumbs,
                    loading = false,
                    error = null
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: DriverError) {
                val current = _browser.value
                if (current != null && current.driverId == driverId) {
                    _browser.value = current.copy(loading = false, error = e.message ?: "读取目录失败")
                }
            } catch (_: Exception) {
                val current = _browser.value
                if (current != null && current.driverId == driverId) {
                    _browser.value = current.copy(loading = false, error = "读取目录失败，请稍后重试")
                }
            }
        }
    }

    fun loadMoreEntries() {
        val current = _browser.value ?: return
        val cursor = current.page.nextCursor ?: return
        if (current.loadingMore || current.loading) return
        val driver = container.driverRegistry.getById(current.driverId) ?: return
        _browser.value = current.copy(loadingMore = true, error = null)
        loadMoreJob = viewModelScope.launch {
            try {
                val next = withContext(Dispatchers.IO) { driver.listDir(current.page.dirId, cursor) }
                val latest = _browser.value
                if (latest == null || latest.page !== current.page || latest.driverId != current.driverId) return@launch
                _browser.value = latest.copy(
                    page = latest.page.copy(
                        entries = latest.page.entries + next.entries,
                        hasMore = next.hasMore,
                        nextCursor = next.nextCursor
                    ),
                    loadingMore = false
                )
            } catch (e: CancellationException) {
                throw e
            } catch (e: DriverError) {
                val latest = _browser.value
                if (latest != null && latest.page === current.page && latest.driverId == current.driverId) {
                    _browser.value = latest.copy(loadingMore = false, error = e.message ?: "加载更多失败")
                }
            } catch (_: Exception) {
                val latest = _browser.value
                if (latest != null && latest.page === current.page && latest.driverId == current.driverId) {
                    _browser.value = latest.copy(loadingMore = false, error = "加载更多失败")
                }
            }
        }
    }

    fun downloadEntry(entry: DriveEntry) {
        if (entry.isDir) return
        val current = _browser.value
        val driverId = entry.driverId.ifBlank { current?.driverId.orEmpty() }
        val driver = container.driverRegistry.getById(driverId)
        if (driver == null) {
            showMessage("未找到对应的驱动")
            return
        }
        if (_busyEntryId.value != null) return
        _busyEntryId.value = entry.id
        viewModelScope.launch {
            try {
                val link = withContext(Dispatchers.IO) { driver.resolveDownload(entry) }
                val panId = entry.panId ?: driver.panId
                val sourceRef = if (panId.isCloudPan) {
                    DownloadSourceRef(panId, entry.id, SourceScope.DRIVE)
                } else {
                    null
                }
                val task = container.downloadManager.enqueue(
                    EnqueueDownloadRequest(
                        url = link.url,
                        fileName = link.fileName,
                        headers = link.headers,
                        mirrorUrls = link.mirrorUrls,
                        panId = panId,
                        sourceRef = sourceRef,
                        threads = link.recommendedThreads,
                        serverSpeedCapHint = link.serverSpeedCapHint
                    )
                )
                showMessage("已加入下载队列：${task.fileName}")
            } catch (e: DriverError) {
                showMessage(e.message ?: "解析下载链接失败")
            } catch (_: Exception) {
                showMessage("解析下载链接失败")
            } finally {
                _busyEntryId.value = null
            }
        }
    }

    // ---------- Native folder recursive download ----------

    fun downloadFolder(driverId: String, folder: DriveEntry) {
        if (!folder.isDir) return
        if (folderPlanJob?.isActive == true) {
            showMessage("正在扫描文件夹，请等待完成或先取消当前扫描")
            return
        }
        val resolvedDriverId = driverId.ifBlank { folder.driverId }
        val driver = container.driverRegistry.getById(resolvedDriverId)
        if (driver == null) {
            val failedToken = folderPlanSession.start(
                folder.id,
                folder.name.ifBlank { "文件夹" }
            )
            folderPlanSession.fail(failedToken, folder.name, "未找到对应的驱动")
            showMessage("未找到对应的驱动")
            return
        }
        val folderId = folder.id
        val folderName = folder.name.ifBlank { "文件夹" }
        val token = folderPlanSession.start(folderId, folderName)
        val job = viewModelScope.launch {
            val selfJob = currentCoroutineContext()[Job]
            try {
                val summary = withContext(Dispatchers.IO) {
                    folderDownloadFlow.planAndEnqueue(
                        driver = driver,
                        driverId = resolvedDriverId,
                        folder = folder,
                        onProgress = { dirsScanned, filesFound ->
                            if (selfJob?.isActive == true) {
                                folderPlanSession.updateProgress(
                                    token = token,
                                    folderId = folderId,
                                    folderName = folderName,
                                    dirsScanned = dirsScanned,
                                    filesFound = filesFound
                                )
                            }
                        }
                    )
                }
                if (folderPlanSession.complete(token, summary)) {
                    showMessage(summary.message)
                }
            } catch (e: CancellationException) {
                if (folderPlanSession.onCancelled(token)) {
                    showMessage("已取消文件夹扫描")
                }
                throw e
            } catch (e: DriverError) {
                val message = e.message ?: "文件夹扫描失败"
                if (folderPlanSession.fail(token, folderName, message)) {
                    showMessage(message)
                }
            } catch (_: Exception) {
                val message = "文件夹扫描失败，请稍后重试"
                if (folderPlanSession.fail(token, folderName, message)) {
                    showMessage(message)
                }
            } finally {
                if (folderPlanJob === selfJob) folderPlanJob = null
            }
        }
        folderPlanJob = job
    }

    fun cancelFolderDownloadPlan() {
        val job = folderPlanJob ?: return
        folderPlanJob = null
        // Invalidate the generation before cancelling so a job finishing concurrently
        // can never publish Completed / overwrite the reset state.
        val wasScanning = folderPlanSession.cancelActive()
        job.cancel()
        if (wasScanning) {
            showMessage("已取消文件夹扫描")
        }
    }

    fun dismissFolderPlanStatus() {
        folderPlanSession.dismissStatus()
    }

    fun enqueueDirectLink(rawUrl: String, rawFileName: String) {
        val url = rawUrl.trim()
        if (url.isEmpty()) {
            showMessage("请输入 HTTP(S) 直链地址")
            return
        }
        viewModelScope.launch {
            try {
                val entry = DriveEntry(
                    id = url,
                    name = rawFileName.trim(),
                    path = "/download",
                    isDir = false,
                    panId = PanId.DIRECT,
                    driverId = "direct"
                )
                val link = withContext(Dispatchers.IO) { container.directLinkDriver.resolveDownload(entry) }
                val task = container.downloadManager.enqueue(
                    EnqueueDownloadRequest(
                        url = link.url,
                        fileName = link.fileName,
                        panId = PanId.DIRECT,
                        threads = link.recommendedThreads,
                        serverSpeedCapHint = link.serverSpeedCapHint
                    )
                )
                showMessage("已加入下载队列：${task.fileName}")
            } catch (e: DriverError) {
                showMessage(e.message ?: "直链地址不合法")
            } catch (_: Exception) {
                showMessage("直链地址不合法")
            }
        }
    }

    fun downloadDirectFromShare(rawUrl: String, suggestedName: String) {
        viewModelScope.launch {
            try {
                val url = rawUrl.trim()
                if (url.isEmpty()) {
                    showMessage("直链地址不合法")
                    return@launch
                }
                val entry = DriveEntry(
                    id = url,
                    name = suggestedName.trim(),
                    path = "/download",
                    isDir = false,
                    panId = PanId.DIRECT,
                    driverId = "direct"
                )
                val resolved = withContext(Dispatchers.IO) { container.directLinkDriver.resolveDownload(entry) }
                val task = container.downloadManager.enqueue(
                    EnqueueDownloadRequest(
                        url = resolved.url,
                        fileName = resolved.fileName,
                        panId = PanId.DIRECT,
                        threads = resolved.recommendedThreads,
                        serverSpeedCapHint = resolved.serverSpeedCapHint
                    )
                )
                consumeCurrentShare()
                _selectedTab.value = AppTab.DOWNLOADS
                showMessage("已加入下载队列：${task.fileName}")
            } catch (e: DriverError) {
                showMessage(e.message ?: "直链地址不合法")
            } catch (_: Exception) {
                showMessage("直链地址不合法")
            }
        }
    }

    // ---------- Share / clipboard ----------

    fun handleIncomingShare(extracted: ExtractedShareIntent) {
        if (!extracted.hasRecognizedLink) {
            showMessage("未识别到有效的网盘链接或直链")
            return
        }
        _shareUi.value = extracted
    }

    fun onAppForeground(clipboardText: String?) {
        if (!settings.value.clipboardWatch) return
        if (_shareUi.value != null) return
        val observation = clipboardWatcher.onClipboardText(clipboardText)
        if (!observation.shouldNotify) return
        val extracted = observation.extracted ?: return
        if (!extracted.hasRecognizedLink) return
        _shareUi.value = extracted
    }

    fun dismissShareUi() {
        consumeCurrentShare()
    }

    private fun consumeCurrentShare() {
        _shareUi.value?.let { clipboardWatcher.markHandled(it.rawText) }
        _shareUi.value = null
    }

    fun openSharePan(panId: PanId) {
        if (!panId.isCloudPan || panId == PanId.LANZOU) {
            showMessage("${panId.displayName} 请使用分享链接直解")
            return
        }
        consumeCurrentShare()
        _selectedTab.value = AppTab.DRIVES
        openDrive(panId.name.lowercase())
    }

    // ---------- Settings / WebDAV / portable config ----------

    fun updateSettings(transform: (AppSettings) -> AppSettings) {
        container.settingsRepository.update(transform)
    }

    fun setFocusMode(enabled: Boolean) {
        container.settingsRepository.update { it.copy(focusModeEnabled = enabled) }
        showMessage(if (enabled) "已开启专注限速" else "已关闭专注限速")
    }

    fun saveWebDavMount(input: WebDavMountInput) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { container.upsertWebDavMount(input) }
                refreshDriveState()
                showMessage("WebDAV 挂载点已保存")
            } catch (e: IllegalArgumentException) {
                showMessage(e.message ?: "WebDAV 挂载配置不合法")
            } catch (_: Exception) {
                showMessage("保存 WebDAV 挂载点失败")
            }
        }
    }

    fun removeWebDavMount(id: String) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) { container.removeWebDavMount(id) }
                refreshDriveState()
                showMessage("已删除 WebDAV 挂载点")
            } catch (_: Exception) {
                showMessage("删除 WebDAV 挂载点失败")
            }
        }
    }

    fun testWebDavMount(id: String) {
        viewModelScope.launch {
            val result: WebDavConnectionResult = withContext(Dispatchers.IO) {
                val driver: WebDavDriver? = container.webDavDriver(id)
                driver?.testConnection() ?: WebDavConnectionResult(false, "挂载驱动不可用")
            }
            showMessage(result.message)
        }
    }

    fun clearDiagnosticLog() {
        container.diagnosticLog.clear()
    }

    fun pauseTask(id: String) {
        container.downloadManager.pause(id)
    }

    fun resumeTask(id: String) {
        container.downloadManager.resume(id)
    }

    fun retryTask(id: String) {
        container.downloadManager.retry(id)
    }

    fun deleteTask(id: String) {
        container.downloadManager.delete(id)
    }

    // ---------- In-app update check ----------

    fun checkForUpdate(forceRefresh: Boolean = false) {
        if (updateCheckJob?.isActive == true) return
        val job = viewModelScope.launch {
            try {
                val result = withContext(Dispatchers.IO) {
                    updateCheckFlow.checkForUpdate(forceRefresh)
                }
                UpdateCheckMessages.snackbarMessage(result)?.let(::showMessage)
            } catch (e: CancellationException) {
                updateCheckFlow.markIdle()
                throw e
            } finally {
                if (updateCheckJob === currentCoroutineContext()[Job]) updateCheckJob = null
            }
        }
        updateCheckJob = job
    }

    fun enqueueUpdateApk(apkUrl: String, tagName: String, sha256: String?) {
        val trustedUrl = UpdateApkDownloads.trustedDownloadUrl(apkUrl)
        if (trustedUrl == null) {
            showMessage("更新安装包地址不在可信 GitHub 白名单内，已拒绝下载")
            return
        }
        viewModelScope.launch {
            try {
                val task = withContext(Dispatchers.IO) {
                    container.downloadManager.enqueue(
                        EnqueueDownloadRequest(
                            url = trustedUrl,
                            expectedSha256 = sha256,
                            fileName = UpdateApkDownloads.apkFileName(tagName),
                            panId = PanId.DIRECT,
                            threads = PanId.DIRECT.defaultThreads
                        )
                    )
                }
                _selectedTab.value = AppTab.DOWNLOADS
                showMessage("已加入下载队列：${task.fileName}")
            } catch (_: Exception) {
                showMessage("新版 APK 入队失败，请稍后重试")
            }
        }
    }

    fun writeExportToUri(resolver: ContentResolver, uri: Uri) {
        viewModelScope.launch {
            try {
                withContext(Dispatchers.IO) {
                    val json = PortableSettingsCodec.encode(
                        settings = container.settingsRepository.settings.value,
                        mounts = container.webDavMountStore.listPublic(),
                        appVersion = container.appVersionName,
                        now = System.currentTimeMillis()
                    )
                    val output = resolver.openOutputStream(uri, "wt")
                        ?: throw IllegalStateException("无法打开导出文件")
                    output.use { it.write(json.toByteArray(Charsets.UTF_8)) }
                }
                showMessage("无密配置已导出（兼容 LinkSwift Desktop JSON）")
            } catch (_: Exception) {
                showMessage("导出无密配置失败")
            }
        }
    }

    fun importConfigFromUri(resolver: ContentResolver, uri: Uri) {
        viewModelScope.launch {
            try {
                val message = withContext(Dispatchers.IO) {
                    val input = resolver.openInputStream(uri)
                        ?: throw IllegalArgumentException("无法读取配置文件")
                    val raw = PortableConfigInput.readBoundedText(input)
                    val previous = container.settingsRepository.settings.value
                    val payload = PortableSettingsCodec.decode(raw, baseSettings = previous)
                    val imported = container.settingsRepository.update { payload.settings }
                    val plan = PortableSettingsCodec.planWebDavImport(
                        container.webDavMountStore.listPublic(),
                        payload.webdavMounts
                    )
                    var updated = 0
                    var added = 0
                    for (mount in plan.updates + plan.additions) {
                        try {
                            container.upsertWebDavMount(mount)
                            if (mount.id == null) added++ else updated++
                        } catch (e: CancellationException) {
                            throw e
                        } catch (_: Exception) {
                            // Unsuccessful records are included in the skipped count below.
                        }
                    }
                    PortableConfigFeedback.describeImport(
                        sourceFormat = payload.sourceFormat,
                        previous = previous,
                        imported = imported,
                        updatedMounts = updated,
                        addedMounts = added,
                        skippedMounts = payload.droppedCount + payload.webdavMounts.size - updated - added
                    ).message
                }
                refreshDriveState()
                showMessage(message)
            } catch (e: IllegalArgumentException) {
                showMessage(e.message ?: "配置文件不合法")
            } catch (_: Exception) {
                showMessage("导入配置失败")
            }
        }
    }
}

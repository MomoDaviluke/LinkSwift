package com.linkswift.android.ui

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.linkswift.android.AppTab
import com.linkswift.android.MainViewModel
import com.linkswift.android.PanAuthActivity
import com.linkswift.android.UpdateApkDownloads
import com.linkswift.app.share.ShareReceiveSheet
import com.linkswift.core.model.PanId

@Composable
fun LinkSwiftRoot(viewModel: MainViewModel) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val darkTheme = when (settings.theme) {
        "dark" -> true
        "light" -> false
        else -> isSystemInDarkTheme()
    }
    LinkSwiftTheme(darkTheme = darkTheme) {
        LinkSwiftContent(viewModel)
    }
}

@Composable
private fun LinkSwiftContent(viewModel: MainViewModel) {
    val context = LocalContext.current
    val selectedTab by viewModel.selectedTab.collectAsStateWithLifecycle()
    val driveState by viewModel.driveState.collectAsStateWithLifecycle()
    val browser by viewModel.browser.collectAsStateWithLifecycle()
    val shareUi by viewModel.shareUi.collectAsStateWithLifecycle()
    val busyEntryId by viewModel.busyEntryId.collectAsStateWithLifecycle()
    val lanzouResolving by viewModel.lanzouResolving.collectAsStateWithLifecycle()
    val folderPlanState by viewModel.folderPlanState.collectAsStateWithLifecycle()
    val updateCheckState by viewModel.updateCheckState.collectAsStateWithLifecycle()
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val tasks by viewModel.tasks.collectAsStateWithLifecycle()
    val telemetry by viewModel.telemetry.collectAsStateWithLifecycle()
    val logs by viewModel.logs.collectAsStateWithLifecycle()
    val snackbarHostState = remember { SnackbarHostState() }

    val authLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartActivityForResult()
    ) { result ->
        viewModel.onAuthActivityResult(result.resultCode)
    }
    val exportLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.CreateDocument("application/json")
    ) { uri ->
        if (uri != null) viewModel.writeExportToUri(context.contentResolver, uri)
    }
    val importLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.OpenDocument()
    ) { uri ->
        if (uri != null) viewModel.importConfigFromUri(context.contentResolver, uri)
    }
    val launchAuth: (PanId) -> Unit = { panId ->
        authLauncher.launch(
            Intent(context, PanAuthActivity::class.java)
                .putExtra(PanAuthActivity.EXTRA_PAN_ID, panId.name)
        )
    }

    LaunchedEffect(viewModel) {
        viewModel.messages.collect { message ->
            snackbarHostState.showSnackbar(message)
        }
    }

    Scaffold(
        snackbarHost = { SnackbarHost(snackbarHostState) },
        bottomBar = {
            NavigationBar {
                NavigationBarItem(
                    selected = selectedTab == AppTab.DRIVES,
                    onClick = { viewModel.selectTab(AppTab.DRIVES) },
                    icon = { Icon(Icons.Default.Home, contentDescription = null) },
                    label = { Text("网盘台") }
                )
                NavigationBarItem(
                    selected = selectedTab == AppTab.DOWNLOADS,
                    onClick = { viewModel.selectTab(AppTab.DOWNLOADS) },
                    icon = { Icon(Icons.Default.PlayArrow, contentDescription = null) },
                    label = { Text("下载中心") }
                )
                NavigationBarItem(
                    selected = selectedTab == AppTab.SETTINGS,
                    onClick = { viewModel.selectTab(AppTab.SETTINGS) },
                    icon = { Icon(Icons.Default.Settings, contentDescription = null) },
                    label = { Text("设置") }
                )
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            when (selectedTab) {
                AppTab.DRIVES -> {
                    val currentBrowser = browser
                    if (currentBrowser != null) {
                        BrowserScreen(
                            state = currentBrowser,
                            busyEntryId = busyEntryId,
                            folderPlanState = folderPlanState,
                            onBack = viewModel::navigateUpOrClose,
                            onClose = viewModel::closeBrowser,
                            onRefresh = viewModel::refreshBrowser,
                            onCrumbClick = viewModel::navigateToCrumb,
                            onOpenEntry = viewModel::openEntry,
                            onDownloadEntry = viewModel::downloadEntry,
                            onLoadMore = viewModel::loadMoreEntries,
                            onDownloadFolder = { entry ->
                                viewModel.downloadFolder(currentBrowser.driverId, entry)
                            },
                            onCancelFolderPlan = viewModel::cancelFolderDownloadPlan,
                            onDismissFolderPlan = viewModel::dismissFolderPlanStatus
                        )
                    } else {
                        DrivesTab(
                            state = driveState,
                            lanzouResolving = lanzouResolving,
                            onLaunchAuth = launchAuth,
                            onBrowse = viewModel::openDrive,
                            onClearCredentials = viewModel::clearPanCredentials,
                            onAddDirectLink = viewModel::enqueueDirectLink,
                            onSavePanToken = viewModel::savePanTokenCredentials,
                            onResolveLanzou = { url, password, onSuccess, onError ->
                                viewModel.resolveLanzouShare(
                                    shareUrl = url,
                                    password = password,
                                    onSuccess = onSuccess,
                                    onError = onError
                                )
                            },
                            onOpenSettings = { viewModel.selectTab(AppTab.SETTINGS) }
                        )
                    }
                }
                AppTab.DOWNLOADS -> DownloadsTab(
                    tasks = tasks,
                    telemetry = telemetry,
                    settings = settings,
                    onToggleFocus = viewModel::setFocusMode,
                    onPause = viewModel::pauseTask,
                    onResume = viewModel::resumeTask,
                    onRetry = viewModel::retryTask,
                    onDelete = viewModel::deleteTask
                )
                AppTab.SETTINGS -> SettingsTab(
                    settings = settings,
                    driveState = driveState,
                    logs = logs,
                    onUpdateSettings = viewModel::updateSettings,
                    onSaveMount = viewModel::saveWebDavMount,
                    onDeleteMount = viewModel::removeWebDavMount,
                    onTestMount = viewModel::testWebDavMount,
                    onExportConfig = { exportLauncher.launch("linkswift-android-config.json") },
                    onImportConfig = { importLauncher.launch(arrayOf("application/json", "text/plain")) },
                    onClearLog = viewModel::clearDiagnosticLog,
                    onClearCredentials = viewModel::clearPanCredentials,
                    onSavePanToken = viewModel::savePanTokenCredentials,
                    updateState = updateCheckState,
                    onCheckUpdate = { forceRefresh -> viewModel.checkForUpdate(forceRefresh) },
                    onOpenReleasePage = { url ->
                        val safeUrl = UpdateApkDownloads.trustedReleasePageUrl(url)
                        if (safeUrl == null) {
                            viewModel.showMessage("发布页链接不受信任，已拦截")
                        } else {
                            try {
                                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)))
                            } catch (_: Exception) {
                                viewModel.showMessage("无法打开 Release 页面")
                            }
                        }
                    },
                    onDownloadApk = { url, tagName ->
                        viewModel.enqueueUpdateApk(url, tagName)
                    }
                )
            }
        }
    }

    val currentShare = shareUi
    if (currentShare != null) {
        ShareReceiveSheet(
            extracted = currentShare,
            onDismiss = viewModel::dismissShareUi,
            onEnqueueDirect = viewModel::downloadDirectFromShare,
            isPanAuthenticated = { panId -> driveState.isAuthenticated(panId) },
            lanzouResolving = lanzouResolving,
            onResolveLanzou = { shareUrl, password, onError ->
                viewModel.resolveLanzouShare(
                    shareUrl = shareUrl,
                    password = password,
                    onError = onError
                )
            },
            onOpenPan = viewModel::openSharePan,
            onLaunchAuth = { panId ->
                viewModel.dismissShareUi()
                launchAuth(panId)
            },
            onSavePanToken = viewModel::savePanTokenCredentials,
            onMessage = viewModel::showMessage
        )
    }
}

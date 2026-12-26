package com.linkswift.android.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.linkswift.android.TokenCredentialInput
import com.linkswift.core.model.PanId

/**
 * Token credential entry dialog for all five token-authenticated pans:
 * Baidu, Aliyun, Pan123, Xunlei and Guangya. Saved values go to the encrypted
 * DriverAuthStore via PanCredentialStore and never appear in logs or exports.
 */
@Composable
fun PanTokenDialog(
    panId: PanId,
    onDismiss: () -> Unit,
    onConfirm: (TokenCredentialInput) -> Unit
) {
    var accessToken by remember(panId) { mutableStateOf("") }
    var refreshToken by remember(panId) { mutableStateOf("") }
    var loginUuid by remember(panId) { mutableStateOf("") }
    var clientId by remember(panId) { mutableStateOf("") }
    var deviceId by remember(panId) { mutableStateOf("") }
    var captchaToken by remember(panId) { mutableStateOf("") }

    val tokenLabel = when (panId) {
        PanId.PAN123 -> "authorToken"
        else -> "access_token"
    }
    val description = when (panId) {
        PanId.BAIDU ->
            "百度网盘原生目录与直链接口使用开放平台 access_token，而不是 WebView Cookie 登录。"
        PanId.ALIYUN ->
            "阿里云盘使用 OAuth access_token，可同时填写 refresh_token 以便驱动刷新并加密写回。"
        PanId.PAN123 ->
            "123 云盘使用 authorToken（Authorization: Bearer），可同时填写 LoginUuid。"
        PanId.XUNLEI ->
            "迅雷云盘使用 access_token，可同时填写 refresh_token、client_id 与 device_id。"
        PanId.GUANGYA ->
            "光鸭云盘使用 access_token，可同时填写 captcha_token 与 device_id。"
        else -> "请输入访问令牌。"
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("配置${panId.displayName} Token") },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Text(
                    "$description 保存后会经 DriverAuthStore 加密写入并按网盘分区隔离，立即刷新登录状态；令牌不会进入日志或导出配置。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant
                )
                TokenField(
                    label = tokenLabel,
                    value = accessToken,
                    onValueChange = { accessToken = it }
                )
                when (panId) {
                    PanId.ALIYUN, PanId.XUNLEI -> TokenField(
                        label = "refresh_token（可选）",
                        value = refreshToken,
                        onValueChange = { refreshToken = it }
                    )
                    PanId.PAN123 -> TokenField(
                        label = "loginUuid（可选）",
                        value = loginUuid,
                        onValueChange = { loginUuid = it }
                    )
                    else -> Unit
                }
                if (panId == PanId.XUNLEI) {
                    TokenField(
                        label = "client_id（可选）",
                        value = clientId,
                        onValueChange = { clientId = it }
                    )
                    TokenField(
                        label = "device_id（可选）",
                        value = deviceId,
                        onValueChange = { deviceId = it }
                    )
                }
                if (panId == PanId.GUANGYA) {
                    TokenField(
                        label = "captcha_token（可选）",
                        value = captchaToken,
                        onValueChange = { captchaToken = it }
                    )
                    TokenField(
                        label = "device_id（可选）",
                        value = deviceId,
                        onValueChange = { deviceId = it }
                    )
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    onConfirm(
                        TokenCredentialInput(
                            accessToken = accessToken,
                            refreshToken = refreshToken,
                            loginUuid = loginUuid,
                            clientId = clientId,
                            deviceId = deviceId,
                            captchaToken = captchaToken
                        )
                    )
                },
                enabled = accessToken.isNotBlank()
            ) { Text("加密保存并刷新") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        }
    )
}

@Composable
private fun TokenField(
    label: String,
    value: String,
    onValueChange: (String) -> Unit
) {
    OutlinedTextField(
        value = value,
        onValueChange = onValueChange,
        label = { Text(label) },
        singleLine = true,
        visualTransformation = PasswordVisualTransformation(),
        modifier = Modifier.fillMaxWidth()
    )
}

package com.linkswift.android

import android.app.Activity
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import com.linkswift.android.ui.LinkSwiftTheme
import com.linkswift.app.auth.PanAuthScreen
import com.linkswift.core.model.PanId

class PanAuthActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val panId = intent.getStringExtra(EXTRA_PAN_ID)?.let { raw ->
            runCatching { PanId.valueOf(raw) }.getOrNull()
        }
        if (panId == null) {
            setResult(Activity.RESULT_CANCELED)
            finish()
            return
        }
        val container = (application as LinkSwiftApplication).container
        setContent {
            LinkSwiftTheme {
                PanAuthScreen(
                    panId = panId,
                    cookieStore = container.cookieStore,
                    onAuthSuccess = {
                        setResult(Activity.RESULT_OK)
                        finish()
                    },
                    onDismiss = {
                        setResult(Activity.RESULT_CANCELED)
                        finish()
                    }
                )
            }
        }
    }

    companion object {
        const val EXTRA_PAN_ID = "extra_pan_id"
    }
}

package com.linkswift.android.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

private val LightColors = lightColorScheme(
    primary = Color(0xFF0F766E),
    onPrimary = Color.White,
    primaryContainer = Color(0xFFCCFBF1),
    onPrimaryContainer = Color(0xFF042F2E),
    secondary = Color(0xFF0D9488),
    onSecondary = Color.White,
    secondaryContainer = Color(0xFFD5F5F0),
    onSecondaryContainer = Color(0xFF063A36),
    tertiary = Color(0xFF0284C7),
    onTertiary = Color.White,
    background = Color(0xFFF4F8F7),
    onBackground = Color(0xFF12211F),
    surface = Color.White,
    onSurface = Color(0xFF12211F),
    surfaceVariant = Color(0xFFE6F0EE),
    onSurfaceVariant = Color(0xFF40524F),
    error = Color(0xFFB3261E),
    outline = Color(0xFFB7C8C5)
)

private val DarkColors = darkColorScheme(
    primary = Color(0xFF5EEAD4),
    onPrimary = Color(0xFF003731),
    primaryContainer = Color(0xFF115E59),
    onPrimaryContainer = Color(0xFFCCFBF1),
    secondary = Color(0xFF2DD4BF),
    onSecondary = Color(0xFF003731),
    secondaryContainer = Color(0xFF134E4A),
    onSecondaryContainer = Color(0xFFCCFBF1),
    tertiary = Color(0xFF7DD3FC),
    onTertiary = Color(0xFF082F49),
    background = Color(0xFF0B1413),
    onBackground = Color(0xFFE1ECEA),
    surface = Color(0xFF101C1B),
    onSurface = Color(0xFFE1ECEA),
    surfaceVariant = Color(0xFF1C2C2A),
    onSurfaceVariant = Color(0xFFB6CBC8),
    error = Color(0xFFFFB4AB),
    outline = Color(0xFF4B615E)
)

@Composable
fun LinkSwiftTheme(
    darkTheme: Boolean = isSystemInDarkTheme(),
    content: @Composable () -> Unit
) {
    MaterialTheme(
        colorScheme = if (darkTheme) DarkColors else LightColors,
        content = content
    )
}

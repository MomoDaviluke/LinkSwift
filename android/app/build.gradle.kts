import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.compose.compiler)
}

// Release signing credentials are injected from environment variables or from
// android/local.properties (git-ignored). Nothing secret lives in this file and
// no keystore is generated or committed by the build.
val localProperties = Properties().apply {
    val file = rootProject.file("local.properties")
    if (file.isFile) {
        file.inputStream().use { load(it) }
    }
}

fun releaseSigningValue(name: String): String? {
    val fromEnv = System.getenv(name)?.trim()
    if (!fromEnv.isNullOrEmpty()) return fromEnv
    return localProperties.getProperty(name)?.trim()?.takeIf { it.isNotEmpty() }
}

val releaseKeystorePath = releaseSigningValue("LINKSWIFT_KEYSTORE_PATH")
val releaseKeystorePassword = releaseSigningValue("LINKSWIFT_KEYSTORE_PASSWORD")
val releaseKeyAlias = releaseSigningValue("LINKSWIFT_KEY_ALIAS")
val releaseKeyPassword = releaseSigningValue("LINKSWIFT_KEY_PASSWORD")
val releaseKeystoreFile = releaseKeystorePath
    ?.let { path -> rootProject.file(path).takeIf { it.isFile } }

val hasReleaseSigning = releaseKeystoreFile != null &&
    releaseKeystorePassword != null &&
    releaseKeyAlias != null &&
    releaseKeyPassword != null

val anyReleaseSigningValue = listOf(
    releaseKeystorePath,
    releaseKeystorePassword,
    releaseKeyAlias,
    releaseKeyPassword
).any { it != null }

if (anyReleaseSigningValue && !hasReleaseSigning) {
    logger.warn(
        "LinkSwift release signing is only partially configured (or the keystore file is missing); " +
            "release builds will produce an unsigned APK. Required: " +
            "LINKSWIFT_KEYSTORE_PATH, LINKSWIFT_KEYSTORE_PASSWORD, LINKSWIFT_KEY_ALIAS, LINKSWIFT_KEY_PASSWORD."
    )
}

android {
    namespace = "com.linkswift.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "com.linkswift.android"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "2.0.0"
    }

    signingConfigs {
        if (hasReleaseSigning) {
            create("release") {
                storeFile = releaseKeystoreFile
                storePassword = releaseKeystorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    packaging {
        resources.excludes += setOf("/META-INF/{AL2.0,LGPL2.1}", "/META-INF/INDEX.LIST")
    }

    lint {
        abortOnError = true
        checkReleaseBuilds = false
        warningsAsErrors = false
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(project(":core-model"))
    implementation(project(":core-auth"))
    implementation(project(":core-download"))
    implementation(project(":core-driver"))

    implementation(platform(libs.androidx.compose.bom))
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.compose.foundation)
    implementation(libs.androidx.compose.ui)
    implementation(libs.androidx.compose.ui.graphics)
    implementation(libs.androidx.compose.ui.tooling.preview)
    implementation(libs.androidx.compose.material3)
    implementation(libs.androidx.compose.material.icons.core)
    debugImplementation(libs.androidx.compose.ui.tooling)

    implementation(libs.okhttp)
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.kotlinx.serialization.json)

    testImplementation(libs.junit)
    testImplementation(libs.kotlinx.coroutines.test)
}

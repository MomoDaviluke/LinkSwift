# ============================================================================
# LinkSwift Android - Release R8 / ProGuard rules
#
# Only keep what is reached reflectively at runtime. No blanket
# `-keep class ** { *; }` rules: AndroidX / Compose / OkHttp / coroutines ship
# their own consumer rules, and the rules below cover LinkSwift's own
# reflection boundaries (kotlinx.serialization generated code, manifest
# components, Android Keystore and Parcelable entry points).
# ============================================================================

# --- Metadata needed by runtime annotation / signature inspection -----------
# @Serializable is a runtime annotation (used by R8 conditional rules and
# kotlinx.serialization polymorphic lookup); AnnotationDefault is needed for
# annotation defaults. InnerClasses / EnclosingMethod / Signature keep nested
# class and generic metadata, Exceptions keeps declared exception metadata.
-keepattributes RuntimeVisibleAnnotations,RuntimeInvisibleAnnotations,AnnotationDefault,InnerClasses,EnclosingMethod,Signature,Exceptions

# ----------------------------------------------------------------------------
# kotlinx.serialization
# ----------------------------------------------------------------------------
# The serialization compiler plugin generates a `<Type>$$serializer` class for
# every @Serializable type and exposes `serializer()` through the type's
# Companion. kotlinx-serialization-core 1.11 ships consumer rules for its own
# reflection lookups; the rules below explicitly protect generated code in all
# LinkSwift modules (core-model, core-auth, core-download, core-driver, app).

# Keep @Serializable classes together with their backing fields, constructors,
# generated Companion field and serializer() hooks. Class names may still be
# obfuscated; fields and serializer APIs stay intact and reachable. `<1>` only
# captures the `**` suffix, so the `com.linkswift.` package prefix must be
# repeated to resolve the full class name.
-if @kotlinx.serialization.Serializable class com.linkswift.**
-keep class com.linkswift.<1> {
    <fields>;
    <init>(...);
    static ** Companion;
    static kotlinx.serialization.KSerializer serializer(...);
    kotlinx.serialization.KSerializer serializer(...);
}

# Generated serializer classes and every descriptor class they reference
# (ListSerializer, MapSerializer, nested @Serializable types, enums).
-keep,includedescriptorclasses class com.linkswift.**$$serializer {
    *;
}

# Companion objects of serializable classes: keep the Companion field and the
# serializer() factory method (also covers named companions if added later).
-keepclassmembers class com.linkswift.** {
    static ** Companion;
    *** Companion;
    kotlinx.serialization.KSerializer serializer(...);
}

# Serializable enums serialize by enum constant name; keep enum member names
# so JSON values stay stable under R8 full-mode enum optimisation.
-keepclassmembers enum com.linkswift.** {
    *;
}

# ----------------------------------------------------------------------------
# Android manifest-declared components
# ----------------------------------------------------------------------------
# These four classes are instantiated by the framework from AndroidManifest.xml
# (AGP also injects aapt-generated keep rules for manifest entries; keeping
# them explicit protects lifecycle callbacks across AGP versions).
-keep class com.linkswift.android.LinkSwiftApplication { *; }
-keep class com.linkswift.android.MainActivity { *; }
-keep class com.linkswift.android.PanAuthActivity { *; }
-keep class com.linkswift.core.download.DownloadForegroundService { *; }

# ----------------------------------------------------------------------------
# Parcelable state
# ----------------------------------------------------------------------------
# Android reconstructs Parcelable instances from their CREATOR field by name.
-keepclassmembers class * implements android.os.Parcelable {
    public static final ** CREATOR;
}

# ----------------------------------------------------------------------------
# Android Keystore / JCA boundary
# ----------------------------------------------------------------------------
# KeyStore ("AndroidKeyStore") and Cipher ("AES/GCM/NoPadding") resolve provider
# implementations by JCA provider name at runtime. Keep the app-side cipher
# boundary and its interface linkage intact so R8 cannot strip or rename the
# AES-GCM encrypt/decrypt entry points used for credential storage.
-keep interface com.linkswift.core.auth.SecretCipher { *; }
-keep class com.linkswift.core.auth.AndroidKeystoreCipher { *; }

# ----------------------------------------------------------------------------
# OkHttp / Okio
# ----------------------------------------------------------------------------
# OkHttp 4.12 and Okio ship consumer rules for TLS platform detection and
# PublicSuffixDatabase; keep explicit -dontwarn guards for optional TLS
# providers and compile-only annotations that are absent from the APK.
-dontwarn okhttp3.internal.platform.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**
-dontwarn org.codehaus.mojo.animal_sniffer.**
-dontwarn javax.annotation.**

# ----------------------------------------------------------------------------
# kotlinx.coroutines
# ----------------------------------------------------------------------------
# kotlinx-coroutines-core ships consumer rules (MainDispatcherFactory ServiceLoader
# names, volatile fields, SafeContinuation). Only the optional debug agent is
# absent from release builds.
-dontwarn kotlinx.coroutines.debug.**

# ----------------------------------------------------------------------------
# Jetpack Compose / AndroidX
# ----------------------------------------------------------------------------
# Compose runtime 1.12 ships consumer rules that remove source information
# calls, keep exception-throwing helpers and handle Composer intrinsics. Calls
# between @Composable functions compile to direct static calls, so no extra
# app-side keep rules are required. AndroidX Core / Activity / Lifecycle also
# ship their own consumer rules.

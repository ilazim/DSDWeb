// SPDX-License-Identifier: GPL-3.0-or-later
import org.jetbrains.kotlin.gradle.dsl.JvmTarget
import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.dsdweb.remote"
    compileSdk = 35
    buildToolsVersion = "35.0.0"

    defaultConfig {
        applicationId = "dev.dsdweb.remote"
        minSdk = 26
        targetSdk = 35
        versionCode = 5
        versionName = "0.5.0"
        val published = Properties().apply {
            rootProject.file("../web/.env.production").inputStream().use(::load)
        }
        val projectUrl = providers.gradleProperty("dsdwebInternetUrl").orNull ?: published.getProperty("VITE_SUPABASE_URL")
        val publishableKey = providers.gradleProperty("dsdwebInternetPublishableKey").orNull ?: published.getProperty("VITE_SUPABASE_ANON_KEY")
        require(projectUrl.matches(Regex("https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?"))) { "Use an HTTPS project origin" }
        require(publishableKey.matches(Regex("sb_publishable_[A-Za-z0-9_-]{1,200}"))) { "Use a public Supabase publishable key" }
        buildConfigField("String", "INTERNET_URL", "\"$projectUrl\"")
        buildConfigField("String", "INTERNET_PUBLISHABLE_KEY", "\"$publishableKey\"")
    }

    buildFeatures { compose = true; buildConfig = true }
    packaging.resources.excludes += "META-INF/versions/9/OSGI-INF/MANIFEST.MF"
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

kotlin { compilerOptions { jvmTarget.set(JvmTarget.JVM_17) } }

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.05.01"))
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.10.2")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.8.1")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("org.bouncycastle:bcprov-jdk18on:1.83")
    implementation("io.github.webrtc-sdk:android:150.7871.10")
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
    testImplementation("com.squareup.okhttp3:okhttp-tls:4.12.0")
}

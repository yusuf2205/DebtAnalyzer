import java.util.Properties

plugins {
    id("com.android.application")
}

// Подпись: ключ НЕ хранится в репозитории. Локально — clients/android/keystore.properties (в .gitignore),
// в GitHub Actions — переменные окружения из секретов ANDROID_KEYSTORE_BASE64 / ANDROID_KEYSTORE_PASSWORD.
val ks = Properties().apply {
    val f = rootProject.file("keystore.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun signing(key: String, env: String): String? = System.getenv(env) ?: ks.getProperty(key)

android {
    namespace = "uz.toppro.finance"
    compileSdk = 36

    defaultConfig {
        applicationId = "uz.toppro.finance"
        minSdk = 23
        targetSdk = 36
        versionCode = (System.getenv("APP_VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("APP_VERSION_NAME") ?: "1.0"
    }

    signingConfigs {
        create("release") {
            val path = signing("storeFile", "ANDROID_KEYSTORE_FILE")
            if (path != null) {
                storeFile = file(path)
                storePassword = signing("storePassword", "ANDROID_KEYSTORE_PASSWORD")
                keyAlias = signing("keyAlias", "ANDROID_KEY_ALIAS") ?: "procurement"
                keyPassword = signing("keyPassword", "ANDROID_KEYSTORE_PASSWORD") ?: storePassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("com.google.androidbrowserhelper:androidbrowserhelper:2.5.0")
}

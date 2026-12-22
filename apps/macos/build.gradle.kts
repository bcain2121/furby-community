import org.jetbrains.compose.desktop.application.dsl.TargetFormat
import org.jetbrains.compose.desktop.application.tasks.AbstractJLinkTask

plugins {
    alias(libs.plugins.kotlin.jvm)
    alias(libs.plugins.kotlin.compose)
    id("org.jetbrains.compose") version "1.12.2"
}

kotlin { compilerOptions { jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17) } }

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

abstract class CopyCharacterCatalog : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val catalog: org.gradle.api.file.RegularFileProperty
    @get:OutputDirectory abstract val outputDirectory: org.gradle.api.file.DirectoryProperty

    @TaskAction
    fun copyCatalog() {
        val target = outputDirectory.file("character-catalog.json").get().asFile
        target.parentFile.mkdirs()
        catalog.get().asFile.copyTo(target, overwrite = true)
    }
}

val copyCharacterCatalog =
    tasks.register<CopyCharacterCatalog>("copyCharacterCatalog") {
        catalog.set(layout.projectDirectory.file("../../servers/shared/src/app/character-catalog.json"))
        outputDirectory.set(layout.buildDirectory.dir("generated/character-assets"))
    }

sourceSets {
    main {
        kotlin.srcDir("../shared/src/main/kotlin")
        resources.srcDir("../shared/src/main/assets")
        resources.srcDir("../shared/src/main/res/font")
        resources.srcDir(copyCharacterCatalog)
        resources.include(
            "**/*.json",
            "integrations/**",
            "licenses/**",
            "**/*.ttf",
            "commonmark-LICENSE.txt",
        )
    }
    test {
        kotlin.srcDir("../shared/src/test/kotlin")
        kotlin.srcDir("../shared/src/uiTest/kotlin")
        resources.srcDir("../../servers/shared/contracts/fixtures")
        resources.srcDir("../shared/src/test/assets")
    }
}

dependencies {
    implementation(compose.desktop.currentOs)
    implementation(compose.material3)
    implementation(libs.lifecycle.desktop.viewmodel.compose)
    implementation(libs.lifecycle.desktop.runtime.compose)
    implementation(libs.coroutines.swing)
    implementation(libs.okhttp)
    implementation(libs.commonmark)
    implementation(libs.json)
    implementation("net.java.dev.jna:jna:5.18.1")
    implementation("org.xerial:sqlite-jdbc:3.51.3.0")
    testImplementation(kotlin("test"))
    testImplementation(compose.desktop.uiTestJUnit4)
}

compose.desktop {
    application {
        mainClass = "app.furby.android.DesktopMainKt"
        nativeDistributions {
            targetFormats(TargetFormat.Dmg)
            packageName = "Furby"
            packageVersion = "1.0.0"
            description = "Furby Companion"
            vendor = "Furby"
            modules(
                "java.desktop",
                "java.sql",
                "java.xml",
                "java.logging",
                "java.naming",
                "java.management",
                "java.net.http",
                "java.prefs",
                "java.security.jgss",
                "java.security.sasl",
                "jdk.unsupported",
                "jdk.crypto.ec",
                "jdk.charsets",
                "jdk.localedata",
                "jdk.accessibility",
            )
            macOS {
                bundleID = "app.furby.desktop"
                infoPlist {
                    extraKeysRawXml =
                        "<key>NSMicrophoneUsageDescription</key><string>Record voice messages for your Furby Companion.</string>"
                }
            }
        }
    }
}

val nativeDirectory = layout.buildDirectory.dir("native-resources/macos-arm64")
val compileNative =
    tasks.register<Exec>("compileNative") {
        inputs.file("native/FurbyNative.swift")
        outputs.file(nativeDirectory.map { it.file("libFurbyNative.dylib") })
        doFirst { nativeDirectory.get().asFile.mkdirs() }
        commandLine(
            "xcrun",
            "swiftc",
            "-emit-library",
            "-O",
            "-module-name",
            "FurbyNative",
            "-o",
            nativeDirectory.get().file("libFurbyNative.dylib").asFile,
            "native/FurbyNative.swift",
            "-framework",
            "AppKit",
            "-framework",
            "Security",
            "-framework",
            "UserNotifications",
            "-framework",
            "AVFoundation",
            "-framework",
            "CoreMedia",
            "-framework",
            "PDFKit",
            "-framework",
            "WebKit",
        )
    }
val renderIcon =
    tasks.register<JavaExec>("renderIcon") {
        dependsOn(tasks.named("classes"))
        classpath = sourceSets.main.get().runtimeClasspath
        mainClass.set("app.furby.android.DesktopIconTool")
        args(layout.buildDirectory.dir("Furby.iconset").get().asFile.absolutePath)
        outputs.dir(layout.buildDirectory.dir("Furby.iconset"))
    }
val compileIcon =
    tasks.register<Exec>("compileIcon") {
        dependsOn(renderIcon)
        inputs.dir(layout.buildDirectory.dir("Furby.iconset"))
        outputs.file(layout.buildDirectory.file("Furby.icns"))
        commandLine(
            "iconutil",
            "-c",
            "icns",
            layout.buildDirectory.dir("Furby.iconset").get().asFile,
            "-o",
            layout.buildDirectory.file("Furby.icns").get().asFile,
        )
    }

compose.desktop.application {
    nativeDistributions.appResourcesRootDir.set(layout.buildDirectory.dir("native-resources"))
    jvmArgs +=
        listOf(
            "-Dapple.awt.application.appearance=system",
            "--enable-native-access=ALL-UNNAMED",
        )
    nativeDistributions.macOS.iconFile.set(layout.buildDirectory.file("Furby.icns"))
}

tasks
    .matching {
        it.name in
            listOf(
                "run",
                "runDistributable",
                "createDistributable",
                "packageDmg",
                "packageDistributionForCurrentOS",
            )
    }
    .configureEach { dependsOn(compileNative, compileIcon) }

tasks.withType<JavaExec>().configureEach {
    if (name == "run")
        jvmArgs(
            "-Dfurby.native.library=" +
                nativeDirectory.get().file("libFurbyNative.dylib").asFile.absolutePath
        )
}

tasks.matching { it.name == "prepareAppResources" }.configureEach { dependsOn(compileNative) }

tasks.test {
    dependsOn(compileNative)
    systemProperty(
        "furby.native.library",
        nativeDirectory.get().file("libFurbyNative.dylib").asFile.absolutePath,
    )
    systemProperty("furby.dev.fixture", "true")
    for (key in
        listOf(
            "furby.remote.credentials",
            "furby.remote.evidence",
            "furby.theme.evidence",
            "furby.ui.evidence",
        )) providers.systemProperty(key).orNull?.let { systemProperty(key, it) }
    if (providers.systemProperty("furby.remote.credentials").isPresent) {
        outputs.upToDateWhen { false }
        outputs.doNotCacheIf("Opt-in live server acceptance") { true }
    }
    if (providers.systemProperty("furby.theme.evidence").isPresent) outputs.upToDateWhen { false }
    if (providers.systemProperty("furby.ui.evidence").isPresent) {
        outputs.upToDateWhen { false }
        outputs.doNotCacheIf("Opt-in fixture UI evidence") { true }
    }
    maxParallelForks = 1
}

tasks.withType<AbstractJLinkTask>().configureEach {
    @Suppress("UNCHECKED_CAST")
    val stripNativeCommands =
        javaClass.methods.single { it.name == "getStripNativeCommands\$compose" }.invoke(this)
            as org.gradle.api.provider.Property<Boolean>
    stripNativeCommands.set(false)
    val compressionTrial =
        providers
            .gradleProperty("furbyRuntimeCompressionTrial")
            .map {
                require(it in listOf("true", "false")) {
                    "furbyRuntimeCompressionTrial must be true or false"
                }
                it.toBoolean()
            }
            .getOrElse(true)
    if (compressionTrial) {
        @Suppress("UNCHECKED_CAST")
        val compression =
            javaClass.methods.single { it.name == "getCompressionLevel\$compose" }.invoke(this)
                as org.gradle.api.provider.Property<Any>
        val level =
            Class.forName(
                "org.jetbrains.compose.desktop.application.internal.RuntimeCompressionLevel",
                true,
                AbstractJLinkTask::class.java.classLoader,
            )
        compression.set(level.enumConstants.single { (it as Enum<*>).name == "ZIP" })
    }
}

import com.android.build.api.artifact.SingleArtifact

plugins {
    id("com.android.application")
    alias(libs.plugins.kotlin.compose)
}

android {
    namespace = "app.furby.android"
    compileSdk { version = release(37) { minorApiLevel = 0 } }
    defaultConfig {
        applicationId = "app.furby.android"
        minSdk = 28
        targetSdk = 36
        versionCode =
            providers
                .gradleProperty("furbyVersionCode")
                .map {
                    it.toIntOrNull()?.takeIf { value -> value in 1..2100000000 }
                        ?: throw GradleException(
                            "furbyVersionCode must be an integer from 1 through 2100000000"
                        )
                }
                .getOrElse(1)
        versionName = "0.1.0"
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }
    buildTypes {
        debug {
            applicationIdSuffix = ".dev"
            versionNameSuffix = "-dev"
        }
        release {
            // Measurement-only until the actual optimized artifact passes installed acceptance.
            val shrinkTrial =
                providers
                    .gradleProperty("furbyShrinkTrial")
                    .map {
                        require(it in listOf("true", "false")) {
                            "furbyShrinkTrial must be true or false"
                        }
                        it.toBoolean()
                    }
                    .getOrElse(true)
            isMinifyEnabled = shrinkTrial
            isShrinkResources = shrinkTrial
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    sourceSets.getByName("main").kotlin.srcDir("../../shared/src/main/kotlin")
    sourceSets.getByName("main").assets.srcDir("../../shared/src/main/assets")
    sourceSets.getByName("main").res.srcDir("../../shared/src/main/res")
    sourceSets.getByName("test").kotlin.srcDir("../../shared/src/test/kotlin")
    sourceSets.getByName("androidTest").assets.srcDir("../../shared/src/test/assets")
    sourceSets.getByName("androidTest").kotlin.srcDir("../../shared/src/uiTest/kotlin")
    sourceSets.getByName("androidTest").assets.srcDir("../../../servers/shared/contracts/fixtures")
    sourceSets.getByName("test").resources.srcDir("../../../servers/shared/contracts/fixtures")
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2026.08.00"))
    implementation("androidx.activity:activity-compose:1.13.0")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation(libs.lifecycle.android.viewmodel.compose)
    implementation(libs.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.commonmark)
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
    // Real JSON parsing for read-only controllers on the host JVM; no Android runtime dependency.
    testImplementation(libs.json)
    androidTestImplementation(platform("androidx.compose:compose-bom:2026.08.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.test:runner:1.7.0")
    // Compose's transitive Espresso 3.5.0 reflects an InputManager method removed on API 37.
    androidTestImplementation("androidx.test.espresso:espresso-core:3.7.0")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}

// Bundle only the catalog used by server validation, as a generated read-only asset.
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
        catalog.set(
            rootProject.layout.projectDirectory.file(
                "../../servers/shared/src/app/character-catalog.json"
            )
        )
        outputDirectory.set(layout.buildDirectory.dir("generated/character-assets"))
    }

androidComponents.onVariants { variant ->
    variant.sources.assets?.addGeneratedSourceDirectory(
        copyCharacterCatalog,
        CopyCharacterCatalog::outputDirectory,
    )
}

abstract class GenerateLauncherIcons : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val catalog: org.gradle.api.file.RegularFileProperty
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val generator: org.gradle.api.file.RegularFileProperty
    @get:OutputDirectory abstract val outputDirectory: org.gradle.api.file.DirectoryProperty
    @get:Internal abstract val resourceDirectory: org.gradle.api.file.DirectoryProperty
    @get:javax.inject.Inject abstract val execOperations: org.gradle.process.ExecOperations

    @TaskAction
    fun generate() {
        execOperations.exec {
            commandLine(
                "node",
                generator.get().asFile,
                catalog.get().asFile,
                outputDirectory.get().asFile,
            )
        }
    }
}

abstract class AddLauncherAliases : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val inputManifest: org.gradle.api.file.RegularFileProperty
    @get:InputFile
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val aliases: org.gradle.api.file.RegularFileProperty
    @get:OutputFile abstract val outputManifest: org.gradle.api.file.RegularFileProperty

    @TaskAction
    fun merge() {
        val original = inputManifest.get().asFile.readText()
        check(original.contains("</application>"))
        outputManifest.get().asFile.apply {
            parentFile.mkdirs()
            writeText(
                original.replace(
                    "</application>",
                    aliases.get().asFile.readText() + "\n</application>",
                )
            )
        }
    }
}

val generateLauncherIcons =
    tasks.register<GenerateLauncherIcons>("generateLauncherIcons") {
        catalog.set(
            rootProject.layout.projectDirectory.file(
                "../../servers/shared/src/app/character-catalog.json"
            )
        )
        generator.set(
            rootProject.layout.projectDirectory.file(
                "../../servers/shared/scripts/generate-launcher-icons.mjs"
            )
        )
        outputDirectory.set(layout.buildDirectory.dir("generated/launcher-icons"))
        resourceDirectory.set(outputDirectory.dir("res"))
    }

androidComponents.onVariants { variant ->
    // Use a separate resource-only output path while retaining the task dependency.
    variant.sources.res?.addGeneratedSourceDirectory(
        generateLauncherIcons,
        GenerateLauncherIcons::resourceDirectory,
    )
    val addAliases =
        tasks.register<AddLauncherAliases>(
            "add${variant.name.replaceFirstChar{it.uppercaseChar()}}LauncherAliases"
        ) {
            aliases.set(generateLauncherIcons.flatMap { it.outputDirectory.file("aliases.xml") })
        }
    variant.artifacts
        .use(addAliases)
        .wiredWithFiles(AddLauncherAliases::inputManifest, AddLauncherAliases::outputManifest)
        .toTransform(SingleArtifact.MERGED_MANIFEST)
}

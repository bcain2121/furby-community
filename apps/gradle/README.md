# Shared dependency pins

Both standalone client builds import `libs.versions.toml` from this directory. It owns the duplicated Kotlin, lifecycle, coroutines, OkHttp, CommonMark and JSON versions. Android and desktop lifecycle/coroutine artifacts keep their appropriate platform groups and modules while sharing their version pins.

Platform-specific dependencies remain in their existing build files: Android's Gradle plugin and Compose BOM, desktop Compose and JavaFX/PDF/native libraries, Android instrumentation dependencies and packaging settings. This change does not upgrade a dependency, convert to Kotlin Multiplatform, rename a package or change signing/storage identities.

Resolve and test each build with its documented JDK and SDK. The catalog does not join their build directories or run either build automatically. The repository uses local checks only; no GitHub workflow is involved.

# JNI entry points and Android components retain their names through default/consumer rules.
-keepclasseswithmembers,includedescriptorclasses class * {
    native <methods>;
}
# CommonMark extension factories may be selected by reflection by optional renderers.
-keep class org.commonmark.** { *; }

# Produce launcher aliases/resources are all statically referenced in the merged manifest.
# Do not remove aliases, artwork, fonts, Keystore names or FileProvider authorities for size.

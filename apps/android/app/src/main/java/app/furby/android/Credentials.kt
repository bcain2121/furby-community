package app.furby.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

/**
 * Device tokens never enter drafts, saved navigation, URLs, screenshots or ordinary preferences.
 */
class Credentials(context: Context, namespace: String? = null) {
    private val suffix =
        namespace?.also { require(it.matches(Regex("[a-z0-9-]{1,80}"))) }?.let { "-" + it } ?: ""
    private val preferences =
        context.getSharedPreferences("paired-device" + suffix, Context.MODE_PRIVATE)
    private val alias = "furby-device-session" + suffix

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(alias, null) as? SecretKey)?.let {
            return it
        }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply {
                init(
                    KeyGenParameterSpec.Builder(
                            alias,
                            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                        )
                        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                        .build()
                )
            }
            .generateKey()
    }

    fun save(value: JSONObject) {
        val cipher =
            Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }
        val encrypted = cipher.doFinal(value.toString().toByteArray(Charsets.UTF_8))
        check(
            preferences
                .edit()
                .putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                .putString("value", Base64.encodeToString(encrypted, Base64.NO_WRAP))
                .commit()
        ) {
            "Could not save device access securely"
        }
    }

    fun load(): JSONObject? =
        try {
            val value = preferences.getString("value", null)
            if (value == null) null
            else {
                val iv = Base64.decode(preferences.getString("iv", null), Base64.NO_WRAP)
                val cipher =
                    Cipher.getInstance("AES/GCM/NoPadding").apply {
                        init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, iv))
                    }
                JSONObject(
                    String(cipher.doFinal(Base64.decode(value, Base64.NO_WRAP)), Charsets.UTF_8)
                )
            }
        } catch (_: Exception) {
            clear()
            null
        }

    fun clear(): Boolean {
        val keyRemoved = runCatching {
            KeyStore.getInstance("AndroidKeyStore").apply { load(null) }.deleteEntry(alias)
            true
        }
            .getOrDefault(false)
        val dataRemoved = preferences.edit().clear().commit()
        return keyRemoved || dataRemoved
    }
}

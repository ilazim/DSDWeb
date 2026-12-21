// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class AccessStore(context: Context) {
    private val saved = AtomicFile(File(context.noBackupFilesDir, "lan-receiver-v1"))
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun identity(): DeviceIdentity {
        val entry = keys.getEntry(IDENTITY, null) as? KeyStore.PrivateKeyEntry
        if (entry != null) return DeviceIdentity(entry.certificate.publicKey as ECPublicKey, entry.privateKey)
        val pair = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
            initialize(KeyGenParameterSpec.Builder(IDENTITY, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build())
        }.generateKeyPair()
        return DeviceIdentity(pair.public as ECPublicKey, pair.private)
    }

    fun load(): Receiver? {
        val bytes = try { saved.readFully() } catch (_: FileNotFoundException) { return null }
        require(bytes.size in (IV_BYTES + 16)..4096)
        val key = keys.getKey(ACCESS, null) as? SecretKey ?: error("Saved access key unavailable")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes.copyOfRange(0, IV_BYTES)))
            updateAAD(ACCESS.toByteArray())
        }
        val record = parseObject(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
        return Receiver(record.token("host", 87..87), record.text("label", 64), record.text("endpoint", 250), record.text("origin", 250))
    }

    fun save(receiver: Receiver) {
        val key = keys.getKey(ACCESS, null) as? SecretKey ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(ACCESS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
        val payload = buildJsonObject {
            put("host", receiver.hostKey); put("label", receiver.label)
            put("endpoint", receiver.endpoint); put("origin", receiver.origin)
        }.toString().toByteArray()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key)
            updateAAD(ACCESS.toByteArray())
        }
        check(cipher.iv.size == IV_BYTES)
        val encrypted = cipher.iv + cipher.doFinal(payload)
        val output = saved.startWrite()
        try {
            output.write(encrypted)
            saved.finishWrite(output)
        } catch (error: Exception) {
            saved.failWrite(output)
            throw error
        }
    }

    fun clear() = saved.delete()

    private companion object {
        const val IDENTITY = "dsdweb.remote.device.v1"
        const val ACCESS = "dsdweb.remote.lan-access.v1"
        const val IV_BYTES = 12
    }
}

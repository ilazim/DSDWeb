// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.put
import java.io.File
import java.io.FileNotFoundException
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class SavedReceiver(val mode: ConnectionMode, val name: String, val expires: Long? = null, val scope: String? = null,
    val routeLabel: String = if (mode == ConnectionMode.LAN) "Local network (LAN)" else mode.display)
internal data class SavedAuthorizations(val receivers: List<SavedReceiver> = emptyList(), val pendingInternet: Boolean = false,
    val storageUnavailable: Boolean = false)
internal val internetProject get() = "${BuildConfig.INTERNET_URL}/"

internal class AccessStore(context: Context) {
    private val directory = context.noBackupFilesDir
    private val saved = AtomicFile(File(directory, "lan-receiver-v1"))
    private val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun identity(scope: String? = null): DeviceIdentity {
        val alias = if (scope == null) IDENTITY else "$IDENTITY.internet.$scope"
        return openIdentity(alias, create = true)
    }

    fun receiverIdentity(scope: String, create: Boolean): DeviceIdentity = openIdentity("$IDENTITY.receiver.$scope", create)

    private fun openIdentity(alias: String, create: Boolean): DeviceIdentity {
        val entry = keys.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
        if (entry != null) return DeviceIdentity(entry.certificate.publicKey as ECPublicKey, entry.privateKey)
        if (!create) throw IllegalStateException("The saved device identity is unavailable.")
        val pair = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").apply {
            initialize(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .build())
        }.generateKeyPair()
        return DeviceIdentity(pair.public as ECPublicKey, pair.private)
    }

    fun load(): Receiver? {
        val record = read(saved, ACCESS) ?: return null
        return Receiver(record.token("host", 87..87), record.text("label", 64), record.text("endpoint", 250), record.text("origin", 250))
    }

    fun save(receiver: Receiver) = write(saved, ACCESS, buildJsonObject {
        put("host", receiver.hostKey); put("label", receiver.label)
        put("endpoint", receiver.endpoint); put("origin", receiver.origin)
    })

    fun prepareInternet(project: String, invite: InternetInvite): InternetAccess {
        val scope = digest(statement("dsdweb-android/internet/v1", project, invite.token, invite.hostKey))
        val file = internetFile(project, scope)
        val existing = readInternet(file, scope)
        val access = if (existing == null || (existing.pendingToken == null && existing.serverId == null)) {
            InternetAccess(scope, invite.hostKey, existing?.credential ?: nonce(32), invite.token).also { saveInternet(project, it) }
        } else existing
        write(internetPointer(project), currentDomain(project), buildJsonObject { put("scope", scope) })
        return access
    }

    fun loadInternet(project: String): InternetAccess? {
        val scope = read(internetPointer(project), currentDomain(project))?.token("scope", 43..43) ?: return null
        return readInternet(internetFile(project, scope), scope)
    }

    fun authorizations(now: Long = System.currentTimeMillis()): SavedAuthorizations {
        val lan = runCatching { load() }
        val internet = runCatching { loadInternet(internetProject) }
        val access = internet.getOrNull()
        val receiverRecords = directory.listFiles().orEmpty().mapNotNull { file ->
            val scope = file.name.removePrefix(RECEIVER_FILE)
            if (file.name == RECEIVER_FILE + scope && receiverScope.matches(scope)) runCatching { loadReceiver(scope) } else null
        }
        return SavedAuthorizations(buildList {
            receiverRecords.mapNotNull { it.getOrNull() }.filter { it.expires == null || it.expires > now }
                .sortedBy { it.label }.forEach { invite ->
                    val route = when {
                        invite.endpoint != null && invite.mailbox != null -> "Local network / Internet"
                        invite.endpoint != null -> "Local network (LAN)"
                        else -> "Internet"
                    }
                    add(SavedReceiver(ConnectionMode.RECEIVER, invite.label.ifBlank { "Receiver" }, invite.expires, savedReceiverScope(invite), route))
                }
            savedInternetReceiver(access, now)?.let(::add)
            lan.getOrNull()?.let { add(SavedReceiver(ConnectionMode.LAN, it.label.ifBlank { "LAN receiver" })) }
        }, pendingInternet = access?.pendingToken != null,
            storageUnavailable = lan.isFailure || internet.isFailure || receiverRecords.any { it.isFailure })
    }

    fun loadReceiver(scope: String): ReceiverInvite? = read(receiverFile(scope), "receiver:$scope")?.let { record ->
        ReceiverInvite(record.token("host", 87..87), record.token("id", 16..43), record.text("label", 64),
            if (record["endpoint"] == JsonNull) null else record.text("endpoint", 250),
            if (record["mailbox"] == JsonNull) null else record.text("mailbox", 36),
            if (record["expires"] == JsonNull) null else record.integer("expires"))
            .also { require(savedReceiverScope(it) == scope) }
    }

    fun saveReceiver(invite: ReceiverInvite) {
        val scope = savedReceiverScope(invite)
        write(receiverFile(scope), "receiver:$scope", buildJsonObject {
            put("host", invite.host); put("id", invite.id); put("label", invite.label)
            put("endpoint", invite.endpoint); put("mailbox", invite.mailbox); put("expires", invite.expires)
        })
    }

    // Leave the established Keystore alias in place on removal: a pasted copy must still be the same device.
    fun clearReceiver(scope: String) = receiverFile(scope).delete()

    private fun receiverFile(scope: String): AtomicFile {
        require(receiverScope.matches(scope))
        return AtomicFile(File(directory, RECEIVER_FILE + scope))
    }

    fun saveInternet(project: String, access: InternetAccess) = write(internetFile(project, access.scope), access.scope, buildJsonObject {
        put("host", access.hostKey); put("credential", access.credential); put("pending", access.pendingToken)
        put("server", access.serverId); put("label", access.label); put("expires", access.expires)
    })

    // Keep the established per-invite identity and credential after a terminal result. This prevents a
    // later paste of the same invite from creating a new device to bypass the host's tombstone.
    fun clearInternetSelection(project: String) = internetPointer(project).delete()

    fun rejectInternetClaim(project: String, access: InternetAccess) {
        saveInternet(project, InternetAccess(access.scope, access.hostKey, access.credential, null))
        clearInternetSelection(project)
    }

    private fun internetPointer(project: String) = AtomicFile(File(directory, "internet-current-${digest(project.toByteArray())}"))
    private fun currentDomain(project: String) = "internet-current:$project"
    private fun internetFile(project: String, scope: String) = AtomicFile(File(directory, "internet-${digest(project.toByteArray())}-$scope"))

    private fun readInternet(file: AtomicFile, scope: String): InternetAccess? = read(file, scope)?.let { record ->
        InternetAccess(scope, record.token("host", 87..87), record.token("credential", 43..43),
            if (record["pending"] == JsonNull) null else record.token("pending", 22..64),
            if (record["server"] == JsonNull) null else record.text("server", 36), record.text("label", 64),
            if (record["expires"] == JsonNull) null else record.integer("expires"))
    }

    private fun read(file: AtomicFile, domain: String): JsonObject? {
        val bytes = try { file.readFully() } catch (_: FileNotFoundException) { return null }
        require(bytes.size in (IV_BYTES + 16)..4096)
        val key = keys.getKey(ACCESS, null) as? SecretKey ?: error("Saved access key unavailable")
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, bytes.copyOfRange(0, IV_BYTES)))
            updateAAD(domain.toByteArray())
        }
        return parseObject(cipher.doFinal(bytes, IV_BYTES, bytes.size - IV_BYTES))
    }

    private fun write(file: AtomicFile, domain: String, record: JsonObject) {
        val key = keys.getKey(ACCESS, null) as? SecretKey ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(KeyGenParameterSpec.Builder(ACCESS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setKeySize(256)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .build())
            generateKey()
        }
        val payload = record.toString().toByteArray()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, key)
            updateAAD(domain.toByteArray())
        }
        check(cipher.iv.size == IV_BYTES)
        val encrypted = cipher.iv + cipher.doFinal(payload)
        val output = file.startWrite()
        try {
            output.write(encrypted)
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }

    fun clear() = saved.delete()

    private companion object {
        const val IDENTITY = "dsdweb.remote.device.v1"
        const val ACCESS = "dsdweb.remote.lan-access.v1"
        const val IV_BYTES = 12
        const val RECEIVER_FILE = "receiver-access-v2-"
    }
}

internal fun savedInternetReceiver(access: InternetAccess?, now: Long): SavedReceiver? {
    if (access?.serverId == null || access.pendingToken != null || (access.expires != null && access.expires <= now)) return null
    return SavedReceiver(ConnectionMode.INTERNET, access.label.ifBlank { "Internet receiver" }, access.expires)
}

private val receiverScope = Regex("[A-Za-z0-9_-]{43}")
internal fun savedReceiverScope(invite: ReceiverInvite) = digest("${invite.host}:${invite.id}".toByteArray())
private fun digest(bytes: ByteArray) = base64(MessageDigest.getInstance("SHA-256").digest(bytes))

// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.serialization.json.*
import org.junit.Assert.*
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec

class ReceiverInviteTest {
    private val identity = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }
        .generateKeyPair().let { DeviceIdentity(it.public as ECPublicKey, it.private) }
    private val mailbox = "1bc9f981-e362-4144-8ab4-77f6912f4608"
    private val id = "aF_BRDOP745sCfoeKD4v_Q"
    private val endpoint = "https://receiver.example.test:8766"
    private val label = "Fixture · Montréal"

    @Test fun signedReceiverInviteUsesTheSameIdentityScopeOnBothRoutes() {
        val text = signed(endpoint, mailbox)
        val local = parseReceiverInvite("https://example.test/#join=$text", 1)
        val app = parseReceiverInvite("dsdweb://join#join=$text", 1)
        assertEquals(ConnectionMode.RECEIVER, inviteMode(text))
        assertTrue(completeReceiverInvite(text))
        assertFalse(completeReceiverInvite(text.take(50)))
        assertEquals(endpoint, local.lan?.origin)
        assertEquals(mailbox, app.mailbox)
        assertEquals(label, app.label)
        assertEquals(savedReceiverScope(local), savedReceiverScope(app))
        assertEquals(savedReceiverScope(local), savedReceiverScope(parseReceiverInvite(signed(null, mailbox), 1)))
    }

    @Test fun rejectsUnsignedChangesAndInvalidRoutes() {
        val text = signed(endpoint, mailbox)
        val original = parseObject(unbase64(text.substringAfter('.')))
        val changed = JsonObject(original + ("a" to JsonPrimitive("https://other.example.test")))
        assertThrows(RemoteFailure::class.java) { parseReceiverInvite("dsdweb-invite2." + base64(changed.toString().toByteArray()), 1) }
        assertThrows(RemoteFailure::class.java) { parseReceiverInvite(text, 1000) }
        assertThrows(RemoteFailure::class.java) { parseReceiverInvite(signed(null, null), 1) }
        assertThrows(RemoteFailure::class.java) { parseReceiverInvite(signed("http://example.test", null), 1) }
        assertThrows(RemoteFailure::class.java) { parseReceiverInvite(signed("$endpoint/", null), 1) }
    }

    private fun signed(endpoint: String?, mailbox: String?): String {
        val body = buildJsonObject {
            put("v", 2); put("h", identity.publicKey); put("i", id); put("r", "listener"); put("l", label); put("e", 1000)
            if (endpoint != null) put("a", endpoint)
            if (mailbox != null) put("m", mailbox)
            put("s", identity.sign(statement("dsdweb-remote/v2/invite", identity.publicKey, "listener", label, id, "1000",
                endpoint.orEmpty(), mailbox.orEmpty())))
        }
        return "dsdweb-invite2." + base64(body.toString().toByteArray())
    }
}

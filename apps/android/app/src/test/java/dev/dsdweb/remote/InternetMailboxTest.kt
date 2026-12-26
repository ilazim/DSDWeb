// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.*
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.*
import org.junit.Test
import java.net.InetAddress
import java.security.KeyPairGenerator
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.zip.Inflater
import java.util.zip.InflaterInputStream

private const val HOST = "BGvk9P9hlC8poPycWp-xpXLNhyiKau0L0nINfUgRqkadpFmlD4IErLUZik4xHxJVejc_hAYeMDAM1EwMVhqqMKA"
private const val TOKEN = "aF_BRDOP745sCfoeKD4v_Q"

class InternetMailboxTest {
    @Test fun verifiesAClaimMadeByWebCrypto() {
        val device = "BL8xdZpsj6yZXIXg3eHbVYny0T4CuZLRRYZvRejbF5qBZAOfItGR1YU7053sfM9VtZyHKDK4J42QqYR9fKgCFro"
        val proof = "F1pTX8SRtx8Ckm5CldCdvExuNYCtl6Gj9uOm9uleTp5fEaroGQHM0_UIYmkyhSAvI6zN1Hr-V4mzbOcI4Vr8uA"
        assertTrue(verifySignature(device, inviteClaimStatement(HOST, device, TOKEN, "a".repeat(43)), proof))
    }

    @Test fun accountFreeClaimAndReconnectUseSameCredentialAndSignedRequestId() = localMailbox { server, mailbox ->
        val invite = parseInternetInvite("https://unrelated.example/#join=$TOKEN.$HOST")
        val identity = identity()
        val pending = InternetAccess("scope", invite.hostKey, nonce(32), invite.token)
        val claim = """{"server_id":"11111111-1111-1111-1111-111111111111","name":"Fixture","host_key":"$HOST","role_id":"listener","expires_at":null}"""
        server.enqueue(MockResponse().setBody("null"))
        server.enqueue(MockResponse().setBody(claim))
        val access = mailbox.claim(pending, identity)
        assertNull(access.pendingToken)
        assertEquals(pending.credential, access.credential)
        val original = server.takeRequest()
        assertEquals("/rest/v1/rpc/remote_claim_invite", original.path)
        assertEquals("sb_publishable_fixture", original.getHeader("apikey"))
        assertNull(original.getHeader("Authorization"))
        val submitted = parseObject(original.body.readByteArray())
        assertEquals(identity.publicKey, submitted.text("client_key", 87))
        val proof = submitted.text("device_proof", 86)
        val expected = inviteClaimStatement(HOST, identity.publicKey, TOKEN, pending.credential)
        assertTrue(verifySignature(identity.publicKey, expected, proof))
        assertFalse(verifySignature(identity.publicKey, inviteClaimStatement(HOST, identity.publicKey, TOKEN, nonce(32)), proof))
        val poll = server.takeRequest()
        assertEquals("/rest/v1/rpc/remote_invite_claim_status", poll.path)
        assertEquals(JsonObject(submitted - "device_proof"), parseObject(poll.body.readByteArray()))
        server.enqueue(MockResponse().setBody(claim))
        mailbox.claim(pending, identity)
        val repeated = parseObject(server.takeRequest().body.readByteArray())
        assertEquals(pending.credential, repeated.text("credential", 43))
        assertEquals(TOKEN, repeated.text("invite_token", 64))

        val sdp = readAnswer(FIXTURE_ANSWER)
        repeat(2) {
            server.enqueue(MockResponse().setResponseCode(204))
            server.enqueue(MockResponse().setBody(JsonPrimitive(sdp).toString()))
            assertEquals(sdp, mailbox.exchange(access, sdp, identity))
            val sent = parseObject(server.takeRequest().body.readByteArray())
            val received = parseObject(server.takeRequest().body.readByteArray())
            assertEquals(access.credential, sent.text("credential", 43))
            val id = sent.text("request_id", 22)
            assertEquals(id, received.text("request_id", 22))
            val inflater = Inflater(true)
            val signed = try {
                InflaterInputStream(unbase64(sent.text("description", SIGNAL_BYTES).substringAfter('.')).inputStream(), inflater)
                    .use { parseObject(it.readBytes()) }
            } finally { inflater.end() }
            assertEquals(id, signed.text("i", 43))
            assertEquals(HOST, signed.text("h", 87))
            assertEquals(identity.publicKey, signed.text("k", 87))
        }
    }

    @Test fun distinguishesBusyAndRevokedAndAllowsUnavailableRelay() = localMailbox { server, mailbox ->
        val access = InternetAccess("scope", HOST, nonce(32), null, "11111111-1111-1111-1111-111111111111")
        val identity = identity()
        for ((presence, reason) in listOf("false" to Failure.BUSY, "null" to Failure.REVOKED)) {
            server.enqueue(MockResponse().setResponseCode(400).setBody("""{"code":"22023"}"""))
            server.enqueue(MockResponse().setBody(presence))
            val failure = try { mailbox.exchange(access, readAnswer(FIXTURE_ANSWER), identity); null } catch (e: RemoteFailure) { e }
            assertEquals(reason, failure?.reason)
        }
        server.enqueue(MockResponse().setResponseCode(404).setBody("""{"code":"PGRST202"}"""))
        assertNull(mailbox.relay(access))
        val password = "A".repeat(27) + "="
        val valid = """{"urls":["turn:relay.example:3478?transport=udp","turns:relay.example:5349?transport=tcp"],"username":"2000000000:${"a".repeat(64)}","credential":"$password"}"""
        server.enqueue(MockResponse().setBody(valid))
        assertEquals(2, mailbox.relay(access)?.urls?.size)
        assertNull(parseRelay(Json.parseToJsonElement(valid.replace("5349", "65536"))))
    }

    @Test fun refusesAClaimResponseForAnUnpinnedReceiver() = localMailbox { server, mailbox ->
        val pending = InternetAccess("scope", HOST, nonce(32), TOKEN)
        val other = identity()
        server.enqueue(MockResponse().setBody("""{"server_id":"11111111-1111-1111-1111-111111111111","name":"Fixture","host_key":"${other.publicKey}","role_id":"listener","expires_at":null}"""))
        val failure = try { mailbox.claim(pending, identity()); null } catch (e: RemoteFailure) { e }
        assertEquals(Failure.PROTOCOL, failure?.reason)
    }

    private fun localMailbox(block: suspend (MockWebServer, InternetMailbox) -> Unit) = runBlocking {
        val cert = HeldCertificate.Builder().addSubjectAlternativeName("127.0.0.1").build()
        val serverTls = HandshakeCertificates.Builder().heldCertificate(cert).build()
        val clientTls = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        MockWebServer().use { server ->
            server.useHttps(serverTls.sslSocketFactory(), false)
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            val client = OkHttpClient.Builder().sslSocketFactory(clientTls.sslSocketFactory(), clientTls.trustManager).build()
            block(server, InternetMailbox("https://127.0.0.1:${server.port}", "sb_publishable_fixture", client))
        }
    }

    private fun identity(): DeviceIdentity {
        val keys = KeyPairGenerator.getInstance("EC").apply { initialize(ECGenParameterSpec("secp256r1")) }.generateKeyPair()
        return DeviceIdentity(keys.public as ECPublicKey, keys.private)
    }
}

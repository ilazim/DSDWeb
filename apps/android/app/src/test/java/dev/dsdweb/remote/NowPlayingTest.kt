// SPDX-License-Identifier: GPL-3.0-or-later
package dev.dsdweb.remote

import org.junit.Assert.*
import org.junit.Test

class NowPlayingTest {
    private val live = Role("Listener", hasAudio = true, live = true)

    @Test fun correlatesByStableIdThroughSystemChangeAndSlotReuse() {
        val playing = NowPlaying(live)
        playing.feed("""{"type":"live","topic":"system","data":{"identity":{"family":2,"site_text":"North site","sysid":332}}}""")
        playing.feed("""{"type":"names","talkgroups":[{"id":7,"name":"Dispatch"},{"id":8,"name":"Operations"}]}""")
        playing.feed("""{"type":"live","topic":"call","data":{"slots":[{"callId":"alpha","slot":0,"state":2,"tg_id":7,"src_label":"Car Twelve","src_text":"Decoded text","src_id":12}]}}""")
        playing.feed("""{"type":"live","topic":"system","data":{"identity":{"family":2,"sysid":332}}}""")
        val beta = """{"callId":"beta","slot":0,"state":2,"tg_id":8,"src_id":29}"""
        playing.feed("""{"type":"live","topic":"call","data":{"slots":[$beta]}}""")
        val both = playing.feed("""{"type":"audible","delayMs":5000,"calls":[{"callId":"alpha","slot":0,"tg_id":7,"tg_text":"Fallback"},{"callId":"beta","slot":0,"tg_id":8}]}""")
        assertEquals(listOf(CallLabel("Dispatch", "North site", "Car Twelve", "alpha"), CallLabel("Operations", "P25 SYS 14C", "Radio 29", "beta")), both)
        assertEquals("Dispatch · North site · Car Twelve / Operations · P25 SYS 14C · Radio 29", mediaLabels(both)?.subtitle)
        val ambiguous = playing.feed("""{"type":"audible","delayMs":0,"calls":[{"slot":0,"tg_id":8}]}""")
        assertEquals(listOf(CallLabel("Operations", null, null)), ambiguous)
        assertEquals(emptyList<CallLabel>(), playing.feed("""{"type":"audible","delayMs":0,"calls":[]}"""))
    }

    @Test fun stripsDetailsOnRoleChangeAndKeepsAnonymousAudioAnonymous() {
        val playing = NowPlaying(live)
        val call = """{"type":"live","topic":"call","data":{"slots":[{"callId":"one","slot":0,"state":2,"tg_id":7,"src_text":"Radio alias","src_id":22}]}}"""
        val audible = """{"type":"audible","delayMs":0,"calls":[{"callId":"one","slot":0,"tg_id":7,"tg_text":"Group"}]}"""
        playing.feed(call)
        assertEquals("Radio alias", playing.feed(audible).single().radio)
        playing.updateRole(Role("Audio", true))
        playing.feed(call)
        assertEquals(listOf(CallLabel("Group", null, null, "one")), playing.feed(audible))
        assertTrue(playing.feed("""{"type":"audible","delayMs":0,"calls":[],"encrypted":1}""").isEmpty())
        assertTrue(playing.feed("""{"type":"audible","delayMs":0,"calls":[{"callId":"one","slot":0,"tg_id":7,"enc":true,"decrypted":true}]}""").isEmpty())
        playing.updateRole(Role("Monitor", false, live = true))
        assertTrue(playing.feed(audible).isEmpty())
    }

    @Test fun privateCallDestinationDoesNotInheritATalkgroupAlias() {
        val playing = NowPlaying(live)
        playing.feed("""{"type":"names","talkgroups":[{"id":7,"name":"Dispatch"}]}""")
        playing.feed("""{"type":"live","topic":"call","data":{"slots":[{"callId":"one","slot":0,"state":2,"kind":3,"tg_id":7,"src_id":22}]}}""")
        val labels = playing.feed("""{"type":"audible","delayMs":0,"calls":[{"callId":"one","slot":0,"kind":"private","tg_id":7}]}""")
        assertEquals(listOf(CallLabel("Destination radio 7", null, "Radio 22", "one")), labels)
    }

    @Test fun savedInternetRowsExcludePendingExpiredAndUnavailableRecords() {
        assertNull(savedInternetReceiver(null, 50))
        assertNull(savedInternetReceiver(InternetAccess("scope", "host", "credential", "pending"), 50))
        val expiring = InternetAccess("scope", "host", "credential", null, "id", "Roof receiver", 100)
        assertEquals(SavedReceiver(ConnectionMode.INTERNET, "Roof receiver", 100), savedInternetReceiver(expiring, 99))
        assertNull(savedInternetReceiver(expiring, 100))
        assertNull(savedInternetReceiver(InternetAccess("scope", "host", "credential", null), 50))
    }

    private fun NowPlaying.feed(json: String) = message(parseObject(json.toByteArray()))
}

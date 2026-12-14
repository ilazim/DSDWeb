// SPDX-License-Identifier: GPL-3.0-or-later
// Wrap dsd-neo's M17 AES reference payload in a replayable dibit stream.
#include <dsd-neo/crypto/aes.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#include "m17_algorithms.h"
#include "m17_reference_vectors.h"

static void
unpack(const uint8_t* bytes, uint8_t* bits, size_t len) {
    for (size_t i = 0; i < len * 8; i++) {
        bits[i] = (bytes[i / 8] >> (7 - i % 8)) & 1U;
    }
}

static int
write_frame(FILE* file, uint16_t sync, const uint8_t payload[M17_PAYLOAD_BITS]) {
    uint8_t dibits[M17_FRAME_SYMBOLS];
    m17_frame_build_dibits(sync, payload, dibits);
    return fwrite(dibits, 1, sizeof dibits, file) == sizeof dibits ? 0 : 1;
}

static int
write_reference(const char* path, int encrypted) {
    FILE* file = fopen(path, "wb");
    if (!file) {
        perror(path);
        return 1;
    }

    uint8_t lsf[M17_LSF_BYTES];
    memcpy(lsf, M17_REF_LSF_BYTES, sizeof lsf);
    if (!encrypted) {
        lsf[13] &= (uint8_t)~0x18U; // clear the encryption type
    }
    lsf[12] &= (uint8_t)~0x08U; // this replay has no signature frames
    const uint16_t crc = m17_crc16(lsf, M17_LSF_LSD_BYTES);
    lsf[28] = (uint8_t)(crc >> 8);
    lsf[29] = (uint8_t)crc;

    uint8_t lsf_bits[M17_LSF_TYPE1_FLUSH_BITS] = {0};
    uint8_t randomized[M17_PAYLOAD_BITS];
    uint16_t consumed;
    unpack(lsf, lsf_bits, sizeof lsf);
    m17_lsf_encode_type1_bits(lsf_bits, randomized, &consumed);

    // Give the replay's sync finder time to settle before the link setup frame.
    for (size_t i = 0; i < 384; i++) {
        fputc(i % 2 == 0 ? 1 : 3, file);
    }
    int rc = write_frame(file, M17_SYNC_LSF_WORD, randomized);
    // Repeat the plaintext for audible PCM; the final frame uses the upstream ciphertext verbatim.
    for (uint16_t i = 0; i < 12; i++) {
        uint16_t number = i == 11 ? M17_REF_AES_TRANSMITTED_FN : i;
        uint8_t data[sizeof M17_REF_AES_PLAINTEXT];
        memcpy(data, M17_REF_AES_PLAINTEXT, sizeof data);
        if (encrypted) {
            uint8_t counter[M17_AES_COUNTER_BYTES];
            m17_aes_build_counter(M17_REF_AES_NONCE, number, counter);
            aes_ctr_xcrypt_bytes(counter, M17_REF_AES128_KEY, data, DSD_AES_KEY_128, sizeof data);
            if (i == 11 && memcmp(data, M17_REF_AES_CIPHERTEXT, sizeof data)) {
                rc = 1;
            }
        }
        uint8_t payload[M17_STREAM_PAYLOAD_BITS];
        uint8_t type1[M17_STREAM_TYPE1_FLUSH_BITS];
        uint8_t punctured[M17_STREAM_PUNCTURED_BITS];
        uint8_t content[M17_LICH_CONTENT_BITS];
        uint8_t lich[M17_LICH_BITS];
        uint8_t combined[M17_PAYLOAD_BITS];
        unpack(data, payload, sizeof data);
        m17_stream_build_type1_bits(number, payload, type1);
        m17_stream_encode_type1_bits(type1, punctured);
        m17_lich_build_content(lsf_bits, i % 6, content);
        m17_lich_encode_bits(content, lich);
        m17_stream_combine_frame_bits(lich, punctured, combined);
        m17_payload_encode_bits(combined, randomized);
        rc |= write_frame(file, M17_SYNC_STREAM_WORD, randomized);
    }
    rc |= fclose(file) != 0;
    return rc;
}

int
main(int argc, char** argv) {
    if (argc != 3) {
        return 1;
    }
    uint8_t decoded[sizeof M17_REF_AES_CIPHERTEXT];
    uint8_t counter[M17_AES_COUNTER_BYTES];
    memcpy(decoded, M17_REF_AES_CIPHERTEXT, sizeof decoded);
    m17_aes_build_counter(M17_REF_AES_NONCE, M17_REF_AES_TRANSMITTED_FN, counter);
    aes_ctr_xcrypt_bytes(counter, M17_REF_AES128_KEY, decoded, DSD_AES_KEY_128, sizeof decoded);
    if (memcmp(decoded, M17_REF_AES_PLAINTEXT, sizeof decoded)) {
        fputs("M17 AES reference ciphertext did not decrypt\n", stderr);
        return 1;
    }
    return write_reference(argv[1], 0) | write_reference(argv[2], 1);
}

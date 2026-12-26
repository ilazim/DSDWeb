// SPDX-License-Identifier: GPL-3.0-or-later
import { inviteTokenHash } from './device-claim';
import { lengthPrefixed } from './encoding';
import { verifySignature, type Identity } from './identity';

function statement(hostKey: string, deviceKey: string, inviteDigest: string, credentialDigest: string) {
  return lengthPrefixed('dsdweb-remote/v1/invite-claim', [hostKey, deviceKey, inviteDigest, credentialDigest]);
}

export async function signInviteClaim(identity: Identity, hostKey: string, inviteDigest: string, credential: string) {
  return identity.sign(statement(hostKey, identity.publicKey, inviteDigest, await inviteTokenHash(credential)));
}

export interface InviteClaim {
  device_key: string;
  invite_digest: string;
  credential_digest: string;
  proof: string;
}

export function verifyInviteClaim(hostKey: string, claim: InviteClaim) {
  const { device_key, invite_digest, credential_digest, proof } = claim;
  return verifySignature(device_key, statement(hostKey, device_key, invite_digest, credential_digest), proof);
}

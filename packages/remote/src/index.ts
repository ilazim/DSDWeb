// SPDX-License-Identifier: GPL-3.0-or-later
export * from './permissions';
export { toBase64Url, fromBase64Url, lengthPrefixed, randomToken } from './encoding';
export * from './protocol';
export { createReceivePreferenceStore, type ReceivePreferenceKey } from './receive-store';
export { recordingMetadataSchema, maxRecordingBytes, type RecordingMetadata, type RecordingSource } from './recordings';
export { filterFrame, filterHistoryItem, filterGetResult, decideCommand, mayReceiveSpectrum, remoteEventKey, type CommandDecision } from './filter';
export {
  openIdentity, generateIdentity, deleteIdentity, verifySignature, safetyNumber, keyFingerprint, hostStatement, clientStatement, type Identity,
} from './identity';
export { fingerprintFromSdp, type Channel, type Link } from './channel';
export { HostConnection, type AuditEntry, type ClientReport, type HostOptions } from './host';
export { ClientConnection, RemoteError, type ClientOptions, type Health, type Receivers, type Session } from './client';
export {
  ManualSignaling, encodeSignal, decodeSignal, maxSignalText, deflateBytes, inflateBytes,
  type SignalDescription, type SignalingAdapter, type ManualClientIO,
} from './signaling';
export * from './audio';
export {
  RealtimeSignaling, signalingTopic, type RealtimeChannelLike, type RealtimeClientLike, type RealtimeSignalingOptions,
} from './realtime-signaling';
export type { SignalSender } from './signaling';
export { InviteSignaling } from './invite-signaling';
export { createInvite, decodeInvite, invitePrefix, inviteRoleIds, lanPairingEndpoint, maxInviteText, type Invite } from './invite';
export { createReceiverInvite, decodeReceiverInvite, receiverInvitePrefix, type ReceiverInvite } from './invite';
export * from './invite-issuance';
export { lanClientSignaling, serveLanMailbox } from './lan-signaling';
export { serveHostedReceiverMailbox, type HostedReceiverMailbox, type HostedReceiverOffer, type HostedReceiverOptions } from './hosted-signaling';
export * from './roles';
export * from './lock';
export * from './device-claim';
export { signInviteClaim, verifyInviteClaim } from './invite-claim';
export * from './directory';
export { openHostDb, type HostDatabase, type MemberRecord, type InviteRecord, type AuditRecord, type MemberBan } from './host-db';
export { MembersStore, InviteStore } from './members';
export { AuditLog, type AuditFilter } from './audit';
export {
  downsampleSpectrum, encodeSpectrum, decodeSpectrum, spectrumBins, constellationPoints, eyeSamples,
  downsampleConstellation, trimEye, encodeConstellation, decodeConstellation, encodeEye, decodeEye,
} from './spectrum';
export { HostService, type HostServiceOptions, type ConnectedClient, type ClientDetails, type ReceiverInfo, type ReceiverState, type DirectorySource } from './host-service';
export { encodePairOffer, decodePairOffer, hostedPairingId, type PairOffer } from './pairing';
export { createClientOffer, acceptOffer, internetRtcConfig, type ClientOffer, type HostAnswer, type PeerOptions } from './peer';
export * from './dashboard';

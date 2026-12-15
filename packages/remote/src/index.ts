// SPDX-License-Identifier: GPL-3.0-or-later
export * from './permissions';
export * from './protocol';
export { filterFrame, filterHistoryItem, filterGetResult, decideCommand, mayReceiveSpectrum, type CommandDecision } from './filter';
export {
  openIdentity, generateIdentity, deleteIdentity, verifySignature, safetyNumber, keyFingerprint, hostStatement, clientStatement, type Identity,
} from './identity';
export { fingerprintFromSdp, type Channel, type Link } from './channel';
export { HostConnection, type AuditEntry, type HostOptions } from './host';
export { ClientConnection, RemoteError, type ClientOptions, type Session } from './client';
export {
  ManualSignaling, encodeSignal, decodeSignal, maxSignalText,
  type SignalDescription, type SignalingAdapter, type ManualClientIO,
} from './signaling';
export * from './audio';
export { createClientOffer, acceptOffer, type ClientOffer, type HostAnswer, type PeerOptions } from './peer';

// SPDX-License-Identifier: GPL-3.0-or-later
import { z } from 'zod';
import { inviteRoleIds, maxInviteText, receiverInvitePrefix } from './invite';

export const remoteInviteRoles = inviteRoleIds.filter((role) => role !== 'owner');
export const inviteOptionsCommand = 'receiver.invite_options';
export const issueInviteCommand = 'receiver.issue_invite';

export const remoteInviteOptions = z.strictObject({
  role: z.enum(remoteInviteRoles),
  label: z.string().trim().min(1).max(64).regex(/^[^\u0000-\u001f\u007f]*$/),
  hours: z.number().int().min(1).max(720).nullable(),
  uses: z.number().int().min(1).max(100),
  guestMinutes: z.number().int().min(1).max(43_200).optional(),
  inviteName: z.string().max(64).optional(),
  hostComment: z.string().max(500).optional(),
});
export type RemoteInviteOptions = z.infer<typeof remoteInviteOptions>;

export const inviteRoutes = z.strictObject({ lan: z.boolean(), internet: z.boolean() });
export type InviteRoutes = z.infer<typeof inviteRoutes>;
export const issuedReceiverInvite = z.strictObject({
  key: z.string().startsWith(receiverInvitePrefix).max(maxInviteText),
  link: z.url().max(4096),
});
export type IssuedReceiverInvite = z.infer<typeof issuedReceiverInvite>;

export interface ReceiverInviteIssuer {
  routes: InviteRoutes;
  issue(options: RemoteInviteOptions, stillAllowed: () => Promise<boolean>): Promise<IssuedReceiverInvite>;
}

// SPDX-License-Identifier: GPL-3.0-or-later
import type { SystemIdentity } from '@dsdweb/shared';

const systemTypes: Record<string, string> = {
  p25_trunked: 'P25 trunked', dmr_tier3: 'DMR Tier III', dmr_capacity_plus: 'DMR Capacity Plus',
  dmr_connect_plus: 'DMR Connect Plus', dmr_xpt: 'DMR XPT', nxdn_trunked: 'NXDN trunked',
};
const t3Models = ['Tiny', 'Small', 'Large', 'Huge'];
const dmrMakers: Record<string, string> = { dmr_connect_plus: 'Motorola', dmr_capacity_plus: 'Motorola', dmr_xpt: 'Hytera' };

export const systemTypeLabel = (identity?: SystemIdentity | null) => {
  const type = identity?.system_type;
  if (!type) return undefined;
  if (type === 'dmr_tier3') {
    if (identity.capacity_max) return 'DMR Tier III · Capacity Max';
    const model = identity.dmr_t3_model != null ? t3Models[identity.dmr_t3_model] : undefined;
    return model ? `DMR Tier III · ${model}` : 'DMR Tier III';
  }
  const maker = dmrMakers[type];
  if (!maker) return systemTypes[type] ?? type;
  const brand = identity.dmr_brand?.trim();
  return `${brand ? `DMR ${brand}` : systemTypes[type]} (${maker})`;
};

export const vendorLabel = (fid?: number | null) => {
  if (fid == null) return undefined;
  if (fid === 0x10 || fid === 0x06) return 'Motorola';
  if (fid === 0x68) return 'Hytera';
  if (fid === 0x58) return 'Tait';
  return `FID 0x${fid.toString(16).toUpperCase().padStart(2, '0')}`;
};

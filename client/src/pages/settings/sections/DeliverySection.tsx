import React from 'react';
import { BranchConfigurationSection } from '../../../components/shop/settings/BranchConfigurationSection';
import { SectionHeading } from '../SettingsKit';
import type { SectionProps } from '../SettingsLayout';
import RidersCard from './RidersCard';

/**
 * Delivery & riders (Cloud; prototype placeholder `s-cloud-admin-07`): riders (moved from the old
 * User Management tab) and branch delivery configuration (moved unchanged; restyle: WP-10b).
 */
export default function DeliverySection({ label }: SectionProps) {
  return (
    <div className="grid max-w-[1100px] gap-3.5">
      <SectionHeading>{label}</SectionHeading>
      <RidersCard />
      <BranchConfigurationSection />
    </div>
  );
}

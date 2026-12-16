import SiteShell from '@/components/SiteShell';
import Hero from '@/components/sections/Hero';
import HowItWorks from '@/components/sections/HowItWorks';
import StoreSection from '@/components/sections/StoreSection';
import LocalFaqSection from '@/components/sections/LocalFaqSection';

export default function LandingPage() {
  return (
    <SiteShell>
      <Hero />
      <HowItWorks />
      <StoreSection />
      <LocalFaqSection />
    </SiteShell>
  );
}

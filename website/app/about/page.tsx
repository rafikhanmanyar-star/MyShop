import StoreSection from '@/components/sections/StoreSection';
import BreadcrumbJsonLd from '@/components/BreadcrumbJsonLd';
import SiteShell from '@/components/SiteShell';
import SectionHeading from '@/components/SectionHeading';
import FinalCTA from '@/components/sections/FinalCTA';
import { createPageMetadata } from '@/lib/page-metadata';
import { pageMeta } from '@/lib/pages';

export const metadata = createPageMetadata(pageMeta.about);

export default function AboutPage() {
  return (
    <SiteShell>
      <BreadcrumbJsonLd
        items={[
          { name: 'Home', path: '/' },
          { name: 'About', path: '/about' },
        ]}
      />
      <section className="bg-background py-12 sm:py-16">
        <div className="section-container">
          <SectionHeading
            level="h1"
            id="about-page-heading"
            title="About OBO Stores"
            description="We’re a neighbourhood grocery store in B-17, Islamabad. From breakfast staples and frozen foods to household supplies, you can shop in person or call us with your list."
          />
        </div>
      </section>
      <StoreSection />
      <FinalCTA />
    </SiteShell>
  );
}

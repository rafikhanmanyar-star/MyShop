import { productCategories } from '@/lib/data';
import BreadcrumbJsonLd from '@/components/BreadcrumbJsonLd';
import SiteShell from '@/components/SiteShell';
import HowItWorks from '@/components/sections/HowItWorks';
import FinalCTA from '@/components/sections/FinalCTA';
import SectionHeading from '@/components/SectionHeading';
import { createPageMetadata } from '@/lib/page-metadata';
import { pageMeta } from '@/lib/pages';

export const metadata = createPageMetadata(pageMeta.features);

export default function FeaturesPage() {
  return (
    <SiteShell>
      <BreadcrumbJsonLd
        items={[
          { name: 'Home', path: '/' },
          { name: 'Groceries', path: '/features' },
        ]}
      />
      <section className="bg-background pt-12 sm:pt-16">
        <div className="section-container">
          <SectionHeading
            level="h1"
            id="features-page-intro"
            title="Groceries and household essentials"
            description="Call us to check today’s selection, pack sizes and prices."
          />
          <ul className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {productCategories.map(category => (
              <li key={category} className="rounded-xl bg-[#fff7e9] p-6 text-lg font-semibold">{category}</li>
            ))}
          </ul>
        </div>
      </section>
      <HowItWorks />
      <FinalCTA />
    </SiteShell>
  );
}

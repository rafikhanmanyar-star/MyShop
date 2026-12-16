import BreadcrumbJsonLd from '@/components/BreadcrumbJsonLd';
import SiteShell from '@/components/SiteShell';
import FinalCTA from '@/components/sections/FinalCTA';
import SectionHeading from '@/components/SectionHeading';
import { createPageMetadata } from '@/lib/page-metadata';
import { pageMeta } from '@/lib/pages';

export const metadata = createPageMetadata(pageMeta.utilities);

export default function UtilitiesPage() {
  return (
    <SiteShell>
      <BreadcrumbJsonLd
        items={[
          { name: 'Home', path: '/' },
          { name: 'Grocery list', path: '/utilities' },
        ]}
      />
      <section className="bg-background pt-12 sm:pt-16">
        <div className="section-container">
          <SectionHeading
            level="h1"
            id="utilities-page-intro"
            title="My grocery list"
            description="Write down what you need, then read your list to us by phone. This page does not submit or save your list."
          />
          <label className="mt-8 block font-bold" htmlFor="shopping-list">Items and quantities</label>
          <textarea id="shopping-list" autoComplete="off" className="mb-12 mt-3 w-full max-w-2xl rounded-xl border border-slate-400 p-5 text-lg leading-9" rows={7} placeholder="Milk, 1 litre" />
        </div>
      </section>
      <FinalCTA />
    </SiteShell>
  );
}
